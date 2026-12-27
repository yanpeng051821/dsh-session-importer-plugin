import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { cleanTitleText, truncateTitle } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef } from '../ir/types.ts';
import { home } from './file-adapter.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { resolveExistingRoots } from './utils.ts';

const limit = 64 * 1024 * 1024;
const versions = ['0.1.0', '0.2.0', '0.3.0', '0.4.0'];
const isObject = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const uint = (v: unknown, max: number) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const stamp = (s: { dev: bigint; ino: bigint; size: bigint; ctimeNs: bigint; mtimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.ctimeNs}:${s.mtimeNs}`;
export const isZedSavedContext = (path: string) => basename(path).endsWith('.zed.json');

function defaultDir() {
  if (process.platform === 'darwin') return home('.config/zed/conversations');
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA || home('AppData/Local'), 'Zed', 'conversations');
  return join(process.env.FLATPAK_XDG_DATA_HOME || process.env.XDG_DATA_HOME || home('.local/share'), 'zed', 'conversations');
}

export async function zedSavedContexts(roots: readonly string[], defaults = false) {
  const files = new Set<string>();
  for (const root of await resolveExistingRoots([
    ...roots, ...(defaults ? [defaultDir(), process.env.ZED_CONVERSATIONS_DIR || ''] : []),
  ], true)) {
    const info = await lstat(root).catch(() => undefined);
    if (info?.isFile() && isZedSavedContext(root)) { files.add(root); continue; }
    if (!info?.isDirectory()) continue;
    for (const dir of [root, join(root, 'conversations')]) {
      if (!(await lstat(dir).catch(() => undefined))?.isDirectory()) continue;
      for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        if (entry.isFile() && isZedSavedContext(entry.name)) files.add(join(dir, entry.name));
      }
    }
  }
  return [...files].sort();
}

async function readSnapshot(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile()) fail('invalid', 'Zed saved context must be a regular file');
    if (before.size > limit) fail('too-large', 'Zed saved context exceeds 64 MiB');
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) fail('conflict', 'Zed saved context changed while reading');
      offset += bytesRead;
    }
    const after = await lstat(path, { bigint: true }).catch(() => undefined);
    if (!after?.isFile() || stamp(after) !== stamp(before) || stamp(await file.stat({ bigint: true })) !== stamp(before)) {
      fail('conflict', 'Zed saved context changed while reading');
    }
    return { bytes, created: Number(before.birthtimeNs / 1_000_000n), updated: Number(before.mtimeNs / 1_000_000n) };
  } finally { await file.close(); }
}

async function readContext(path: string) {
  const snapshot = await readSnapshot(path);
  let data: unknown;
  try { data = JSON.parse(decoder.decode(snapshot.bytes)); }
  catch { fail('invalid', 'Invalid Zed saved context JSON'); }
  if (!isObject(data) || data.zed !== 'context' || !versions.includes(data.version) ||
      typeof data.text !== 'string' || typeof data.summary !== 'string' ||
      !Array.isArray(data.messages) || data.messages.length > 250_000 ||
      (data.id != null && (typeof data.id !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(data.id)))) {
    fail('invalid', 'Unsupported Zed saved context format');
  }
  const modern = data.version === '0.4.0';
  if (!modern && !isObject(data.message_metadata)) fail('invalid', 'Missing Zed saved context message metadata');
  const buffer = Buffer.from(data.text, 'utf8');
  const byteBoundary = (offset: unknown): offset is number => typeof offset === 'number' && Number.isSafeInteger(offset) &&
    offset >= 0 && offset <= buffer.length && (offset === buffer.length || (buffer[offset]! & 0xc0) !== 0x80);
  const excluded: { start: number; end: number }[] = [];
  if (modern || data.version === '0.3.0') {
    if (!Array.isArray(data.slash_command_output_sections) || data.slash_command_output_sections.length > 250_000) {
      fail('invalid', 'Invalid Zed saved context command sections');
    }
    for (const section of data.slash_command_output_sections) {
      const range = isObject(section) ? section.range : undefined;
      if (!isObject(range) || !byteBoundary(range.start) || !byteBoundary(range.end) || range.start > range.end) {
        fail('invalid', 'Invalid Zed saved context command range');
      }
      if (range.start < range.end) excluded.push({ start: range.start, end: range.end });
    }
  }
  excluded.sort((a, b) => a.start - b.start || a.end - b.end);
  const ranges: typeof excluded = [];
  for (const range of excluded) {
    const last = ranges.at(-1);
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else ranges.push(range);
  }
  const rows: RecordData[] = [];
  let rangeIndex = 0, started = false;
  const seen = new Set<string>();
  for (const [index, message] of data.messages.entries()) {
    const end = index + 1 === data.messages.length ? buffer.length : data.messages[index + 1]?.start;
    if (!isObject(message) || !byteBoundary(message.start) || !byteBoundary(end) ||
        message.start > end || (index === 0 && message.start !== 0)) {
      fail('invalid', 'Invalid Zed saved context message offsets');
    }
    const id = modern && isObject(message.id) && uint(message.id.replica_id, 0xffff) && uint(message.id.value, 0xffffffff)
      ? `${message.id.replica_id}:${message.id.value}`
      : !modern && uint(message.id, 0xffffffff) ? String(message.id) : undefined;
    if (id === undefined || seen.has(id)) fail('invalid', 'Invalid or duplicate Zed saved context message identity');
    seen.add(id);
    const meta = modern ? message.metadata : Object.hasOwn(data.message_metadata, id) ? data.message_metadata[id] : undefined;
    if (!isObject(meta) || !['user', 'assistant', 'system'].includes(meta.role)) fail('invalid', 'Invalid Zed saved context message role');
    if (meta.status !== 'Done' || meta.role === 'system') continue;
    while (ranges[rangeIndex] && ranges[rangeIndex]!.end <= message.start) rangeIndex++;
    const parts: string[] = [];
    let offset = message.start;
    for (let i = rangeIndex; ranges[i] && ranges[i]!.start < end; i++) {
      const range = ranges[i]!;
      if (range.start > offset) parts.push(decoder.decode(buffer.subarray(offset, range.start)));
      offset = Math.max(offset, range.end);
    }
    if (offset < end) parts.push(decoder.decode(buffer.subarray(offset, end)));
    const text = portableText(parts.join('\n')).trim();
    if (!text) continue;
    if (meta.role === 'user') started = true;
    if (started) rows.push({ role: meta.role, content: text });
  }
  const id = data.id ?? `context-${createHash('sha256').update(path).digest('hex')}`;
  const title = truncateTitle(cleanTitleText(data.summary)) || truncateTitle(cleanTitleText(rows[0]?.content)) || id;
  return { id, title, rows, ...snapshot };
}

export async function discoverZedSavedContexts(agentId: string, roots: readonly string[]) {
  const sessions: DiscoveredSession[] = [];
  let warning: string | undefined;
  for (const path of await zedSavedContexts(roots)) {
    try {
      const { id, title, rows, bytes, created, updated } = await readContext(path);
      const project = localProject(agentId, 'fallback', dirname(path), null, 'Zed saved contexts');
      sessions.push({ agentId, sessionId: id, sourcePath: path, sourceProfile: path, title, project, projectSource: 'fallback',
        createdAt: created, updatedAt: updated, sizeBytes: bytes.length, bodyAvailable: rows.length > 0, archived: false });
    } catch { warning = 'A Zed saved context was unreadable or did not match the saved context format.'; }
  }
  return { sessions, warning };
}

export async function readZedSavedContext(ref: ExternalSessionRef) {
  const { id, title, rows, bytes, created, updated } = await readContext(ref.sourcePath);
  if (id !== ref.sessionId || (ref.sourceProfile !== undefined && ref.sourceProfile !== ref.sourcePath)) {
    fail('conflict', 'Zed saved context identity changed');
  }
  if (!rows.length) fail('missing', 'Zed saved context has no readable public prompts');
  return sessionFromRecords({ agent: ref.agentId, id, path: ref.sourcePath, title, rows, created, updated,
    sourceHash: createHash('sha256').update(bytes).digest('hex'),
    warnings: ['Zed saved context is an editable transcript, not a verified model context window.'] });
}
