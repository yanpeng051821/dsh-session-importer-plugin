import { createHash } from 'node:crypto';
import { basename, dirname } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import type { SQLOutputValue } from 'node:sqlite';
import { fail, type DiscoveredSession, type ExternalSessionRef } from '../ir/types.ts';
import { cleanTitleText, normalizeTimestamp, truncateTitle } from '../ir/normalize.ts';
import { fromCwd, localProject } from './local-project.ts';
import { openClawColdCandidate, openClawColdLookup, openClawColdNavigation, readOpenClawColdEvents } from './openclaw-cold.ts';
import { openClawIndexedContext, openClawIndexedPath } from './openclaw-context.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { columns, openReadOnly, parseValue } from './sqlite-utils.ts';

type Db = ReturnType<typeof openReadOnly>;
type SqlRow = Record<string, SQLOutputValue>;
const maxBytes = 128 * 1024 * 1024;
export const openClawDatabaseName = 'openclaw-agent.sqlite';
const openClawAgentDir = (path: string) => dirname(dirname(path));
const supports = (db: Db, table: string, names: string[]) => {
  const known = columns(db, table);
  return names.every(name => known.has(name));
};

function verifySchema(db: Db) {
  if (!supports(db, 'session_windows', ['session_id', 'session_key', 'transcript_updated_at']) ||
    !supports(db, 'transcript_events', ['session_id', 'seq', 'event_json', 'event_zstd', 'event_utf8_bytes'])) {
    fail('invalid', 'Unsupported OpenClaw agent database transcript schema');
  }
}

function metadataLookup(db: Db) {
  return supports(db, 'session_nodes', ['session_key', 'current_session_id', 'entry_json', 'entry_valid'])
    ? db.prepare(`SELECT entry_json FROM session_nodes WHERE session_key=? AND current_session_id=? AND entry_valid=1`)
    : undefined;
}

function metadata(value?: SQLOutputValue) {
  if (value == null) return {};
  try { return parseValue(value) ?? {}; } catch { return {}; }
}

function headerOf(value?: SQLOutputValue, id?: string) {
  const row = metadata(value);
  return row.type === 'session' && row.id === id ? row : undefined;
}

export function discoverOpenClawSqlite(path: string): DiscoveredSession[] {
  const db = openReadOnly(path);
  try {
    verifySchema(db);
    const cold = openClawColdLookup(db), node = metadataLookup(db);
    const scope = openClawAgentDir(path);
    const fields = columns(db, 'session_windows');
    const headers = db.prepare(`SELECT event_json FROM transcript_events WHERE session_id=? ORDER BY seq LIMIT 1`);
    const hasLiveRows = cold ? db.prepare('SELECT 1 FROM transcript_events WHERE session_id=? LIMIT 1') : undefined;
    const body = db.prepare(`SELECT 1 FROM transcript_events WHERE session_id=? AND
      CASE WHEN json_valid(event_json) THEN json_extract(event_json,'$.type')='message' AND
        json_extract(event_json,'$.message.role') IN ('user','assistant') AND
          (json_type(event_json,'$.message.content') IN ('text','array'))
      ELSE event_zstd IS NOT NULL END LIMIT 1`);
    const windows = db.prepare(`SELECT session_id,session_key,transcript_updated_at${fields.has('created_at') ? ',created_at' : ''} FROM session_windows`).iterate();
    const sessions = [];
    for (const window of windows) {
      if (typeof window.session_id !== 'string' || typeof window.session_key !== 'string') continue;
      const id = window.session_id, entry = metadata(node?.get(window.session_key, id)?.entry_json);
      const coldRow = cold?.get(id);
      const candidate = coldRow ? (hasLiveRows?.get(id) ? { available: false, bytes: 0 }
        : openClawColdCandidate(db, path, coldRow)) : undefined;
      const header = headerOf(headers.get(id)?.event_json, id);
      const cwd = typeof header?.cwd === 'string' ? header.cwd : undefined;
      const title = [entry.label, entry.displayName, header?.title].find(v => typeof v === 'string' && v.trim()) ?? id;
      const project = fromCwd({ agentId: 'openclaw', sessionId: id, sourcePath: path,
        title: truncateTitle(cleanTitleText(title)) || id, workspacePath: cwd,
        createdAt: normalizeTimestamp(window.created_at ?? header?.timestamp, 0),
        updatedAt: normalizeTimestamp(window.transcript_updated_at ?? entry.updatedAt, 0), sizeBytes: candidate?.bytes ?? 0,
        bodyAvailable: candidate?.available ?? (!!header && !!body.get(id)),
      }, localProject('openclaw', 'fallback', scope, null, basename(scope)));
      sessions.push(project);
    }
    return sessions;
  } finally { db.close(); }
}

function decodeTranscriptRow(row: SqlRow, remaining: number) {
  let text: string, bytes: number;
  if (typeof row.event_json === 'string' && row.event_zstd == null) {
    text = row.event_json;
    bytes = Buffer.byteLength(text);
  } else if (row.event_json == null && row.event_zstd instanceof Uint8Array && typeof row.event_utf8_bytes === 'number' &&
    Number.isSafeInteger(row.event_utf8_bytes) && row.event_utf8_bytes > 0 && row.event_utf8_bytes <= remaining) {
    const decoded = zstdDecompressSync(row.event_zstd, { maxOutputLength: row.event_utf8_bytes });
    bytes = decoded.length;
    text = decoded.toString('utf8');
  } else return fail('invalid', 'Unsupported OpenClaw transcript payload');
  if (bytes > remaining) fail('too-large', 'OpenClaw transcript exceeds the decoded byte limit');
  if (row.event_utf8_bytes != null && bytes !== row.event_utf8_bytes) fail('invalid', 'OpenClaw transcript payload size differs');
  const record: unknown = JSON.parse(text);
  if (!record || typeof record !== 'object' || Array.isArray(record)) fail('invalid', 'Invalid OpenClaw transcript record');
  return { record: record as RecordData, text, bytes };
}

function liveActivePath(db: Db, id: string, lastSeq: number, entries: ReadonlyMap<number, RecordData>) {
  if (!supports(db, 'session_transcript_index_state', ['session_id','indexed_seq','active_event_count','needs_rebuild']) ||
    !supports(db, 'session_transcript_active_events', ['session_id','active_position','event_seq','context_eligible'])) return;
  const state = db.prepare('SELECT indexed_seq,active_event_count,needs_rebuild FROM session_transcript_index_state WHERE session_id=?').get(id);
  const links = db.prepare(`SELECT active_position,event_seq,context_eligible FROM session_transcript_active_events
    WHERE session_id=? ORDER BY active_position`).iterate(id);
  return openClawIndexedPath(state, links, lastSeq, entries);
}

export async function readOpenClawSqlite(ref: ExternalSessionRef) {
  const db = openReadOnly(ref.sourcePath);
  try {
    verifySchema(db);
    const id = ref.sessionId;
    const window = db.prepare('SELECT session_key,transcript_updated_at FROM session_windows WHERE session_id=?').get(id);
    if (!window || typeof window.session_key !== 'string') fail('missing', 'OpenClaw session is not in this agent store');
    const cold = openClawColdLookup(db)?.get(id);
    if (cold && db.prepare('SELECT 1 FROM transcript_events WHERE session_id=? LIMIT 1').get(id)) {
      fail('invalid', 'OpenClaw cold archive conflicts with live transcript rows');
    }
    const entries = new Map<number, RecordData>(), rows: RecordData[] = [];
    const hash = createHash('sha256');
    let last = -1, remaining = maxBytes, unsupportedProjection = false;
    const navigation = cold ? openClawColdNavigation() : undefined;
    const storedRows: Iterable<SqlRow> = cold && navigation ? readOpenClawColdEvents(db, ref.sourcePath, cold, navigation) :
      db.prepare(`SELECT seq,event_json,event_zstd,event_utf8_bytes FROM transcript_events WHERE session_id=? ORDER BY seq`).iterate(id);
    for (const stored of storedRows) {
      if (typeof stored.seq !== 'number' || !Number.isSafeInteger(stored.seq) || stored.seq <= last ||
        (!cold && stored.seq !== last + 1)) {
        fail('invalid', 'OpenClaw transcript sequence differs');
      }
      const { record, text, bytes } = decodeTranscriptRow(stored, remaining);
      remaining -= bytes;
      last = stored.seq;
      hash.update(JSON.stringify([last, text])).update('\n');
      rows.push(record);
      entries.set(last, record);
      if (record.supersedesEntryId !== undefined || (cold && record.type === 'reset')) unsupportedProjection = true;
    }
    const header = rows[0];
    if (header?.type !== 'session' || header.id !== id) fail('invalid', 'OpenClaw transcript identity differs');
    const entry = metadata(metadataLookup(db)?.get(window.session_key, id)?.entry_json);
    const title = [entry.label, entry.displayName, header.title].find(v => typeof v === 'string' && v.trim());
    const branch = unsupportedProjection ? undefined :
      navigation ? navigation.path(last, entries) : liveActivePath(db, id, last, entries);
    const activeContext = branch ? openClawIndexedContext(branch) : undefined;
    if (branch) hash.update(JSON.stringify(branch.map(row => row.id)));
    const archived = rows.slice(1).flatMap<RecordData>(row => {
      if (row.type === 'compaction' && typeof row.summary === 'string') return [{ ...row, sourceBoundary: true }];
      if (row.type !== 'message') return [];
      const message = row.message;
      if (!message || !['user','assistant','toolResult'].includes(message.role)) return [];
      const content = Array.isArray(message.content) ? message.content.filter((block: RecordData) =>
        block?.type !== 'thinking' && (typeof block?.text !== 'string' || portableText(block.text))) : portableText(message.content);
      return [{ ...row, message: { ...message, content } }];
    });
    const session = await sessionFromRecords({ agent: ref.agentId, id, path: ref.sourcePath, title, sourceHash: hash.digest('hex'),
      cwd: ref.workspacePath ?? header.cwd, created: normalizeTimestamp(header.timestamp, 0),
      updated: normalizeTimestamp(window.transcript_updated_at ?? entry.updatedAt, 0), rows: archived,
      warnings: cold && !activeContext ? ['OpenClaw cold index did not verify a portable continuation; only the archive was imported.'] : [],
    });
    return { ...session, ...(activeContext ? { activeContext } : {}) };
  } finally { db.close(); }
}
