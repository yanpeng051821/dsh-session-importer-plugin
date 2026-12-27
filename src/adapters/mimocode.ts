import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { cleanTitleText, computeContentHash, normalizeTimestamp, safeJsonStringify, truncateTitle } from '../ir/normalize.ts';
import { fail, type CanonicalCompaction, type CanonicalContextMessage, type CanonicalToolCall, type DiscoveredSession,
  type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { home } from './file-adapter.ts';
import { localProject } from './local-project.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { canonicalFromMessages, columns, openReadOnly, parseValue } from './sqlite-utils.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';
import type { RecordData } from './message-records.ts';

const agent = 'mimocode';
const dbName = /^mimocode(?:-[a-z0-9_-]+)?\.db$/i;
const token = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(v);
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const cwdOf = (v: unknown) => typeof v === 'string' && !v.includes('\0') && isAbsolute(v) ? v : undefined;
const stamp = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const fileInfo = (path: string) => lstat(path, { bigint: true }).catch(() => undefined);
const directory = (path: string) => readdir(path, { withFileTypes: true }).catch(() => []);
const fileLimit = 32 * 1024 * 1024;
const hiddenSources = ['hook', 'actor', 'agent', 'machine', 'system'];
const hidden = (v: RecordData) => v.synthetic === true || v.ignored === true || v.hidden === true ||
  v.provenance != null && (typeof v.provenance.source !== 'string' || hiddenSources.includes(v.provenance.source));
const titleOf = (v: unknown) => typeof v === 'string' ? truncateTitle(cleanTitleText(v)) : '';
type Db = ReturnType<typeof openReadOnly>;
type Mode = 'legacy-sql' | 'sequenced' | 'json';
type Location = { id: string; path: string; profile: string; mode: Mode };
type Stored = { id: string; data: RecordData; parts: RecordData[]; time: number; role: string };
const textPart = (value: unknown) => object(value) && value.type === 'text' && !hidden(value) && !value.thought &&
  !value.thoughtSignature && typeof value.text === 'string' ? portableText(value.text) : '';

function parsed(value: unknown) {
  let data: unknown;
  try { data = parseValue(value); } catch { fail('invalid', 'Malformed MiMo Code message or part'); }
  if (!object(data)) fail('invalid', 'Unsupported MiMo Code message or part');
  return data;
}

function sqlLayouts(db: Db) {
  const has = (table: string, fields: string[]) => {
    const known = columns(db, table);
    return fields.every(field => known.has(field));
  };
  const required = ['id', 'directory', 'title', 'time_created', 'time_updated'];
  return [
    ...(has('session_v2', required) && has('session_message', ['id', 'session_id', 'seq', 'type', 'time_created', 'data'])
      ? [{ table: 'session_v2', mode: 'sequenced' as const }] : []),
    ...(has('session', required) && has('message', ['id', 'session_id', 'time_created', 'data']) &&
      has('part', ['id', 'message_id', 'session_id', 'data']) ? [{ table: 'session', mode: 'legacy-sql' as const }] : []),
  ];
}

function sqlRows(db: Db, source: Location, catalogOnly = false) {
  const modern = source.mode === 'sequenced';
  const table = modern ? 'session_message' : 'message';
  const hasAgent = columns(db, table).has('agent_id');
  const hasPart = modern && ['message_id', 'session_id', 'ordinal', 'data', 'type', 'call_id']
    .every(key => columns(db, 'session_part').has(key));
  const payload = `length(CAST(data AS BLOB)) AS bytes, CASE WHEN length(CAST(data AS BLOB))<=${fileLimit} THEN data END AS data`;
  const parts = modern && !hasPart ? undefined : db.prepare(modern ?
    `SELECT message_id,session_id,${payload},type,call_id,ordinal FROM session_part WHERE message_id=? ORDER BY ordinal` :
    `SELECT id,message_id,session_id,${payload} FROM part WHERE message_id=? ORDER BY id`);
  const inbox = columns(db, 'inbox');
  const receipts = !modern && ['receiver_session_id', 'input_message_id', 'state'].every(key => inbox.has(key))
    ? db.prepare(`SELECT input_message_id,state FROM inbox WHERE receiver_session_id=?${inbox.has('receiver_actor_id') ?
      " AND receiver_actor_id='main'" : ''}`).all(source.id) : [];
  const waiting = new Set(receipts.filter(row => ['accepted', 'claimed', 'cancelled', 'rejected'].includes(String(row.state)))
    .map(row => row.input_message_id));
  const rows: Stored[] = [], ids = new Set<string>();
  let prev = -1, bodyAvailable = false;
  const messageSql = `SELECT id,time_created,${payload}${modern ? ',type,seq' : ''}
    FROM ${table} WHERE session_id=?${hasAgent ? " AND agent_id='main'" : ''} ORDER BY ${modern ? 'seq' : 'time_created,id'}`;
  for (const row of db.prepare(messageSql).iterate(source.id)) {
    if (!token(row.id) || ids.has(row.id) || modern && (!Number.isSafeInteger(row.seq) || Number(row.seq) <= prev)) {
      fail('invalid', 'Ambiguous MiMo Code message order');
    }
    if (Number(row.bytes) > fileLimit) fail('too-large', 'MiMo Code message exceeds 32 MiB');
    ids.add(row.id);
    if (modern) prev = Number(row.seq);
    if (waiting.has(row.id)) continue;
    const data = parsed(row.data);
    if (data.sessionID !== undefined && data.sessionID !== source.id || data.id !== undefined && data.id !== row.id) {
      fail('conflict', 'MiMo Code message identity differs from its SQLite keys');
    }
    const list: RecordData[] = [];
    let ordinal = -1;
    for (const part of parts?.iterate(row.id) ?? []) {
      if (part.session_id !== source.id || part.message_id !== row.id ||
        modern && (!Number.isSafeInteger(part.ordinal) || Number(part.ordinal) <= ordinal)) {
        fail('conflict', 'MiMo Code part identity or order is inconsistent');
      }
      if (modern) ordinal = Number(part.ordinal);
      if (Number(part.bytes) > fileLimit) fail('too-large', 'MiMo Code part exceeds 32 MiB');
      const value = parsed(part.data);
      if (value.sessionID !== undefined && value.sessionID !== source.id ||
        value.messageID !== undefined && value.messageID !== row.id ||
        !modern && value.id !== undefined && value.id !== part.id ||
        modern && value.type !== undefined && value.type !== part.type) fail('conflict', 'Foreign MiMo Code part');
      list.push(modern ? { ...value, type: part.type, id: part.call_id ?? value.id } : { ...value, id: part.id });
    }
    if (modern && Array.isArray(data.content)) {
      if (list.length && data.content.length) fail('invalid', 'MiMo Code contains both inline and external message parts');
      for (const part of data.content) {
        if (!object(part)) fail('invalid', 'Unsupported MiMo Code inline part');
        list.push(part);
      }
    }
    const role = String(modern ? row.type : data.role);
    if (modern && role === 'user' && typeof data.text === 'string') list.unshift({ type: 'text', text: data.text });
    const message = { id: row.id, data, parts: list, role, time: normalizeTimestamp(row.time_created, 0) };
    bodyAvailable ||= isPrompt(message);
    if (!catalogOnly) rows.push(message);
  }
  return { rows, bodyAvailable, hasInbox: receipts.length > 0 };
}

type Revision = { path: string; stamp: string };
async function diskRecord(path: string, revisions: Revision[]) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size > fileLimit) fail('invalid', 'Invalid MiMo Code JSON record');
    const bytes = Buffer.alloc(Number(before.size));
    for (let pos = 0; pos < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, pos, bytes.length - pos, pos);
      if (!bytesRead) fail('conflict', 'MiMo Code JSON changed while reading');
      pos += bytesRead;
    }
    const current = await fileInfo(path);
    if (!current || stamp(current) !== stamp(before) || stamp(await handle.stat({ bigint: true })) !== stamp(before)) {
      fail('conflict', 'MiMo Code JSON changed while reading');
    }
    revisions.push({ path, stamp: stamp(before) });
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { fail('invalid', 'Invalid MiMo Code JSON encoding'); }
    return parsed(text);
  } finally { await handle.close(); }
}

function jsonLocation(path: string): Location | undefined {
  const name = basename(path);
  if (!name.endsWith('.json')) return;
  const id = name.slice(0, -5), layout = dirname(dirname(path)), profile = dirname(layout);
  if (token(id) && token(basename(dirname(path))) && ['session', 'session_diff'].includes(basename(layout)) && basename(profile) === 'storage') {
    return { id, path, profile, mode: 'json' };
  }
}

export const isMimoStore = (path: string) => dbName.test(basename(path)) || !!jsonLocation(path);

async function jsonNames(dir: string) {
  const info = await fileInfo(dir);
  if (!info) return [];
  if (!info.isDirectory()) fail('invalid', 'MiMo Code JSON directory is not a regular directory');
  const entries = await readdir(dir, { withFileTypes: true });
  return entries.filter(entry => entry.name.endsWith('.json') && token(entry.name.slice(0, -5))).map(entry => {
    if (!entry.isFile()) fail('invalid', 'MiMo Code JSON record is not a regular file');
    return entry.name;
  }).sort();
}

async function diskSession(source: Location) {
  const revisions: Revision[] = [], lists = new Map<string, string[]>();
  const meta = await diskRecord(source.path, revisions), projectId = basename(dirname(source.path));
  if (meta.id !== source.id || meta.projectID !== undefined && meta.projectID !== projectId) {
    fail('conflict', 'MiMo Code JSON session identity differs from its path');
  }
  const readDir = async (dir: string) => {
    const names = await jsonNames(dir);
    lists.set(dir, names);
    return names;
  };
  const msgDir = join(source.profile, 'message', source.id), rows: Stored[] = [];
  for (const msg of await readDir(msgDir)) {
    const id = basename(msg, '.json'), data = await diskRecord(join(msgDir, msg), revisions);
    if (data.id !== id || data.sessionID !== source.id) fail('conflict', 'MiMo Code JSON message belongs to another session');
    if (data.agentID !== undefined && data.agentID !== 'main') continue;
    const partDir = join(source.profile, 'part', id), parts: RecordData[] = [];
    for (const name of await readDir(partDir)) {
      const p = await diskRecord(join(partDir, name), revisions);
      if (p.id !== basename(name, '.json') || p.sessionID !== source.id || p.messageID !== id) {
        fail('conflict', 'MiMo Code JSON part belongs to another message');
      }
      parts.push(p);
    }
    rows.push({ id, data, parts, role: String(data.role), time: normalizeTimestamp(data.time?.created, 0) });
  }
  let project: RecordData | undefined;
  const projectPath = join(source.profile, 'project', `${projectId}.json`);
  if ((await fileInfo(projectPath))?.isFile()) {
    project = await diskRecord(projectPath, revisions);
    if (project.id !== undefined && project.id !== projectId) fail('conflict', 'MiMo Code JSON project identity differs from its path');
  }
  for (const [dir, names] of lists) if (JSON.stringify(await jsonNames(dir)) !== JSON.stringify(names)) {
    fail('conflict', 'MiMo Code JSON file set changed; preview again');
  }
  for (const rev of revisions) {
    const current = await fileInfo(rev.path);
    if (!current || stamp(current) !== rev.stamp) fail('conflict', 'MiMo Code JSON changed; preview again');
  }
  rows.sort((a, b) => a.time - b.time || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { meta: { id: meta.id, title: meta.title, directory: meta.directory, project_id: projectId, parent_id: meta.parentID,
    context_from: meta.contextFrom, context_watermark: meta.contextWatermark, time_archived: meta.time?.archived,
    time_created: meta.time?.created, time_updated: meta.time?.updated, revert: meta.revert }, project, rows };
}

function relation(meta: RecordData) {
  const parentSessionId = token(meta.fork_session_id) ? meta.fork_session_id :
    token(meta.parent_id) ? meta.parent_id : undefined;
  return parentSessionId ? { parentSessionId, relation: token(meta.fork_session_id) ? 'fork' as const : 'child' as const } : {};
}

function describe(source: Location, meta: RecordData, project: RecordData | undefined, bodyAvailable: boolean): DiscoveredSession {
  const cwd = cwdOf(meta.directory), projectId = token(meta.project_id) && meta.project_id !== 'global' ? meta.project_id : undefined;
  const group = projectId ? localProject(agent, 'native', JSON.stringify([source.profile, projectId]), cwdOf(project?.worktree) ?? null,
    titleOf(project?.name) || (cwdOf(project?.worktree) ? basename(project!.worktree) : projectId)) :
    cwd ? localProject(agent, 'cwd', JSON.stringify([source.profile, cwd]), cwd) :
      localProject(agent, 'fallback', source.profile, null, basename(source.profile));
  return { agentId: agent, sessionId: source.id, sourcePath: source.path, sourceProfile: source.profile,
    workspacePath: cwd, project: group, projectSource: group.projectSource, title: titleOf(meta.title) || source.id,
    createdAt: normalizeTimestamp(meta.time_created, 0), updatedAt: normalizeTimestamp(meta.time_updated, 0),
    sizeBytes: 0, bodyAvailable, archived: meta.time_archived != null, ...relation(meta) };
}

function projectFromSql(db: Db, id: unknown) {
  const cols = columns(db, 'project');
  if (!cols.has('id') || !cols.has('worktree') || !token(id)) return;
  return db.prepare(`SELECT worktree${cols.has('name') ? ',name' : ''} FROM project WHERE id=?`).get(id);
}

function publicRow(row: Stored) {
  const tools: CanonicalToolCall[] = [];
  let omitted = 0, opaque = false, dropped = 0;
  for (const part of row.parts) {
    if (part.type === 'reasoning') { dropped++; continue; }
    if (hidden(part) || ['file', 'subtask', 'agent'].includes(part.type)) { omitted++; continue; }
    if (part.type !== 'tool') {
      if (!['text', 'step-start', 'step-finish'].includes(part.type)) opaque = true;
      continue;
    }
    const state = part.state, id = part.callID ?? part.id, name = part.tool ?? part.name;
    if (!object(state) || typeof id !== 'string' || !id || typeof name !== 'string' || !name || !object(state.input)) {
      opaque = true; continue;
    }
    const completed = state.status === 'completed' || state.status === 'error';
    const output = state.output ?? state.content ?? (object(state.error) ? state.error.message : state.error);
    const text = Array.isArray(output) ? output.map(textPart).join('') : typeof output === 'string' ? portableText(output) : undefined;
    if (!completed || text === undefined || part.executed === true || part.provider?.executed === true ||
      state.providerOutput != null || state.time?.compacted || Array.isArray(output) && output.some(value => value?.type !== 'text')) opaque = true;
    tools.push({ callId: id, name, argumentsJson: safeJsonStringify(state.input), resultText: completed ? text : undefined,
      isError: state.status === 'error' || name === 'shell' && Number.isInteger(state.metadata?.exit) && state.metadata.exit !== 0 });
  }
  return { role: row.role, text: row.parts.map(textPart).filter(Boolean).join('\n'), time: row.time, tools, omitted, opaque, dropped };
}

function isPrompt(row: Stored) {
  return row.role === 'user' && !hidden(row.data) && row.parts.some(part => textPart(part).trim()) &&
    !row.parts.some(part => ['checkpoint', 'compaction'].includes(part.type));
}

function publicArchive(rows: Stored[]) {
  const messages: ReturnType<typeof publicRow>[] = [], compactions: CanonicalCompaction[] = [], seen = new Set<string>();
  let users = 0, dropped = 0;
  for (const row of rows) {
    if (hidden(row.data)) continue;
    if (isPrompt(row)) { messages.push(publicRow(row)); users++; continue; }
    if (row.role !== 'assistant') continue;
    const item = publicRow(row);
    dropped += item.dropped;
    if (row.data.summary === true) {
      if (item.text.trim() && !row.data.error && !item.tools.length) {
        compactions.push({ kind: 'source-boundary', beforeTurnIndex: users, timestamp: row.time, summaryText: item.text });
      }
      continue;
    }
    if (!users) continue;
    item.tools = item.tools.filter(tool => {
      if (seen.has(tool.callId)) return false;
      seen.add(tool.callId);
      return true;
    });
    if (item.text.trim() || item.tools.length) messages.push(item);
  }
  return { messages, compactions, users, dropped };
}

function beforeRevert(rows: Stored[], raw: unknown, mode: Mode) {
  if (raw == null) return rows;
  if (mode === 'sequenced') fail('invalid', 'MiMo Code sequenced revert boundary is not verified');
  let marker: unknown = raw;
  if (mode === 'legacy-sql') {
    try { marker = parseValue(raw); } catch { fail('invalid', 'Invalid MiMo Code revert state'); }
  }
  if (!object(marker) || !token(marker.messageID) || marker.partID !== undefined && !token(marker.partID)) {
    fail('invalid', 'Invalid MiMo Code revert boundary');
  }
  const messageID = marker.messageID, partID = marker.partID;
  const index = rows.findIndex(row => row.id === messageID);
  if (index < 0 || rows.some((row, i) => i < index ? row.id >= messageID : i > index && row.id <= messageID)) {
    fail('invalid', 'MiMo Code revert message is missing or its order disagrees with the boundary');
  }
  const retained = rows.slice(0, index);
  if (partID === undefined) return retained;
  const target = rows[index]!;
  const ids = target.parts.map(part => part.id);
  if (ids.some(id => !token(id)) || new Set(ids).size !== ids.length) fail('invalid', 'Ambiguous MiMo Code revert part order');
  const parts = [...target.parts].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const cut = parts.findIndex(part => part.id === partID);
  // The native reader can move a synthetic compose reminder before the other parts.
  if (cut < 0 || parts[cut]!.synthetic === true) fail('invalid', 'MiMo Code revert part is missing or unsupported');
  retained.push({ ...target, parts: parts.slice(0, cut) });
  return retained;
}

function portableWindow(rows: Stored[], meta: RecordData, mode: Mode, hasInbox: boolean) {
  if (mode === 'sequenced' || meta.revert != null || meta.context_from != null || meta.context_watermark != null || hasInbox) return;
  let index = rows.length - 1;
  const boundaryParts = (row: Stored) => row.role === 'user'
    ? row.parts.filter(part => ['compaction', 'checkpoint'].includes(part.type)) : [];
  while (index >= 0 && !boundaryParts(rows[index]!).length) index--;
  if (index < 0) return;
  const boundary = rows[index]!, parts = boundaryParts(boundary);
  const marker = parts.length === 1 && parts[0]?.type === 'compaction' ? parts[0] : undefined;
  const p = marker?.projection;
  if (!object(p) || p.version !== 1 || !token(p.summary_message_id) ||
    !['manual', 'automatic', 'provider-overflow'].includes(p.trigger) ||
    p.manifest !== undefined && typeof p.manifest !== 'string' ||
    p.compacted_tool_calls != null && !Array.isArray(p.compacted_tool_calls) ||
    boundary.parts.some(part => part !== marker) || hidden(boundary.data)) return;
  const summaryIndex = rows.findIndex(row => row.id === p.summary_message_id);
  const end = p.tail_end_id === undefined ? index : rows.findIndex(row => row.id === p.tail_end_id);
  const start = p.tail_start_id === undefined ? -1 : rows.findIndex(row => row.id === p.tail_start_id);
  if (summaryIndex <= index || p.tail_end_id === undefined && summaryIndex !== index + 1 ||
    p.tail_end_id !== undefined && end <= index ||
    p.tail_start_id !== undefined && (start <= index || start > end)) return;
  const compacted = new Map<string, number>();
  for (const entry of p.compacted_tool_calls ?? []) {
    if (!object(entry) || typeof entry.call_id !== 'string' || !entry.call_id ||
      !Number.isSafeInteger(entry.tokens) || entry.tokens < 0 || compacted.has(entry.call_id)) return;
    compacted.set(entry.call_id, entry.tokens);
  }
  const summary = rows[summaryIndex]!, rendered = publicRow(summary);
  const wrapped = typeof p.summary === 'string' &&
    p.summary.startsWith(`<conversation-summary trigger="${p.trigger}">\n`) &&
    p.summary.endsWith(`\n\n${rendered.text.trim()}\n</conversation-summary>`);
  if (summary.role !== 'assistant' || summary.data.parentID !== boundary.id || summary.data.summary !== true ||
    !summary.data.finish || summary.data.error || hidden(summary.data) || rendered.opaque || rendered.tools.length ||
    !rendered.text.trim() || (rendered.text !== p.summary && !wrapped)) return;
  const messages: CanonicalContextMessage[] = [{ role: 'user', text: `[Imported MiMo Code conversation summary]\n\n${rendered.text}` }];
  let omitted = p.manifest ? 1 : 0;
  const retained = start >= 0 ? rows.slice(start, end + 1) : [];
  const shortened = new Set<string>();
  for (const [i, row] of [...retained, ...rows.slice(end + 1)].entries()) {
    if (row === summary) continue;
    if (hidden(row.data) || !['user', 'assistant'].includes(row.role) || row.data.error || row.data.summary === true) return;
    const item = publicRow(row);
    omitted += item.omitted;
    if (item.opaque) return;
    if (row.role === 'user') {
      if (!item.text.trim() || item.tools.length) return;
      messages.push({ role: 'user', text: item.text });
    } else {
      if (!row.data.finish || item.tools.some(tool => tool.resultText === undefined)) return;
      if (item.text.trim() || item.tools.length) {
        const calls = item.tools.map(({ callId, name, argumentsJson }) => ({ callId, name, argumentsJson }));
        messages.push({ role: 'assistant', text: item.text, calls });
        for (const tool of item.tools) {
          const count = i < retained.length ? compacted.get(tool.callId) : undefined;
          if (count !== undefined) {
            shortened.add(tool.callId);
            omitted++;
          }
          messages.push({ role: 'tool', callId: tool.callId,
            text: count === undefined ? tool.resultText! : `[Tool result omitted during source compaction: ${count} tokens]`,
            isError: !!tool.isError });
        }
      }
    }
  }
  return shortened.size === compacted.size ? portableSnapshot(messages, omitted, 'native-resume') : undefined;
}

const dataRoot = () => process.env.MIMOCODE_HOME && isAbsolute(process.env.MIMOCODE_HOME)
  ? join(process.env.MIMOCODE_HOME, 'data') : join(process.env.XDG_DATA_HOME || home('.local/share'), 'mimocode');

async function findInputs(roots: readonly string[]) {
  const databases = new Set<string>(), json = new Map<string, Location>();
  const addJson = (path: string) => { const loc = jsonLocation(path); if (loc) json.set(path, loc); };
  const explicit = new Set([process.env.MIMOCODE_DB].filter(value => value && value !== ':memory:').map(value => resolve(dataRoot(), value!)));
  for (const root of await resolveExistingRoots(roots, true)) {
    if ((await fileInfo(root))?.isFile()) {
      if (dbName.test(basename(root)) || explicit.has(root)) databases.add(root);
      else addJson(root);
      continue;
    }
    for (const base of [root, join(root, 'data')]) {
      for (const entry of await directory(base)) {
        if (entry.isFile() && dbName.test(entry.name)) databases.add(join(base, entry.name));
      }
      const storage = basename(base) === 'storage' ? base : join(base, 'storage');
      for (const layout of ['session', 'session_diff']) {
        const dir = join(storage, layout);
        for (const project of await directory(dir)) if (project.isDirectory() && token(project.name)) {
          for (const entry of await directory(join(dir, project.name))) if (entry.isFile()) addJson(join(dir, project.name, entry.name));
        }
      }
    }
  }
  return { databases, json };
}

export class MiMoCodeAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'MiMo Code';
  readonly vendor = 'Xiaomi MiMo';
  readonly storageKind = 'sqlite' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'MiMo Code local SQLite and JSON. Only the main dialogue and verifiable portable context are imported.';

  async detect(overrides: string[] = []) {
    const filename = process.env.MIMOCODE_DB;
    const custom = filename && filename !== ':memory:' ? resolve(dataRoot(), filename) : '';
    const roots = await resolveExistingRoots([...overrides, process.env.MIMOCODE_DIR ?? '', custom, dataRoot()], true);
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, roots, detected: !!roots.length };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [], inputs = await findInputs(roots);
    let warning: string | undefined;
    const sqliteIds = new Set<string>();
    for (const path of inputs.databases) try {
      const db = openReadOnly(path);
      try {
        const layouts = sqlLayouts(db), seen = new Set<string>();
        if (!layouts.length) fail('invalid', 'Unsupported MiMo Code database');
        for (const { table, mode } of layouts) for (const meta of db.prepare(`SELECT * FROM ${table}`).iterate()) {
          if (!token(meta.id) || seen.has(meta.id)) continue;
          seen.add(meta.id);
          const source = { id: meta.id, path, profile: path, mode };
          if (basename(path) === 'mimocode.db') sqliteIds.add(JSON.stringify([dirname(path), source.id]));
          let hasBody = false;
          try { hasBody = sqlRows(db, source, true).bodyAvailable; }
          catch { warning = 'A MiMo Code session has an unreadable or inconsistent message store.'; }
          sessions.push(describe(source, meta, projectFromSql(db, meta.project_id), hasBody));
        }
      } finally { db.close(); }
    } catch { warning = 'A MiMo Code database could not be read.'; }
    const legacy = new Set<string>();
    for (const source of [...inputs.json.values()].sort((a, b) =>
      Number(basename(dirname(dirname(a.path))) === 'session_diff') - Number(basename(dirname(dirname(b.path))) === 'session_diff'))) try {
      const key = JSON.stringify([source.profile, basename(dirname(source.path)), source.id]);
      if (legacy.has(key) || sqliteIds.has(JSON.stringify([dirname(source.profile), source.id]))) continue;
      const saved = await diskSession(source);
      legacy.add(key);
      sessions.push(describe(source, saved.meta, saved.project, saved.rows.some(isPrompt)));
    } catch { warning = 'A MiMo Code JSON session could not be read.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const item of (await this.discoverLocal(roots)).sessions) {
      const p = item.project!, prior = groups.get(p.id), path = p.path ?? '';
      groups.set(p.id, { agentId: this.id, id: p.id, path, displayName: p.displayName, sourceRoot: item.sourcePath,
        sourceRoots: roots, existsOnDisk: !!path && (prior?.existsOnDisk ?? await isDirectory(path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, item.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(item => item.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath, json = jsonLocation(path);
    const override = process.env.MIMOCODE_DB;
    if (ref.agentId !== this.id || !isAbsolute(path) || !token(ref.sessionId) ||
      !(await fileInfo(path))?.isFile() || ref.sourceProfile !== undefined && ref.sourceProfile !== (json?.profile ?? path) ||
      (json ? json.id !== ref.sessionId : !dbName.test(basename(path)) && (!override || path !== resolve(dataRoot(), override)))) {
      fail('invalid', 'Invalid MiMo Code session reference');
    }
    let rows: Stored[], meta: RecordData, project: RecordData | undefined, mode: Mode, hasInbox = false;
    if (json) {
      ({ rows, meta, project } = await diskSession(json));
      mode = 'json';
    } else {
      const db = openReadOnly(path);
      try {
        const found = sqlLayouts(db).map(layout => ({ ...layout, meta: db.prepare(`SELECT * FROM ${layout.table} WHERE id=?`).get(ref.sessionId) }))
          .find(entry => entry.meta);
        if (!found?.meta) fail('missing', 'MiMo Code session not found in a supported database');
        ({ meta, mode } = found);
        project = projectFromSql(db, meta.project_id);
        ({ rows, hasInbox } = sqlRows(db, { id: ref.sessionId, path, profile: path, mode }));
      } finally { db.close(); }
    }
    const info = describe({ id: ref.sessionId, path, profile: json?.profile ?? path, mode }, meta, project, true);
    if (ref.workspacePath !== undefined && info.workspacePath !== ref.workspacePath) fail('conflict', 'MiMo Code workspace changed; preview again');
    const archive = publicArchive(beforeRevert(rows, meta.revert, mode));
    if (!archive.users) fail('missing', 'MiMo Code has no readable public user messages');
    const activeContext = portableWindow(rows, meta, mode, hasInbox);
    const result = canonicalFromMessages({ agent, id: ref.sessionId, path, title: info.title, cwd: info.workspacePath,
      created: info.createdAt, updated: info.updatedAt, messages: archive.messages, dropped: archive.dropped,
      warnings: [this.formatNote, ...(!activeContext ? ['No verified MiMo Code model window; continuation is budgeted from the public archive.'] : [])] });
    return { ...result, ...relation(meta), compactions: archive.compactions, ...(activeContext ? { activeContext } : {}),
      sourceHash: computeContentHash(JSON.stringify([result.sourceHash, archive.compactions, activeContext, info.title, info.workspacePath,
        info.project, info.createdAt, info.updatedAt, info.parentSessionId, info.relation, info.archived])) };
  }
}
