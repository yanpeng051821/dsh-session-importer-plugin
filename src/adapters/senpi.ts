import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { cleanTitleText, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, type CanonicalContextMessage, type CanonicalToolCall, type DiscoveredSession,
  type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { home } from './file-adapter.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { isDirectory, resolveExistingRoots, walkFiles } from './utils.ts';

const agent = 'senpi', name = 'Senpi CLI';
const note = 'Senpi CLI session JSONL only. The archive and verified portable continuation are separate.';
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const key = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 512 && !v.includes('\0');
const stamp = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
export const isSenpiJournal = (path: string) => /\.jsonl$/.test(path);

async function *paths(roots: readonly string[]) {
  const seen = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    const files = (await lstat(root)).isFile() ? [root] : await walkFiles(root, isSenpiJournal, 4);
    for (const path of files) if (isSenpiJournal(path) && !seen.has(path)) {
      seen.add(path);
      yield path;
    }
  }
}
function profile(path: string) {
  for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) {
    if (basename(dir) === 'sessions') return dir;
  }
  return dirname(path);
}

async function load(path: string) {
  if (!isAbsolute(path) || normalize(path) !== path || !isSenpiJournal(path) || await realpath(path) !== path) {
    fail('invalid', 'Invalid Senpi CLI session path');
  }
  const before = await lstat(path, { bigint: true });
  if (!before.isFile()) fail('invalid', 'Senpi CLI session must be a regular file');
  if (before.size > 128n * 1024n * 1024n) fail('too-large', 'Senpi CLI session exceeds its read limit');
  const hash = createHash('sha256'), counts = { malformedLines: 0 };
  let header: RecordData | undefined, bytes = 0, title: string | undefined, archived = false;
  const entries: RecordData[] = [], index = new Map<string, RecordData>();
  for await (const row of rolloutJsonRows(path, hash, counts, name, true)) {
    if (!header) {
      if (counts.malformedLines || row.type !== 'session' || !key(row.id) ||
        ![undefined, 1, 2, 3].includes(row.version as number | undefined)) fail('invalid', 'Unsupported Senpi CLI session header');
      header = row;
      continue;
    }
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes > 128 * 1024 * 1024 || entries.length >= 250_000) fail('too-large', 'Senpi CLI session exceeds its read limit');
    if (!key(row.type) || row.type === 'session') fail('invalid', 'Invalid Senpi CLI entry');
    if ((header.version ?? 1) >= 2) {
      if (!key(row.id) || index.has(row.id) || row.parentId !== null && (!key(row.parentId) || !index.has(row.parentId))) {
        fail('invalid', 'Invalid Senpi CLI entry identity or parent chain');
      }
      index.set(row.id, row);
    }
    entries.push(row);
    if (row.type === 'session_info') title = typeof row.name === 'string' ? truncateTitle(cleanTitleText(row.name)) || undefined : undefined;
    if (row.type === 'custom' && row.customType === 'session_archived' && object(row.data) && row.data.sessionId === header.id) {
      archived = row.data.archived === true;
    }
  }
  if (!header || counts.malformedLines) fail('invalid', 'Malformed Senpi CLI session');
  const after = await lstat(path, { bigint: true }).catch(() => undefined);
  if (!after || stamp(before) !== stamp(after) || await realpath(path) !== path) fail('conflict', 'Senpi CLI session changed while reading');
  const linear = (header.version ?? 1) === 1;
  const branch = linear ? entries : [];
  if (!linear) {
    let entry = entries.at(-1);
    while (entry) { branch.push(entry); entry = index.get(entry.parentId); }
    branch.reverse();
  }
  return { header, branch, title, archived, linear, hash: hash.digest('hex'), bytes: Number(before.size), updated: Number(before.mtimeMs) };
}

type Call = Omit<CanonicalToolCall, 'resultText' | 'isError'>;
const metadataTypes = new Set(['model_change', 'model_change_rejected', 'thinking_level_change', 'usage', 'configuration_update',
  'session_info', 'label', 'custom', 'context_edit', 'compaction']);
function dialogue(branch: RecordData[], edits?: ReadonlyMap<string, RecordData | null>) {
  const rows: RecordData[] = [], messages: CanonicalContextMessage[] = [];
  let ambiguous = false, omitted = 0, privateReasoning = 0, prompt: string | undefined, hasPrompt = false, ordinal = 0;
  let pending: { native: string; runtime?: string; call: Call }[] = [];
  const runtimeKeys = new Set<string>();
  for (const row of branch) {
    const edit = edits?.get(row.id), timestamp = row.timestamp;
    if (edit === null) continue;
    if (row.type === 'compaction' || row.type === 'branch_summary') {
      const summary = portableText(row.summary);
      if (edits && summary.trim()) messages.push({ role: 'user', text: `[Imported Senpi context summary]\n\n${summary}` });
      if (!edits && summary.trim()) rows.push({ type: 'compaction', summary, sourceBoundary: true, timestamp });
      continue;
    }
    if (row.type !== 'message') {
      if (!metadataTypes.has(row.type)) { ambiguous = true; omitted++; }
      continue;
    }
    const m = row.message;
    if (!object(m)) fail('invalid', 'Malformed Senpi CLI message');
    const content = edit ? edit.content : m.content;
    if (m.role === 'system' || m.role === 'developer') { omitted++; continue; }
    if (!['user', 'assistant', 'toolResult'].includes(m.role)) { ambiguous = true; omitted++; continue; }
    if (typeof content !== 'string' && !Array.isArray(content)) { ambiguous = true; omitted++; if (m.role === 'user') hasPrompt = false; continue; }
    const blocks: RecordData[] = Array.isArray(content) ? content.filter(object) : [];
    if (Array.isArray(content) && (blocks.length !== content.length || blocks.some(b => !['text', 'image', 'thinking', 'toolCall'].includes(b.type)))) {
      ambiguous = true;
    }
    omitted += blocks.filter(b => b.type === 'image').length;
    privateReasoning += blocks.filter(b => b.type === 'thinking').length;
    const text = portableText(typeof content === 'string' ? content : blocks.filter(b => b.type === 'text'));
    if (m.role === 'user') {
      pending = [];
      if (row.inputSource === 'extension') { hasPrompt = false; ambiguous = true; omitted++; continue; }
      hasPrompt = !!text.trim();
      if (hasPrompt) { prompt ??= text; rows.push({ role: 'user', content: text, timestamp }); messages.push({ role: 'user', text }); }
      else { ambiguous = true; omitted++; }
      continue;
    }
    if (!hasPrompt && !edits) { omitted++; continue; }
    if (m.role === 'assistant') {
      if (['error', 'aborted', 'pending', 'deferred'].includes(m.stopReason) ||
        ['refusal', 'sensitive'].includes(m.stopDetails?.type)) ambiguous = true;
      pending = [];
      for (const b of blocks) if (b.type === 'toolCall') {
        if (!key(b.id) || !key(b.name) || !object(b.arguments) || b.runtimeItemKey !== undefined &&
          (!key(b.runtimeItemKey) || runtimeKeys.has(b.runtimeItemKey))) { ambiguous = true; omitted++; continue; }
        if (key(b.runtimeItemKey)) runtimeKeys.add(b.runtimeItemKey);
        const args = JSON.stringify(b.arguments);
        pending.push({ native: b.id, runtime: b.runtimeItemKey, call: { callId: `senpi-call-${++ordinal}`, name: b.name, argumentsJson: args } });
      }
      const calls = pending.map(p => p.call);
      if (text.trim() || calls.length) {
        rows.push({ role: 'assistant', content: text, timestamp, tool_calls: calls.map(c =>
          ({ type: 'function', id: c.callId, function: { name: c.name, arguments: c.argumentsJson } })) });
        messages.push({ role: 'assistant', text, calls });
      }
      continue;
    }
    const matches = row.callUnknown === true || !key(m.toolCallId) ? [] : pending.filter(p => p.native === m.toolCallId &&
      (row.runtimeItemKey === undefined ? p.runtime === undefined : key(row.runtimeItemKey) && p.runtime === row.runtimeItemKey));
    if (matches.length !== 1) { ambiguous = true; omitted++; continue; }
    const [match] = matches, callId = match!.call.callId;
    pending = pending.filter(p => p !== match);
    const isError = m.isError === true;
    rows.push({ role: 'tool', toolCallId: callId, content: text, isError, timestamp });
    messages.push({ role: 'tool', callId, text, isError });
  }
  return { rows, messages, prompt, ambiguous, privateReasoning, omitted };
}

function continuation(branch: RecordData[], linear: boolean) {
  if (linear || branch.some(r => r.type === 'compaction' && r.details?.retainedMessagePolicy !== undefined)) return;
  let checkpoint = branch.length - 1;
  while (checkpoint >= 0 && branch[checkpoint]?.type !== 'compaction') checkpoint--;
  let selected = branch;
  if (checkpoint >= 0) {
    const cut = branch[checkpoint]!;
    const kept = branch.findIndex(r => r.id === cut.firstKeptEntryId);
    if (kept < 0 || kept > checkpoint || kept < checkpoint && branch[kept]?.type === 'compaction' ||
      typeof cut.summary !== 'string' || !cut.summary.trim()) return;
    selected = [cut, ...branch.slice(kept, checkpoint).filter(r => r.type !== 'compaction'), ...branch.slice(checkpoint + 1)];
  }
  const edits = new Map<string, RecordData | null>(), seen = new Map<string, RecordData>();
  for (const row of branch) {
    if (row.type === 'context_edit') {
      const target = seen.get(row.targetId);
      if (!target || !['message', 'custom_message'].includes(target.type) ||
        row.replacement !== null && (!object(row.replacement) || !Object.hasOwn(row.replacement, 'content'))) return;
    }
    seen.set(row.id, row);
  }
  for (const row of selected) if (row.type === 'context_edit') edits.set(row.targetId, row.replacement);
  const result = dialogue(selected, edits);
  return result.ambiguous ? undefined : portableSnapshot(result.messages, result.omitted, 'native-resume');
}

function describe(path: string, data: Awaited<ReturnType<typeof load>>, prompt?: string): DiscoveredSession {
  const { header } = data, root = profile(path);
  const cwd = key(header.cwd) && isAbsolute(header.cwd) ? header.cwd : undefined;
  const project = localProject(agent, cwd ? 'cwd' : 'fallback', JSON.stringify([root, cwd ?? dirname(path)]), cwd ?? null,
    cwd ? undefined : basename(dirname(path)));
  const child = object(header.spawnedBy) && key(header.spawnedBy.parentSessionId) && header.spawnedBy.parentSessionId !== header.id
    ? { parentSessionId: header.spawnedBy.parentSessionId, relation: 'subagent' as const,
      rootSessionId: key(header.spawnedBy.rootSessionId) ? header.spawnedBy.rootSessionId : undefined } : undefined;
  const createdAt = normalizeTimestamp(header.timestamp, 0);
  return { agentId: agent, sessionId: header.id, sourcePath: path, sourceProfile: root, workspacePath: cwd, project,
    projectSource: project.projectSource, title: data.title ?? titleCandidateFromUserText(prompt) ?? header.id,
    createdAt, updatedAt: Math.max(createdAt, Math.floor(data.updated)), sizeBytes: data.bytes, archived: data.archived, bodyAvailable: !!prompt,
    ...(child ?? (key(header.parentSession) ? { relation: 'fork' as const } : {})) };
}

export class SenpiAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = name;
  readonly vendor = 'Senpi';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const base = process.env.SENPI_CODING_AGENT_DIR || home('.senpi/agent');
    const defaults = [process.env.SENPI_CODING_AGENT_SESSION_DIR ?? '', join(base, 'sessions')];
    const roots = await resolveExistingRoots([...defaults, ...overrides], true);
    return { agentId: agent, displayName: name, vendor: this.vendor, storageKind: this.storageKind, roots, detected: !!roots.length };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for await (const path of paths(roots)) try {
      const data = await load(path);
      sessions.push(describe(path, data, dialogue(data.branch).prompt));
    } catch { warning ??= 'A Senpi CLI session could not be inspected safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, previous = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.path ?? p.id, displayName: p.displayName, sourceRoot: s.sourceProfile!,
        sourceRoots: roots, existsOnDisk: !!p.path && (previous?.existsOnDisk ?? await isDirectory(p.path)),
        sessionCount: (previous?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(previous?.lastActiveAt ?? 0, s.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    if (ref.agentId !== agent || !key(ref.sessionId)) fail('invalid', 'Invalid Senpi CLI session reference');
    const data = await load(ref.sourcePath);
    const archive = dialogue(data.branch);
    const info = describe(ref.sourcePath, data, archive.prompt);
    if (info.sessionId !== ref.sessionId || ref.workspacePath !== undefined && info.workspacePath !== ref.workspacePath ||
      ref.sourceProfile !== undefined && info.sourceProfile !== ref.sourceProfile) fail('conflict', 'Senpi CLI session identity or workspace changed');
    if (!archive.prompt) fail('missing', 'Senpi CLI session has no readable user text');
    const activeContext = continuation(data.branch, data.linear);
    const source = await sessionFromRecords({ agent, id: info.sessionId, path: ref.sourcePath, cwd: info.workspacePath, title: info.title,
      created: info.createdAt, updated: info.updatedAt, rows: archive.rows, sourceHash: data.hash,
      warnings: [note, ...(archive.omitted ? [`${archive.omitted} non-portable or unpaired items were omitted.`] : []),
        ...(!activeContext ? ['Senpi native continuation could not be verified.'] : [])] });
    return { ...source, droppedThinkingCount: archive.privateReasoning, relation: info.relation, parentSessionId: info.parentSessionId,
      rootSessionId: info.rootSessionId, ...(activeContext ? { activeContext } : {}) };
  }
}
