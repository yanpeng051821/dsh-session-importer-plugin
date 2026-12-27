import { lstat, readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { cleanTitleText, computeContentHash, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { scanExportArray } from './export-json-array.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { resolveExistingRoots } from './utils.ts';

const agent = 'chatgpt', name = 'ChatGPT (data export)';
const note = 'Read-only ChatGPT export. Only visible dialogue on the selected branch is imported; no native model window is recorded.';
const single = 'conversations.json', numbered = /^conversations-\d+\.json$/;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const key = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && value.length <= 512 && !value.includes('\0');
export const isChatGptExport = (path: string) => basename(path) === single || numbered.test(basename(path));

async function *sources(roots: readonly string[]) {
  const seen = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    let files: string[];
    if ((await lstat(root)).isFile()) files = [root];
    else {
      const names = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isFile()).map(entry => entry.name);
      const shards = names.filter(name => numbered.test(name)).sort();
      files = (shards.length ? shards : names.filter(name => name === single)).map(name => join(root, name));
    }
    for (const path of files) if (isChatGptExport(path) && !seen.has(path)) {
      seen.add(path);
      yield path;
    }
  }
}

function conversationId(conv: Record<string, unknown>) {
  return key(conv.conversation_id) ? conv.conversation_id : key(conv.id) ? conv.id : undefined;
}

function selectedBranch(conv: Record<string, unknown>) {
  if (!object(conv.mapping) || !key(conv.current_node)) return;
  const mapping = conv.mapping, seen = new Set<string>(), branch: Record<string, unknown>[] = [];
  let id: string | null = conv.current_node;
  while (id !== null) {
    if (seen.has(id) || !Object.hasOwn(mapping, id) || seen.size >= 100_000) return;
    const node: unknown = mapping[id];
    if (!object(node) || node.id !== undefined && node.id !== id ||
      node.parent !== null && node.parent !== '' && !key(node.parent)) return;
    seen.add(id);
    branch.push(node);
    id = key(node.parent) ? node.parent : null;
  }
  return branch.reverse();
}

const privateTypes = new Set(['thoughts', 'reasoning', 'reasoning_recap']);
function visibleDialogue(branch: Record<string, unknown>[]) {
  const rows: RecordData[] = [];
  let prompt: string | undefined, havePrompt = false, turns = 0, omitted = 0, reasoning = 0, systems = 0;
  for (const node of branch) {
    const message = node.message;
    if (message == null) continue;
    if (!object(message) || !object(message.author) || !object(message.content)) { omitted++; continue; }
    const role = message.author.role, metadata = message.metadata, content = message.content;
    const kind = typeof content.content_type === 'string' ? content.content_type : '';
    if (role === 'system' || role === 'developer') { systems++; continue; }
    if (privateTypes.has(kind) || message.channel === 'analysis') { reasoning++; continue; }
    if (object(metadata) && (metadata.is_visually_hidden_from_conversation === true || metadata.is_user_system_message === true)) {
      omitted++; continue;
    }
    if ((role !== 'user' && role !== 'assistant') || message.recipient != null && message.recipient !== 'all' ||
      role === 'assistant' && message.channel != null && !['final', 'commentary'].includes(String(message.channel))) {
      omitted++; continue;
    }
    const parts = (kind === 'text' || kind === 'multimodal_text') && Array.isArray(content.parts) ? content.parts : [];
    omitted += parts.filter(part => typeof part !== 'string').length;
    const body = portableText(parts.filter(part => typeof part === 'string')).trim();
    if (role === 'user') {
      havePrompt = !!body;
      if (!havePrompt) { omitted++; continue; }
      prompt ??= body;
      turns++;
    } else if (!havePrompt || !body) {
      omitted++;
      continue;
    }
    rows.push({ role, content: body, timestamp: message.create_time });
  }
  return { rows, prompt, turns, omitted, reasoning, systems };
}

function describe(path: string, id: string, conv: Record<string, unknown>, body?: ReturnType<typeof visibleDialogue>): DiscoveredSession {
  const sourceProfile = dirname(path);
  const project = localProject(agent, 'fallback', sourceProfile, null, 'ChatGPT Export');
  const createdAt = normalizeTimestamp(conv.create_time, normalizeTimestamp(body?.rows[0]?.timestamp, 0));
  return { agentId: agent, sessionId: id, sourcePath: path, sourceProfile, project, projectSource: project.projectSource,
    title: truncateTitle(cleanTitleText(typeof conv.title === 'string' ? conv.title : undefined)) ||
      titleCandidateFromUserText(body?.prompt) || id,
    createdAt, updatedAt: Math.max(createdAt, normalizeTimestamp(conv.update_time,
      normalizeTimestamp(body?.rows.at(-1)?.timestamp, createdAt))),
    sizeBytes: 0, estimatedTurns: body?.turns, archived: conv.is_archived === true, bodyAvailable: !!body?.prompt };
}

export class ChatGptExportAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = name;
  readonly vendor = 'OpenAI';
  readonly storageKind = 'json' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const roots: string[] = [];
    for (const root of await resolveExistingRoots([process.env.CHATGPT_EXPORT_DIR ?? '', ...overrides], true)) {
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
          const id = conversationId(conv);
          if (!id) { warning ??= 'Some ChatGPT export records had no conversation identity.'; return; }
          if (found.has(id)) { found.set(id, null); warning ??= 'Some ChatGPT export records had duplicate identities.'; return; }
          const branch = selectedBranch(conv);
          if (!branch) warning ??= 'Some ChatGPT export records had no verifiable selected branch.';
          found.set(id, describe(path, id, conv, branch && visibleDialogue(branch)));
        });
        for (const row of found.values()) if (row) sessions.push(row);
      } catch { warning ??= 'A ChatGPT export file could not be read safely.'; }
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
    if (ref.agentId !== agent || !isChatGptExport(path) || !key(ref.sessionId) || ref.workspacePath !== undefined ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(path)) fail('invalid', 'Invalid ChatGPT export reference');
    let selected: { info: DiscoveredSession; body: ReturnType<typeof visibleDialogue>; nodeIds: unknown[] } | undefined;
    await scanExportArray(path, conv => {
      if (conversationId(conv) !== ref.sessionId) return;
      if (selected) fail('conflict', 'Duplicate ChatGPT conversation identity in the selected export file');
      const branch = selectedBranch(conv);
      if (!branch) fail('invalid', 'ChatGPT export does not have a verifiable selected branch');
      const body = visibleDialogue(branch);
      selected = { info: describe(path, ref.sessionId, conv, body), body, nodeIds: branch.map(node => node.id) };
    });
    if (!selected?.body.prompt) fail('missing', 'No readable user messages for this ChatGPT export conversation');
    const { info, body, nodeIds } = selected;
    const { rows, omitted, reasoning, systems } = body;
    const revision = computeContentHash(JSON.stringify([info.sessionId, info.title, info.createdAt, info.updatedAt, info.archived, nodeIds, rows, omitted, reasoning, systems]));
    const session = await sessionFromRecords({ agent, id: info.sessionId, path, title: info.title,
      created: info.createdAt, updated: info.updatedAt, rows, sourceHash: revision,
      warnings: [note, ...(omitted ? [`${omitted} non-portable ChatGPT elements were omitted.`] : [])] });
    return { ...session, droppedThinkingCount: reasoning, droppedSystemInjections: systems };
  }
}
