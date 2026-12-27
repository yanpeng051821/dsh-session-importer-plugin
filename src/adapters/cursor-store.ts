import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { cleanTitleText, normalizeTimestamp, truncateTitle } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef } from '../ir/types.ts';
import { fromCwd, localProject } from './local-project.ts';
import { optionalJson } from './file-adapter.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const digest = /^[a-f0-9]{64}$/;
const maxRow = 16 * 1024 * 1024;
const maxTotal = 128 * 1024 * 1024;
const maxStore = 512 * 1024 * 1024;
const maxCatalogStore = 32 * 1024 * 1024;
const maxNodes = 100_000;
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const decode = new TextDecoder('utf-8', { fatal: true });
const object = (value: unknown): RecordData | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as RecordData : undefined;
const string = (value: unknown) => typeof value === 'string' && value.trim() ? value : undefined;

export function isCursorStorePath(path: string) {
  const folder = dirname(path), parent = dirname(folder);
  return basename(path) === 'store.db' && uuid.test(basename(folder)) &&
    (basename(parent) === 'acp-sessions' || basename(parent) === 'chats' || basename(dirname(parent)) === 'chats');
}

async function sidecar(path: string) {
  const file = join(dirname(path), 'meta.json');
  const info = await lstat(file).catch(() => undefined);
  const value = info?.isFile() && info.size <= 1024 * 1024 ? await optionalJson(file) : {};
  if (value.schemaVersion !== undefined && value.schemaVersion !== 1) return {};
  return { cwd: typeof value.cwd === 'string' && isAbsolute(value.cwd) ? value.cwd : undefined,
    title: string(value.title), created: value.createdAtMs, updated: value.updatedAtMs };
}

function parseJson(bytes: Uint8Array) {
  try { return object(JSON.parse(decode.decode(bytes))); }
  catch { fail('invalid', 'Invalid Cursor Store JSON'); }
}

/** Walk protobuf wire fields with length checks, never scan raw bytes for tags. */
function* fields(bytes: Buffer): Generator<[number, Buffer | undefined]> {
  let at = 0;
  const varint = () => {
    let value = 0;
    for (let shift = 0; shift < 35 && at < bytes.length; shift += 7) {
      const next = bytes[at++]!;
      value += (next & 127) * 2 ** shift;
      if (!(next & 128) && value <= 0xffffffff) return value;
    }
    return fail('invalid', 'Invalid Cursor Store protobuf varint');
  };
  while (at < bytes.length) {
    const tag = varint(), wire = tag % 8, field = Math.floor(tag / 8);
    if (!field) fail('invalid', 'Invalid Cursor Store protobuf field');
    if (wire === 0) {
      let ended = false;
      for (let n = 0; n < 10 && at < bytes.length; n++) {
        const byte = bytes[at++]!;
        if (byte < 128) { ended = n < 9 || byte <= 1; break; }
      }
      if (!ended) fail('invalid', 'Invalid Cursor Store protobuf value');
    } else if (wire === 1 || wire === 5) at += wire === 1 ? 8 : 4;
    else if (wire === 2) {
      const length = varint(), end = at + length;
      if (end > bytes.length) fail('invalid', 'Truncated Cursor Store protobuf field');
      yield [field, bytes.subarray(at, end)];
      at = end;
    } else fail('invalid', 'Unsupported Cursor Store protobuf wire type');
    if (at > bytes.length) fail('invalid', 'Truncated Cursor Store protobuf value');
    if (wire !== 2) yield [field, undefined];
  }
}

function readLeaf(bytes: Buffer) {
  if (bytes[0] === 0x7b || (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)) {
    return parseJson(bytes);
  }
  let result: RecordData | undefined;
  for (const [field, body] of fields(bytes)) if (field === 4) {
    if (result) fail('invalid', 'Ambiguous Cursor Store message payload');
    if (!body) fail('invalid', 'Invalid Cursor Store message payload');
    result = parseJson(body);
  }
  return result;
}

type Reader = ReturnType<typeof openReadOnly>;
async function openStore(path: string, limit: number) {
  let remaining = limit;
  for (const suffix of ['', '-wal', '-journal']) {
    const info = await lstat(path + suffix).catch((error: NodeJS.ErrnoException) => {
      if (suffix && error.code === 'ENOENT') return;
      throw error;
    });
    if (!info) continue;
    if (!info.isFile()) fail('invalid', 'Cursor Store requires regular database files');
    remaining -= info.size;
    if (remaining < 0) fail('too-large', 'Cursor Store database exceeds the snapshot limit');
  }
  return openReadOnly(path);
}

function storeMetadata(db: Reader) {
  const metadataColumns = columns(db, 'meta'), blobColumns = columns(db, 'blobs');
  if (!metadataColumns.has('key') || !metadataColumns.has('value') || !blobColumns.has('id') || !blobColumns.has('data')) {
    fail('invalid', 'Unsupported Cursor Store database schema');
  }
  const meta = db.prepare("SELECT CASE WHEN length(CAST(value AS BLOB)) <= 2097152 THEN value END AS value FROM meta WHERE key='0' LIMIT 2").all();
  const raw = meta[0]?.value;
  if (meta.length !== 1 || typeof raw !== 'string' || !/^(?:[a-f0-9]{2})+$/i.test(raw)) {
    fail('invalid', 'Invalid Cursor Store metadata');
  }
  const value = parseJson(Buffer.from(raw, 'hex'));
  const root = value?.latestRootBlobId;
  if (typeof root !== 'string' || !digest.test(root)) fail('missing', 'Cursor Store has no published conversation root');
  return { root, agentId: value?.agentId, title: string(value?.name), created: value?.createdAt };
}

function blobReader(db: Reader) {
  const size = db.prepare("SELECT CASE WHEN typeof(data)='blob' THEN length(data) END AS bytes FROM blobs WHERE id=? LIMIT 2");
  const load = db.prepare('SELECT data FROM blobs WHERE id=?');
  let total = 0, count = 0;
  return (id: string) => {
    if (++count > maxNodes) fail('too-large', 'Cursor Store graph exceeds the traversal limit');
    const matches = size.all(id);
    const length = matches[0]?.bytes;
    if (matches.length !== 1 || typeof length !== 'number') fail('invalid', 'Cursor Store blob reference is missing or ambiguous');
    total += length;
    if (length > maxRow || total > maxTotal) fail('too-large', 'Cursor Store graph exceeds the read limit');
    const raw = load.get(id)?.data;
    if (!(raw instanceof Uint8Array) || sha(raw) !== id) fail('invalid', 'Cursor Store blob digest mismatch');
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  };
}

function reference(value: Buffer | undefined) {
  if (value?.length !== 32) fail('invalid', 'Invalid Cursor Store graph reference');
  return value.toString('hex');
}

function textField(value: Buffer | undefined) {
  if (!value) fail('invalid', 'Invalid Cursor Store text field');
  try { return decode.decode(value); }
  catch { fail('invalid', 'Invalid UTF-8 in Cursor Store conversation'); }
}

function exactFields(bytes: Buffer, tags: number[], error: string) {
  const result: Buffer[] = [];
  for (const [tag, value] of fields(bytes)) {
    if (tag !== tags[result.length] || !value) fail('invalid', error);
    result.push(value);
  }
  if (result.length !== tags.length) fail('invalid', error);
  return result;
}

// Cursor Agent 2026.03.20: state turns -> agent turn -> user and assistant steps.
// Reject unverified variants instead of silently importing a partial turn.
function turnRows(state: ReturnType<typeof fields>, get: ReturnType<typeof blobReader>) {
  const rows: RecordData[] = [];
  for (const [field, turnRef] of state) {
    if (field !== 8) fail('invalid', 'Unsupported Cursor Store conversation state');
    const [agentTurn] = exactFields(get(reference(turnRef)), [1], 'Unsupported Cursor Store turn');
    let user = false, request = false;
    for (const [tag, body] of fields(agentTurn!)) {
      if (tag === 1 && !user) {
        user = true;
        const [input, messageId] = exactFields(get(reference(body)), [1, 2], 'Unsupported Cursor Store user message');
        if (!textField(messageId).trim()) fail('invalid', 'Missing Cursor Store user message ID');
        const content = textField(input);
        if (!content.trim()) fail('invalid', 'Empty Cursor Store user message');
        rows.push({ role: 'user', content });
      } else if (tag === 2 && user && !request) {
        const [step] = exactFields(get(reference(body)), [1], 'Unsupported Cursor Store step');
        const [output] = exactFields(step!, [1], 'Unsupported Cursor Store assistant message');
        const content = textField(output);
        if (!content.trim()) fail('invalid', 'Empty Cursor Store assistant message');
        rows.push({ role: 'assistant', content });
      } else if (tag === 3 && user && !request) {
        textField(body);
        request = true;
      } else fail('invalid', 'Unsupported Cursor Store agent turn');
    }
    if (!user) fail('invalid', 'Cursor Store turn has no user message');
  }
  return rows;
}

function readRows(get: ReturnType<typeof blobReader>, root: string, rootBytes: Buffer) {
  const stack = [{ id: root, leaf: false, depth: 0 }];
  const rows: RecordData[] = [];
  const seenCalls = new Set<string>(), seenResults = new Set<string>();
  while (stack.length) {
    const { id, leaf, depth } = stack.pop()!;
    if (depth > 48) fail('too-large', 'Cursor Store graph exceeds the traversal limit');
    const bytes = depth === 0 ? rootBytes : get(id);
    if (!leaf) {
      const children: { id: string; leaf: boolean }[] = [];
      for (const [field, child] of fields(bytes)) {
        if (field !== 1 && field !== 2) continue;
        if (children.length + stack.length >= maxNodes) fail('too-large', 'Cursor Store graph exceeds the traversal limit');
        children.push({ id: reference(child), leaf: field === 1 });
      }
      if (!children.length) fail('invalid', 'Cursor Store node has no supported references');
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i]!;
        stack.push({ ...child, depth: depth + 1 });
      }
      continue;
    }
    const m = readLeaf(bytes);
    if (!m || !['system', 'developer', 'user', 'assistant', 'tool'].includes(m.role)) fail('invalid', 'Unsupported Cursor Store message leaf');
    if (m.role === 'system' || m.role === 'developer') continue;
    const content: RecordData[] = [];
    if (typeof m.content === 'string' && m.role !== 'tool') content.push({ type: 'text', text: m.content });
    const addCall = (id: unknown, name: unknown, input: unknown) => {
      if (!string(id) || !string(name)) return;
      if (seenCalls.has(id as string)) fail('invalid', 'Duplicate Cursor Store tool call');
      seenCalls.add(id as string);
      content.push({ type: 'tool_use', id, name, input });
    };
    const addResult = (id: unknown, result: unknown, isError: boolean) => {
      if (!string(id) || typeof result !== 'string') return;
      if (seenResults.has(id as string)) fail('invalid', 'Duplicate Cursor Store tool result');
      seenResults.add(id as string);
      content.push({ type: 'tool_result', tool_use_id: id, content: result, is_error: isError });
    };
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const c of m.tool_calls) addCall(c?.id, c?.function?.name, c?.function?.arguments);
    }
    if (m.role === 'tool') addResult(m.tool_call_id, m.content, m.isError === true || !!m.error);
    if (Array.isArray(m.content)) for (const b of m.content) {
      if (b?.type === 'text' && typeof b.text === 'string' && m.role !== 'tool') content.push({ type: 'text', text: b.text });
      else if (b?.type === 'tool-call' && m.role === 'assistant') addCall(b.toolCallId, b.toolName, b.args);
      else if (b?.type === 'tool_use' && m.role === 'assistant') addCall(b.id ?? b.toolCallId, b.name ?? b.toolName, b.input ?? b.args);
      else if (b?.type === 'tool-result' && m.role !== 'assistant') addResult(b.toolCallId, b.result, b.isError === true || !!b.error);
      else if (b?.type === 'tool_result' && m.role !== 'assistant') addResult(b.tool_use_id, b.content, b.is_error === true);
    }
    if (content.length) rows.push({ role: m.role, content });
  }
  return rows;
}

export async function readCursorStore(ref: ExternalSessionRef) {
  const path = ref.sourcePath, sessionId = basename(dirname(path));
  if (!isCursorStorePath(path) || ref.sessionId !== sessionId) fail('invalid', 'Cursor Store session identity does not match the selection');
  const info = await lstat(path);
  if (!info.isFile() || !(await lstat(dirname(path))).isDirectory()) fail('invalid', 'Cursor Store requires a regular database and session directory');
  const side = await sidecar(path);
  const db = await openStore(path, maxStore);
  try {
    const meta = storeMetadata(db);
    const get = blobReader(db), root = get(meta.root);
    let isTurnStore = false;
    for (const [field] of fields(root)) if (field === 8) { isTurnStore = true; break; }
    if (isTurnStore && meta.agentId !== sessionId) fail('conflict', 'Cursor Store agent ID does not match the selection');
    const rows = isTurnStore ? turnRows(fields(root), get) : readRows(get, meta.root, root);
    if (!rows.some(row => row.role === 'user' && (typeof row.content === 'string' ? row.content.trim() :
      row.content.some((b: RecordData) => b.type === 'text' && b.text.trim())))) {
      fail('missing', 'Cursor Store contains no readable public user messages');
    }
    const created = normalizeTimestamp(meta.created ?? side.created, Math.round(info.birthtimeMs));
    const updated = normalizeTimestamp(side.updated, Math.round(info.mtimeMs));
    const title = truncateTitle(cleanTitleText(meta.title ?? side.title));
    return await sessionFromRecords({ agent: 'cursor', id: sessionId, path, cwd: side.cwd, title, created, updated, rows,
      sourceHash: sha(JSON.stringify([meta.root, title, side.cwd, created, updated])),
      warnings: ['Cursor Store archive only. The published graph is not a verified model continuation window. Unsupported blocks are omitted.'] });
  } finally { db.close(); }
}

const directories = async (path: string) => (await readdir(path, { withFileTypes: true }).catch(() => []))
  .filter(entry => entry.isDirectory()).map(entry => join(path, entry.name));

export async function discoverCursorStores(roots: readonly string[]): Promise<DiscoveredSession[]> {
  const found = new Map<string, DiscoveredSession>();
  for (const root of roots) {
    const scope = basename(root);
    const locations = scope === 'chats' || scope === 'acp-sessions' ? [root] : [join(root, 'chats'), join(root, 'acp-sessions')];
    for (const location of locations) {
      const first = await directories(location);
      const folders = basename(location) === 'chats' ? [
        ...first.filter(p => uuid.test(basename(p))),
        ...(await Promise.all(first.filter(p => !uuid.test(basename(p))).map(directories))).flat(),
      ] : first;
      for (const folder of folders) {
        const id = basename(folder), path = join(folder, 'store.db');
        if (!uuid.test(id) || found.has(path)) continue;
        const [info, side] = await Promise.all([lstat(path).catch(() => undefined), sidecar(path)]);
        if (!info?.isFile() && !side.title && !side.cwd && side.created === undefined) continue;
        // Discovery reports a body candidate; only preview authenticates its graph.
        const size = info?.isFile() ? info.size : 0;
        let title = side.title, created = side.created;
        if (!title && size > 0 && size <= maxCatalogStore) {
          const db = await openStore(path, maxCatalogStore).catch(() => undefined);
          if (db) try {
            const meta = storeMetadata(db);
            title = meta.title;
            created ??= meta.created;
          } catch { /* Catalog metadata can outlive a usable graph. */ }
          finally { db.close(); }
        }
        const bucket = dirname(folder);
        const project = basename(location) === 'chats' && bucket !== location
          ? localProject('cursor', 'fallback', bucket, null, basename(bucket)) : undefined;
        found.set(path, fromCwd({ agentId: 'cursor', sessionId: id, sourcePath: path,
          title: truncateTitle(cleanTitleText(title)) || id,
          workspacePath: side.cwd, sizeBytes: size, bodyAvailable: size > 0 && size <= maxStore,
          createdAt: normalizeTimestamp(created, Math.round(info?.birthtimeMs ?? 0)),
          updatedAt: normalizeTimestamp(side.updated, Math.round(info?.mtimeMs ?? 0)) }, project));
      }
    }
  }
  return [...found.values()];
}
