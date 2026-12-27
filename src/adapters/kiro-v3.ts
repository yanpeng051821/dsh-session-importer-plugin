import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath, type FileHandle } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { cleanTitleText, normalizeTimestamp, truncateTitle } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef } from '../ir/types.ts';
import { kiroV3Context, type KiroReplayRow } from './kiro-v3-context.ts';
import { fromCwd } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { readHeadLines, walkFiles } from './utils.ts';

export const kiroV3SessionName = /^(?:sess_)?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const kiroMetadataLimit = 1024 * 1024;
export const kiroBodyLimit = 256 * 1024 * 1024;
const eventTextLimit = 16 * 1024 * 1024;
const stamp = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const decoder = () => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const object = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const text = (v: unknown) => typeof v === 'string' && v.trim() ? v : undefined;
const timestamp = (value: unknown) => typeof value === 'string' || typeof value === 'number' ? value : undefined;
const subName = /^[a-zA-Z0-9_-]{1,128}\.jsonl$/;

export function isKiroV3Metadata(path: string) {
  return basename(path) === 'session.json' && kiroV3SessionName.test(basename(dirname(path)));
}

function subId(path: string) {
  const name = basename(path);
  const id = basename(name, '.jsonl');
  return subName.test(name) && !id.toLowerCase().startsWith('sess_') ? id : undefined;
}

export function isKiroV3SubExecution(path: string) {
  const dir = dirname(path);
  return basename(dir) === 'sub-executions' && isKiroV3Metadata(join(dirname(dir), 'session.json')) && !!subId(path);
}

async function openRecorded(path: string, limit: number): Promise<FileHandle> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') fail('missing', 'Kiro V3 source file is missing');
    throw error;
  });
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) fail('invalid', 'Kiro V3 requires regular files');
    if (stat.size > limit) fail('too-large', 'Kiro V3 source file exceeds its read limit');
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function readMetadata(path: string, id: string) {
  if (!isKiroV3Metadata(path) || basename(dirname(path)) !== id) fail('invalid', 'Invalid Kiro V3 source location');
  const handle = await openRecorded(path, kiroMetadataLimit);
  try {
    const info = await handle.stat({ bigint: true });
    if (info.size > BigInt(kiroMetadataLimit)) fail('too-large', 'Kiro V3 metadata exceeds its read limit');
    const raw = Buffer.alloc(Number(info.size) + 1);
    let size = 0;
    while (size < raw.length) {
      const { bytesRead } = await handle.read(raw, size, raw.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > kiroMetadataLimit) fail('too-large', 'Kiro V3 metadata exceeds its read limit');
    if (BigInt(size) !== info.size || stamp(info) !== stamp(await handle.stat({ bigint: true }))) {
      fail('conflict', 'Kiro V3 metadata changed while reading');
    }
    return { ...parseKiroV3Metadata(raw.subarray(0, size), id, Number(info.birthtimeMs), Number(info.mtimeMs)), stamp: stamp(info) };
  } finally { await handle.close(); }
}

export function parseKiroV3Metadata(raw: Uint8Array, id?: string, created = 0, updated = 0) {
  let meta;
  try { meta = object(JSON.parse(decoder().decode(raw))); }
  catch { fail('invalid', 'Invalid Kiro V3 session metadata'); }
  if (typeof meta?.id !== 'string' || !kiroV3SessionName.test(meta.id)) fail('invalid', 'Invalid Kiro V3 session identity');
  if (id !== undefined && meta.id !== id) fail('conflict', 'Kiro V3 metadata names another session');
  if (meta.schemaVersion !== '1.0.0' || (meta.dataModelVersion !== undefined && meta.dataModelVersion !== 1)) {
    fail('invalid', 'Unsupported Kiro V3 session metadata version');
  }
  const cwd = Array.isArray(meta.workspacePaths)
    ? meta.workspacePaths.find((p): p is string => typeof p === 'string' && isAbsolute(p)) : undefined;
  return { id: meta.id, cwd, title: truncateTitle(cleanTitleText(text(meta.title))),
    created: normalizeTimestamp(timestamp(meta.createdAt), created), updated: normalizeTimestamp(timestamp(meta.lastModifiedAt), updated) };
}

function publicMessage(payload: Record<string, unknown>) {
  if ((payload.type !== 'user' && payload.type !== 'assistant') ||
      payload.syntheticUserMessageReason != null || object(object(payload._meta)?.kiro)?.syntheticUserMessageReason != null ||
      payload.source === 'steer' || payload.hidden === true || payload.reasoning === true ||
      (payload.operationType != null && !['text', 'say', 'Say', 'Print'].includes(String(payload.operationType)))) return;
  return text(payload.content);
}

function replayRow(id: string, payload: Record<string, unknown>): KiroReplayRow {
  if (payload.type === 'tombstone' && payload.kind === 'summarization' &&
    text(payload.effectiveFromMessageId)) return { id, kind: payload.kind, target: payload.effectiveFromMessageId as string };
  if (payload.type === 'assistant' && payload.operationType === 'Summary' && text(payload.content) &&
    payload.summaryKind !== 'model_handoff') return { id, kind: 'summary', text: payload.content as string,
      executionId: text(payload.executionId) };
  const content = publicMessage(payload);
  if (content && (payload.type === 'user' || payload.type === 'assistant')) return { id, kind: payload.type, text: content };
  if (['turn_start', 'turn_end', 'usage_summary', 'system'].includes(String(payload.type)) ||
    (payload.type === 'assistant' && payload.operationType === 'Reasoning') ||
    (payload.type === 'session_metadata' && payload.key !== 'modelFallback')) return { id, kind: 'inert' };
  return { id, kind: 'unsupported' };
}

function evidenceRow(payload: Record<string, unknown>, time: unknown): RecordData | undefined {
  const content = publicMessage(payload);
  if (content) return { role: payload.type, content, timestamp: time };
  const callId = text(payload.toolCallId);
  if (payload.type === 'tool_call' && callId && text(payload.toolName) && object(payload.args) &&
      (payload.status === undefined || payload.status === 'requested' || payload.status === 'pending') &&
      payload.supersededRoundOf === undefined) {
    return { role: 'assistant', timestamp: time,
      content: [{ type: 'tool_use', id: callId, name: payload.toolName, input: payload.args }] };
  }
  if (payload.type === 'tool_result' && callId && typeof payload.success === 'boolean' && typeof payload.content === 'string' &&
    payload.supersededRoundOf === undefined && object(payload.metadata)?.reverted !== true) {
    return { role: 'tool', timestamp: time,
      content: [{ type: 'tool_result', tool_use_id: callId, content: payload.content, is_error: !payload.success }] };
  }
  if ((payload.type === 'compaction' || payload.type === 'summarization') && text(payload.summary)) {
    return { type: 'compaction', summary: payload.summary, sourceBoundary: true, timestamp: time };
  }
  if (payload.type === 'assistant' && payload.operationType === 'Summary' && text(payload.content)) {
    return { type: 'compaction', summary: payload.content, sourceBoundary: true, timestamp: time };
  }
}

export async function parseKiroV3Transcript(source: AsyncIterable<Buffer>, childIds?: ReadonlySet<string>) {
  const hash = createHash('sha256');
  let bytes = 0;
  const rows: RecordData[] = [];
  let replay: KiroReplayRow[] | undefined = childIds ? undefined : [];
  let users = 0;
  let firstTitle: string | undefined;
  let firstAt: number | undefined;
  const spawns = new Map<string, string | null>();
  const seenCalls = new Set<string>(), seenResults = new Set<string>();
  const positions = new Map<string, number>(), identities = new Set<string>();
  const timeline: Array<{ id?: string; user: boolean; archiveAt: number }> = [];
  let ambiguousIdentity = false, rewound = false;

  function applyRevert(target: unknown) {
    const cut = typeof target === 'string' ? positions.get(target) : undefined;
    if (ambiguousIdentity || cut === undefined || !timeline[cut]?.user) {
      fail('invalid', 'Kiro V3 checkpoint revert has no unique public user anchor');
    }
    rows.length = timeline[cut]!.archiveAt;
    if (replay) replay.length = cut;
    while (timeline.length > cut) {
      const id = timeline.pop()?.id;
      if (id) positions.delete(id);
    }

    // The native checkpoint reader drops open tool calls left before the cut.
    const retainedResults = new Set(rows.flatMap(row => row.role === 'tool' ? [row.content[0].tool_use_id] : []));
    const newOffsets = new Map<number, number>();
    let next = 0;
    seenCalls.clear();
    seenResults.clear();
    users = 0;
    for (const [index, row] of rows.entries()) {
      newOffsets.set(index, next);
      const callId = Array.isArray(row.content) && row.content[0]?.type === 'tool_use' ? row.content[0].id : undefined;
      if (callId && !retainedResults.has(callId)) continue;
      if (callId) seenCalls.add(callId);
      if (row.role === 'tool') seenResults.add(row.content[0].tool_use_id);
      if (row.role === 'user') users++;
      rows[next++] = row;
    }
    for (const entry of timeline) entry.archiveAt = newOffsets.get(entry.archiveAt) ?? next;
    rows.length = next;
    rewound = true;
  }

  function addLine(line: string) {
    if (line.length > eventTextLimit) fail('too-large', 'Kiro V3 event exceeds the text read limit');
    if (!line.trim()) return;
    let event;
    try { event = object(JSON.parse(line)); }
    catch { fail('invalid', 'Invalid Kiro V3 transcript JSON; refusing a partial import'); }
    const payload = object(event?.payload);
    if (!payload || typeof payload.type !== 'string') fail('invalid', 'Invalid Kiro V3 event envelope');
    if (childIds) {
      const at = timestamp(event?.timestamp);
      if (at !== undefined) firstAt ??= normalizeTimestamp(at, 0) || undefined;
      if (!users && payload.type === 'user') {
        const prompt = publicMessage(payload);
        if (prompt) {
          firstTitle = truncateTitle(cleanTitleText(prompt.slice(0, 4096)));
          users++;
        }
      }
      if (payload.type === 'sub_agent_start' && typeof payload.subSessionId === 'string' &&
          childIds.has(payload.subSessionId)) {
        const id = payload.subSessionId;
        if (text(payload.parentExecutionId)) {
          spawns.set(id, spawns.has(id) ? null : truncateTitle(cleanTitleText(text(payload.subAgentName)?.slice(0, 4096))));
        }
      }
      return;
    }
    const id = text(event?.id);
    const duplicate = !!id && identities.has(id);
    ambiguousIdentity ||= !id || duplicate;
    if (id) identities.add(id);
    if (rewound && ambiguousIdentity) fail('invalid', 'Kiro V3 checkpoint revert has ambiguous event identities');
    if (payload.type === 'checkpoint_revert') fail('invalid', 'Unsupported Kiro V3 checkpoint revert envelope');
    if (payload.type === 'tombstone' && payload.kind === 'checkpoint_revert') {
      applyRevert(payload.effectiveFromMessageId);
      return;
    }
    if (id) positions.set(id, timeline.length);
    timeline.push({ id, user: payload.type === 'user' && !!publicMessage(payload), archiveAt: rows.length });
    if (replay) {
      const projected = replayRow(id ?? '', payload);
      if (projected.kind === 'unsupported' || !projected.id || replay.length >= 250_000) replay = undefined;
      else replay.push(projected);
    }
    const row = evidenceRow(payload, timestamp(event?.timestamp));
    if (!row) return;
    if (row.role === 'user') users++;
    if (payload.type === 'tool_call' || payload.type === 'tool_result') {
      const callId = payload.toolCallId as string;
      const seen = payload.type === 'tool_call' ? seenCalls : seenResults;
      if (seen.has(callId)) fail('invalid', 'Duplicate Kiro V3 tool record; cannot pair results safely');
      seen.add(callId);
    }
    rows.push(row);
  }
  const utf8 = decoder();
  let pending = '';
  function decode(chunk?: Uint8Array) {
    try { return utf8.decode(chunk, { stream: chunk !== undefined }); }
    catch { fail('invalid', 'Invalid UTF-8 in Kiro V3 transcript'); }
  }
  for await (const chunk of source) {
    hash.update(chunk);
    bytes += chunk.length;
    if (bytes > kiroBodyLimit) fail('too-large', 'Kiro V3 transcript exceeds its read limit');
    const lines = decode(chunk).split('\n');
    pending += lines[0]!;
    if (pending.length > eventTextLimit) fail('too-large', 'Kiro V3 event exceeds the text read limit');
    if (lines.length === 1) continue;
    addLine(pending);
    for (let i = 1; i < lines.length - 1; i++) addLine(lines[i]!);
    pending = lines.at(-1)!;
  }
  addLine(pending + decode());
  if (!users && !childIds) fail('missing', 'Kiro V3 source has no saved public user messages');
  return { rows, hash: hash.digest('hex'), bytes, activeContext: replay && kiroV3Context(replay, rewound),
    hasPrompt: users > 0, firstTitle, firstAt, spawns };
}

async function readTranscript(path: string, childIds?: ReadonlySet<string>) {
  const handle = await openRecorded(path, kiroBodyLimit);
  try {
    const info = await handle.stat({ bigint: true });
    if (info.size > BigInt(kiroBodyLimit)) fail('too-large', 'Kiro V3 transcript exceeds its read limit');
    const source = handle.createReadStream({ autoClose: false, start: 0, end: Math.max(0, Number(info.size) - 1) });
    try {
      const parsed = await parseKiroV3Transcript(source, childIds);
      if (BigInt(parsed.bytes) !== info.size || stamp(info) !== stamp(await handle.stat({ bigint: true }))) {
        fail('conflict', 'Kiro V3 transcript changed while reading; preview again');
      }
      return { ...parsed, stamp: stamp(info), mtime: Number(info.mtimeMs), birthtime: Number(info.birthtimeMs) };
    } finally { source.destroy(); }
  } finally { await handle.close(); }
}

async function assertUnchanged(files: ReadonlyArray<readonly [string, string]>) {
  for (const [file, previous] of files) {
    const info = await lstat(file, { bigint: true }).catch(() => undefined);
    if (!info?.isFile() || stamp(info) !== previous) fail('conflict', 'Kiro V3 source changed while reading; preview again');
  }
}

export async function readKiroV3(ref: ExternalSessionRef) {
  const metadataPath = ref.sourcePath;
  const folder = dirname(metadataPath);
  const canonicalFolder = await realpath(folder);
  const canonicalParent = await realpath(dirname(folder));
  if (canonicalFolder !== join(canonicalParent, basename(folder))) fail('invalid', 'Kiro V3 session directory must not be a symbolic link');
  const meta = await readMetadata(metadataPath, ref.sessionId);
  const path = join(folder, 'messages.jsonl');
  const transcript = await readTranscript(path);
  await assertUnchanged([[metadataPath, meta.stamp], [path, transcript.stamp]]);
  return kiroV3Canonical(ref, meta, transcript);
}

export async function kiroV3Canonical(ref: ExternalSessionRef, meta: ReturnType<typeof parseKiroV3Metadata>,
  transcript: Awaited<ReturnType<typeof parseKiroV3Transcript>>) {
  const sourceHash = createHash('sha256').update(JSON.stringify(['kiro-v3', transcript.hash, meta.cwd, meta.title,
    meta.created, meta.updated, !!transcript.activeContext])).digest('hex');
  const session = await sessionFromRecords({ agent: ref.agentId, id: ref.sessionId, path: ref.sourcePath, cwd: meta.cwd,
    title: meta.title, created: meta.created, updated: meta.updated, rows: transcript.rows, sourceHash,
    warnings: [transcript.activeContext ? 'Kiro V3 continuation uses a verified public text projection.' :
      'Kiro V3 public transcript only. No verified source continuation window; context may use a bounded archive excerpt.'] });
  return transcript.activeContext ? { ...session, activeContext: transcript.activeContext } : session;
}

async function inspectSubExecutions(metadataPath: string, rootId: string) {
  const folder = dirname(metadataPath), dir = join(folder, 'sub-executions');
  const dirInfo = await lstat(dir, { bigint: true }).catch(() => undefined);
  if (!(await lstat(folder).catch(() => undefined))?.isDirectory() ||
      !dirInfo?.isDirectory()) return;
  const children = (await readdir(dir, { withFileTypes: true }))
    .filter(entry => entry.isFile() && subId(entry.name) && subId(entry.name) !== rootId);
  if (!children.length) return;
  const ids = new Set(children.map(entry => subId(entry.name)!));
  const records = new Map<string, { path: string; info: Awaited<ReturnType<typeof readTranscript>> }>();
  const claims = new Map<string, { parent: string; label: string } | null>();
  const main = join(folder, 'messages.jsonl');
  const stamps: Array<[string, string]> = [];
  const scan = async (path: string, id: string) => {
    const info = await readTranscript(path, ids).catch(() => undefined);
    if (!info) return;
    stamps.push([path, info.stamp]);
    for (const [child, label] of info.spawns) claims.set(child, label === null || claims.has(child) ? null : { parent: id, label });
    return info;
  };
  const mainInfo = await scan(main, rootId);
  for (const child of children) {
    const path = join(dir, child.name), id = subId(path)!;
    const info = await scan(path, id);
    if (info) records.set(id, { path, info });
  }
  function owner(id: string) {
    const edge = claims.get(id), seen = new Set([id]);
    if (!mainInfo || children.length !== records.size || !edge) return;
    let current = edge.parent;
    while (current !== rootId) {
      if (seen.has(current) || !records.has(current)) return;
      seen.add(current);
      const parent = claims.get(current);
      if (!parent) return;
      current = parent.parent;
    }
    return edge;
  }
  return { records, owner, stamps, dir, dirStamp: stamp(dirInfo) };
}

function subSourceId(root: string, child: string, parent: string) {
  return createHash('sha256').update(JSON.stringify([root, child, parent])).digest('hex');
}

export async function readKiroV3SubExecution(ref: ExternalSessionRef) {
  const { sourcePath: path, sessionId: id } = ref;
  if (!isKiroV3SubExecution(path) || subId(path) !== id) fail('invalid', 'Invalid Kiro V3 sub-execution identity');
  const metadataPath = join(dirname(dirname(path)), 'session.json'), root = basename(dirname(metadataPath));
  const graph = await inspectSubExecutions(metadataPath, root);
  const edge = graph?.owner(id), child = graph?.records.get(id);
  if (!graph || !edge || !child) fail('missing', 'Kiro V3 sub-execution has no uniquely verified spawner');
  if (ref.sourceSetId !== undefined && ref.sourceSetId !== subSourceId(root, id, edge.parent)) {
    fail('conflict', 'Kiro V3 sub-execution parent changed; refresh the local index');
  }
  const meta = await readMetadata(metadataPath, root);
  const transcript = await readTranscript(path);
  if (transcript.stamp !== child.info.stamp) fail('conflict', 'Kiro V3 sub-execution changed while reading');
  await assertUnchanged([[metadataPath, meta.stamp], ...graph.stamps]);
  const dirInfo = await lstat(graph.dir, { bigint: true }).catch(() => undefined);
  if (!dirInfo?.isDirectory() || stamp(dirInfo) !== graph.dirStamp) fail('conflict', 'Kiro V3 sub-execution directory changed while reading');
  if (ref.workspacePath !== undefined && ref.workspacePath !== meta.cwd) fail('conflict', 'Kiro V3 sub-execution workspace changed');
  const title = edge.label || child.info.firstTitle || id;
  const created = child.info.firstAt ?? child.info.birthtime, updated = child.info.mtime;
  const sourceHash = createHash('sha256').update(JSON.stringify([transcript.hash, meta.cwd, root, edge.parent, title, created, updated])).digest('hex');
  const canonical = await sessionFromRecords({ agent: ref.agentId, id, path, cwd: meta.cwd, title, rows: transcript.rows,
    created, updated, sourceHash,
    warnings: ['Kiro V3 sub-execution public transcript only; inherited model context was not imported.'] });
  return { ...canonical, rootSessionId: root, parentSessionId: edge.parent, relation: 'subagent' as const, agentLabel: edge.label || undefined };
}

export async function discoverKiroV3(agentId: string, roots: readonly string[]) {
  const candidates = new Set<string>(), result: DiscoveredSession[] = [];
  for (const root of roots) {
    const paths = kiroV3SessionName.test(basename(root)) ? [join(root, 'session.json')]
      : await walkFiles(root, (_, path) => isKiroV3Metadata(path), 3);
    for (const path of paths) candidates.add(path);
  }
  for (const path of candidates) {
    const sessionId = basename(dirname(path));
    try {
      const meta = await readMetadata(path, sessionId);
      const journal = join(dirname(path), 'messages.jsonl');
      const info = await lstat(journal).catch(() => undefined);
      const size = info?.isFile() ? info.size : 0;
      const head = size > 0 && size <= kiroBodyLimit ? await readHeadLines(journal, 64, 256 * 1024).catch(() => []) : [];
      const bodyAvailable = head.some(line => {
        try { const payload = object(JSON.parse(line)?.payload); return payload?.type === 'user' && !!publicMessage(payload); }
        catch { return false; }
      });
      result.push(fromCwd({ agentId, sessionId, sourcePath: path, workspacePath: meta.cwd, title: meta.title || sessionId,
        createdAt: meta.created, updatedAt: meta.updated, sizeBytes: size, bodyAvailable }));
      const graph = await inspectSubExecutions(path, sessionId);
      if (graph) for (const [id, child] of graph.records) {
        const edge = graph.owner(id);
        result.push(fromCwd({ agentId, sessionId: id, sourcePath: child.path, workspacePath: meta.cwd,
          title: edge?.label || child.info.firstTitle || id,
          createdAt: child.info.firstAt ?? child.info.birthtime, updatedAt: child.info.mtime, sizeBytes: child.info.bytes,
          bodyAvailable: !!edge && child.info.hasPrompt, relation: 'subagent', rootSessionId: sessionId,
          ...(edge ? { parentSessionId: edge.parent, agentLabel: edge.label || undefined,
            sourceSetId: subSourceId(sessionId, id, edge.parent) } : {}) }));
      }
    } catch { /* Unknown versions and inconsistent identities are not sessions. */ }
  }
  return result;
}
