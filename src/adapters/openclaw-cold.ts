import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { fail } from '../ir/types.ts';
import type { RecordData } from './message-records.ts';
import { openClawIndexedPath } from './openclaw-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';

type Db = ReturnType<typeof openReadOnly>;
const table = 'session_transcript_cold_archives';
const chunksTable = 'session_transcript_cold_archive_chunks';
const sha256 = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const shaPattern = /^[a-f0-9]{64}$/;
const maxChunk = 64 * 1024 * 1024, maxDecoded = 256 * 1024 * 1024;
const maxChunks = 4096, maxEvents = 1_000_000;
const required = ['session_id', 'generation', 'archive_name', 'archive_sha256', 'event_count',
  'raw_bytes', 'archive_bytes', 'last_seq', 'storage'];
const chunkFields = ['chunk_index', 'archive_name', 'archive_sha256', 'first_seq', 'last_seq', 'event_count', 'raw_bytes', 'archive_bytes'];
const integer = (v: unknown, minimum = 0): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= minimum;

export function openClawColdLookup(db: Db) {
  const fields = columns(db, table);
  if (!fields.has('session_id')) return;
  const projection = required.filter(field => fields.has(field));
  return db.prepare(`SELECT ${projection.join(',')} FROM ${table} WHERE session_id=?`);
}

function descriptor(row: RecordData) {
  const { archive_name: name, archive_sha256: digest, archive_bytes: bytes, raw_bytes: raw,
    last_seq: last, event_count: count } = row;
  if (typeof digest !== 'string' || !shaPattern.test(digest) || name !== `${digest}.jsonl.zst` ||
    !integer(bytes, 1) || !integer(raw, 1) || !integer(last) || !integer(count, 1) || count > maxEvents) {
    fail('invalid', 'Invalid OpenClaw cold archive descriptor');
  }
  return { name, digest, bytes, raw, last, count };
}

function plan(db: Db, row: RecordData) {
  const parent = descriptor(row);
  if (parent.raw > maxDecoded || parent.bytes > maxDecoded) fail('too-large', 'OpenClaw cold archive exceeds the read limit');
  const { session_id: id, generation, storage } = row;
  if (typeof generation !== 'string' || !generation || (storage !== 'file' && storage !== 'sqlite')) {
    fail('invalid', 'Unsupported OpenClaw cold archive storage');
  }
  const fields = columns(db, chunksTable);
  if (fields.size && (!fields.has('session_id') || !chunkFields.every(field => fields.has(field)))) {
    fail('invalid', 'Unsupported OpenClaw cold archive chunk schema');
  }
  const chunks = fields.size ? db.prepare(`SELECT ${chunkFields.join(',')} FROM ${chunksTable}
    WHERE session_id=? ORDER BY chunk_index LIMIT ${maxChunks + 1}`).all(id) : [];
  if (!chunks.length) return { id, generation, storage, parent, parts: [{ ...parent, index: undefined, first: undefined }] };
  if (chunks.length > maxChunks) fail('too-large', 'OpenClaw cold archive has too many chunks');
  let previous = -1, count = 0, raw = chunks.length - 1, bytes = 0;
  const parts = chunks.map((chunk, index) => {
    const part = descriptor(chunk), first = chunk.first_seq;
    if (chunk.chunk_index !== index || !integer(first) || first <= previous || first > part.last) {
      fail('invalid', 'Invalid OpenClaw cold archive chunk sequence');
    }
    previous = part.last;
    count += part.count;
    raw += part.raw;
    bytes += part.bytes;
    return { ...part, index, first };
  });
  const digest = sha256(JSON.stringify(parts.map(p => [p.index, p.name, p.digest, p.first, p.last, p.count, p.raw, p.bytes])));
  if (count !== parent.count || bytes !== parent.bytes || raw !== parent.raw || previous !== parent.last || digest !== parent.digest) {
    fail('invalid', 'OpenClaw cold archive chunk manifest does not match its parent');
  }
  return { id, generation, storage, parent, parts };
}

function coldFile(storePath: string, name: string) {
  const storeDir = realpathSync(dirname(storePath));
  const artifacts = basename(storeDir) === 'agent' ? join(dirname(storeDir), 'sessions') : storeDir;
  const dir = join(artifacts, 'cold');
  if (realpathSync(dir) !== dir) fail('invalid', 'OpenClaw cold archive directory must not be a symbolic link');
  return join(dir, name);
}

function partBytes(db: Db, path: string, archive: ReturnType<typeof plan>, part: ReturnType<typeof plan>['parts'][number]) {
  if (part.bytes > maxChunk) fail('too-large', 'OpenClaw cold archive chunk exceeds the read limit');
  if (archive.storage === 'sqlite') {
    const source = part.index === undefined ? table : chunksTable;
    if (!columns(db, source).has('archive_blob')) fail('invalid', 'OpenClaw cold archive has no blob column');
    const row = db.prepare(`SELECT CASE WHEN length(archive_blob)=? THEN archive_blob END AS body
      FROM ${source} WHERE session_id=?${part.index === undefined ? '' : ' AND chunk_index=?'}`)
      .get(part.bytes, archive.id, ...(part.index === undefined ? [] : [part.index]));
    if (!(row?.body instanceof Uint8Array)) fail('missing', 'OpenClaw cold archive blob is missing or has the wrong size');
    return Buffer.from(row.body.buffer, row.body.byteOffset, row.body.byteLength);
  }
  let fd: number;
  try { fd = openSync(coldFile(path, part.name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch { fail('missing', 'OpenClaw cold archive file is missing or unreadable'); }
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size !== part.bytes) fail('invalid', 'OpenClaw cold archive file size differs');
    const data = Buffer.alloc(part.bytes);
    for (let at = 0; at < data.length;) {
      const n = readSync(fd, data, at, data.length - at, at);
      if (!n) fail('conflict', 'OpenClaw cold archive changed while reading');
      at += n;
    }
    return data;
  } finally { closeSync(fd); }
}

export function openClawColdCandidate(db: Db, path: string, row: RecordData) {
  try {
    const archive = plan(db, row);
    const available = archive.parts.every(part => {
      if (part.bytes > maxChunk) return false;
      if (archive.storage === 'file') {
        const info = lstatSync(coldFile(path, part.name));
        return info.isFile() && info.size === part.bytes;
      }
      const source = part.index === undefined ? table : chunksTable;
      return db.prepare(`SELECT length(archive_blob) AS size FROM ${source} WHERE session_id=?${part.index === undefined ? '' : ' AND chunk_index=?'}`)
        .get(archive.id, ...(part.index === undefined ? [] : [part.index]))?.size === part.bytes;
    });
    return { available, bytes: archive.parent.bytes };
  } catch { return { available: false, bytes: 0 }; }
}

export function openClawColdNavigation() {
  const identities = new Map<number, RecordData>(), ids = new Set<string>();
  const active = new Map<number, RecordData>();
  let state: RecordData | undefined, invalid = false;
  return {
    observe(kind: string, row: RecordData | undefined, first: number, last: number, archiveLast: number) {
      if (invalid) return;
      if (!row || typeof row !== 'object' || Array.isArray(row) || first < 0) { invalid = true; return; }
      const inPart = (seq: unknown): seq is number => integer(seq, first) && seq <= last;
      if (kind === 'index') {
        if (state || last !== archiveLast) { invalid = true; return; }
        state = row;
      } else if (kind === 'identity') {
        if (!inPart(row.seq) || typeof row.event_id !== 'string' || !row.event_id ||
          identities.has(row.seq) || ids.has(row.event_id)) { invalid = true; return; }
        identities.set(row.seq, row);
        ids.add(row.event_id);
      } else {
        if (!inPart(row.event_seq) || active.has(row.event_seq)) { invalid = true; return; }
        active.set(row.event_seq, row);
      }
    },
    path(lastSeq: number, entries: ReadonlyMap<number, RecordData>) {
      if (invalid || !state || !integer(state.active_message_count)) return;
      const links = [...active.values()].sort((a, b) => a.active_position - b.active_position);
      const path = openClawIndexedPath(state, links, lastSeq, entries);
      // OpenClaw can track a separate append cursor. Accept only a direct,
      // unambiguous parent chain with the same cursor and selected branch tip.
      if (!path || path.at(-1)?.id !== state.leaf_event_id) return;
      let messages = 0;
      for (const [i, entry] of path.entries()) {
        const link = links[i]!, identity = identities.get(link.event_seq);
        const parent = i ? path[i - 1]!.id : null;
        if (!identity || entry.appendMode === 'side' || identity.event_id !== entry.id || identity.event_type !== entry.type ||
          identity.parent_id !== parent || entry.parentId !== parent ||
          link.message_position !== (Object.hasOwn(entry, 'message') ? messages++ : null)) return;
      }
      return messages === state.active_message_count ? path : undefined;
    },
  };
}

export function* readOpenClawColdEvents(db: Db, path: string, row: RecordData,
  navigation: ReturnType<typeof openClawColdNavigation>) {
  const archive = plan(db, row);
  let remaining = maxDecoded;
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  for (const part of archive.parts) {
    const bytes = partBytes(db, path, archive, part);
    if (sha256(bytes) !== part.digest) fail('invalid', 'OpenClaw cold archive digest mismatch');
    let decoded: Buffer;
    if (!remaining) fail('too-large', 'OpenClaw cold archive exceeds the decoded byte limit');
    try { decoded = zstdDecompressSync(bytes, { maxOutputLength: Math.min(remaining, maxChunk) }); }
    catch { fail('invalid', 'OpenClaw cold archive is not a valid bounded Zstandard payload'); }
    remaining -= decoded.length;
    let header = false, count = 0, raw = -1, first = -1, last = -1;
    for (let at = 0; at < decoded.length;) {
      const newline = decoded.indexOf(10, at);
      const end = newline < 0 ? decoded.length : newline;
      const line = utf8.decode(decoded.subarray(at, end));
      at = end + 1;
      if (!line.trim() && !utf8.decode(decoded.subarray(at)).trim()) break;
      const value = JSON.parse(line);
      if (!header) {
        if (value?.kind !== 'header' || value.version !== 1 || value.sessionId !== archive.id || value.generation !== archive.generation) {
          fail('invalid', 'OpenClaw cold archive identity differs');
        }
        header = true;
      } else if (value?.kind === 'event') {
        const { seq, event_json, created_at } = value.row ?? {};
        if (!integer(seq) || seq <= last || !integer(created_at) || typeof event_json !== 'string' ||
          (!count && part.first !== undefined && seq !== part.first) || ++count > part.count) {
          fail('invalid', 'OpenClaw cold archive event sequence or shape differs');
        }
        if (count === 1) first = seq;
        last = seq;
        raw += Buffer.byteLength(event_json) + 1;
        yield { seq, event_json };
      } else if (['identity', 'active', 'index'].includes(value?.kind)) {
        navigation.observe(value.kind, value.row, first, part.last, archive.parent.last);
      } else if (value?.kind !== 'fts' || !value.row || typeof value.row !== 'object' || Array.isArray(value.row)) {
        fail('invalid', 'Unknown OpenClaw cold archive record');
      }
    }
    if (!header || count !== part.count || raw !== part.raw || last !== part.last) {
      fail('invalid', 'OpenClaw cold archive event totals differ');
    }
  }
}
