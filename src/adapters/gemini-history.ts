import { constants } from 'node:fs';
import { lstat, open, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, basename, isAbsolute, join } from 'node:path';
import { fail } from '../ir/types.ts';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';

type Message = Record<string, unknown>;
export interface GeminiSessionJson {
  sessionId?: string;
  projectHash?: string;
  cwd?: string;
  projectPath?: string;
  startTime?: string | number;
  lastUpdated?: string | number;
  summary?: string;
  kind?: 'main' | 'subagent';
  messages?: Message[];
}

const object = (value: unknown): Message | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Message : undefined;

const stamp = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const metadataKeys = ['sessionId', 'projectHash', 'cwd', 'projectPath', 'startTime', 'lastUpdated', 'summary', 'kind'] as const;
const knownMetadata = new Set<string>([...metadataKeys, 'messages', 'memoryScratchpad', 'directories']);
const unsupported = () => fail('invalid', 'Unsupported Gemini history operation; cannot verify the saved timeline');

function journal() {
  const meta: Message = {};
  const messages = new Map<string, Message>();
  const sizes = new Map<string, number>();
  let bytes = 0;
  const save = (id: string, message: Message) => {
    const size = Buffer.byteLength(JSON.stringify(message)) + 128;
    bytes += size - (sizes.get(id) ?? 0);
    if (bytes > 64 * 1024 * 1024 || (!messages.has(id) && messages.size >= 250_000)) {
      fail('too-large', 'Gemini retained history exceeds its read limit; no partial history was imported');
    }
    sizes.set(id, size);
    messages.set(id, message);
  };
  const remove = (id: string) => {
    bytes -= sizes.get(id) ?? 0;
    sizes.delete(id);
    messages.delete(id);
  };
  const clear = () => { messages.clear(); sizes.clear(); bytes = 0; };
  const add = (value: unknown) => {
    const m = object(value);
    if (!m || typeof m.id !== 'string' || !m.id || typeof m.type !== 'string') unsupported();
    else save(m.id, m);
  };
  const patchMessage = (value: unknown) => {
    const patch = object(value);
    if (!patch || typeof patch.id !== 'string' || !patch.id || Object.keys(patch).some(key => !['id', 'content', 'toolCalls'].includes(key))) {
      return unsupported();
    }
    const tools = patch.toolCalls;
    if (tools !== undefined && (!Array.isArray(tools) || tools.some(value => {
      const tool = object(value);
      return !tool || typeof tool.id !== 'string' || Object.keys(tool).some(key => !['id', 'result'].includes(key));
    }))) return unsupported();
    const current = messages.get(patch.id);
    if (!current) return;
    if (patch.content !== undefined) current.content = patch.content;
    if (current.type === 'gemini' && Array.isArray(current.toolCalls) && Array.isArray(tools)) {
      for (const value of tools) {
        const update = object(value);
        if (!update || typeof update.id !== 'string' || !('result' in update)) continue;
        const tool = current.toolCalls.find(t => object(t)?.id === update.id);
        if (tool) tool.result = update.result;
      }
    }
    save(patch.id, current);
  };
  const ids = (value: unknown): string[] => {
    if (!Array.isArray(value) || value.some(id => typeof id !== 'string' || !id)) return unsupported();
    return value;
  };
  function apply(row: Message) {
    const operations = Object.keys(row).filter(key => key.startsWith('$'));
    const operation = operations[0];
    if (operations.length && (operations.length !== 1 || Object.keys(row).length !== 1)) return unsupported();
    if (operation === '$rewindTo') {
      if (typeof row.$rewindTo !== 'string' || !row.$rewindTo) return unsupported();
      if (!messages.has(row.$rewindTo)) clear();
      else {
        let cut = false;
        for (const id of messages.keys()) {
          if (id === row.$rewindTo) cut = true;
          if (cut) remove(id);
        }
      }
    } else if (operation === '$patch') {
      const patch = object(row.$patch);
      if (!patch) return unsupported();
      const { updates, removeIds, orderIds, ...single } = patch;
      if (Object.keys(single).length) patchMessage(single);
      if (updates !== undefined) {
        if (!Array.isArray(updates)) return unsupported();
        updates.forEach(patchMessage);
      }
      if (removeIds !== undefined) for (const id of ids(removeIds)) remove(id);
      if (orderIds !== undefined) {
        const tail = new Map<string, Message>();
        for (const id of ids(orderIds)) {
          const m = messages.get(id);
          if (m) tail.set(id, m);
        }
        for (const id of tail.keys()) messages.delete(id);
        for (const [id, m] of tail) messages.set(id, m);
      }
    } else if (operation && operation !== '$set') return unsupported();
    else if (typeof row.id === 'string') add(row);
    else {
      const value = operation === '$set' ? object(row.$set) : row;
      if (!value || (!operation && (typeof value.sessionId !== 'string' || typeof value.projectHash !== 'string'))) return unsupported();
      if (operation && Object.keys(value).some(key => !knownMetadata.has(key))) return unsupported();
      for (const key of ['sessionId', 'projectHash'] as const) if (Object.hasOwn(value, key) &&
        (typeof value[key] !== 'string' || !value[key] || (meta[key] !== undefined && value[key] !== meta[key]))) {
        fail('conflict', 'Gemini history identity changed within the journal');
      }
      if (Object.hasOwn(value, 'kind') && (value.kind !== 'main' && value.kind !== 'subagent' ||
        meta.kind !== undefined && value.kind !== meta.kind)) return unsupported();
      if (Object.hasOwn(value, 'messages')) {
        if (!Array.isArray(value.messages)) return unsupported();
        if (operation === '$set') clear();
        value.messages.forEach(add);
      }
      for (const key of metadataKeys) if (Object.hasOwn(value, key)) meta[key] = value[key];
    }
  }
  function finish(): GeminiSessionJson {
    if (typeof meta.sessionId !== 'string' || typeof meta.projectHash !== 'string') fail('invalid', 'Unsupported Gemini history journal');
    return { ...meta, messages: [...messages.values()] };
  }
  return { apply, finish };
}

export async function readGeminiHistory(file: string) {
  const before = await lstat(file, { bigint: true });
  if (!before.isFile()) fail('invalid', 'Gemini history must be a regular file');
  const hash = createHash('sha256');
  let data: GeminiSessionJson;
  if (file.endsWith('.jsonl')) {
    const replay = journal(), counts = { malformedLines: 0 };
    for await (const row of rolloutJsonRows(file, hash, counts, 'Gemini', true)) {
      if (counts.malformedLines) fail('invalid', 'Malformed Gemini history; refusing a partial import');
      replay.apply(row);
    }
    if (counts.malformedLines) fail('invalid', 'Malformed Gemini history; refusing a partial import');
    data = replay.finish();
  } else {
    if (before.size > 256n * 1024n * 1024n) fail('too-large', 'Gemini JSON snapshot exceeds 256 MiB');
    const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (stamp(await fd.stat({ bigint: true })) !== stamp(before)) fail('conflict', 'Gemini history changed while reading');
      const raw = Buffer.alloc(Number(before.size));
      for (let offset = 0; offset < raw.length;) {
        const { bytesRead } = await fd.read(raw, offset, raw.length - offset, offset);
        if (!bytesRead) fail('conflict', 'Gemini history changed while reading');
        offset += bytesRead;
      }
      hash.update(raw);
      try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); }
      catch { fail('invalid', 'Malformed Gemini history snapshot'); }
      if (!Array.isArray(data?.messages) || data.messages.some(message => !object(message))) {
        fail('invalid', 'Unsupported Gemini history document');
      }
    } finally { await fd.close(); }
  }
  if (stamp(await lstat(file, { bigint: true })) !== stamp(before)) fail('conflict', 'Gemini history changed while reading; preview again');
  return { data, sourceHash: hash.digest('hex'), info: { size: Number(before.size),
    mtimeMs: Number(before.mtimeMs), birthtimeMs: Number(before.birthtimeMs) } };
}

export function geminiProjectDirectory(file: string) {
  let dir = dirname(file);
  while (dirname(dir) !== dir) {
    if (basename(dir) === 'chats') return dirname(dir);
    dir = dirname(dir);
  }
  return undefined;
}

export async function geminiProjectPath(file: string, data: GeminiSessionJson) {
  if (typeof data.projectPath === 'string' && isAbsolute(data.projectPath)) return data.projectPath;
  const dir = geminiProjectDirectory(file);
  if (!dir) return undefined;
  const marker = await readFile(join(dir, '.project_root'), 'utf8').catch(() => '');
  if (isAbsolute(marker.trim())) return marker.trim();
  try {
    const index = JSON.parse(await readFile(join(dirname(dirname(dir)), 'projects.json'), 'utf8'));
    const matches = Object.entries(index.projects ?? {}).filter(([path, slug]) => isAbsolute(path) &&
      (slug === basename(dir) || createHash('sha256').update(path).digest('hex') === basename(dir)));
    if (matches.length === 1) return matches[0]?.[0];
  } catch { /* Legacy stores do not always contain a project registry. */ }
  return undefined;
}
