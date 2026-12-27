import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef } from '../ir/types.ts';
import { fromCwd, localProject } from './local-project.ts';
import { recordText, sessionFromRecords, type RecordData } from './message-records.ts';
import { isQwenInjectedPart } from './qwen-context.ts';
import { walkFiles } from './utils.ts';

const filePattern = /^session-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-([a-f0-9]{8})\.json$/i;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const projectPattern = /^[a-f0-9]{64}$/;
const maxBytes = 256 * 1024 * 1024;
const terminalStatuses = new Set(['success', 'error', 'cancelled']);
const object = (value: unknown): RecordData | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as RecordData : undefined;
const stamp = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

export function isQwenLegacyPath(path: string) {
  const chats = dirname(path), project = dirname(chats);
  return basename(chats) === 'chats' && projectPattern.test(basename(project)) &&
    basename(dirname(project)) === 'tmp' && filePattern.test(basename(path));
}

function publicParts(value: unknown) {
  const items = Array.isArray(value) ? value : [value];
  return items.flatMap(item => {
    const part = object(item);
    const text = typeof item === 'string' ? item : typeof part?.text === 'string' ? part.text : undefined;
    if (!text?.trim() || isQwenInjectedPart({ ...part, text }) || part?.thought === true ||
      (part && (Object.hasOwn(part, 'thoughtSignature') || Object.hasOwn(part, 'signature') ||
        ['thinking', 'reasoning', 'thought', 'redacted_thinking'].includes(part.type)))) return [];
    return [{ type: 'text', text }];
  });
}

function publicRows(messages: unknown[]): RecordData[] {
  let assistant: 'qwen' | 'gemini' | undefined;
  const seenMessages = new Set<string>();
  return messages.flatMap(value => {
    const message = object(value);
    if (!message || typeof message.id !== 'string' || !message.id || seenMessages.has(message.id) ||
      !['user', 'qwen', 'gemini'].includes(message.type)) fail('invalid', 'Unsupported Qwen legacy message');
    seenMessages.add(message.id);
    const content: RecordData[] = publicParts(message.content);
    const timestamp = message.timestamp;
    if (message.type === 'user') return [{ role: 'user', content, timestamp }];
    if (assistant && assistant !== message.type) fail('invalid', 'Mixed Qwen legacy assistant formats');
    assistant = message.type;
    if (message.toolCalls !== undefined && !Array.isArray(message.toolCalls)) fail('invalid', 'Invalid Qwen legacy tool list');
    const outputs: RecordData[] = [];
    for (const item of message.toolCalls ?? []) {
      const tool = object(item);
      if (!tool || typeof tool.id !== 'string' || !tool.id || typeof tool.name !== 'string' || !tool.name ||
        !object(tool.args)) fail('invalid', 'Invalid Qwen legacy tool call');
      content.push({ type: 'tool_use', id: tool.id, name: tool.name, input: tool.args });
      if (!terminalStatuses.has(tool.status) || tool.result == null) continue;
      const parts = Array.isArray(tool.result) ? tool.result : [tool.result];
      const responses = parts.flatMap(part => {
        const response = object(part?.functionResponse);
        if (!response) return publicParts(part).map(value => value.text);
        if (response.id !== undefined && response.id !== tool.id) fail('invalid', 'Qwen legacy tool result names another call');
        const data = object(response.response);
        if (!data) return [];
        // Only the result payload goes into the archive; UI render data and attachments do not.
        return [JSON.stringify(data)];
      });
      if (responses.length) outputs.push({ type: 'tool_result', tool_use_id: tool.id, content: responses.join('\n'),
        is_error: tool.status !== 'success' });
    }
    return [{ role: 'assistant', content, timestamp }, ...(outputs.length ? [{ role: 'tool', content: outputs, timestamp }] : [])];
  });
}

async function load(path: string, includeHash = false) {
  if (!isQwenLegacyPath(path)) fail('invalid', 'Invalid Qwen legacy source location');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) fail('invalid', 'Qwen legacy source must be a regular file');
    if (info.size > BigInt(maxBytes)) fail('too-large', 'Qwen legacy session exceeds 256 MiB');
    const raw = Buffer.alloc(Number(info.size));
    for (let at = 0; at < raw.length;) {
      const { bytesRead } = await handle.read(raw, at, raw.length - at, at);
      if (!bytesRead) fail('conflict', 'Qwen legacy source changed; preview again');
      at += bytesRead;
    }
    const after = await lstat(path, { bigint: true }).catch(() => undefined);
    if (!after?.isFile() || stamp(after) !== stamp(info) || stamp(await handle.stat({ bigint: true })) !== stamp(info)) {
      fail('conflict', 'Qwen legacy source changed; preview again');
    }
    let data: RecordData | undefined;
    try { data = object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))); }
    catch { fail('invalid', 'Invalid Qwen legacy JSON'); }
    const id = data?.sessionId, project = dirname(dirname(path));
    if (typeof id !== 'string' || !uuid.test(id) || !Array.isArray(data?.messages) ||
      typeof data.startTime !== 'string' || typeof data.lastUpdated !== 'string') {
      fail('invalid', 'Unsupported Qwen legacy session document');
    }
    if (data.projectHash !== basename(project) || filePattern.exec(basename(path))?.[1]?.toLowerCase() !== id.slice(0, 8).toLowerCase()) {
      fail('conflict', 'Qwen legacy session ID or project does not match its location');
    }
    const rows = publicRows(data.messages);
    const firstUser = rows.find(row => row.role === 'user' && !!recordText(row));
    return { id, project, rows, title: firstUser && titleCandidateFromUserText(recordText(firstUser)), bodyAvailable: !!firstUser,
      sizeBytes: raw.length, created: normalizeTimestamp(data.startTime, Number(info.birthtimeMs)),
      updated: normalizeTimestamp(data.lastUpdated, Number(info.mtimeMs)),
      sourceHash: includeHash ? createHash('sha256').update(raw).digest('hex') : undefined };
  } finally { await handle.close(); }
}

export async function discoverQwenLegacy(roots: readonly string[]): Promise<DiscoveredSession[]> {
  const paths = new Set<string>(), sessions: DiscoveredSession[] = [];
  for (const root of roots) for (const path of await walkFiles(root, (_, path) => isQwenLegacyPath(path), 4)) paths.add(path);
  for (const path of paths) try {
    const data = await load(path);
    sessions.push(fromCwd({ agentId: 'qwen-code', sessionId: data.id, sourcePath: path,
      title: data.title || data.id, sizeBytes: data.sizeBytes, createdAt: data.created, updatedAt: data.updated,
      bodyAvailable: data.bodyAvailable }, localProject('qwen-code', 'fallback', data.project, null, basename(data.project))));
  } catch { /* Unknown or inconsistent legacy documents do not appear as sessions. */ }
  return sessions;
}

export async function readQwenLegacy(ref: ExternalSessionRef) {
  const data = await load(ref.sourcePath, true);
  if (data.id !== ref.sessionId) fail('conflict', 'Selected Qwen legacy session identity changed');
  if (!data.bodyAvailable) fail('missing', 'Qwen legacy session has no readable user messages');
  return sessionFromRecords({ ...data, path: ref.sourcePath, agent: 'qwen-code',
    warnings: ['Qwen legacy public archive only. No verified source continuation window.'] });
}
