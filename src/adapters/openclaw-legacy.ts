import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { basename, dirname, isAbsolute } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { recordText, sessionFromRecords, type RecordData } from './message-records.ts';
import { openClawLegacyContext } from './openclaw-context.ts';
import { portableText } from './portable-context.ts';
import { readHeadLines } from './utils.ts';

const archiveName = /^(.+\.jsonl)\.(?:(?<reason>reset|deleted|bak)\.\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:\.\d{3})?Z(?:\.[a-f\d]{32})?(?:\.zst)?|full\.bak)$/;
const internalName = /(?:\.trajectory|\.checkpoint\.[a-f\d-]{36})\.jsonl$/i;
const legacyTypes = new Set(['message', 'compaction', 'branch_summary', 'custom', 'custom_message',
  'model_change', 'thinking_level_change', 'session_info', 'label']);
const revision = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const object = (value: unknown): value is RecordData => !!value && typeof value === 'object' && !Array.isArray(value);
const identifier = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && !value.includes('\0');

export function isOpenClawLegacyName(name: string, explicit = false) {
  const archive = archiveName.exec(name), plain = archive?.[1] ?? name;
  return plain.endsWith('.jsonl') && !internalName.test(plain) &&
    (archive ? explicit || archive.groups?.reason !== 'deleted' : name === plain);
}

function metadata(row: RecordData | undefined) {
  if (row?.type !== 'session' || row.version !== 3 || !identifier(row.id)) {
    fail('invalid', 'Unsupported OpenClaw legacy transcript header');
  }
  return { id: row.id, cwd: identifier(row.cwd) && isAbsolute(row.cwd) ? row.cwd : undefined,
    title: titleCandidateFromUserText(row.title), created: row.timestamp };
}

function visibleUser(row: RecordData) {
  return row.type === 'message' && row.message?.role === 'user' && row.message.excludeFromContext !== true
    ? recordText(row.message) : '';
}

export async function describeOpenClawLegacy(path: string): Promise<DiscoveredSession> {
  const info = await lstat(path);
  if (!info.isFile()) fail('invalid', 'OpenClaw legacy transcript must be a regular file');
  const head = await readHeadLines(path);
  const meta = metadata(JSON.parse(head[0] ?? 'null'));
  const prompt = head.slice(1).map(line => {
    try { return visibleUser(JSON.parse(line)); } catch { return ''; }
  }).find(Boolean);
  const sourceProfile = dirname(path), folder = dirname(sourceProfile);
  const project = localProject('openclaw', meta.cwd ? 'cwd' : 'fallback', JSON.stringify([sourceProfile, meta.cwd ?? null]),
    meta.cwd ?? null, meta.cwd ? undefined : basename(folder));
  return { agentId: 'openclaw', sessionId: meta.id, sourcePath: path, sourceProfile, workspacePath: meta.cwd,
    title: meta.title ?? titleCandidateFromUserText(prompt) ?? meta.id, project, projectSource: project.projectSource,
    sizeBytes: info.size, archived: !!archiveName.exec(basename(path)), bodyAvailable: !!prompt || head.length === 40 || info.size > 128 * 1024,
    createdAt: normalizeTimestamp(meta.created, info.birthtimeMs), updatedAt: info.mtimeMs };
}

function archiveRecord(row: RecordData) {
  if (row.type === 'compaction' && typeof row.summary === 'string') return { ...row, sourceBoundary: true };
  if (row.type !== 'message' || row.message.excludeFromContext === true) return;
  const msg = row.message;
  if (msg.role !== 'toolResult') return row;
  if (!identifier(msg.toolCallId)) return;
  const content = Array.isArray(msg.content) ? msg.content.flatMap((part: unknown) =>
    object(part) && ['text', 'toolResult'].includes(part.type) && typeof part.text === 'string' &&
    !part.thought && !part.thoughtSignature ? [part.text] : []).join('\n') :
    portableText(msg.content);
  return { ...row, message: { role: 'tool', toolCallId: msg.toolCallId, isError: msg.isError, content, timestamp: msg.timestamp } };
}

export async function readOpenClawLegacy(ref: ExternalSessionRef) {
  const path = ref.sourcePath;
  if (ref.agentId !== 'openclaw' || !isOpenClawLegacyName(basename(path), true) ||
    ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(path)) fail('invalid', 'Invalid OpenClaw legacy source scope');
  const before = await lstat(path, { bigint: true });
  if (!before.isFile()) fail('invalid', 'OpenClaw legacy transcript must be a regular file');
  const hash = createHash('sha256'), counts = { malformedLines: 0 }, entries = new Map<string, RecordData>();
  let meta: ReturnType<typeof metadata> | undefined, linked = false, unlinked = false, bytes = 0;
  let last: RecordData | undefined;
  for await (const row of rolloutJsonRows(path, hash, counts, 'OpenClaw', true)) {
    if (counts.malformedLines) fail('invalid', 'Malformed OpenClaw legacy transcript');
    if (!meta) {
      meta = metadata(row);
      if (meta.id !== ref.sessionId) fail('conflict', 'OpenClaw legacy transcript identity changed');
      continue;
    }
    if (!legacyTypes.has(String(row.type)) || row.supersedesEntryId !== undefined ||
      row.customType === 'openclaw.background-result-placement') fail('invalid', 'Unsupported OpenClaw history mutation or record');
    if (!identifier(row.id) || entries.has(row.id) || row.parentId !== undefined && row.parentId !== null &&
      (!identifier(row.parentId) || !entries.has(row.parentId)) || row.type === 'message' && !object(row.message)) {
      fail('invalid', 'Invalid OpenClaw legacy branch');
    }
    if (row.parentId === undefined) unlinked = true; else linked = true;
    if (linked && unlinked) fail('invalid', 'Mixed linked and unlinked OpenClaw legacy branch');
    bytes += Buffer.byteLength(JSON.stringify(row)) + 128;
    if (bytes > 128 * 1024 * 1024 || entries.size >= 250_000) {
      fail('too-large', 'OpenClaw legacy transcript exceeds the replay limit; no partial history was imported');
    }
    entries.set(row.id, row);
    last = row;
  }
  if (counts.malformedLines) fail('invalid', 'Malformed OpenClaw legacy transcript');
  if (!meta) fail('invalid', 'Missing OpenClaw legacy transcript header');
  if (revision(await lstat(path, { bigint: true })) !== revision(before)) fail('conflict', 'OpenClaw legacy transcript changed while reading');
  const branch = [];
  if (linked) {
    for (let row = last; row; row = entries.get(row.parentId)) branch.push(row);
    branch.reverse();
  } else for (const row of entries.values()) branch.push(row);
  let prompt = '';
  for (const row of branch) if ((prompt = visibleUser(row))) break;
  if (!prompt) fail('missing', 'No readable user turns in the OpenClaw legacy transcript');
  const archived = !!archiveName.exec(basename(path));
  const active = linked && !archived ? openClawLegacyContext(branch) : undefined;
  const source = await sessionFromRecords({ agent: 'openclaw', id: meta.id, path, cwd: meta.cwd,
    title: meta.title ?? titleCandidateFromUserText(prompt), sourceHash: hash.digest('hex'), created: normalizeTimestamp(meta.created, Number(before.birthtimeMs)),
    updated: Number(before.mtimeMs), rows: branch.flatMap(row => {
      const record = archiveRecord(row);
      return record ? [record] : [];
    }), warnings: archived ? ['OpenClaw retained file archive; no current runtime context was inferred.'] : [] });
  return active ? { ...source, activeContext: active } : source;
}
