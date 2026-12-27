import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, win32 } from 'node:path';
import { cleanTitleText, normalizeTimestamp, truncateTitle } from '../ir/normalize.ts';
import { fail, type ExternalSessionRef } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';

const limit = 128 * 1024 * 1024;
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const token = (v: unknown, prefix: string): v is string => typeof v === 'string' &&
  v.startsWith(prefix) && /^[A-Za-z0-9_-]{1,200}$/.test(v.slice(prefix.length));
const redacted = /^\[redacted:[a-z-]+:[^\]\r\n]+\]$/;
const visible = (v: unknown) => typeof v === 'string' && !redacted.test(v.trim()) ? portableText(v) : '';
const stamp = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
export const isOpenCodeExport = (path: string) => extname(path).toLowerCase() === '.json';

async function snapshot(path: string) {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile()) fail('invalid', 'OpenCode export must be a regular file');
    if (before.size > limit) fail('too-large', 'OpenCode export exceeds 128 MiB');
    const data = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < data.length;) {
      const { bytesRead } = await fd.read(data, offset, data.length - offset, offset);
      if (!bytesRead) fail('conflict', 'OpenCode export changed while reading');
      offset += bytesRead;
    }
    const after = await lstat(path, { bigint: true }).catch(() => undefined);
    if (!after?.isFile() || stamp(after) !== stamp(before) || stamp(await fd.stat({ bigint: true })) !== stamp(before)) {
      fail('conflict', 'OpenCode export changed while reading');
    }
    let parsed: unknown;
    try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)); }
    catch { fail('invalid', 'Invalid OpenCode export JSON'); }
    return { parsed, bytes: data.length, hash: createHash('sha256').update(data).digest('hex') };
  } finally { await fd.close(); }
}

async function readExport(path: string) {
  const { parsed, bytes, hash } = await snapshot(path);
  return { ...projectOpenCodeTranscript(parsed), bytes, hash };
}

export function projectOpenCodeTranscript(parsed: unknown) {
  if (!object(parsed) || !object(parsed.info) || !Array.isArray(parsed.messages)) fail('invalid', 'Unsupported OpenCode export');
  const info = parsed.info;
  if (!token(info.id, 'ses_') || typeof info.projectID !== 'string' || !info.projectID || info.projectID.length > 256 ||
      typeof info.title !== 'string' || typeof info.directory !== 'string' || typeof info.version !== 'string' ||
      !object(info.time) || !Number.isSafeInteger(info.time.created) || !Number.isSafeInteger(info.time.updated) ||
      (info.parentID != null && (!token(info.parentID, 'ses_') || info.parentID === info.id))) {
    fail('invalid', 'Invalid OpenCode export identity or metadata');
  }
  const ids = new Set<string>(), partIds = new Set<string>();
  const messages: { meta: RecordData; parts: RecordData[] }[] = [];
  for (const message of parsed.messages) {
    const meta = object(message) ? message.info : undefined;
    if (!object(meta) || !token(meta.id, 'msg_') || ids.has(meta.id) || meta.sessionID !== info.id ||
        !['user', 'assistant'].includes(meta.role) || !object(meta.time) || !Number.isSafeInteger(meta.time.created) ||
        !Array.isArray(message.parts)) fail('invalid', 'Invalid or mixed OpenCode export message identity');
    ids.add(meta.id);
    for (const part of message.parts) {
      if (!object(part) || !token(part.id, 'prt_') || partIds.has(part.id) || part.sessionID !== info.id ||
          part.messageID !== meta.id || typeof part.type !== 'string') fail('invalid', 'Invalid OpenCode export part identity');
      partIds.add(part.id);
    }
    messages.push({ meta, parts: message.parts });
  }
  if (info.revert != null) {
    const revert = info.revert;
    const at = object(revert) ? messages.findIndex(row => row.meta.id === revert.messageID) : -1;
    if (at < 0) fail('invalid', 'OpenCode export revert message is missing');
    if (messages.some((row, i) => i < at ? row.meta.id >= revert.messageID : i > at && row.meta.id <= revert.messageID)) {
      fail('invalid', 'OpenCode export message order disagrees with its revert boundary');
    }
    if (revert.partID == null) messages.length = at;
    else {
      const target = messages[at]!;
      const cut = target.parts.findIndex(part => part.id === revert.partID);
      if (cut < 0) fail('invalid', 'OpenCode export revert part is missing');
      target.parts = target.parts.slice(0, cut);
      messages.length = at + 1;
    }
  }
  const rows: RecordData[] = [];
  let first = '';
  const calls = new Set<string>();
  const compactionParents = new Set<string>();
  for (const { meta, parts } of messages) {
    const texts = parts.filter(p => p.type === 'text' && !p.synthetic && !p.ignored).map(p => visible(p.text)).filter(Boolean);
    const text = texts.join('\n'), timestamp = meta.time.created;
    if (meta.role === 'user') {
      if (parts.some(part => part.type === 'compaction')) compactionParents.add(meta.id);
      if (!text.trim()) continue;
      first ||= text;
      rows.push({ role: 'user', content: text, timestamp });
      continue;
    }
    if (!first) continue;
    if (meta.summary === true) {
      if (text.trim() && typeof meta.finish === 'string' && meta.finish && !meta.error &&
          parts.every(p => p.type !== 'tool') && compactionParents.has(meta.parentID)) {
        rows.push({ type: 'compaction', summary: text, timestamp, sourceBoundary: true });
      }
      continue;
    }
    const content: RecordData[] = text.trim() ? [{ type: 'text', text }] : [];
    const results: RecordData[] = [];
    for (const part of parts) {
      const state = part.state;
      if (part.type !== 'tool' || typeof part.callID !== 'string' || !part.callID.trim() || calls.has(part.callID) ||
          typeof part.tool !== 'string' || !part.tool.trim() || !object(state) || !object(state.input) ||
          !['completed', 'error'].includes(state.status) || typeof state.input.redacted === 'string' && /^tool-input:prt_/.test(state.input.redacted)) continue;
      const output = state.status === 'error' ? state.error : state.output;
      if (typeof output !== 'string' || redacted.test(output.trim()) || state.time?.compacted != null) continue;
      calls.add(part.callID);
      content.push({ type: 'tool_use', id: part.callID, name: part.tool, input: state.input });
      results.push({ role: 'tool', toolCallId: part.callID, content: visible(output), isError: state.status === 'error', timestamp });
    }
    if (content.length) rows.push({ role: 'assistant', content, timestamp }, ...results);
  }
  const directory = visible(info.directory);
  const location = directory && !directory.includes('\0') && (isAbsolute(directory) || win32.isAbsolute(directory)) ? directory : undefined;
  const title = truncateTitle(cleanTitleText(visible(info.title) || first)) || info.id;
  const created = normalizeTimestamp(info.time.created, 0);
  const updated = normalizeTimestamp(info.time.updated, created);
  return { info, location, title, rows, hasPrompt: !!first, created, updated };
}

export async function discoverOpenCodeExport(agentId: string, path: string) {
  const s = await readExport(path);
  const project = s.info.projectID === 'global'
    ? localProject(agentId, 'fallback', dirname(path), null, 'OpenCode exports')
    : localProject(agentId, 'native', `export:${s.info.projectID}`, null);
  return { agentId, sessionId: s.info.id, sourcePath: path, sourceProfile: path, title: s.title,
    project: s.location ? { ...project, displayName: win32.basename(s.location) || basename(s.location) || project.displayName,
      roots: [s.location] } : project,
    projectSource: project.projectSource, createdAt: s.created, updatedAt: s.updated, sizeBytes: s.bytes,
    bodyAvailable: s.hasPrompt, archived: s.info.time.archived != null,
    ...(s.info.parentID ? { parentSessionId: s.info.parentID, relation: 'child' as const } : {}) };
}

export async function readOpenCodeExport(ref: ExternalSessionRef) {
  const s = await readExport(ref.sourcePath);
  if (s.info.id !== ref.sessionId || ref.sourceProfile !== undefined && ref.sourceProfile !== ref.sourcePath) {
    fail('conflict', 'OpenCode export session identity changed');
  }
  if (!s.hasPrompt) fail('missing', 'OpenCode export has no readable public prompts; a sanitized export may omit them');
  const session = await sessionFromRecords({ agent: ref.agentId, id: ref.sessionId, path: ref.sourcePath,
    title: s.title, created: s.created, updated: s.updated, rows: s.rows, sourceHash: s.hash,
    warnings: ['OpenCode JSON export is a transcript, not a verified source continuation window.'] });
  return { ...session, ...(s.info.parentID ? { parentSessionId: s.info.parentID, relation: 'child' as const } : {}) };
}
