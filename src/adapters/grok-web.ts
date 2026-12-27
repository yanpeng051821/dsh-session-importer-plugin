import { lstat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { cleanTitleText, computeContentHash, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { scanExportArray } from './export-json-array.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { resolveExistingRoots } from './utils.ts';

const agent = 'grok-web', name = 'Grok Web (data export)', filename = 'prod-grok-backend.json';
const note = 'Read-only Grok data export. Only visible text in unambiguous response order is imported; the original model window is unknown.';
type Row = Record<string, unknown>;
const object = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
const key = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 512 && !v.includes('\0');
export const isGrokWebExport = (path: string) => basename(path) === filename;

async function *sources(roots: readonly string[]) {
  const seen = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    const path = (await lstat(root)).isDirectory() ? join(root, filename) : root;
    if (isGrokWebExport(path) && !seen.has(path) && (await lstat(path).catch(() => undefined))?.isFile()) {
      seen.add(path);
      yield path;
    }
  }
}

function timeOf(value: unknown, fallback = 0) {
  if (!object(value)) return normalizeTimestamp(value, fallback);
  const date = value.$date;
  if (typeof date === 'string') return normalizeTimestamp(date, fallback);
  const ms = object(date) && typeof date.$numberLong === 'string' && /^\d{1,16}$/.test(date.$numberLong) ? Number(date.$numberLong) : NaN;
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : fallback;
}

function dialogue(responses: unknown[]) {
  const rows: RecordData[] = [];
  let prompt: string | undefined, turns = 0, reasoning = 0, previousRole = '', previousId: string | undefined;
  const ids = new Set<string>();
  if (responses.length > 100_000) return;
  for (const envelope of responses) {
    if (!object(envelope) || !object(envelope.response)) return;
    const response = envelope.response;
    const sender = typeof response.sender === 'string' ? response.sender.toLowerCase() : '';
    const role = sender === 'human' ? 'user' : sender === 'assistant' || sender === 'model' ? 'assistant' : undefined;
    if (!role || typeof response.message !== 'string' || response.partial === true) return;
    const hasParent = Object.hasOwn(response, 'parent_response_id') || Object.hasOwn(response, 'parentResponseId');
    if (Object.hasOwn(response, 'parent_response_id') && Object.hasOwn(response, 'parentResponseId') &&
      response.parent_response_id !== response.parentResponseId) return;
    const parent = Object.hasOwn(response, 'parent_response_id') ? response.parent_response_id : response.parentResponseId;
    const id = response.response_id ?? response.responseId ?? response.id;
    if (hasParent && (rows.length ? !key(parent) || parent !== previousId : parent !== null && parent !== '') ||
      id != null && (!key(id) || ids.has(id))) return;
    previousId = key(id) ? id : undefined;
    if (previousId) ids.add(previousId);
    const body = portableText(response.message).trim();
    // No selected leaf is established by this export. Do not infer the
    // winner of regenerations, skipped attachments, or incomplete prompts.
    if (!body || role === previousRole || role === 'assistant' && !prompt) return;
    previousRole = role;
    if (role === 'user') { prompt ??= body; turns++; }
    if (Array.isArray(response.agent_thinking_traces) ? response.agent_thinking_traces.length : response.agent_thinking_traces) reasoning++;
    rows.push({ role, content: body, timestamp: timeOf(response.create_time) || undefined });
  }
  return { rows, prompt, turns, reasoning };
}

function describe(path: string, id: string, metadata: Row, body?: ReturnType<typeof dialogue>): DiscoveredSession {
  const sourceProfile = dirname(path);
  const project = localProject(agent, 'fallback', sourceProfile, null, 'Grok Web Export');
  const createdAt = timeOf(metadata.create_time, body?.rows[0]?.timestamp ?? 0);
  const updatedAt = Math.max(createdAt, timeOf(metadata.modify_time, body?.rows.at(-1)?.timestamp ?? createdAt));
  return { agentId: agent, sessionId: id, sourcePath: path, sourceProfile, project, projectSource: project.projectSource,
    title: truncateTitle(cleanTitleText(typeof metadata.title === 'string' ? metadata.title : undefined)) ||
      titleCandidateFromUserText(body?.prompt) || id,
    createdAt, updatedAt, sizeBytes: 0, estimatedTurns: body?.turns, bodyAvailable: !!body?.prompt,
    archived: metadata.is_archived === true };
}

export class GrokWebAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = name;
  readonly vendor = 'xAI';
  readonly storageKind = 'json' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const roots: string[] = [];
    for (const root of await resolveExistingRoots([process.env.GROK_WEB_EXPORT_DIR ?? '', ...overrides], true)) {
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
        await scanExportArray(path, record => {
          const meta = record.conversation;
          if (!object(meta) || !key(meta.id)) { warning ??= 'Some Grok export records were missing a conversation identity.'; return; }
          if (found.has(meta.id)) { found.set(meta.id, null); warning ??= 'Some Grok export records had duplicate identities.'; return; }
          const body = Array.isArray(record.responses) ? dialogue(record.responses) : undefined;
          if (!body) warning ??= 'Some Grok conversations did not have a verifiable linear response order.';
          found.set(meta.id, describe(path, meta.id, meta, body));
        }, 'conversations');
        for (const row of found.values()) if (row) sessions.push(row);
      } catch { warning ??= 'A Grok Web export could not be read safely.'; }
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
    if (ref.agentId !== agent || !isGrokWebExport(path) || !key(ref.sessionId) || ref.workspacePath !== undefined ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(path)) fail('invalid', 'Invalid Grok Web export reference');
    let selected: { info: DiscoveredSession; body: NonNullable<ReturnType<typeof dialogue>> } | undefined;
    await scanExportArray(path, record => {
      const meta = record.conversation;
      if (!object(meta) || meta.id !== ref.sessionId) return;
      if (selected) fail('conflict', 'Duplicate Grok conversation identity in this export');
      const body = Array.isArray(record.responses) ? dialogue(record.responses) : undefined;
      if (!body) fail('invalid', 'Grok export does not have a verifiable linear response order');
      selected = { body, info: describe(path, ref.sessionId, meta, body) };
    }, 'conversations');
    if (!selected?.body.prompt) fail('missing', 'No readable user messages for this Grok Web export conversation');
    const { info, body } = selected;
    const { rows, reasoning } = body;
    const sourceHash = computeContentHash(JSON.stringify([info.sessionId, info.title, info.createdAt, info.updatedAt, info.archived, rows, reasoning]));
    const session = await sessionFromRecords({ agent, id: info.sessionId, path, title: info.title,
      created: info.createdAt, updated: info.updatedAt, rows, sourceHash, warnings: [note] });
    return { ...session, droppedThinkingCount: reasoning };
  }
}
