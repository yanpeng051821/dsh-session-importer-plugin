import { createHash } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { deriveTitle, extractChangedFiles, normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, ImporterError, type CanonicalCompaction, type CanonicalContextMessage, type CanonicalSession,
  type CanonicalStep, type CanonicalToolCall, type CanonicalTurn, type DiscoveredSession, type ExternalSessionRef,
  type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import type { RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { expandHome, isDirectory, resolveExistingRoots } from './utils.ts';

const agent = 'tau', MiB = 1024 * 1024;
const note = 'Tau history follows the durable active branch. Only verified public compaction context is restored.';
const key = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9._-]{1,180}$/.test(v) && v !== '.' && v !== '..';
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const dir = (v: unknown) => typeof v === 'string' && !v.includes('\0') && isAbsolute(v) ? normalize(v) : undefined;
const stem = (path: string) => basename(path, '.jsonl');
export const isTauTranscript = (path: string) => path.endsWith('.jsonl') && key(stem(path)) && !/^(index|archive)$/i.test(stem(path));
const stat = (p: string) => lstat(p, { bigint: true }).catch(error => {
  if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  return undefined;
});
type Info = NonNullable<Awaited<ReturnType<typeof stat>>>;
const revision = (s?: Info) => s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const mtime = (s: Info) => Number(s.mtimeNs / 1_000_000n);

async function* sources(roots: readonly string[]) {
  const seen = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    const container = join(root, 'sessions');
    const paths: string[] = [];
    if ((await stat(root))?.isFile()) paths.push(root);
    else {
      const base = (await stat(container))?.isDirectory() ? container : root;
      for (const e of await readdir(base, { withFileTypes: true })) {
        if (e.isFile()) paths.push(join(base, e.name));
        else if (e.isDirectory() && !e.name.startsWith('.')) {
          const bucket = join(base, e.name);
          for (const item of await readdir(bucket, { withFileTypes: true })) if (item.isFile()) paths.push(join(bucket, item.name));
        }
      }
    }
    for (const path of paths) {
      if (seen.has(path) || !isTauTranscript(path) || !(await stat(path))?.isFile() || await realpath(path) !== path) continue;
      seen.add(path);
      yield path;
    }
  }
}

function fileId(path: string) {
  const bucket = basename(dirname(path));
  return stem(path) === 'default' && key(bucket) ? `default-${bucket}` : stem(path);
}

type IndexEntry = { title?: string; cwd?: string; archived: boolean; updated: number };
function indexReader() {
  const cache = new Map<string, Map<string, IndexEntry>>();
  return async (path: string) => {
    const bucket = dirname(path), parent = dirname(bucket);
    const scopes = [[join(bucket, 'index.jsonl'), false]] as [string, boolean][];
    if (basename(parent) === 'sessions') scopes.unshift([join(parent, 'index.jsonl'), false], [join(parent, 'archive.jsonl'), true]);
    if (basename(bucket) === 'sessions') scopes.unshift([join(bucket, 'archive.jsonl'), true]);
    let result: IndexEntry | undefined;
    for (const [index, archived] of scopes) {
      let items = cache.get(index);
      if (!items) {
        items = new Map();
        const info = await stat(index), counts = { malformedLines: 0 };
        if (info?.isFile() && info.size <= BigInt(16 * MiB) && await realpath(index) === index) {
          for await (const row of rolloutJsonRows(index, createHash('sha256'), counts, 'Tau index', true)) {
            if (typeof row.path !== 'string' || !isTauTranscript(row.path)) continue;
            const p = dir(row.path);
            if (!p || row.id !== fileId(p)) continue;
            const rel = relative(dirname(index), p);
            if (!rel || isAbsolute(rel) || rel.split(sep).includes('..') || rel.split(sep).length > 2) continue;
            const updated = normalizeTimestamp(row.updated_at, 0);
            if (updated >= (items.get(p)?.updated ?? 0)) {
              items.set(p, { title: typeof row.title === 'string' ? titleCandidateFromUserText(row.title) : undefined,
                cwd: dir(row.cwd), archived, updated });
            }
          }
          if (counts.malformedLines || revision(info) !== revision(await stat(index))) items.clear();
        }
        cache.set(index, items);
      }
      const found = items.get(path);
      if (found) {
        const newest = !result || found.updated >= result.updated ? found : result;
        result = { ...newest, archived: result?.archived === true || found.archived };
      }
    }
    return result;
  };
}

type Item = {
  id: string; parent: string | null; time: number; type: string;
  cwd?: string; title?: string; created?: number;
  message?: CanonicalContextMessage; thought?: number; omitted?: number; toolName?: string;
  summary?: string; firstKept?: string; replaces?: string[]; unverified?: boolean;
};

function visibleText(value: unknown) {
  return typeof value === 'string' ? portableText(value).trim() : Array.isArray(value)
    ? value.filter((b: unknown) => object(b) && b.type === 'text').map(b => portableText(b.text)).filter(Boolean).join('\n').trim() : '';
}

function project(row: RecordData, item: Item) {
  if (row.type === 'session_info') {
    item.cwd = dir(row.cwd);
    item.title = titleCandidateFromUserText(row.title);
    item.created = normalizeTimestamp(row.created_at, item.time);
  } else if (row.type === 'compaction' || row.type === 'branch_summary') {
    item.summary = portableText(row.summary).trim();
    if (key(row.first_kept_entry_id)) item.firstKept = row.first_kept_entry_id;
    if (Object.hasOwn(row, 'replaces_entry_ids')) {
      if (Array.isArray(row.replaces_entry_ids) && row.replaces_entry_ids.every(key)) item.replaces = row.replaces_entry_ids;
      else item.unverified = true;
    }
  } else if (row.type === 'message') {
    const msg: unknown = row.message;
    if (!object(msg)) fail('invalid', 'Invalid Tau message');
    if (Number.isSafeInteger(msg.timestamp) && msg.timestamp >= 0) item.time = msg.timestamp;
    const text = visibleText(msg.content);
    if (msg.role === 'user' && !Object.hasOwn(msg, 'custom_type') && !Object.hasOwn(msg, 'customType')) {
      item.message = { role: 'user', text };
    } else if (msg.role === 'assistant') {
      const calls = [];
      const blocks: unknown[] = [...(Array.isArray(msg.content) ? msg.content : []),
        ...(Array.isArray(msg.tool_calls) ? msg.tool_calls : Array.isArray(msg.toolCalls) ? msg.toolCalls : [])];
      for (const block of blocks) {
        if (!object(block)) continue;
        if (block.type === 'thinking') { item.thought = (item.thought ?? 0) + 1; continue; }
        if (block.type !== 'toolCall') continue;
        if (!key(block.id) || typeof block.name !== 'string' || !block.name.trim() ||
            block.arguments !== undefined && !object(block.arguments)) fail('invalid', 'Invalid Tau tool call');
        calls.push({ callId: block.id, name: block.name, argumentsJson: JSON.stringify(block.arguments ?? {}) });
      }
      if (text || calls.length) item.message = { role: 'assistant', text, calls };
    } else if (msg.role === 'toolResult' || msg.role === 'tool') {
      const callId = msg.toolCallId ?? msg.tool_call_id;
      if (!key(callId)) fail('invalid', 'Invalid Tau tool result');
      item.toolName = typeof (msg.toolName ?? msg.name) === 'string' ? msg.toolName ?? msg.name : undefined;
      item.message = { role: 'tool', callId, text: text || (msg.role === 'tool' ? portableText(msg.error) : ''),
        isError: msg.isError === true || msg.ok === false };
    } else item.omitted = 1;
  } else if (row.type === 'custom_message' || row.type === 'custom') item.omitted = 1;
}

async function read(path: string) {
  const info = await stat(path);
  if (!info?.isFile() || await realpath(path) !== path) fail('invalid', 'Tau source must be a regular, non-linked file');
  const hash = createHash('sha256').update('tau-session-v1\0'), counts = { malformedLines: 0 };
  const nodes = new Map<string, Item>();
  let tip: Item | undefined, bytes = 0, hasInfo = false, hasLegacy = false;
  for await (const row of rolloutJsonRows(path, hash, counts, 'Tau', true)) {
    if (nodes.size >= 500_000) fail('too-large', 'Tau transcript exceeds the record limit');
    if (!key(row.id) || nodes.has(row.id) || row.parent_id != null && !key(row.parent_id)) fail('invalid', 'Invalid or duplicate Tau entry ID');
    if (!['session_info', 'leaf', 'label', 'message', 'custom_message', 'custom', 'model_change', 'thinking_level_change',
      'compaction', 'branch_summary'].includes(row.type as string)) fail('invalid', 'Unsupported Tau entry type');
    const item: Item = { id: row.id, parent: row.parent_id as string | null ?? null,
      time: normalizeTimestamp(row.timestamp, mtime(info)), type: row.type as string };
    project(row, item);
    bytes += Buffer.byteLength(JSON.stringify(item));
    if (bytes > 64 * MiB) fail('too-large', 'Tau projected history exceeds 64 MiB');
    nodes.set(item.id, item);
    if (item.type !== 'leaf') tip = item;
    if (item.type === 'session_info') hasInfo = true;
    if (item.replaces) hasLegacy = true;
  }
  if (counts.malformedLines) fail('invalid', 'Malformed Tau transcript; preview again after the source settles');
  if (!tip || !hasInfo && !hasLegacy) fail('invalid', 'Missing recognizable Tau session records');
  if (revision(info) !== revision(await stat(path)) || await realpath(path) !== path) fail('conflict', 'Tau transcript changed; preview again');
  const active: Item[] = [], visited = new Set<string>();
  const leaf = tip.id;
  while (tip) {
    if (visited.has(tip.id) || tip.type === 'leaf') fail('invalid', 'Invalid Tau parent chain');
    active.push(tip);
    visited.add(tip.id);
    if (tip.parent === null) break;
    tip = nodes.get(tip.parent);
    if (!tip) fail('invalid', 'Missing Tau parent record');
  }
  return { path, active: active.reverse(), leaf, sourceHash: hash.digest('hex'), mtime: mtime(info), size: Number(info.size) };
}

function archive(items: readonly Item[], createdAt: number) {
  const turns: CanonicalTurn[] = [], compactions: CanonicalCompaction[] = [], files = new Set<string>(), seen = new Set<string>();
  const pending = new Map<string, { step: CanonicalStep; index: number; call: CanonicalToolCall }>();
  let turn: CanonicalTurn | undefined, droppedThinkingCount = 0, droppedSystemInjections = 0;
  for (const item of items) {
    droppedThinkingCount += item.thought ?? 0;
    droppedSystemInjections += item.omitted ?? 0;
    if (item.summary) compactions.push({ kind: 'source-boundary', timestamp: item.time, summaryText: item.summary, beforeTurnIndex: turns.length });
    const msg = item.message;
    if (msg?.role === 'user') {
      pending.clear();
      turn = msg.text ? { index: turns.length, timestamp: item.time || createdAt, userText: msg.text, steps: [] } : undefined;
      if (turn) turns.push(turn);
    } else if (msg?.role === 'assistant' && turn) {
      const step: CanonicalStep = { assistantText: msg.text, toolCalls: [...(msg.calls ?? [])], droppedThinkingCount: 0 };
      for (const [index, call] of step.toolCalls.entries()) {
        if (seen.has(call.callId)) fail('invalid', 'Duplicate Tau tool call on the selected branch');
        seen.add(call.callId);
        pending.set(call.callId, { step, index, call });
        for (const file of extractChangedFiles(call.name, call.argumentsJson)) files.add(file);
      }
      turn.steps.push(step);
    } else if (msg?.role === 'tool' && turn) {
      const match = pending.get(msg.callId);
      if (!match || item.toolName && item.toolName !== match.call.name) { droppedSystemInjections++; continue; }
      match.step.toolCalls[match.index] = { ...match.call, resultText: msg.text, isError: msg.isError };
      pending.delete(msg.callId);
    }
  }
  return { turns, compactions, changedFiles: [...files], droppedThinkingCount, droppedSystemInjections };
}

function continuation(items: readonly Item[]) {
  if (!items.some(item => item.type === 'compaction' || item.type === 'branch_summary')) return;
  const positions = new Map<string, number>();
  let retained: { item: Item; message: CanonicalContextMessage }[] = [];
  let work = 0;
  for (const [i, item] of items.entries()) {
    if (item.type === 'compaction') {
      if (!item.summary || item.unverified || (work += retained.length) > 2_000_000) return;
      const summary = { item, message: { role: 'user', text: `Previous conversation summary:\n${item.summary}` } as const };
      if (item.replaces) {
        const replaced = new Set(item.replaces);
        if (replaced.size !== item.replaces.length || item.replaces.some(id => !positions.has(id))) return;
        let inserted = false;
        retained = retained.flatMap(row => {
          if (!replaced.has(row.item.id)) return [row];
          if (inserted) return [];
          inserted = true;
          return [summary];
        });
        if (!inserted) retained.push(summary);
      } else {
        const first = item.firstKept && positions.get(item.firstKept);
        if (typeof first !== 'number') return;
        retained = [summary, ...retained.filter(row => positions.get(row.item.id)! >= first)
          .sort((a, b) => positions.get(a.item.id)! - positions.get(b.item.id)!)];
      }
    } else if (item.type === 'branch_summary' && item.summary) {
      retained.push({ item, message: { role: 'user', text: `[Source branch summary]\n${item.summary}` } });
    } else if (item.message && (item.message.role !== 'user' || item.message.text)) {
      retained.push({ item, message: item.message });
    }
    positions.set(item.id, i);
  }
  const names = new Map<string, string>();
  for (const { item, message } of retained) {
    if (message.role === 'assistant') for (const call of message.calls ?? []) names.set(call.callId, call.name);
    if (message.role === 'tool' && item.toolName && names.get(message.callId) !== item.toolName) return;
  }
  return portableSnapshot(retained.map(row => row.message), 0, 'native-resume');
}

function describe(data: Awaited<ReturnType<typeof read>>, index?: IndexEntry): DiscoveredSession {
  const { path, active, leaf } = data, profile = dirname(path);
  let info: Item | undefined, firstInfo: Item | undefined, workingDirectory: string | undefined;
  for (const item of active) if (item.type === 'session_info') {
    info = item;
    firstInfo ??= item;
    workingDirectory = item.cwd ?? workingDirectory;
  }
  const cwd = workingDirectory ?? index?.cwd;
  const sessionId = fileId(path), first = active.find(item => item.message?.role === 'user' && item.message.text)?.message?.text;
  const project = localProject(agent, cwd ? 'cwd' : 'fallback', JSON.stringify([profile, cwd ?? null]), cwd ?? null,
    cwd ? undefined : basename(profile));
  return { agentId: agent, sessionId, sourcePath: path, sourceProfile: profile,
    sourceSetId: createHash('sha256').update(JSON.stringify([path, leaf])).digest('hex'),
    title: index?.title ?? info?.title ?? titleCandidateFromUserText(first) ?? sessionId, workspacePath: cwd,
    createdAt: firstInfo?.created ?? active[0]?.time ?? data.mtime, updatedAt: Math.max(data.mtime, index?.updated ?? 0), sizeBytes: data.size,
    bodyAvailable: !!first, archived: index?.archived ?? false, project, projectSource: project.projectSource };
}

export class TauAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'Tau';
  readonly vendor = 'Hugging Face';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const home = process.env.TAU_HOME ? dir(expandHome(process.env.TAU_HOME)) : undefined;
    const candidates = await resolveExistingRoots([process.env.TAU_SESSIONS_DIR ?? '', join(home ?? join(homedir(), '.tau'), 'sessions'), ...overrides], true);
    const roots = [];
    for (const root of candidates) for await (const _ of sources([root])) { roots.push(root); break; }
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [], index = indexReader();
    let warning: string | undefined;
    try {
      for await (const path of sources(roots)) try {
        sessions.push(describe(await read(path), await index(path)));
      } catch { warning = 'Some Tau transcripts could not be inspected safely.'; }
    } catch { warning = 'Some Tau directories could not be inspected safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const item of (await this.discoverLocal(roots)).sessions) {
      const p = item.project!, previous = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.path ?? '', displayName: p.displayName, sourceRoot: item.sourceProfile!,
        sourceRoots: roots, existsOnDisk: !!p.path && (previous?.existsOnDisk ?? await isDirectory(p.path)),
        sessionCount: (previous?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(previous?.lastActiveAt ?? 0, item.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef): Promise<CanonicalSession> {
    const path = ref.sourcePath;
    if (ref.agentId !== agent || !isAbsolute(path) || normalize(path) !== path || !isTauTranscript(path) || ref.sessionId !== fileId(path) ||
        ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(path)) fail('invalid', 'Invalid Tau session reference');
    try {
      const data = await read(path), selected = describe(data, await indexReader()(path));
      if (ref.sourceSetId !== undefined && ref.sourceSetId !== selected.sourceSetId ||
          ref.workspacePath !== undefined && ref.workspacePath !== selected.workspacePath) fail('conflict', 'Tau history selection changed; refresh the local index');
      const history = archive(data.active, selected.createdAt);
      if (!history.turns.length) fail('missing', 'No readable public user turns in the Tau transcript');
      return { ...history, sourceAgent: agent, sourcePath: path, sourceSessionId: selected.sessionId,
        sourceHash: createHash('sha256').update(JSON.stringify([data.sourceHash, selected.title, selected.workspacePath])).digest('hex'),
        title: selected.title === selected.sessionId ? deriveTitle(history.turns, selected.sessionId) : selected.title,
        originalCwd: selected.workspacePath, createdAt: selected.createdAt, updatedAt: selected.updatedAt,
        warnings: [note], activeContext: continuation(data.active) };
    } catch (error) {
      if (error instanceof ImporterError) throw error;
      fail('invalid', 'Tau transcript could not be read safely');
    }
  }
}
