import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { cleanTitleText, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { fromCwd, localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';
import { warpMessage, warpTask } from './warp-task.ts';

const agent = 'warp';
const dbName = 'warp.sqlite';
const maxText = 1024 * 1024;
const maxSession = 64 * 1024 * 1024;
const maxRows = 100_000;
const note = 'Warp local archive. The persisted task snapshot does not prove the server model window.';
const legacyNote = 'This Warp database only supplies saved user queries. Replies and tool results are not available in this source.';
const formatNote = `${note} Older query-only databases do not contain a reply transcript.`;
const object = (value: unknown): value is RecordData => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && !value.includes('\0');
const pathOf = (value: unknown) => text(value) && isAbsolute(value) ? value : undefined;
const titleOf = (value: unknown) => text(value) ? truncateTitle(cleanTitleText(value)) : '';
const date = (value: unknown, fallback: number) => normalizeTimestamp(
  typeof value === 'string' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?$/.test(value)
    ? value.replace(' ', 'T') + 'Z' : value, fallback);
export const isWarpDatabase = (path: string) => /\.sqlite(?:3)?$/i.test(path);
type Db = ReturnType<typeof openReadOnly>;

function schema(db: Db) {
  const conversations = columns(db, 'agent_conversations'), tasks = columns(db, 'agent_tasks'), queries = columns(db, 'ai_queries');
  const has = (actual: Set<string>, required: string[]) => required.every(col => actual.has(col));
  if (!has(conversations, ['conversation_id', 'conversation_data', 'last_modified_at']) ||
    (tasks.size && !has(tasks, ['id', 'conversation_id', 'task_id', 'task'])) ||
    (queries.size && !has(queries, ['id', 'conversation_id', 'exchange_id', 'start_ts', 'input', 'working_directory'])) ||
    (!tasks.size && !queries.size)) fail('invalid', 'Unsupported Warp SQLite schema');
  return { summary: conversations.has('summary'), tasks: tasks.size > 0, queries: queries.size > 0 };
}
type Schema = ReturnType<typeof schema>;

const small = (name: string) => `CASE WHEN length(CAST(${name} AS BLOB)) <= ${maxText} THEN ${name} END`;
function catalog(s: Schema) {
  return `SELECT conversation_id, ${small('conversation_data')} AS data, last_modified_at,
    ${s.summary ? small('summary') : 'NULL'} AS summary FROM agent_conversations`;
}

function json(value: unknown) {
  if (typeof value !== 'string') return;
  try { const parsed: unknown = JSON.parse(value); return object(parsed) ? parsed : undefined; } catch {}
}

function metadata(row: RecordData) {
  const data = json(row.data), summary = json(row.summary);
  return { title: titleOf(summary?.title), cwd: pathOf(summary?.initial_working_directory),
    unlisted: summary?.is_unlisted_auto_code_diff === true, restorable: summary?.is_restorable,
    parent: text(data?.parent_conversation_id) && data.parent_conversation_id !== row.conversation_id ?
      data.parent_conversation_id as string : undefined, remote: data?.is_remote_child === true,
    label: titleOf(data?.agent_name) || undefined, prompt: !!portableText(summary?.initial_query).trim() };
}

function snapshot(db: Db, id: string, fallback: number) {
  const rows: RecordData[] = [];
  const hash = createHash('sha256'), ids = new Set<string>();
  let bytes = 0, users = 0, omitted = 0, created: number | undefined, cwd: string | undefined;
  type Task = ReturnType<typeof warpTask>;
  const roots: Task[] = [];
  const stmt = db.prepare(`SELECT task_id,
    CASE WHEN typeof(task)='blob' AND length(task)<=${maxSession} THEN task END AS body
    FROM agent_tasks WHERE conversation_id=? ORDER BY id LIMIT ${maxRows + 1}`);
  for (const entry of stmt.iterate(id)) {
    if (!text(entry.task_id) || ids.has(entry.task_id) || ids.size >= maxRows) fail('invalid', 'Invalid Warp task identity');
    ids.add(entry.task_id);
    if (!(entry.body instanceof Uint8Array) || (bytes += entry.body.length) > maxSession) {
      fail('too-large', 'Warp task snapshot exceeds 64 MiB or contains an invalid task');
    }
    hash.update(JSON.stringify([entry.task_id, entry.body.length]) + '\n').update(entry.body);
    const task = warpTask(entry.body);
    if (task.id !== entry.task_id) fail('invalid', 'Warp task ID does not match its row');
    if (!task.parent) roots.push(task);
  }
  if (!ids.size) return;
  const nonempty = roots.filter(task => task.messages.length > 0);
  // Warp restores a duplicate empty optimistic root only when exactly one root has messages.
  const root = roots.length === 1 ? roots[0] : nonempty.length === 1 ? nonempty[0] : undefined;
  if (!root) fail('invalid', 'Warp task snapshot has no unambiguous root');
  const seen = new Set<string>();
  const pending = new Map<string, string>(), recordedCalls = new Set<string>();
  let accepting = false, firstPrompt = '';
  for (const bytes of root.messages) {
    const msg = warpMessage(bytes), timestamp = msg.time ?? fallback;
    if (!text(msg.id) || seen.has(msg.id) || (msg.taskId && msg.taskId !== root.id)) fail('invalid', 'Invalid Warp message identity');
    seen.add(msg.id);
    if (msg.kind === 'non-user-query' || msg.kind === 'prompt' && !msg.text.trim()) {
      pending.clear();
      accepting = false;
      omitted++;
    } else if (msg.kind === 'prompt') {
      pending.clear();
      accepting = true;
      if (!firstPrompt) firstPrompt = msg.text;
      cwd ??= pathOf(msg.cwd);
      created ??= timestamp;
      users++;
      rows.push({ role: 'user', content: msg.text, timestamp });
    } else if (msg.kind === 'summary' && msg.text.trim()) {
      rows.push({ type: 'compaction', summary: msg.text, timestamp, sourceBoundary: true });
    } else if (msg.kind === 'answer' && accepting && msg.text.trim()) {
      rows.push({ role: 'assistant', content: msg.text, timestamp });
    } else if (msg.kind === 'call' && accepting && !recordedCalls.has(msg.call.callId)) {
      const c = msg.call;
      recordedCalls.add(c.callId);
      pending.set(c.callId, c.name);
      rows.push({ role: 'assistant', timestamp, toolCalls: [{ type: 'toolCall', id: c.callId, name: c.name, arguments: c.args }] });
    } else if (msg.kind === 'result' && accepting && pending.has(msg.result.callId) &&
      (!msg.result.name || msg.result.name === pending.get(msg.result.callId))) {
      const r = msg.result;
      pending.delete(r.callId);
      rows.push({ role: 'tool', toolCallId: r.callId, content: r.text, isError: r.isError, timestamp });
    } else omitted++;
  }
  return { rows, cwd, users, created: created ?? fallback, bytes, omitted, hash: hash.digest('hex'),
    title: titleOf(root.title) || titleCandidateFromUserText(firstPrompt) || id };
}

function legacy(db: Db, id: string, fallback: number) {
  const query = db.prepare(`SELECT exchange_id, start_ts, working_directory,
    CASE WHEN length(CAST(input AS BLOB)) <= ${maxSession} AND typeof(input)='text' THEN input END AS body
    FROM ai_queries WHERE conversation_id=? ORDER BY start_ts, id LIMIT ${maxRows + 1}`);
  const rows: RecordData[] = [], hash = createHash('sha256'), ids = new Set<string>();
  let bytes = 0, cwd: string | undefined;
  for (const item of query.iterate(id)) {
    if (!text(item.exchange_id) || ids.has(item.exchange_id) || ids.size >= maxRows) fail('invalid', 'Invalid Warp exchange identity');
    ids.add(item.exchange_id);
    if (typeof item.body !== 'string' || (bytes += Buffer.byteLength(item.body)) > maxSession) {
      fail('too-large', 'Warp query archive exceeds 64 MiB or contains an invalid exchange');
    }
    hash.update(JSON.stringify([item.exchange_id, item.start_ts, item.working_directory, item.body]) + '\n');
    const input: unknown = JSON.parse(item.body);
    if (!Array.isArray(input)) fail('invalid', 'Invalid Warp query array');
    cwd ??= pathOf(item.working_directory);
    for (const part of input) {
      if (!object(part) || !object(part.Query)) continue;
      const body = portableText(part.Query.text);
      if (body.trim()) rows.push({ role: 'user', content: body, timestamp: date(item.start_ts, fallback) });
    }
  }
  return { rows, cwd, users: rows.length, created: rows[0]?.timestamp ?? fallback, bytes, omitted: 0, hash: hash.digest('hex'),
    title: titleCandidateFromUserText(rows[0]?.content) || id };
}

function body(db: Db, s: Schema, id: string, updated: number) {
  const tasks = s.tasks ? snapshot(db, id, updated) : undefined;
  return { data: tasks ?? (s.queries ? legacy(db, id, updated) : undefined), legacy: !tasks };
}

async function stores(roots: readonly string[]) {
  const paths = await resolveExistingRoots(roots.flatMap(path => [path, join(path, dbName)]), true);
  const found: string[] = [];
  for (const path of paths) if (isWarpDatabase(path) && (await lstat(path)).isFile()) found.push(path);
  return found;
}

export class WarpAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'Warp';
  readonly vendor = 'Warp';
  readonly storageKind = 'sqlite' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = formatNote;

  async detect(overrides: string[] = []) {
    const home = homedir();
    const roots = await stores([
      join(home, 'Library', 'Group Containers', '2BBY89MBSN.dev.warp', 'Library', 'Application Support', 'dev.warp.Warp-Stable'),
      join(home, '.local', 'state', 'warp-terminal'),
      join(process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'warp', 'Warp', 'data'),
      ...overrides,
    ]);
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    let queryOnly = false;
    for (const path of await stores(roots)) try {
      const modified = (await lstat(path)).mtimeMs, db = openReadOnly(path);
      try {
        const s = schema(db), seen = new Set<string>(), duplicates = new Set<string>(), pending: DiscoveredSession[] = [];
        const taskStats = s.tasks ? db.prepare('SELECT count(*) AS n, sum(length(task)) AS bytes FROM agent_tasks WHERE conversation_id=?') : undefined;
        for (const row of db.prepare(catalog(s)).iterate()) {
          const id = row.conversation_id;
          if (!text(id)) continue;
          if (seen.has(id)) { duplicates.add(id); warning = 'A Warp source contains repeated conversation IDs.'; continue; }
          seen.add(id);
          try {
            const meta = metadata(row), updated = date(row.last_modified_at, modified);
            if (meta.unlisted) continue;
            const stats = taskStats?.get(id);
            const taskCount = Number(stats?.n ?? 0), taskBytes = Number(stats?.bytes ?? 0);
            const cached = !meta.remote && taskCount > 0 && taskCount <= maxRows && taskBytes <= maxSession &&
              meta.restorable === true && meta.prompt && !!meta.title;
            const loaded = meta.remote || cached ? undefined : body(db, s, id, updated);
            const data = loaded?.data;
            if (loaded?.legacy && data?.users) queryOnly = true;
            const cwd = meta.cwd ?? data?.cwd;
            pending.push(fromCwd({ agentId: agent, sessionId: id, sourcePath: path, sourceProfile: path,
              title: meta.title || data?.title || id, workspacePath: cwd, createdAt: data?.created ?? updated, updatedAt: updated,
              sizeBytes: data?.bytes ?? taskBytes, estimatedTurns: data?.users, bodyAvailable: !meta.remote && (cached || !!data?.users),
              parentSessionId: meta.parent, relation: meta.parent ? 'subagent' : undefined, agentLabel: meta.label },
            localProject(agent, 'fallback', path, null, basename(dirname(path)))));
          } catch { warning = 'A Warp conversation could not be read safely.'; }
        }
        sessions.push(...pending.filter(item => !duplicates.has(item.sessionId)));
      } finally { db.close(); }
    } catch { warning = 'A Warp database was unreadable or used an unsupported schema.'; }
    return { sessions, warning: [warning, queryOnly ? '部分旧版 Warp 会话只保存了用户提问，不含回复或工具结果。' : undefined].filter(Boolean).join(' ') || undefined };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const entry of (await this.discoverLocal(roots)).sessions) {
      const p = entry.project!, prior = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, displayName: p.displayName, path: p.path ?? '',
        sourceRoot: entry.sourcePath, sourceRoots: roots,
        existsOnDisk: !!p.path && (prior?.existsOnDisk ?? await isDirectory(p.path)),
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
    if (ref.agentId !== agent || !isAbsolute(path) || !isWarpDatabase(path) || !text(ref.sessionId) ||
      (ref.sourceProfile !== undefined && ref.sourceProfile !== path)) fail('invalid', 'Invalid Warp conversation reference');
    const saved = await lstat(path);
    if (!saved.isFile()) fail('invalid', 'Warp database must be a regular file');
    const db = openReadOnly(path);
    try {
      const s = schema(db), rows = db.prepare(`${catalog(s)} WHERE conversation_id=? LIMIT 2`).all(ref.sessionId);
      if (rows.length !== 1) fail(rows.length ? 'invalid' : 'missing', 'Warp conversation is missing or ambiguous');
      const row = rows[0]!, meta = metadata(row), updated = date(row.last_modified_at, saved.mtimeMs);
      if (meta.remote || meta.unlisted) fail('missing', 'Warp conversation has no importable local transcript');
      const loaded = body(db, s, ref.sessionId, updated), data = loaded.data;
      if (!data?.users) fail('missing', 'Warp conversation has no readable public queries');
      const cwd = meta.cwd ?? data.cwd;
      if (ref.workspacePath !== undefined && ref.workspacePath !== cwd) fail('conflict', 'Warp project evidence changed; refresh the source list');
      const session = await sessionFromRecords({ agent, id: ref.sessionId, path, cwd, title: meta.title || data.title, created: data.created, updated,
        sourceHash: createHash('sha256').update(JSON.stringify([ref.sessionId, row.data, row.summary, updated, data.hash])).digest('hex'),
        rows: data.rows, warnings: [note, ...(loaded.legacy ? [legacyNote] : []),
          ...(data.omitted ? [`${data.omitted} non-public or unsupported Warp records were omitted.`] : [])] });
      return { ...session, parentSessionId: meta.parent, relation: meta.parent ? 'subagent' as const : undefined, agentLabel: meta.label };
    } catch (error) {
      if (object(error) && typeof error.code === 'string') throw error;
      fail('invalid', 'Warp conversation could not be decoded safely');
    } finally { db.close(); }
  }
}
