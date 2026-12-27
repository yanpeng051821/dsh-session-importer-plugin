import { createHash } from 'node:crypto';
import { normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, type CanonicalCompaction, type CanonicalToolCall } from '../ir/types.ts';
import { mateKey, mateObject } from './icodemate-cli.ts';
import type { RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';

type Db = ReturnType<typeof openReadOnly>;
const cap = 32 * 1024 * 1024;
const has = (db: Db, table: string, fields: string[]) => {
  const fieldsOnDisk = columns(db, table);
  return fields.every(key => fieldsOnDisk.has(key));
};
function schemas(db: Db) {
  const meta = ['id', 'directory', 'time_created', 'time_updated'], msg = ['id', 'session_id', 'time_created', 'data'];
  return [
    ...(has(db, 'session_v2', meta) && has(db, 'session_message', [...msg, 'seq', 'type']) ? ['session_v2' as const] : []),
    ...(has(db, 'session', meta) && has(db, 'message', msg) && has(db, 'part', ['id', 'session_id', 'message_id', 'data']) ?
      ['session' as const] : []),
  ];
}
const selected = ['id', 'directory', 'title', 'time_created', 'time_updated', 'project_id', 'workspace_id',
  'parent_id', 'fork_session_id', 'time_archived', 'revert'];
const payload = `CASE WHEN typeof(data)='text' AND length(CAST(data AS BLOB)) <= ${cap} THEN data END AS data`;
const hidden = (obj: RecordData) => obj.synthetic === true || obj.ignored === true || obj.hidden === true;
const noise = (v: unknown) => typeof v === 'string' && /^\s*<system-reminder\b/i.test(v);
const body = (value: unknown) => portableText(Array.isArray(value)
  ? value.filter(p => p?.type === 'text' && !hidden(p) && !noise(p.text))
  : noise(value) ? '' : value);

export function mateDatabase(db: Db) {
  const tables = schemas(db);
  if (!tables.length) fail('invalid', 'Unsupported iCodeMate SQLite format');
  const fields = columns(db, 'project');
  const projects = fields.has('id') && fields.has('worktree')
    ? db.prepare(`SELECT id,worktree${fields.has('name') ? ',name' : ''} FROM project WHERE id=?`) : undefined;
  function* catalog(id?: string) {
    const seen = new Set<string>();
    for (const table of tables) {
      const cols = columns(db, table), statement = db.prepare(`SELECT ${selected.filter(k => cols.has(k)).join(',')}
        FROM ${table}${id === undefined ? '' : ' WHERE id=?'}`);
      for (const meta of id === undefined ? statement.iterate() : statement.iterate(id)) {
        if (!mateKey(meta.id) || seen.has(meta.id)) continue;
        if (seen.size >= 250_000) fail('too-large', 'iCodeMate catalog exceeds the row limit');
        seen.add(meta.id);
        const project = typeof meta.project_id === 'string' ? projects?.get(meta.project_id) : undefined;
        yield { table, meta, project };
      }
    }
  }
  const modernPrompts = tables.includes('session_v2') ? db.prepare(`SELECT
    CASE WHEN json_valid(data) THEN json_extract(data,'$.text') END AS text
    FROM session_message WHERE session_id=? AND type='user' AND length(CAST(data AS BLOB))<=${cap}
    AND CASE WHEN json_valid(data) THEN coalesce(json_extract(data,'$.synthetic'),0)=0
      AND coalesce(json_extract(data,'$.hidden'),0)=0 AND coalesce(json_extract(data,'$.ignored'),0)=0 END
    ORDER BY seq LIMIT 50`) : undefined;
  const legacyPrompts = tables.includes('session') ? db.prepare(`SELECT CASE WHEN json_valid(p.data) THEN json_extract(p.data,'$.text') END AS text
    FROM message m JOIN part p ON p.message_id=m.id AND p.session_id=m.session_id WHERE m.session_id=?
    AND length(CAST(p.data AS BLOB))<=${cap} AND
    CASE WHEN json_valid(m.data) THEN json_extract(m.data,'$.role')='user'
      AND coalesce(json_extract(m.data,'$.synthetic'),0)=0 AND coalesce(json_extract(m.data,'$.hidden'),0)=0
      AND coalesce(json_extract(m.data,'$.ignored'),0)=0 END AND
    CASE WHEN json_valid(p.data) THEN json_extract(p.data,'$.type')='text' AND coalesce(json_extract(p.data,'$.ignored'),0)=0
      AND coalesce(json_extract(p.data,'$.hidden'),0)=0 AND coalesce(json_extract(p.data,'$.synthetic'),0)=0 END
    ORDER BY m.time_created,m.id,p.id LIMIT 50`) : undefined;
  function firstPrompt(table: 'session' | 'session_v2', id: string) {
    for (const row of (table === 'session_v2' ? modernPrompts : legacyPrompts)?.iterate(id) ?? []) {
      const candidate = body(row.text);
      if (candidate.trim()) return candidate;
    }
  }
  return { catalog, firstPrompt };
}

export function mateSqlHistory(db: Db, table: 'session' | 'session_v2', id: string) {
  const modern = table === 'session_v2';
  const parts = !modern ? db.prepare(`SELECT id,session_id,${payload} FROM part WHERE message_id=? ORDER BY id`) : undefined;
  const extras = modern && has(db, 'session_part', ['message_id', 'session_id', 'type', 'ordinal', 'call_id', 'data'])
    ? db.prepare(`SELECT type,ordinal,call_id,session_id,${payload} FROM session_part WHERE message_id=? ORDER BY ordinal`) : undefined;
  const records = db.prepare(`SELECT id,time_created,${payload}${modern ? ',seq,type' : ''} FROM ${modern ? 'session_message' : 'message'}
    WHERE session_id=? ORDER BY ${modern ? 'seq' : 'time_created,id'}`);
  const messages: { role: string; text: string; time: number; tools?: CanonicalToolCall[] }[] = [];
  const compactions: CanonicalCompaction[] = [], seen = new Set<string>(), toolIds = new Set<string>();
  const hash = createHash('sha256').update('icodemate-sql-v1\n');
  let seq = -1, rows = 0, bytes = 0, users = 0, dropped = 0;
  function decode(raw: RecordData) {
    if (++rows > 500_000 || typeof raw.data !== 'string' || (bytes += Buffer.byteLength(raw.data)) > 192 * 1024 * 1024) {
      fail('too-large', 'Missing or oversized iCodeMate SQLite message');
    }
    hash.update(JSON.stringify(raw)).update('\n');
    let value: unknown;
    try { value = JSON.parse(raw.data); } catch { fail('invalid', 'Malformed iCodeMate SQLite message'); }
    if (!mateObject(value)) fail('invalid', 'Invalid iCodeMate SQLite message');
    return value;
  }
  for (const raw of records.iterate(id)) {
    if (!mateKey(raw.id) || seen.has(raw.id) || modern && (!Number.isSafeInteger(raw.seq) || Number(raw.seq) <= seq)) {
      fail('conflict', 'Inconsistent iCodeMate message identity or order');
    }
    seen.add(raw.id);
    if (modern) seq = Number(raw.seq);
    const value = decode(raw);
    if (value.id !== undefined && value.id !== raw.id || value.sessionID !== undefined && value.sessionID !== id) {
      fail('conflict', 'Foreign iCodeMate message');
    }
    const blocks: RecordData[] = [];
    let ordinal = -1;
    for (const p of (parts ?? extras)?.iterate(raw.id) ?? []) {
      const data = decode(p);
      if (p.session_id !== id || data.sessionID !== undefined && data.sessionID !== id ||
          data.messageID !== undefined && data.messageID !== raw.id ||
          modern && (!Number.isSafeInteger(p.ordinal) || Number(p.ordinal) <= ordinal || data.type !== undefined && data.type !== p.type)) {
        fail('conflict', 'Foreign or ambiguous iCodeMate part');
      }
      if (modern) ordinal = Number(p.ordinal);
      blocks.push(modern ? { ...data, type: p.type, id: p.call_id ?? data.id } : data);
    }
    if (modern && Array.isArray(value.content)) {
      if (blocks.length && value.content.length) fail('invalid', 'Two body formats for one iCodeMate message');
      for (const part of value.content) {
        if (!mateObject(part)) fail('invalid', 'Invalid iCodeMate inline part');
        blocks.push(part);
      }
    }
    if (hidden(value)) continue;
    const role = modern ? raw.type : value.role, time = normalizeTimestamp(raw.time_created, 0);
    const text = modern && role === 'user' && typeof value.text === 'string' ? body(value.text) : body(blocks);
    if (role === 'compaction' || role === 'assistant' && value.summary === true) {
      const summary = role === 'compaction' ? (value.status === 'completed' ? body(value.summary) : '') : !value.error ? text : '';
      if (summary) compactions.push({ kind: 'source-boundary', beforeTurnIndex: users, summaryText: summary, timestamp: time });
      continue;
    }
    if (role === 'user') {
      if (text.trim() && !blocks.some(b => ['compaction', 'checkpoint'].includes(b.type))) {
        messages.push({ role, text, time }); users++;
      }
    } else if (role === 'assistant' && users) {
      const tools: CanonicalToolCall[] = [];
      for (const block of blocks) {
        if (block.type === 'reasoning' || block.type === 'thinking') { dropped++; continue; }
        if (block.type !== 'tool' || hidden(block) || block.executed === true || block.provider?.executed === true) continue;
        const key = block.callID ?? block.id, name = block.name ?? block.tool, state = block.state;
        if (typeof key !== 'string' || !key || toolIds.has(key) || typeof name !== 'string' || !name || !mateObject(state?.input)) continue;
        const finished = ['completed', 'error'].includes(state.status);
        const output = state.content ?? state.output ?? state.error?.message ?? state.error;
        tools.push({ callId: key, name, argumentsJson: JSON.stringify(state.input), resultText: finished ? body(output) : undefined,
          isError: state.status === 'error' || typeof state.metadata?.exit === 'number' && state.metadata.exit !== 0 });
        toolIds.add(key);
      }
      if (text.trim() || tools.length) messages.push({ role, text, time, tools });
    }
  }
  return { users, messages, compactions, dropped, sourceDigest: hash.digest('hex') };
}

export function mateSqlTitle(meta: RecordData) { return titleCandidateFromUserText(meta.title); }
