import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { cleanTitleText, computeFileHash, normalizeTimestamp, truncateTitle } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { fromCwd, localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { isDirectory, readHeadLines, resolveExistingRoots, walkFiles } from './utils.ts';

const filename = /^rollout-.*-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i;
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && !v.includes('\0');
const titleOf = (value: unknown) => typeof value === 'string' ? truncateTitle(cleanTitleText(value)) : '';
const stamp = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

function metadata(meta: RecordData) {
  const spawn = meta.source?.subagent?.thread_spawn;
  const parent = [meta.parent_thread_id, spawn?.parent_thread_id].find(text);
  const fork = text(meta.forked_from_id) ? meta.forked_from_id : undefined;
  return {
    cwd: text(meta.cwd) && isAbsolute(meta.cwd) ? meta.cwd : undefined,
    title: titleOf(meta.thread_name ?? meta.title),
    created: meta.timestamp,
    parentSessionId: parent ?? fork,
    relation: parent ? 'subagent' as const : fork ? 'fork' as const : undefined,
    agentLabel: [meta.agent_nickname, spawn?.agent_nickname, meta.agent_role, spawn?.agent_role].find(text),
  };
}

async function rootsOf(roots: readonly string[]) {
  const result = new Set<string>();
  for (const path of await resolveExistingRoots(roots)) {
    const scoped = await resolveExistingRoots([join(path, 'sessions'), join(path, 'archived_sessions')]);
    if (scoped.length) scoped.forEach(root => result.add(root));
    else result.add(path);
  }
  return [...result];
}

function profileOf(path: string) {
  for (let dir = dirname(path); dirname(dir) !== dir; dir = dirname(dir)) {
    if (['sessions', 'archived_sessions'].includes(basename(dir))) return dirname(dir);
  }
  return dirname(path);
}

function isArchived(path: string, profile: string) {
  return path.startsWith(join(profile, 'archived_sessions') + sep);
}

function publicItem(item: RecordData, timestamp: unknown): RecordData | undefined {
  if ((item.type === 'message' || item.type === undefined) && ['user', 'assistant'].includes(item.role)) {
    const content = portableText(item.content);
    if (content.trim()) return { role: item.role, content, timestamp };
  }
  if (['function_call', 'custom_tool_call'].includes(item.type) && text(item.call_id) && text(item.name)) {
    const args = item.type === 'custom_tool_call' && typeof item.input === 'string' ? { input: item.input } :
      item.type === 'function_call' && typeof item.arguments === 'string' ? item.arguments : undefined;
    if (args !== undefined) return { role: 'assistant', timestamp,
      tool_calls: [{ type: 'function', id: item.call_id, function: { name: item.name, arguments: args } }] };
  }
  if (['function_call_output', 'custom_tool_call_output'].includes(item.type) && text(item.call_id) &&
    (typeof item.output === 'string' || Array.isArray(item.output) && item.output.some(block =>
      object(block) && ['text', 'input_text', 'output_text'].includes(block.type) && typeof block.text === 'string'))) {
    return { role: 'tool', toolCallId: item.call_id, content: portableText(item.output), isError: item.is_error === true, timestamp };
  }
}

type Candidate = { row: RecordData; echo: boolean; key?: string };
async function archive(path: string, expected: string) {
  const before = await lstat(path, { bigint: true });
  if (!before.isFile()) fail('invalid', 'TraeX requires a regular rollout file');
  const hash = createHash('sha256'), state = { malformedLines: 0 };
  let saved: RecordData | undefined, updated = 0;
  const rows: RecordData[] = [], scope: Candidate[] = [];
  const messages = new Map<string, number>();
  const pending = new Map<string, string>(), seenCalls = new Set<string>();
  let sawPrompt = false;
  const add = (row: RecordData, echo = false) => {
    const key = typeof row.content === 'string' && (row.role === 'user' || row.role === 'assistant') ?
      `${row.role}:${createHash('sha256').update(row.content.trim()).digest('hex')}` : undefined;
    if (key && !echo) messages.set(key, 1 + (messages.get(key) ?? 0));
    scope.push({ row, echo, key });
  };
  const accept = (item: RecordData, timestamp: unknown) => {
    const row = publicItem(item, timestamp);
    if (!row) return;
    if (row.tool_calls) {
      if (seenCalls.has(item.call_id)) fail('invalid', 'Duplicate TraeX tool call identity');
      seenCalls.add(item.call_id);
      pending.set(item.call_id, `${item.type}_output`);
    } else if (row.role === 'tool') {
      if (pending.get(item.call_id) !== item.type) return;
      pending.delete(item.call_id);
    }
    add(row);
  };
  const flush = () => {
    for (const { row, echo, key } of scope) {
      const count = echo && key ? messages.get(key) ?? 0 : 0;
      if (count && key) { messages.set(key, count - 1); continue; }
      if (row.role === 'user') sawPrompt = true;
      if (sawPrompt) rows.push(row);
    }
    messages.clear();
    scope.length = 0;
  };
  for await (const raw of rolloutJsonRows(path, hash, state, 'TraeX', true)) {
    const p = raw.payload;
    updated = Math.max(updated, normalizeTimestamp(raw.timestamp, 0));
    if (raw.type === 'session_meta') {
      if (!object(p) || p.id !== expected) fail('conflict', 'TraeX rollout contains a different session identity');
      saved ??= p;
      continue;
    }
    if (!saved || !object(p)) fail('invalid', 'Invalid TraeX rollout record');
    if (raw.type === 'turn_context' || raw.type === 'event_msg' &&
      ['task_started', 'task_complete', 'turn_started', 'turn_complete', 'turn_aborted'].includes(p.type)) flush();
    if (raw.type === 'event_msg' && p.type === 'thread_rolled_back') {
      fail('invalid', 'TraeX rollback is not verified; refusing to import a stale timeline');
    }
    if (raw.type === 'history_mutation') {
      if (p.version !== undefined && p.version !== 1 || p.operation !== 'append' ||
        p.items !== undefined && !Array.isArray(p.items)) fail('invalid', 'Unsupported TraeX history mutation');
      for (const item of p.items ?? []) {
        if (!object(item) || !text(item.type)) fail('invalid', 'Invalid TraeX history item');
        accept(item, raw.timestamp);
      }
    } else if (raw.type === 'response_item') {
      const item = object(p.item) ? p.item : p;
      accept(item, raw.timestamp);
    } else if (raw.type === 'event_msg' && ['user_message', 'agent_message'].includes(p.type)) {
      const content = portableText(p.message);
      if (content.trim()) add({ role: p.type === 'user_message' ? 'user' : 'assistant', content, timestamp: raw.timestamp }, true);
    } else if (raw.type === 'compacted') {
      flush();
      const summary = typeof p.message === 'string' ? portableText(p.message) : '';
      if (summary.trim()) rows.push({ type: 'compaction', summary, timestamp: raw.timestamp, sourceBoundary: true });
    }
  }
  if (stamp(await lstat(path, { bigint: true })) !== stamp(before)) fail('conflict', 'TraeX source changed while reading; preview again');
  if (state.malformedLines || !saved) fail('invalid', 'Incomplete or malformed TraeX rollout');
  flush();
  return { rows, meta: metadata(saved), hash: hash.digest('hex'), sawPrompt,
    updated: Math.max(updated, Math.floor(Number(before.mtimeMs))), created: Math.floor(Number(before.birthtimeMs)) };
}

export class TraeXAdapter implements ProviderAdapter {
  readonly id = 'traex';
  readonly displayName = 'TRAE CLI (TraeX)';
  readonly vendor = 'TRAE';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'TRAE CLI rollout history. The native model window is not verified.';

  async detect(overrides: string[] = []) {
    const roots = await rootsOf([...overrides, ...(process.env.TRAEX_SESSIONS_DIR ? [process.env.TRAEX_SESSIONS_DIR] : []),
      join(homedir(), '.trae', 'cli', 'sessions'), join(homedir(), '.trae', 'cli', 'archived_sessions')]);
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const paths = new Set<string>();
    for (const root of await rootsOf(roots)) for (const path of await walkFiles(root, name => filename.test(name), 5)) paths.add(path);
    const sessions: DiscoveredSession[] = [], buckets = new Map<string, DiscoveredSession[]>();
    let warning: string | undefined;
    for (const path of paths) try {
      const sessionId = filename.exec(basename(path))![1]!, sourceProfile = profileOf(path);
      const info = await lstat(path);
      if (!info.isFile()) continue;
      const head = (await readHeadLines(path)).flatMap(line => {
        try { const row: unknown = JSON.parse(line); return object(row) ? [row] : []; } catch { return []; }
      });
      const first = head[0];
      if (first?.type !== 'session_meta' || !object(first.payload) || first.payload.id !== sessionId) continue;
      const meta = metadata(first.payload);
      const firstPrompt = head.flatMap(row => {
        if (!object(row.payload)) return [];
        const p = row.payload;
        if (row.type === 'event_msg' && p.type === 'user_message') return [portableText(p.message)];
        const items = row.type === 'history_mutation' && p.operation === 'append' && Array.isArray(p.items) ? p.items :
          row.type === 'response_item' ? [object(p.item) ? p.item : p] : [];
        return items.flatMap(item => object(item) && (item.type === 'message' || item.type === undefined) &&
          item.role === 'user' ? [portableText(item.content)] : []);
      }).find(value => value.trim());
      const entry = { ...fromCwd({ agentId: this.id, sessionId, sourcePath: path, sourceProfile, workspacePath: meta.cwd,
        title: meta.title || titleOf(firstPrompt) || sessionId, createdAt: normalizeTimestamp(meta.created, Math.round(info.birthtimeMs)),
        updatedAt: Math.round(info.mtimeMs), sizeBytes: info.size, bodyAvailable: !!firstPrompt || head.length === 40 || info.size > 128 * 1024,
        parentSessionId: meta.parentSessionId, relation: meta.relation, agentLabel: meta.agentLabel },
      localProject(this.id, 'fallback', sourceProfile, null, basename(sourceProfile))), archived: isArchived(path, sourceProfile) };
      const key = JSON.stringify([sourceProfile, sessionId]);
      const group = buckets.get(key) ?? [];
      group.push(entry);
      buckets.set(key, group);
    } catch { warning = 'A TraeX rollout could not be inspected.'; }
    for (const group of buckets.values()) {
      if (group.length === 1) { sessions.push(group[0]!); continue; }
      group.sort((a, b) => Number(a.archived) - Number(b.archived) || a.sourcePath.localeCompare(b.sourcePath));
      const identities = new Set<string>();
      for (const item of group) {
        const hash = await computeFileHash(item.sourcePath).catch(() => undefined);
        if (hash && identities.has(hash)) continue;
        if (hash) identities.add(hash);
        sessions.push(item);
      }
    }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const entry of (await this.discoverLocal(roots)).sessions) {
      const p = entry.project!, prior = groups.get(p.id);
      groups.set(p.id, { agentId: this.id, id: p.id, path: p.path ?? p.id, displayName: p.displayName,
        sourceRoot: entry.sourceProfile!, sourceRoots: roots, existsOnDisk: !!p.path && (prior?.existsOnDisk ?? await isDirectory(p.path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, entry.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath;
    if (filename.exec(basename(path))?.[1] !== ref.sessionId ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== profileOf(path)) fail('invalid', 'Invalid TraeX session reference');
    const saved = await archive(path, ref.sessionId);
    if (ref.workspacePath !== undefined && ref.workspacePath !== saved.meta.cwd) fail('conflict', 'TraeX project identity changed');
    if (!saved.sawPrompt) fail('missing', 'TraeX has no readable user messages');
    return sessionFromRecords({ agent: this.id, id: ref.sessionId, path, cwd: saved.meta.cwd, title: saved.meta.title,
      created: normalizeTimestamp(saved.meta.created, saved.created), updated: saved.updated, rows: saved.rows,
      warnings: [this.formatNote], sourceHash: saved.hash });
  }
}
