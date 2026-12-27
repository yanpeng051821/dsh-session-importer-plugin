import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { cleanTitleText, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, ImporterError, type CanonicalToolCall, type DiscoveredSession, type ExternalSessionRef,
  type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { fromCwd, localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const agent = 'devin';
const dbName = 'sessions.db';
const limit = 64 * 1024 * 1024;
const maxRows = 100_000;
const note = 'Devin CLI local archive. The recorded dialogue chain does not attest the model input window.';
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && !v.includes('\0');
const safeId = (v: unknown): v is string => typeof v === 'string' && /^[a-z0-9][a-z0-9_.-]{0,199}$/i.test(v);
const cwdPath = (v: unknown) => text(v) && isAbsolute(v) ? v : undefined;
const title = (v: unknown) => text(v) ? truncateTitle(cleanTitleText(v)) : '';
const epoch = (v: unknown, fallback: number) =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v < 9_223_372_036_855
    ? v <= 9_223_372_036 ? v * 1000 : v : fallback;
const file = (path: string) => lstat(path, { bigint: true }).catch(error => {
  if (error?.code !== 'ENOENT') throw error;
});
const stamp = (v: Awaited<ReturnType<typeof file>>) => v && `${v.dev}:${v.ino}:${v.size}:${v.mtimeNs}:${v.ctimeNs}`;
const sidecar = (path: string, id: string) => join(dirname(path), 'transcripts', `${id}.json`);
export const isDevinDatabase = (path: string) => basename(path) === dbName;

async function stores(roots: readonly string[]) {
  const paths = await resolveExistingRoots(roots.flatMap(root => isDevinDatabase(root) ? [root] :
    [join(root, dbName), join(root, 'cli', dbName)]), true);
  return (await Promise.all(paths.map(async path => (await file(path))?.isFile() ? path : undefined)))
    .filter((path): path is string => path !== undefined);
}

type Db = ReturnType<typeof openReadOnly>;
function schema(db: Db) {
  const session = columns(db, 'sessions'), nodes = columns(db, 'message_nodes');
  if (!['id', 'title', 'working_directory', 'created_at', 'last_activity_at', 'hidden'].every(c => session.has(c))) {
    fail('invalid', 'Unsupported Devin CLI sessions database');
  }
  return { main: session.has('main_chain_id'), graph: ['session_id', 'node_id', 'parent_node_id',
    'chat_message', 'created_at'].every(c => nodes.has(c)) };
}
type Schema = ReturnType<typeof schema>;
function select(s: Schema) {
  return `SELECT id, CASE WHEN length(CAST(title AS BLOB)) <= 65536 THEN title END AS title,
    CASE WHEN length(CAST(working_directory AS BLOB)) <= 65536 THEN working_directory END AS cwd,
    created_at, last_activity_at, ${s.main ? 'main_chain_id' : 'NULL'} AS head
    FROM sessions WHERE COALESCE(hidden,0) <> 1`;
}
function metadata(row: RecordData, fallback: number) {
  const created = epoch(row.created_at, fallback);
  return { title: title(row.title), cwd: cwdPath(row.cwd), created, updated: epoch(row.last_activity_at, created) };
}
const isNode = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

function json(raw: string, message: string): RecordData {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { fail('invalid', message); }
  if (!object(value)) fail('invalid', message);
  return value;
}

const dialogue = (v: unknown): string => Array.isArray(v) ?
  v.flatMap(b => object(b) && b.type === 'text' && b.hidden !== true && b.visible !== false ? [dialogue(b.text)] : []).join('\n') :
  typeof v === 'string' && !/^\s*<(?:system-reminder|environment_context)\b/.test(v) ? portableText(v) : '';

function callId(v: RecordData) { return v.tool_use_id ?? v.tool_call_id ?? v.id; }
function tool(v: unknown): CanonicalToolCall | undefined {
  if (!object(v)) return;
  const fn = object(v.function) ? v.function : v, id = v.id, name = fn.name;
  if (!text(id) || !text(name)) return;
  let args: unknown = fn.arguments ?? fn.input ?? {};
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { return; }
  }
  return object(args) ? { callId: id, name, argumentsJson: JSON.stringify(args) } : undefined;
}

type Message = { role: string; content: unknown; timestamp: number; calls?: unknown; results?: unknown; request?: string; isError?: boolean };
function archive(messages: Iterable<Message>) {
  const rows: RecordData[] = [], pending = new Set<string>(), seen = new Set<string>();
  let users = 0, first = '';
  for (const m of messages) {
    const { role, timestamp } = m, blocks: unknown[] = Array.isArray(m.content) ? m.content : [];
    if (!['user', 'assistant', 'system', 'tool'].includes(role)) continue;
    const body = dialogue(m.content);
    const inline = blocks.filter((b): b is RecordData => object(b));
    const extras = Array.isArray(m.results) ? m.results : [];
    const results = role === 'tool' ? [{ tool_call_id: m.request, content: m.content, is_error: m.isError }] :
      ['system', 'user', 'assistant'].includes(role) ? [...inline.filter(b => b.type === 'tool_result'), ...extras] : [];
    for (const result of results) if (object(result)) {
      const id = callId(result);
      if (text(id) && pending.delete(id)) {
        rows.push({ role: 'tool', toolCallId: id, content: dialogue(result.content), timestamp, isError: result.is_error === true });
      }
    }
    if (role === 'user' && body.trim()) {
      pending.clear();
      users++;
      first ||= body;
      rows.push({ role, content: body, timestamp });
    } else if (role === 'assistant' && users) {
      const explicit = Array.isArray(m.calls) ? m.calls : [];
      const calls = [...inline.filter(b => b.type === 'tool_use'), ...explicit].flatMap(value => {
        const c = tool(value);
        if (!c || seen.has(c.callId)) return [];
        seen.add(c.callId);
        pending.add(c.callId);
        return [{ type: 'toolCall', id: c.callId, name: c.name, arguments: c.argumentsJson }];
      });
      if (body.trim() || calls.length) rows.push({ role, content: body, timestamp, toolCalls: calls });
    }
  }
  return { rows, users, first };
}

function graph(db: Db, id: string, head: number, fallback: number) {
  const node = db.prepare(`SELECT parent_node_id AS parent, created_at,
    CASE WHEN typeof(chat_message)='text' AND length(CAST(chat_message AS BLOB)) <= ${limit} THEN chat_message END AS body
    FROM message_nodes WHERE session_id=? AND node_id=? LIMIT 2`);
  const seen = new Set<number>(), reverse: Message[] = [], hash = createHash('sha256');
  let size = 0;
  for (let cursor: number | null = head; cursor !== null;) {
    if (seen.has(cursor) || seen.size >= maxRows) fail('invalid', 'Invalid Devin main message chain');
    seen.add(cursor);
    const rows: Array<{ parent?: unknown; created_at?: unknown; body?: unknown }> = node.all(id, cursor);
    const row = rows[0];
    if (rows.length !== 1 || !row || (row.parent !== null && !isNode(row.parent))) fail('invalid', 'Missing or ambiguous Devin chain node');
    if (typeof row.body !== 'string' || (size += Buffer.byteLength(row.body)) > limit) fail('too-large', 'Invalid or oversized Devin main chain');
    const item = json(row.body, 'Invalid Devin chain message');
    if (!text(item.role)) fail('invalid', 'Missing Devin message role');
    hash.update(JSON.stringify([cursor, row.parent, row.created_at, row.body]) + '\n');
    reverse.push({ role: item.role, content: item.content, timestamp: epoch(row.created_at, fallback),
      calls: item.tool_calls, request: item.tool_call_id, isError: item.is_error === true });
    cursor = row.parent;
  }
  return { ...archive(reverse.reverse()), hash: hash.digest('hex'), size };
}

async function transcript(path: string, id: string, fallback: number) {
  if (!(await file(dirname(path)))?.isDirectory()) return;
  const existing = await file(path);
  if (!existing) return;
  if (!existing.isFile()) fail('invalid', 'Devin transcript must be a regular file');
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile() || before.size > limit) fail('too-large', 'Invalid or oversized Devin transcript');
    if (stamp(existing) !== stamp(before)) fail('conflict', 'Devin transcript changed while opening');
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) fail('conflict', 'Devin transcript changed while reading');
      offset += bytesRead;
    }
    if (stamp(before) !== stamp(await fd.stat({ bigint: true })) || stamp(before) !== stamp(await file(path))) {
      fail('conflict', 'Devin transcript changed while reading');
    }
    const value = json(new TextDecoder('utf-8', { fatal: true }).decode(bytes), 'Invalid Devin transcript JSON');
    if (value.session_id !== undefined && value.session_id !== id) fail('conflict', 'Devin transcript session identity differs');
    if (!Array.isArray(value.steps) || value.steps.length > maxRows) fail('invalid', 'Invalid Devin transcript steps');
    const messages = value.steps.map((step: unknown) => {
      if (!object(step) || !text(step.source)) fail('invalid', 'Invalid Devin transcript step');
      return { role: step.source === 'agent' ? 'assistant' : ['user', 'system'].includes(step.source) ? step.source : 'unknown',
        content: step.message, calls: step.tool_use,
        results: step.tool_result, timestamp: normalizeTimestamp(step.timestamp ?? step.created_at ?? step.createdAt ?? step.updated_at, fallback) };
    });
    return { ...archive(messages), hash: createHash('sha256').update(bytes).digest('hex'), size: bytes.length,
      cwd: [value.working_directory, value.cwd, value.agent?.working_directory, value.agent?.cwd].map(cwdPath).find(Boolean),
      title: title(value.title) };
  } finally { await fd.close(); }
}

export class DevinAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'Devin CLI';
  readonly vendor = 'Cognition';
  readonly storageKind = 'sqlite' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const home = homedir(), xdg = process.env.XDG_DATA_HOME?.trim(), appData = process.env.LOCALAPPDATA?.trim();
    const roots = await stores([join(home, 'Library', 'Application Support', 'devin'), join(home, '.local', 'share', 'devin'),
      xdg && isAbsolute(xdg) ? join(xdg, 'devin') : '', appData && isAbsolute(appData) ? join(appData, 'devin') : '',
      ...overrides].filter(Boolean));
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of await stores(roots)) try {
      const fallback = Number((await file(path))?.mtimeMs ?? 0), db = openReadOnly(path);
      try {
        const s = schema(db), found = new Map<string, DiscoveredSession>(), seen = new Set<string>();
        const probe = s.graph ? db.prepare('SELECT 1 FROM message_nodes WHERE session_id=? AND node_id=? LIMIT 1') : undefined;
        for (const row of db.prepare(`${select(s)} LIMIT ${maxRows + 1}`).iterate()) {
          const id = row.id;
          if (!safeId(id)) continue;
          if (seen.has(id)) { found.delete(id); continue; }
          if (seen.size >= maxRows) fail('too-large', 'Devin catalog exceeds the row limit');
          seen.add(id);
          const side = row.head === null && (await file(dirname(sidecar(path, id))))?.isDirectory() ?
            await file(sidecar(path, id)) : undefined;
          const m = metadata(row, fallback);
          const size = side?.isFile() ? Number(side.size) : 0;
          const exported = side?.isFile() && size <= limit && (!m.title || !m.cwd)
            ? await transcript(sidecar(path, id), id, m.created).catch(() => undefined) : undefined;
          found.set(id, fromCwd({ agentId: agent, sessionId: id, sourcePath: path, sourceProfile: path,
            title: m.title || exported?.title || titleCandidateFromUserText(exported?.first) || id, workspacePath: m.cwd ?? exported?.cwd,
            createdAt: m.created, updatedAt: m.updated, sizeBytes: size,
            bodyAvailable: isNode(row.head) ? !!probe?.get(id, row.head) : row.head === null && side?.isFile() === true && size <= limit },
          localProject(agent, 'fallback', path, null, basename(dirname(path)))));
        }
        for (const item of found.values()) sessions.push(item);
      } finally { db.close(); }
    } catch { warning = 'A Devin CLI database could not be read safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const row of (await this.discoverLocal(roots)).sessions) {
      const p = row.project!, prior = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.path ?? '', displayName: p.displayName, sourceRoot: row.sourcePath,
        sourceRoots: roots, existsOnDisk: !!p.path && (prior?.existsOnDisk ?? await isDirectory(p.path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(row.updatedAt, prior?.lastActiveAt ?? 0) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const { sourcePath: path, sessionId: id } = ref;
    if (ref.agentId !== agent || !isAbsolute(path) || !isDevinDatabase(path) || !safeId(id) ||
        (ref.sourceProfile !== undefined && ref.sourceProfile !== path)) fail('invalid', 'Invalid Devin session reference');
    const before = await file(path);
    if (!before?.isFile()) fail('missing', 'Devin database is unavailable');
    const fallback = Number(before.mtimeMs), db = openReadOnly(path);
    try {
      const s = schema(db), rows = db.prepare(`${select(s)} AND id=? LIMIT 2`).all(id), row = rows[0];
      if (rows.length !== 1 || !row) fail('missing', 'Devin session is unavailable');
      const m = metadata(row, fallback);
      if (row.head !== null && (!isNode(row.head) || !s.graph)) fail('invalid', 'Unverifiable Devin main chain');
      const chain = isNode(row.head) ? graph(db, id, row.head, m.created) : undefined;
      const exported = row.head === null ? await transcript(sidecar(path, id), id, m.created) : undefined;
      const data = chain ?? exported;
      if (!data?.users) fail('missing', 'No readable user turns in the Devin session');
      const cwd = m.cwd ?? exported?.cwd;
      if (ref.workspacePath !== undefined && ref.workspacePath !== cwd) fail('conflict', 'Devin workspace changed; refresh sources');
      if (exported) {
        const current = openReadOnly(path);
        try {
          const next = current.prepare(`${select(schema(current))} AND id=? LIMIT 2`).all(id);
          if (JSON.stringify(next) !== JSON.stringify(rows)) fail('conflict', 'Devin session metadata changed; preview again');
        } finally { current.close(); }
      }
      const hash = createHash('sha256').update(JSON.stringify([id, row.head, m, data.hash])).digest('hex');
      return await sessionFromRecords({ agent, id, path, created: m.created, updated: m.updated, title: m.title || exported?.title,
        cwd, rows: data.rows, sourceHash: hash, warnings: [note] });
    } catch (error) {
      if (error instanceof ImporterError) throw error;
      fail('invalid', 'Devin conversation could not be read safely');
    } finally { db.close(); }
  }
}
