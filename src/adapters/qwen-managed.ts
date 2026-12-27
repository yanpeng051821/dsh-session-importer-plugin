import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fail, type ExternalSessionRef } from '../ir/types.ts';
import { normalizeTimestamp } from '../ir/normalize.ts';
import { recordText, sessionFromRecords, type RecordData } from './message-records.ts';
import { isQwenInjectedPart, qwenActiveContext, qwenBranchCheckpoint } from './qwen-context.ts';

const headerType = 'managed_session_header_v1';
const eventType = 'managed_session_event_v1';
const commitType = 'managed_session_commit_v1';
const snapshotType = 'managed_session_snapshot_base_v1';
const snapshotFormat = 'qwen-managed-local-journal-snapshot/1';
const manifestKind = 'managed-local-journal-snapshot';
const pageKind = 'managed-local-journal-snapshot-page';
const maxJournal = 64 * 1024 * 1024;
const maxBody = 16 * 1024 * 1024;
const digestPattern = /^[a-f0-9]{64}$/;
const segmentPattern = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,255}$/;
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const isObject = (value: unknown): value is RecordData => !!value && typeof value === 'object' && !Array.isArray(value);
const managedError = (detail: string): never => fail('invalid', `Qwen managed journal: ${detail}`);

function canonical(value: unknown, depth = 0): string {
  if (depth > 60) managedError('transaction structure exceeds the reader limit.');
  if (Array.isArray(value)) return `[${value.map(item => canonical(item, depth + 1)).join(',')}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().map(key =>
    `${JSON.stringify(key)}:${canonical(value[key], depth + 1)}`).join(',')}}`;
  if (typeof value === 'number' && !Number.isFinite(value)) managedError('non-finite transaction value.');
  return JSON.stringify(value);
}

function parse(text: string): RecordData {
  let record: unknown;
  try { record = JSON.parse(text); } catch { return managedError('invalid JSON record.'); }
  return isObject(record) ? record : managedError('invalid record shape.');
}

function supportedHeader(row: RecordData, id: string) {
  const data = row.managedSession;
  const key = data?.sessionKey;
  return row.type === 'system' && row.sessionId === id && data?.engine === 'managed' && data?.formatVersion === 1 &&
    (data.minimumReader === undefined || ['managed-session/1', 'managed-session/2', 'managed-session/3'].includes(data.minimumReader)) &&
    data.baseTranscriptProof === undefined && isObject(key) && Object.keys(key).length === 3 &&
    key.sessionId === id && typeof key.tenantId === 'string' && !!key.tenantId &&
    typeof key.workspaceId === 'string' && !!key.workspaceId;
}

export const isQwenManaged = (rows: RecordData[]) => rows.some(row =>
  [headerType, eventType, commitType, snapshotType].includes(row.subtype));

export function qwenManagedHead(rows: RecordData[], id: string) {
  const header = rows.find(row => row.subtype === headerType);
  const base = rows.find(row => row.subtype === snapshotType);
  return {
    header,
    bodyAvailable: !!header && supportedHeader(header, id) &&
      (header.managedSession.minimumReader === 'managed-session/2' ? validBase(base, header, id) : !base),
  };
}

function validBase(base: RecordData | undefined, header: RecordData, id: string) {
  const body = base?.managedSessionSnapshot;
  return base?.type === 'system' && base.sessionId === id && typeof base.uuid === 'string' && !!base.uuid &&
    typeof header.uuid === 'string' && !!header.uuid && base.parentUuid === header.uuid &&
    body?.format === snapshotFormat && isObject(body.sessionKey) &&
    canonical(body.sessionKey) === canonical(header.managedSession.sessionKey) &&
    typeof body.manifest?.digest === 'string' && body.manifest.resourceId === body.manifest.digest;
}

function runtimeBase(file: string) {
  const parent = dirname(file);
  const chats = basename(parent) === 'archive' ? dirname(parent) : parent;
  const projects = dirname(dirname(chats));
  if (basename(chats) !== 'chats' || basename(projects) !== 'projects') {
    managedError('expected the native projects/<project>/chats layout.');
  }
  return dirname(projects);
}

function* completeLines(bytes: Buffer) {
  let start = 0;
  for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, start)) {
    if (end - start > 2 * 1024 * 1024) managedError('record exceeds the reader limit.');
    const line = bytes.toString('utf8', start, end);
    start = end + 1;
    yield { line, end: start };
  }
}

type ScannedPrefix = {
  header: RecordData; events: RecordData[]; committed: number; digest: string | null;
  lastUuid: unknown; skippedTail: boolean;
};

function scan(bytes: Buffer, id: string, base?: ScannedPrefix): ScannedPrefix {
  const torn = bytes.length > 0 && bytes.at(-1) !== 10;
  let header = base?.header;
  let committed = base?.committed ?? 0, digest = base?.digest ?? null, lastUuid = base?.lastUuid;
  let pending: RecordData[] = [];
  const events: RecordData[] = base?.events ?? [];
  let key = header ? canonical(header.managedSession.sessionKey) : '';
  for (const { line } of completeLines(bytes)) {
    const record = parse(line);
    const data = record.managedSession;
    if (record.subtype === headerType) {
      if (header || !supportedHeader(record, id)) managedError('invalid, foreign or unsupported managed header.');
      header = record;
      key = canonical(data.sessionKey);
      continue;
    }
    if (!header && record.subtype === 'session_execution_engine' && record.sessionId === id && record.systemPayload?.engine === 'managed') continue;
    if (!header || record.sessionId !== id || record.type !== 'system' || !isObject(data)) managedError('invalid managed journal envelope.');
    if (record.subtype === eventType) {
      if (data.v !== 1 || !isObject(data.sessionKey) || canonical(data.sessionKey) !== key ||
        data.sequence !== committed + pending.length + 1 || !isObject(data.payload) || typeof data.kind !== 'string') {
        managedError('event identity, sequence or payload differs.');
      }
      if (pending.length >= 4096) managedError('transaction exceeds the reader limit.');
      pending.push(data);
    } else if (record.subtype === commitType) {
      if (!pending.length || data.eventCount !== pending.length || data.firstSequence !== committed + 1 ||
        data.lastSequence !== committed + pending.length || data.previousCommitDigest !== digest ||
        !digestPattern.test(data.contentDigest ?? '') || data.eventsDigest !== sha256(canonical(pending))) {
        managedError('commit chain, range or event digest differs.');
      }
      for (const event of pending) events.push(event);
      pending = [];
      committed = data.lastSequence;
      digest = sha256(canonical(data));
      lastUuid = record.uuid;
    } else managedError('unknown record in the logical journal.');
  }
  return { header: header ?? managedError('no complete supported header.'), events, committed, digest, lastUuid,
    skippedTail: torn || pending.length > 0 };
}

async function readResource(root: string, ref: unknown, kinds: readonly string[]) {
  if (!isObject(ref) || typeof ref.resourceId !== 'string' || !segmentPattern.test(ref.resourceId) ||
    !kinds.includes(ref.kind) || ref.schemaVersion !== 1 || typeof ref.digest !== 'string' || !digestPattern.test(ref.digest) ||
    !Number.isSafeInteger(ref.byteLength) || ref.byteLength < 1 || ref.byteLength > maxBody) {
    return managedError('invalid or unsupported message resource reference.');
  }
  const file = join(root, ref.kind, ref.resourceId);
  const resolved = await realpath(file).catch(() => managedError('referenced message resource is unavailable.'));
  if (resolved !== file) managedError('symbolic links in the resource store are not supported.');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size !== ref.byteLength) managedError('message resource size differs.');
    const bytes = Buffer.alloc(info.size);
    const { bytesRead } = await handle.read({ buffer: bytes, position: 0 });
    if (bytesRead !== info.size || sha256(bytes) !== ref.digest) managedError('message resource length or digest differs.');
    return bytes;
  } finally { await handle.close(); }
}

function journalHeader(bytes: Buffer) {
  let before = 0;
  for (const { line, end } of completeLines(bytes)) {
    const record = parse(line);
    if (record.subtype === headerType) return { record, start: before, end };
    if (record.subtype !== 'session_execution_engine') break;
    before = end;
  }
  return managedError('no complete supported header.');
}

async function readJournal(bytes: Buffer, root: string, id: string) {
  const physical = journalHeader(bytes);
  if (physical.record.managedSession?.minimumReader !== 'managed-session/2') {
    return { ...scan(bytes, id), sourceHash: sha256(bytes) };
  }
  const next = completeLines(bytes.subarray(physical.end)).next();
  if (next.done) return managedError('snapshot base is incomplete.');
  const base = parse(next.value.line);
  if (!supportedHeader(physical.record, id) || base.subtype !== snapshotType || !validBase(base, physical.record, id)) {
    return managedError('snapshot base does not match the session header.');
  }
  const body = base.managedSessionSnapshot;
  const manifest = parse((await readResource(root, body.manifest, [manifestKind])).toString('utf8'));
  if (manifest.format !== snapshotFormat || !isObject(manifest.sessionKey) ||
    canonical(manifest.sessionKey) !== canonical(physical.record.managedSession.sessionKey) ||
    !Array.isArray(manifest.pages) || !manifest.pages.length || manifest.pages.length > 4096 ||
    !Number.isSafeInteger(manifest.byteLength) || manifest.byteLength < 1 ||
    !Number.isSafeInteger(manifest.committedSequence) || manifest.committedSequence < 1 ||
    typeof manifest.lastRecordUuid !== 'string' || !manifest.lastRecordUuid) {
    return managedError('invalid snapshot manifest.');
  }
  const tail = bytes.subarray(physical.end + next.value.end);
  if (manifest.byteLength + tail.length > maxJournal) return managedError('logical journal exceeds the reader limit.');
  const prefix = Buffer.alloc(manifest.byteLength);
  let offset = 0;
  for (const ref of manifest.pages) {
    if (!isObject(ref) || typeof ref.digest !== 'string' || ref.resourceId !== ref.digest ||
      !Number.isSafeInteger(ref.byteLength) || ref.byteLength < 1 || offset + ref.byteLength > prefix.length) {
      return managedError('invalid snapshot page reference.');
    }
    const page = await readResource(root, ref, [pageKind]);
    page.copy(prefix, offset);
    offset += page.length;
  }
  if (offset !== prefix.length || sha256(prefix) !== manifest.digest) return managedError('snapshot prefix length or digest differs.');
  const original = journalHeader(prefix);
  if (original.record.managedSession?.minimumReader === 'managed-session/2') {
    return managedError('snapshot pages must contain a self-contained committed prefix.');
  }
  const normalized = { ...original.record, managedSession: { ...original.record.managedSession, minimumReader: 'managed-session/2' } };
  if (!prefix.subarray(0, original.start).equals(bytes.subarray(0, physical.start)) ||
    canonical(normalized) !== canonical(physical.record)) return managedError('snapshot ownership prefix differs.');
  const saved = scan(prefix, id);
  if (saved.skippedTail || saved.committed !== manifest.committedSequence ||
    saved.digest !== manifest.lastCommitDigest || saved.lastUuid !== manifest.lastRecordUuid) {
    return managedError('snapshot commit proof differs.');
  }
  return { ...scan(tail, id, saved), sourceHash: createHash('sha256').update(prefix).update(tail).digest('hex') };
}

async function readBody(root: string, ref: RecordData, kind: string) {
  let bytes = await readResource(root, ref, [kind, 'managed-message-chunks']);
  if (ref.kind === 'managed-message-chunks') {
    const { parts } = parse(bytes.toString('utf8'));
    if (!Array.isArray(parts) || !parts.length || parts.length > 1024) managedError('invalid message chunk manifest.');
    let size = 0;
    const chunks: Buffer[] = [];
    for (const part of parts) {
      if (!Number.isSafeInteger(part?.byteLength) || part.byteLength < 1 || part.byteLength > 60 * 1024) managedError('invalid message chunk size.');
      size += part.byteLength;
      if (size > maxBody) managedError('message exceeds the reader limit.');
      chunks.push(await readResource(root, part, ['managed-message-part']));
    }
    bytes = Buffer.concat(chunks);
  }
  return { record: parse(bytes.toString('utf8')), size: bytes.length };
}

const knownRuntime = new Set([
  'input.accepted', 'wake.requested', 'activation.changed', 'model.attempt', 'tool.intent', 'action.changed',
  'tool.receipt', 'tool.measured', 'cancel.requested', 'config.bound', 'lifecycle.changed', 'domain.committed',
  'message.delta', 'operation.replayed', 'hosted.batch.planned', 'hosted.cleanup', 'turn.settled',
]);

// Hosted retries retract their streamed prefix, not a finalized message.
// Stream deltas are never imported; only a proven delta-only retraction can
// leave the saved model continuation eligible.
function deltaOnlyRetractions(events: readonly RecordData[]) {
  const deltas = new Map<string, { turnId: string; from: number; through: number }>();
  const retracted = new Set<string>(), finalized = new Set<string>();
  for (const { kind, sequence, payload } of events) {
    const { messageId, turnId } = payload;
    if (kind === 'message.committed') {
      if (retracted.has(messageId)) return false;
      finalized.add(messageId);
      deltas.delete(messageId);
    } else if (kind === 'message.delta') {
      if (payload.role !== 'assistant' || typeof messageId !== 'string' || !messageId ||
        typeof turnId !== 'string' || !turnId || typeof payload.text !== 'string') return false;
      if (retracted.has(messageId)) return false;
      if (finalized.has(messageId)) continue;
      const prior = deltas.get(messageId);
      if (prior && prior.turnId !== turnId) return false;
      deltas.set(messageId, { turnId, from: prior?.from ?? sequence, through: sequence });
    } else if (kind === 'message.retracted') {
      const span = deltas.get(messageId);
      const { fromSequence, throughSequence, sourceBootId, sourceEventEpoch } = payload;
      const bounded = ['throughSequence', 'sourceBootId', 'sourceEventEpoch'].some(key => Object.hasOwn(payload, key));
      if (!span || finalized.has(messageId) || span.turnId !== turnId || span.from !== fromSequence ||
        (bounded && (span.through !== throughSequence || typeof sourceBootId !== 'string' || !sourceBootId ||
          typeof sourceEventEpoch !== 'string' || !sourceEventEpoch))) return false;
      retracted.add(messageId);
      deltas.delete(messageId);
    }
  }
  return true;
}

export async function readQwenManaged(ref: ExternalSessionRef) {
  if (!/^[a-f0-9-]{32,36}$/i.test(ref.sessionId) || basename(ref.sourcePath, '.jsonl') !== ref.sessionId) {
    return managedError('selected transcript identity differs.');
  }
  const nativePath = await realpath(ref.sourcePath);
  const root = join(runtimeBase(nativePath), 'resources', ref.sessionId);
  const handle = await open(nativePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxJournal) managedError('journal exceeds the reader limit or is not a regular file.');
    const bytes = Buffer.alloc(info.size);
    if ((await handle.read({ buffer: bytes, position: 0 })).bytesRead !== bytes.length) managedError('source changed during read.');
    const { events, header, skippedTail, sourceHash } = await readJournal(bytes, root, ref.sessionId);
    const archive: RecordData[] = [], model: RecordData[] = [];
    const ids = new Set<string>();
    const checkpoints = new Map<string, number>();
    const safeContext = !events.some(event => event.kind === 'message.retracted') || deltaOnlyRetractions(events);
    let size = 0, titleRef: unknown;
    for (const event of events) {
      const payload = event.payload;
      if (event.kind === 'checkpoint.committed') {
        const branch = payload.stateRef?.kind === 'managed-branch-checkpoint';
        if ((!branch && payload.stateRef?.kind !== 'managed-checkpoint') || payload.stateRef?.schemaVersion !== 1) {
          managedError('branch or unknown checkpoint requires a different reader.');
        }
        const { checkpointId, coveredSequence, previousCheckpointId } = payload;
        const previous = checkpoints.get(previousCheckpointId);
        if (typeof checkpointId !== 'string' || !checkpointId || checkpoints.has(checkpointId) ||
          !Number.isSafeInteger(coveredSequence) || coveredSequence < 0 || coveredSequence >= event.sequence ||
          (previousCheckpointId !== null && (previous === undefined || previous > coveredSequence)) ||
          (branch && (coveredSequence !== event.sequence - 1 || payload.boundary !== null))) {
          managedError('invalid checkpoint coverage or predecessor.');
        }
        if (branch) {
          const body = await readResource(root, payload.stateRef, ['managed-branch-checkpoint']);
          size += body.length;
          if (size > maxJournal) managedError('projected history exceeds the reader limit.');
          const record = parse(body.toString('utf8'));
          if (record.uuid !== checkpointId || record.sessionId !== ref.sessionId || ids.has(checkpointId) ||
            typeof record.cwd !== 'string' || typeof record.version !== 'string' ||
            typeof record.timestamp !== 'string' || !Number.isFinite(Date.parse(record.timestamp)) ||
            !qwenBranchCheckpoint(record)) managedError('invalid committed branch checkpoint identity or payload.');
          ids.add(checkpointId);
        }
        checkpoints.set(checkpointId, event.sequence);
        continue;
      }
      if (event.kind === 'message.retracted') continue;
      if (event.kind === 'domain.committed' && payload.domain === 'session_metadata') {
        titleRef = payload.recordRef;
        continue;
      }
      const compaction = event.kind === 'context.compacted';
      if (event.kind !== 'message.committed' && !compaction) {
        if (!knownRuntime.has(event.kind)) managedError('unknown committed event kind.');
        continue;
      }
      const loaded = await readBody(root, compaction ? payload.summaryRef : payload.contentRef,
        compaction ? 'managed-compaction-summary' : 'managed-message');
      const record = loaded.record;
      size += loaded.size;
      if (size > maxJournal) managedError('projected history exceeds the reader limit.');
      if (record.sessionId !== ref.sessionId || typeof record.uuid !== 'string' || !record.uuid ||
        typeof record.timestamp !== 'string' || typeof record.cwd !== 'string' || typeof record.version !== 'string' ||
        ids.has(record.uuid)) managedError('message identity differs or repeats.');
      if (!compaction && (payload.messageId !== record.uuid || payload.role !== record.type || payload.parentMessageId !== record.parentUuid)) {
        managedError('committed event does not match message identity.');
      }
      ids.add(record.uuid);
      if (record.isSidechain || record.subtype === 'branch_checkpoint') managedError('branch record requires a different reader.');
      model.push(record);
      if (compaction) {
        if (payload.compactionId !== record.uuid || !Number.isSafeInteger(payload.fromSequence) ||
          !Number.isSafeInteger(payload.toSequence) || payload.fromSequence < 1 ||
          payload.toSequence < payload.fromSequence || payload.toSequence >= event.sequence ||
          record.type !== 'system' || record.subtype !== 'chat_compression' || !Array.isArray(record.systemPayload?.compressedHistory)) {
          managedError('invalid compaction resource.');
        }
        // The saved compacted request contains more than a summary. Keep it out of the archive.
        continue;
      }
      if (['user', 'assistant', 'tool_result'].includes(record.type)) {
        if (record.subtype === 'goal_runtime') continue;
        if (record.subtype !== undefined && !['mid_turn_user_message', 'code_mode_tool_result'].includes(record.subtype)) {
          managedError('unknown committed message subtype.');
        }
        const { subtype: _, ...row } = record;
        if (!isObject(row.message) || !Array.isArray(row.message.parts) ||
          row.message.role !== (row.type === 'assistant' ? 'model' : 'user') ||
          row.message.parts.some((part: unknown) => !isObject(part))) managedError('unsupported committed message content.');
        row.message = { ...row.message, parts: row.message.parts.filter((part: RecordData) => !isQwenInjectedPart(part)) };
        if (row.type === 'tool_result' && row.message?.role === 'user') {
          row.message = { ...row.message, parts: row.message.parts?.filter((part: RecordData) => part?.functionResponse) };
        }
        archive.push(row);
      } else if (record.type !== 'system') managedError('unknown committed message type.');
    }
    const activeContext = safeContext ? qwenActiveContext(model, 'native-resume') : undefined;
    const first = archive.find(row => row.type === 'user' && recordText(row.message).trim());
    if (!first && !archive.some(row => row.type === 'assistant' && recordText(row.message).trim())) managedError('no committed public messages.');
    const metadata = titleRef === undefined ? undefined :
      parse((await readResource(root, titleRef, ['managed-session_metadata'])).toString('utf8'));
    const title = typeof metadata?.title === 'string' ? metadata.title.trim() : undefined;
    const session = await sessionFromRecords({
      agent: ref.agentId, id: ref.sessionId, path: nativePath, title,
      cwd: ref.workspacePath ?? first?.cwd ?? header.cwd, created: normalizeTimestamp(header.timestamp, info.birthtimeMs),
      updated: info.mtimeMs, rows: archive, warnings: [
        ...(skippedTail ? ['Uncommitted Qwen record tail omitted.'] : []),
        ...(!safeContext ? ['Qwen stream retraction could not be verified; native continuation is unavailable.'] : []),
      ],
    });
    const after = await stat(nativePath);
    if (info.ino !== after.ino || info.size !== after.size || info.mtimeMs !== after.mtimeMs || info.ctimeMs !== after.ctimeMs) {
      fail('conflict', 'Qwen managed source changed; preview again');
    }
    return { ...session, sourcePath: ref.sourcePath, sourceHash, ...(activeContext ? { activeContext } : {}) };
  } finally { await handle.close(); }
}
