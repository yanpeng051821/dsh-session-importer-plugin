import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { cleanTitleText, computeContentHash, normalizeTimestamp, truncateTitle } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';

const maxBytes = 64 * 1024 * 1024;
const maxRows = 250_000;
const header = Buffer.from('SQLite format 3\0');
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const validId = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 256 && !v.includes('\0');
export const isTraeModularFile = (path: string) => ['database.db', 'decrypted.db'].includes(basename(path));
type Db = ReturnType<typeof openReadOnly>;

async function snapshot(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const magic = Buffer.alloc(header.length);
    if (!(await file.stat()).isFile() || (await file.read(magic, 0, magic.length, 0)).bytesRead !== magic.length || !magic.equals(header)) {
      fail('invalid', 'TRAE ModularData requires a portable plaintext SQLite file');
    }
  } finally { await file.close(); }
  const db = openReadOnly(path);
  try {
    for (const [table, required] of [
      ['project', ['project_id', 'absolute_path']],
      ['chat_session', ['session_id', 'project_id', 'session_title', 'created_at', 'updated_at', 'deleted_at']],
      ['history_v2', ['id', 'session_id', 'messages', 'created_at']],
    ] as const) {
      if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(table)) {
        fail('invalid', 'Unsupported TRAE ModularData schema');
      }
      const actual = columns(db, table);
      if (required.some(c => !actual.has(c))) fail('invalid', 'Unsupported TRAE ModularData schema');
    }
    return db;
  } catch (error) { db.close(); throw error; }
}

const catalog = (one = false) => `WITH candidates AS (
  SELECT session_id, project_id, session_title, created_at, updated_at, deleted_at,
    count(*) OVER (PARTITION BY session_id) AS revisions
  FROM chat_session WHERE typeof(session_id)='text'${one ? ' AND session_id=?' : ''}
)
SELECT session_id, project_id, session_title, created_at, updated_at, revisions
FROM candidates WHERE (deleted_at IS NULL OR deleted_at=0 OR deleted_at='')`;

function projectPathOf(db: Db, key: string) {
  const rows = db.prepare('SELECT absolute_path FROM project WHERE project_id=? LIMIT 2').all(key);
  if (rows.length !== 1) return;
  const path = rows[0]!.absolute_path;
  return typeof path === 'string' && !path.includes('\0') && isAbsolute(path) ? path : undefined;
}

function bodyInfo(db: Db, id: string) {
  const row = db.prepare(`SELECT COUNT(*) AS rows, COALESCE(sum(length(CAST(messages AS BLOB))),0) AS bytes
    FROM history_v2 WHERE session_id=?`).get(id)!;
  return { count: Number(row.rows), bytes: Number(row.bytes) };
}

const identity = (key: string, path?: string) => computeContentHash(JSON.stringify([key, path]));
const titleOf = (v: unknown, id: string) => truncateTitle(cleanTitleText(typeof v === 'string' ? v : undefined)) || id;
const time = (v: unknown, fallback = 0) => normalizeTimestamp(typeof v === 'string' || typeof v === 'number' ? v : undefined, fallback);

export async function discoverTraeModular(agentId: string, path: string) {
  const db = await snapshot(path);
  const sessions: DiscoveredSession[] = [];
  try {
    for (const row of db.prepare(catalog()).iterate()) {
      if (!validId(row.session_id) || !validId(row.project_id) || row.revisions !== 1) continue;
      const location = projectPathOf(db, row.project_id);
      const project = localProject(agentId, 'native', JSON.stringify([path, row.project_id]), location ?? null, location ? undefined : row.project_id);
      const { count, bytes } = bodyInfo(db, row.session_id);
      const createdAt = time(row.created_at);
      sessions.push({ agentId, sessionId: row.session_id, sourcePath: path, sourceProfile: path, sourceSetId: identity(row.project_id, location),
        project, projectSource: 'native', title: titleOf(row.session_title, row.session_id), createdAt,
        updatedAt: time(row.updated_at, createdAt), sizeBytes: bytes, archived: false,
        bodyAvailable: count > 0 && count <= maxRows && bytes > 0 && bytes <= maxBytes });
    }
    return sessions;
  } finally { db.close(); }
}

export async function readTraeModular(ref: ExternalSessionRef) {
  const { sourcePath: path, sessionId: id } = ref;
  if (!isTraeModularFile(path) || !validId(id) || ref.sourceProfile !== undefined && ref.sourceProfile !== path) {
    fail('invalid', 'Invalid TRAE ModularData session reference');
  }
  const db = await snapshot(path);
  try {
    const meta = db.prepare(`${catalog(true)} LIMIT 1`).get(id);
    if (!meta || !validId(meta.project_id)) fail('missing', 'TRAE ModularData session metadata not found');
    if (meta.revisions !== 1) fail('conflict', 'TRAE ModularData session identity is ambiguous');
    const location = projectPathOf(db, meta.project_id);
    if (ref.sourceSetId !== undefined && ref.sourceSetId !== identity(meta.project_id, location)) {
      fail('conflict', 'TRAE ModularData project changed; refresh the local index');
    }
    const { count, bytes } = bodyInfo(db, id);
    if (count > maxRows || bytes > maxBytes) fail('too-large', 'TRAE ModularData session exceeds the read limit');
    const rows: RecordData[] = [];
    let previous: number | undefined, started = false;
    for (const record of db.prepare('SELECT id, messages, created_at FROM history_v2 WHERE session_id=? ORDER BY id').iterate(id)) {
      if (typeof record.id !== 'number' || !Number.isSafeInteger(record.id) || record.id === previous || typeof record.messages !== 'string') {
        fail('invalid', 'TRAE ModularData history order or encoding is invalid');
      }
      previous = record.id;
      let raw: unknown;
      try { raw = JSON.parse(record.messages); } catch { fail('invalid', 'Invalid TRAE ModularData history JSON'); }
      const messages: unknown = Array.isArray(raw) ? raw : object(raw) ? raw.raw_messages : undefined;
      if (!Array.isArray(messages)) fail('invalid', 'Unsupported TRAE ModularData message envelope');
      for (const msg of messages) {
        if (!object(msg) || msg.hidden === true || msg.visible === false || !['user', 'assistant'].includes(msg.role)) continue;
        const content = Array.isArray(msg.content)
          ? msg.content.filter(p => object(p) && p.type === 'text' && !p.hidden && !p.thought && !p.reasoning && typeof p.text === 'string')
            .map(p => portableText(p.text)).filter(Boolean).join('\n\n')
          : typeof msg.content === 'string' ? portableText(msg.content) : '';
        if (!content.trim()) continue;
        if (msg.role === 'user') started = true;
        if (started) rows.push({ role: msg.role, content, timestamp: record.created_at });
      }
    }
    if (!started) fail('missing', 'TRAE ModularData has no readable user messages');
    const created = time(meta.created_at), updated = time(meta.updated_at, created), title = titleOf(meta.session_title, id);
    return sessionFromRecords({ agent: ref.agentId, id, path, title, created, updated, rows,
      sourceHash: computeContentHash(JSON.stringify([id, meta.project_id, location, title, created, updated, rows])),
      warnings: ['TRAE ModularData plaintext transcript only; the original model context and tool state are not restored.'] });
  } finally { db.close(); }
}
