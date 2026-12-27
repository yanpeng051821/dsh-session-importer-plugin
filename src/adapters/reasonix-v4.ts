import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { fail } from '../ir/types.ts';
import type { RecordData } from './message-records.ts';

export const reasonixCodec = 'reasonix.session.linear/v4';
export const record = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
export const reasonixStat = (path: string): Promise<BigIntStats | undefined> => lstat(path, { bigint: true }).catch(error => {
  if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  return undefined;
});
export const reasonixStamp = (s: BigIntStats | undefined) => s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const maxFrame = 8 * 1024 * 1024;
const maxLedger = 512 * 1024 * 1024;
const maxPublicBytes = 64 * 1024 * 1024;

export function reasonixJson(bytes: Buffer) {
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { fail('invalid', 'Invalid Reasonix JSON'); }
  if (!record(value)) fail('invalid', 'Invalid Reasonix record');
  return value;
}

async function checkedFile(path: string, max: number) {
  const before = await reasonixStat(path);
  if (!before) return;
  if (!before.isFile() || await realpath(path) !== path) fail('invalid', 'Reasonix source is not a regular local file');
  if (before.size > BigInt(max)) fail('too-large', 'Reasonix source exceeds the read limit');
  const fd = await open(path, flags);
  const check = async () => {
    if (reasonixStamp(before) !== reasonixStamp(await fd.stat({ bigint: true })) ||
        reasonixStamp(before) !== reasonixStamp(await reasonixStat(path))) fail('conflict', 'Reasonix source changed; preview again');
  };
  try { await check(); }
  catch (error) { await fd.close(); throw error; }
  return { fd, check, before };
}

async function exact(fd: NonNullable<Awaited<ReturnType<typeof checkedFile>>>['fd'], size: number, offset: number) {
  const bytes = Buffer.alloc(size);
  for (let pos = 0; pos < size;) {
    const { bytesRead } = await fd.read(bytes, pos, size - pos, offset + pos);
    if (!bytesRead) fail('conflict', 'Reasonix source changed; preview again');
    pos += bytesRead;
  }
  return bytes;
}

export async function readReasonixSmall(path: string, max = 1024 * 1024) {
  const source = await checkedFile(path, max);
  if (!source) return;
  try {
    const bytes = await exact(source.fd, Number(source.before.size), 0);
    await source.check();
    return { bytes, stamp: reasonixStamp(source.before) };
  } finally { await source.fd.close(); }
}

export async function reasonixManifest(path: string) {
  const data = await readReasonixSmall(path);
  if (!data) fail('missing', 'Reasonix manifest is unavailable');
  const m = reasonixJson(data.bytes);
  if (m.schemaVersion !== 4 || m.codec !== reasonixCodec || ![0, 1, 2, 3].includes(m.storageRevision) ||
      m.sessionId !== basename(dirname(path)) || typeof m.createdAt !== 'string' || !Number.isFinite(Date.parse(m.createdAt)) ||
      !['../.content-v1', '.content-v1', undefined, ''].includes(m.contentRoot)) fail('invalid', 'Unsupported or mismatched Reasonix V4 manifest');
  return { ...data, id: m.sessionId as string, created: Date.parse(m.createdAt), localPool: m.contentRoot === '.content-v1' };
}

export async function reasonixCachedTitle(path: string, manifest: Awaited<ReturnType<typeof reasonixManifest>>, log: BigIntStats) {
  const cache = join(dirname(dirname(path)), '.query-cache', manifest.id, 'catalog-metadata.json');
  const stored = await readReasonixSmall(cache);
  if (!stored) return '';
  // The producer writes nanoseconds as a JSON integer, beyond JS's safe integer range.
  const data: unknown = JSON.parse(stored.bytes.toString('utf8'),
    (key: string, value: unknown, context?: { source?: string }) =>
      key === 'logModTimeNs' && context?.source && /^\d+$/.test(context.source) ? BigInt(context.source) : value);
  return record(data) && data.version === 5 && data.codec === reasonixCodec && data.sessionId === manifest.id &&
    typeof data.createdAt === 'string' && Date.parse(data.createdAt) === manifest.created &&
    data.logModTimeNs === log.mtimeNs && data.logSize === Number(log.size) && typeof data.title === 'string' ? data.title : '';
}

const kinds = new Set(['message/complete', 'message/upsert', 'message/retract', 'history/replace', 'legacy/import', 'session/title']);
const projectMessage = (v: unknown): RecordData => {
  if (!record(v) || !['user', 'assistant', 'system', 'tool'].includes(v.role)) fail('invalid', 'Invalid Reasonix message');
  return { id: v.id, role: v.role, content: v.content, raw_content: v.raw_content, createdAt: v.createdAt,
    host_authored: v.host_authored, origin: v.origin, local_only: v.local_only, name: v.name, tool_call_id: v.tool_call_id,
    is_error: v.is_error, thinking: !!(v.reasoning_content || v.reasoning_signature),
    tool_calls: Array.isArray(v.tool_calls) ? v.tool_calls.flatMap(c => record(c)
      ? [{ id: c.id, name: c.name, arguments: c.arguments }] : []) : undefined };
};
export { projectMessage as reasonixMessage };

export async function foldReasonixV4(path: string, manifest: Awaited<ReturnType<typeof reasonixManifest>>) {
  const dir = dirname(path), log = join(dir, 'events.frames');
  const source = await checkedFile(log, maxLedger);
  if (!source) fail('missing', 'Reasonix V4 log is unavailable');
  const bytes = Number(source.before.size);
  const sourceHash = createHash('sha256').update(manifest.bytes);
  let title = '', next = 1, pending: { id: string; count: number; frames: RecordData[]; digest: ReturnType<typeof createHash>; bytes: number } | undefined;
  const slots = new Map<string, RecordData>();
  let anonymous = 0, publicBytes = 0;
  function add(v: unknown, replace: boolean) {
    const msg = projectMessage(v), key = typeof msg.id === 'string' && msg.id ? `id:${msg.id}` : `anonymous:${anonymous++}`;
    if (!replace && slots.has(key)) return;
    publicBytes += Buffer.byteLength(JSON.stringify(msg));
    if (publicBytes > maxPublicBytes || slots.size >= 100_000) fail('too-large', 'Reasonix V4 message history exceeds the read limit');
    slots.set(key, msg);
  }
  async function apply(event: RecordData) {
    if (!kinds.has(event.kind)) return;
    let body: Buffer;
    if (event.payloadRef !== undefined) {
      const ref = event.payloadRef;
      if (!record(ref) || typeof ref.digest !== 'string' || !/^[0-9a-f]{64}$/.test(ref.digest) ||
          !Number.isSafeInteger(ref.bytes) || ref.bytes < 0) fail('invalid', 'Invalid Reasonix content reference');
      const d = ref.digest, pool = join(manifest.localPool ? dir : dirname(dir), '.content-v1');
      const data = await readReasonixSmall(join(pool, 'objects', d.slice(0, 2), d.slice(2, 4), d), 32 * 1024 * 1024);
      if (!data || data.bytes.length !== ref.bytes || createHash('sha256').update(data.bytes).digest('hex') !== d) {
        fail('invalid', 'Reasonix V4 content object does not match its reference');
      }
      body = data.bytes;
    } else {
      if (typeof event.payload !== 'string') fail('invalid', 'Missing Reasonix V4 event body');
      body = Buffer.from(event.payload, 'base64');
      if (body.toString('base64') !== event.payload) fail('invalid', 'Invalid Reasonix V4 event body');
    }
    const data = reasonixJson(body);
    switch (event.kind) {
      case 'message/complete': case 'message/upsert': add(data.message, event.kind === 'message/upsert'); break;
      case 'message/retract':
        if (!Array.isArray(data.messageIds) || data.messageIds.some(id => typeof id !== 'string')) fail('invalid', 'Invalid Reasonix retraction');
        for (const id of data.messageIds) {
          if (id) slots.delete(`id:${id}`);
          else for (const key of slots.keys()) if (key.startsWith('anonymous:')) slots.delete(key);
        }
        break;
      case 'history/replace': case 'legacy/import':
        if (!Array.isArray(data.messages)) fail('invalid', 'Invalid Reasonix replacement history');
        slots.clear(); publicBytes = 0;
        for (const msg of data.messages) add(msg, false);
        break;
      case 'session/title':
        if (typeof data.title !== 'string') fail('invalid', 'Invalid Reasonix title record');
        title = data.title;
    }
  }
  try {
    let offset = 0;
    while (bytes - offset >= 12) {
      const header = await exact(source.fd, 12, offset);
      const length = header.readUInt32BE(4), rawLength = header.readUInt32BE(8);
      if (header.toString('ascii', 0, 4) !== 'RX4F' || !length || !rawLength || length > maxFrame || rawLength > maxFrame) {
        fail('invalid', 'Invalid Reasonix V4 frame');
      }
      if (bytes - offset - 12 < length) break;
      const data = await exact(source.fd, length, offset + 12);
      offset += 12 + length;
      let raw: Buffer;
      try { raw = zstdDecompressSync(data, { maxOutputLength: rawLength }); }
      catch { fail('invalid', 'Invalid Reasonix V4 compressed frame'); }
      if (raw.length !== rawLength) fail('invalid', 'Reasonix V4 frame size mismatch');
      const row = reasonixJson(raw);
      if (row.schemaVersion !== 4 || row.codec !== reasonixCodec) fail('invalid', 'Unsupported Reasonix V4 frame codec');
      switch (row.recordType) {
        case 'batch/begin':
          if (pending || row.firstSeq !== next || typeof row.commitId !== 'string' || !row.commitId ||
              !Number.isSafeInteger(row.eventCount) || row.eventCount < 1 || row.eventCount > 100_000) fail('invalid', 'Invalid Reasonix V4 batch start');
          pending = { id: row.commitId, count: row.eventCount, frames: [],
            digest: createHash('sha256').update(raw).update('\0'), bytes: raw.length };
          break;
        case 'batch/event':
          if (!pending || !record(row.event) || pending.frames.length >= pending.count ||
              row.event.seq !== next + pending.frames.length || typeof row.event.kind !== 'string') fail('invalid', 'Invalid Reasonix V4 batch event');
          if ((pending.bytes += raw.length) > maxPublicBytes) fail('too-large', 'Reasonix V4 batch exceeds the read limit');
          pending.frames.push(kinds.has(row.event.kind) ? row.event : {});
          pending.digest.update(raw).update('\0');
          break;
        case 'batch/end': {
          if (!pending || pending.id !== row.commitId || pending.frames.length !== pending.count ||
              (row.firstSeq !== undefined && row.firstSeq !== next) ||
              (row.eventCount !== undefined && row.eventCount !== pending.count) ||
              row.sha256 !== pending.digest.digest('hex')) fail('invalid', 'Invalid Reasonix V4 batch checksum or boundary');
          for (const event of pending.frames) await apply(event);
          sourceHash.update(row.sha256);
          next += pending.count;
          pending = undefined;
          break;
        }
        default: fail('invalid', 'Unsupported Reasonix V4 frame type');
      }
    }
    await source.check();
    if (manifest.stamp !== reasonixStamp(await reasonixStat(path))) fail('conflict', 'Reasonix manifest changed; preview again');
    return { rows: [...slots.values()], title, sourceHash: sourceHash.digest('hex'),
      updated: Number(source.before.mtimeMs), pending: !!pending || offset !== bytes };
  } finally { await source.fd.close(); }
}
