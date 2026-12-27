import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanTitleText, normalizeTimestamp, truncateTitle } from '../ir/normalize.ts';
import { fail, ImporterError } from '../ir/types.ts';
import type { RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';

export const workspaceStore = 'chatSessions', emptyStore = 'emptyWindowChatSessions';
export const sessionFile = /^([a-zA-Z0-9_-]{1,200})\.(jsonl?)$/;
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const titleOf = (value: unknown) => typeof value === 'string' ? truncateTitle(cleanTitleText(value)) : '';
const own = (value: object, key: string | number) => Object.hasOwn(value, key);
const maxSessionBytes = 128 * 1024 * 1024;
const unsafeKeys = new Set(['__proto__', 'constructor', 'prototype']);
const stamp = (s: { dev: bigint; ino: bigint; size: bigint; ctimeNs: bigint; mtimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.ctimeNs}:${s.mtimeNs}`;
const stat = (path: string) => lstat(path, { bigint: true }).catch(() => undefined);

async function snapshot(path: string, limit: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile()) fail('invalid', 'VS Code Chat requires a regular session file');
    if (before.size > limit) fail('too-large', 'VS Code Chat file exceeds its read limit');
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) fail('conflict', 'VS Code Chat file changed while reading');
      offset += bytesRead;
    }
    const after = await stat(path);
    if (!after?.isFile() || stamp(after) !== stamp(before) || stamp(await file.stat({ bigint: true })) !== stamp(before)) {
      fail('conflict', 'VS Code Chat file changed while reading');
    }
    return { bytes, updatedAt: Number(before.mtimeNs / 1_000_000n) };
  } finally { await file.close(); }
}

const decoder = new TextDecoder('utf-8', { fatal: true });
const chatRequests = (value: unknown): value is RecordData[] => Array.isArray(value) &&
  value.every(request => object(request) && (typeof request.message === 'string' ||
    (object(request.message) && typeof request.message.text === 'string')));
function decodeJournal(bytes: Buffer, id?: string) {
  const invalid = () => fail('invalid', 'Unsupported or incomplete VS Code Chat mutation log');
  let state: RecordData | undefined;
  let lines = 0;
  for (let offset = 0; offset < bytes.length;) {
    const newline = bytes.indexOf(10, offset);
    const end = newline < 0 ? bytes.length : newline;
    const line = decoder.decode(bytes.subarray(offset, end));
    offset = end + 1;
    if (!line.trim()) continue;
    if (++lines > 100_000) fail('too-large', 'VS Code Chat log has too many mutations');
    const op: unknown = JSON.parse(line);
    if (!object(op)) return invalid();
    if (!state) {
      if (op.kind !== 0 || !object(op.v) || typeof op.v.sessionId !== 'string' ||
        (id !== undefined && op.v.sessionId !== id)) return invalid();
      state = op.v;
      continue;
    }
    if (![1, 2, 3].includes(op.kind) || !Array.isArray(op.k) || !op.k.length || op.k.length > 24 ||
      op.k[0] === 'sessionId' || op.k[0] === 'version') return invalid();
    let target: RecordData | unknown[] = state;
    for (const [index, key] of op.k.entries()) {
      if (Array.isArray(target)
        ? typeof key !== 'number' || !Number.isSafeInteger(key) || key < 0 || key >= target.length
        : typeof key !== 'string' || unsafeKeys.has(key)) return invalid();
      const owner = target as RecordData;
      if (index < op.k.length - 1) {
        if (!own(target, key)) return invalid();
        const child: unknown = owner[key];
        if (!object(child) && !Array.isArray(child)) return invalid();
        target = child;
        continue;
      }
      if (op.kind === 1 || op.kind === 3) {
        // VS Code serializes `undefined` as a Set with no value.
        if (op.kind === 3 || !own(op, 'v')) {
          if (Array.isArray(target)) return invalid();
          delete owner[key];
        } else owner[key] = op.v;
      } else {
        const prior: unknown = own(target, key) ? owner[key] : undefined;
        if (prior != null && !Array.isArray(prior)) return invalid();
        const list: unknown[] = prior ?? [];
        if (op.i !== undefined) {
          if (!Number.isSafeInteger(op.i) || op.i < 0 || op.i > list.length) return invalid();
          list.length = op.i;
        }
        if (op.v !== undefined) {
          if (!Array.isArray(op.v) || list.length + op.v.length > 1_000_000) return invalid();
          for (const value of op.v) list.push(value);
        }
        owner[key] = list;
      }
    }
  }
  return state ?? invalid();
}

/** The same local editor-chat protocol is used by VS Code and Positron. */
export async function readEditorChatFile(path: string, id: string | undefined,
  { requireMatchingFilename = true, requireResponder = true } = {}) {
  const match = sessionFile.exec(basename(path));
  if (!match || requireMatchingFilename && match[1] !== id) fail('conflict', 'Editor chat session identity differs from its filename');
  const { bytes, updatedAt } = await snapshot(path, maxSessionBytes);
  let value: unknown;
  try { value = match[2] === 'jsonl' ? decodeJournal(bytes, id) : JSON.parse(decoder.decode(bytes)); }
  catch (error) {
    if (error instanceof ImporterError) throw error;
    fail('invalid', match[2] === 'jsonl' ? 'Unsupported or incomplete VS Code Chat mutation log' : 'Invalid VS Code Chat JSON');
  }
  if (!object(value) || typeof value.sessionId !== 'string' || !sessionFile.test(`${value.sessionId}.json`) ||
    (id !== undefined && value.sessionId !== id)) fail('conflict', 'Editor chat session identity differs from its body');
  if (![undefined, 2, 3].includes(value.version) || requireResponder && typeof value.responderUsername !== 'string' ||
    !chatRequests(value.requests)) fail('invalid', 'Unsupported VS Code Chat session schema');
  return { data: value, sizeBytes: bytes.length, updatedAt, digest: createHash('sha256').update(bytes).digest('hex') };
}

export async function readVsCodeChatExport(path: string) {
  const { bytes, updatedAt } = await snapshot(path, maxSessionBytes);
  let data: unknown;
  try { data = JSON.parse(decoder.decode(bytes)); }
  catch { fail('invalid', 'Invalid VS Code Chat export JSON'); }
  // toExport() is not toJSON(): it deliberately has no local session metadata.
  if (!object(data) || Object.keys(data).some(key => !['initialLocation', 'requests', 'responderUsername'].includes(key)) ||
      typeof data.responderUsername !== 'string' ||
      (data.initialLocation !== undefined && !['panel', 'terminal', 'notebook', 'editor'].includes(data.initialLocation)) ||
      !chatRequests(data.requests) || data.requests.some(request => typeof request.requestId !== 'string' ||
        !request.requestId || !object(request.message) || !Array.isArray(request.message.parts) ||
        (request.response !== undefined && !Array.isArray(request.response)))) {
    fail('invalid', 'Unsupported VS Code Chat export schema');
  }
  return { data, sizeBytes: bytes.length, updatedAt, digest: createHash('sha256').update(bytes).digest('hex') };
}

export function fileUri(value: unknown) {
  if (typeof value !== 'string' || !value.startsWith('file:')) return;
  try { return fileURLToPath(value); } catch { return; }
}

export async function editorChatWorkspace(dir: string) {
  if (basename(dir) !== workspaceStore) return;
  try {
    const { bytes } = await snapshot(join(dirname(dir), 'workspace.json'), 256 * 1024);
    const value: unknown = JSON.parse(decoder.decode(bytes));
    if (!object(value)) return;
    return { folder: fileUri(value.folder), workspace: fileUri(value.workspace) };
  } catch { return; }
}

export function editorChatCatalog(dir: string) {
  if (![workspaceStore, emptyStore].includes(basename(dir))) return;
  try {
    const db = openReadOnly(join(dirname(dir), 'state.vscdb'));
    try {
      const fields = columns(db, 'ItemTable');
      if (!fields.has('key') || !fields.has('value')) return;
      const row = db.prepare(`SELECT value FROM ItemTable WHERE key=? AND length(CAST(value AS BLOB))<=?`)
        .get('chat.ChatSessionStore.index', 4 * 1024 * 1024);
      const raw = row?.value;
      const data: unknown = JSON.parse(raw instanceof Uint8Array ? decoder.decode(raw) : String(raw ?? 'null'));
      if (object(data) && data.version === 1 && object(data.entries)) return data.entries;
    } finally { db.close(); }
  } catch { /* Stores can be opened before the catalog is created. */ }
}

const requestText = (r: RecordData) => portableText(typeof r.message === 'string' ? r.message : r.message?.text);
const publicRequest = (r: RecordData) => r.hiddenFromTranscript !== true && r.requestHiddenFromTranscript !== true &&
  r.isSystemInitiated !== true && r.isHidden !== true && r.shouldBeRemovedOnSend == null && !!requestText(r).trim();
export const localEditorChatEntry = (entries: RecordData | undefined, id: string) => entries && own(entries, id) &&
  object(entries[id]) && entries[id].sessionId === id && entries[id].isExternal !== true ? entries[id] : undefined;
export function editorChatMetadata(data: RecordData | undefined, entry: RecordData | undefined, updated?: number) {
  const firstVisible = data?.requests.find(publicRequest);
  const createdAt = normalizeTimestamp(data?.creationDate ?? entry?.timing?.created, 0);
  const updatedAt = normalizeTimestamp(data?.lastMessageDate ?? entry?.lastMessageDate, updated ?? createdAt);
  const title = titleOf(data?.customTitle ?? data?.computedTitle) || titleOf(entry?.title) ||
    (firstVisible ? titleOf(requestText(firstVisible).split('\n')[0]) : '');
  return { title, createdAt, updatedAt, firstVisible };
}

function responsePart(part: unknown) {
  if (typeof part === 'string') return part;
  if (!object(part)) return '';
  if (part.kind === 'markdownContent' && object(part.content) && typeof part.content.value === 'string') return part.content.value;
  if (part.kind === undefined && typeof part.value === 'string') return part.value;
  return '';
}

function usableTool(part: unknown) {
  if (!object(part) || part.kind !== 'toolInvocationSerialized' || part.isComplete !== true ||
    ['hidden', 'hiddenAfterComplete'].includes(part.presentation) ||
    part.isAttachedToThinking === true || typeof part.toolCallId !== 'string' || !part.toolCallId ||
    typeof part.toolId !== 'string' || !part.toolId || !object(part.resultDetails)) return;
  const { input, output, isError } = part.resultDetails;
  if (typeof input !== 'string') return;
  try { if (!object(JSON.parse(input))) return; } catch { return; }
  let result: string;
  if (typeof output === 'string') result = output;
  else if (Array.isArray(output) && output.length && output.every(item =>
    object(item) && item.type === 'embed' && item.isText === true && typeof item.value === 'string')) {
    result = output.map(item => item.value).join('\n');
  } else return;
  return { id: part.toolCallId, name: part.toolId, input, result: portableText(result),
    isError: isError === true || !!part.resultError };
}

export function editorChatRows(requests: RecordData[]) {
  const rows: RecordData[] = [], calls = new Set<string>();
  for (const request of requests) {
    if (!publicRequest(request)) continue;
    rows.push({ role: 'user', content: requestText(request), timestamp: request.timestamp });
    const timestamp = request.responseTimestamp ?? request.timestamp;
    const parts: unknown[] = Array.isArray(request.response) ? request.response : [request.response];
    let text = '';
    for (const part of parts) {
      const tool = usableTool(part);
      if (!tool || calls.has(tool.id)) { text += responsePart(part); continue; }
      calls.add(tool.id);
      rows.push({ role: 'assistant', content: portableText(text), timestamp, toolCalls: [
        { id: tool.id, type: 'function', function: { name: tool.name, arguments: tool.input } },
      ] }, { role: 'tool', toolCallId: tool.id, content: tool.result, isError: tool.isError, timestamp });
      text = '';
    }
    if (portableText(text).trim()) rows.push({ role: 'assistant', content: portableText(text), timestamp });
  }
  return rows;
}
