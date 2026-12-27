import { lstat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { cleanTitleText, computeContentHash, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { scanExportArray } from './export-json-array.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { resolveExistingRoots } from './utils.ts';

const agent = 'claude-ai', name = 'Claude.ai (data export)', filename = 'conversations.json';
const note = 'Read-only Claude.ai data export. The portable text archive does not establish the source model context.';
const rootId = '00000000-0000-4000-8000-000000000000';
type Row = Record<string, unknown>;
const object = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
const key = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 512 && !v.includes('\0');
export const isClaudeAiExport = (path: string) => basename(path) === filename;

async function *sources(roots: readonly string[]) {
  const seen = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    const path = (await lstat(root)).isDirectory() ? join(root, filename) : root;
    if (isClaudeAiExport(path) && !seen.has(path) && (await lstat(path).catch(() => undefined))?.isFile()) {
      seen.add(path);
      yield path;
    }
  }
}

function orderedMessages(conversation: Row): Row[] | undefined {
  const rows = conversation.chat_messages;
  if (!Array.isArray(rows) || rows.length > 100_000 || !rows.every(object)) return;
  const leaf = conversation.current_leaf_message_uuid;
  const known = new Map<string, Row>();
  for (const row of rows) {
    if (row.uuid == null && leaf == null) continue;
    if (!key(row.uuid) || row.uuid === rootId || known.has(row.uuid)) return;
    known.set(row.uuid, row);
  }
  if (leaf == null) {
    // Exports normally have no parent links. If links are present, permit
    // only an unambiguous list in its original order.
    if (rows.some(row => row.parent_message_uuid != null) && rows.some((row, i) => {
      const parent = row.parent_message_uuid;
      return i === 0 ? parent != null && parent !== rootId :
        parent == null || parent === rootId || parent !== rows[i - 1]!.uuid;
    })) return;
    return rows;
  }
  if (!key(leaf) || leaf === rootId) return;
  const branch: Row[] = [], seen = new Set<string>();
  let id = leaf;
  while (id !== rootId) {
    const row = known.get(id);
    if (!row || seen.has(id) || !key(row.parent_message_uuid)) return;
    seen.add(id);
    branch.push(row);
    id = row.parent_message_uuid;
  }
  return branch.reverse();
}

function dialogue(messages: Row[]) {
  const rows: RecordData[] = [], ids: (string | null)[] = [];
  let thinking = 0, omitted = 0, turns = 0, prompt: string | undefined, hasUser = false;
  for (const message of messages) {
    const role = message.sender === 'human' ? 'user' : message.sender === 'assistant' ? 'assistant' : undefined;
    if (!role) { omitted++; continue; }
    const content = message.content;
    const blocks = Array.isArray(content) ? content : [];
    const publicBlocks = blocks.filter(b => object(b) && b.type === 'text');
    thinking += blocks.filter(b => object(b) && (b.type === 'thinking' || b.type === 'redacted_thinking')).length;
    omitted += blocks.length - publicBlocks.length;
    for (const attachments of [message.attachments, message.files]) if (Array.isArray(attachments)) omitted += attachments.length;
    // A populated typed message is authoritative, even if all its blocks
    // are non-portable; its legacy text must not replace those blocks.
    const text = portableText(content == null || Array.isArray(content) && !blocks.length ? message.text : publicBlocks);
    if (role === 'user') {
      hasUser = !!text.trim();
      if (!hasUser) { omitted++; continue; }
      turns++;
      prompt ??= text;
    } else if (!hasUser || !text.trim()) {
      continue;
    }
    rows.push({ role, content: text, timestamp: message.created_at });
    ids.push(key(message.uuid) ? message.uuid : null);
  }
  return { rows, ids, thinking, omitted, turns, prompt };
}

function describe(path: string, id: string, conversation: Row, body?: ReturnType<typeof dialogue>): DiscoveredSession {
  const sourceProfile = dirname(path);
  const project = localProject(agent, 'fallback', sourceProfile, null, 'Claude.ai Export');
  const createdAt = normalizeTimestamp(conversation.created_at, normalizeTimestamp(body?.rows[0]?.timestamp, 0));
  const updatedAt = Math.max(createdAt, normalizeTimestamp(conversation.updated_at,
    normalizeTimestamp(body?.rows.at(-1)?.timestamp, createdAt)));
  return { agentId: agent, sessionId: id, sourcePath: path, sourceProfile, project, projectSource: project.projectSource,
    title: truncateTitle(cleanTitleText(typeof conversation.name === 'string' ? conversation.name : undefined)) ||
      titleCandidateFromUserText(body?.prompt) || id,
    createdAt, updatedAt, sizeBytes: 0, estimatedTurns: body?.turns, bodyAvailable: !!body?.prompt, archived: conversation.is_archived === true };
}

export class ClaudeAiExportAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = name;
  readonly vendor = 'Anthropic';
  readonly storageKind = 'json' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const roots: string[] = [];
    for (const root of await resolveExistingRoots([process.env.CLAUDE_AI_EXPORT_DIR ?? '', ...overrides], true)) {
      for await (const _ of sources([root])) { roots.push(root); break; }
    }
    return { agentId: agent, displayName: name, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for await (const path of sources(roots)) {
      const found = new Map<string, DiscoveredSession | null>();
      try {
        await scanExportArray(path, conv => {
          if (!key(conv.uuid) || !Array.isArray(conv.chat_messages)) {
            warning ??= 'Some export records did not match the Claude.ai conversation format.';
            return;
          }
          if (found.has(conv.uuid)) {
            found.set(conv.uuid, null);
            warning ??= 'Some Claude.ai export records had duplicate conversation identities.';
            return;
          }
          const ordered = orderedMessages(conv);
          if (!ordered) warning ??= 'Some Claude.ai export records did not have a verifiable branch or message order.';
          found.set(conv.uuid, describe(path, conv.uuid, conv, ordered && dialogue(ordered)));
        });
        for (const row of found.values()) if (row) sessions.push(row);
      } catch { warning ??= 'A Claude.ai export file could not be read safely.'; }
    }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, prior = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.id, displayName: p.displayName, sourceRoot: s.sourceProfile!,
        sourceRoots: roots, existsOnDisk: false, sessionCount: (prior?.sessionCount ?? 0) + 1,
        lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, s.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath;
    if (ref.agentId !== agent || !isClaudeAiExport(path) || !key(ref.sessionId) || ref.workspacePath !== undefined ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(path)) fail('invalid', 'Invalid Claude.ai export reference');
    let selected: { info: DiscoveredSession; body: ReturnType<typeof dialogue> } | undefined;
    await scanExportArray(path, conv => {
      if (conv.uuid !== ref.sessionId) return;
      if (selected) fail('conflict', 'Duplicate Claude.ai conversation identity in this export');
      const ordered = orderedMessages(conv);
      if (!ordered) fail('invalid', 'Claude.ai export does not have a verifiable branch or message order');
      const body = dialogue(ordered);
      selected = { body, info: describe(path, ref.sessionId, conv, body) };
    });
    if (!selected?.body.prompt) fail('missing', 'No readable user messages for this Claude.ai export conversation');
    const { info, body } = selected;
    const { rows, ids, omitted, thinking } = body;
    const sourceHash = computeContentHash(JSON.stringify([info.sessionId, info.title, info.createdAt, info.updatedAt, info.archived, ids, rows, omitted, thinking]));
    const session = await sessionFromRecords({ agent, id: info.sessionId, path, title: info.title,
      created: info.createdAt, updated: info.updatedAt, rows, sourceHash,
      warnings: [note, ...(omitted ? [`${omitted} non-portable Claude.ai items were omitted.`] : [])] });
    return { ...session, droppedThinkingCount: thinking };
  }
}
