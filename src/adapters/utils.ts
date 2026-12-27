import { createReadStream } from 'node:fs';
import { createZstdDecompress } from 'node:zlib';
import { Transform } from 'node:stream';
import { access, open, readdir, realpath, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';

export function expandHome(inputPath: string): string {
  if (inputPath === '~') return homedir();
  if (inputPath.startsWith('~/')) return join(homedir(), inputPath.slice(2));
  return inputPath;
}

export async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

export async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

export async function isFile(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

export async function safeRealpath(p: string): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    return resolve(p);
  }
}

export function validateAbsolutePath(p: string): string {
  if (typeof p !== 'string' || p.length === 0 || p.includes('\0')) {
    throw new Error('Invalid path: must be a non-empty string without null bytes');
  }
  const expanded = expandHome(p.trim());
  if (!isAbsolute(expanded)) {
    throw new Error(`Path must be absolute: ${p}`);
  }
  return resolve(expanded);
}

/**
 * Deduplicate and return only existing directories/files from candidate roots.
 */
export async function resolveExistingRoots(candidates: readonly string[], allowFiles = false): Promise<string[]> {
  const seen = new Set<string>();
  const existing: string[] = [];

  for (const raw of candidates) {
    if (!raw || raw.includes('\0')) continue;
    const expanded = resolve(expandHome(raw.trim()));
    try {
      const st = await stat(expanded);
      if (st.isDirectory() || (allowFiles && st.isFile())) {
        const canonical = await safeRealpath(expanded);
        if (!seen.has(canonical)) {
          seen.add(canonical);
          existing.push(canonical);
        }
      }
    } catch {
      // ignore missing root
    }
  }
  return existing;
}

/**
 * Read up to `maxLines` lines or `maxBytes` from the head of a file (strictly read-only).
 * Used by listWorkspaces / listSessions so multi-megabyte JSONLs are never fully parsed.
 */
export async function readHeadLines(
  filePath: string,
  maxLines = 40,
  maxBytes = 128 * 1024,
): Promise<string[]> {
  return (await readHeadSample(filePath, maxLines, maxBytes)).lines;
}

export async function readHeadSample(filePath: string, maxLines: number, maxBytes: number) {
  const source = createReadStream(filePath, filePath.endsWith('.zst') ? {} : { start: 0, end: maxBytes - 1 });
  const stream = filePath.endsWith('.zst') ? source.pipe(createZstdDecompress()) : source;
  source.on('error', error => stream.destroy(error));
  const chunks: Buffer[] = [];
  let bytesRead = 0;
  let complete = true;
  try {
    for await (const chunk of stream) {
      const part = Buffer.from(chunk).subarray(0, maxBytes - bytesRead);
      chunks.push(part); bytesRead += part.length;
      if (bytesRead >= maxBytes || Buffer.concat(chunks).toString('utf8').split(/\r?\n/).filter(line => line.trim()).length > maxLines) {
        complete = false;
        break;
      }
    }
  } finally {
    stream.destroy();
    source.destroy();
  }
  const lines = Buffer.concat(chunks).toString('utf8').split(/\r?\n/).filter(line => line.trim()).slice(0, maxLines);
  return { lines, complete };
}

/**
 * Read the trailing `maxBytes` of a file as lines (strictly read-only).
 * Host titles are usually appended at the end of a transcript, so peeking at
 * the tail is much cheaper than parsing a multi-megabyte JSONL in full.
 */
export async function readTailLines(filePath: string, maxBytes = 32 * 1024): Promise<string[]> {
  let handle;
  try {
    handle = await open(filePath, 'r');
    const size = (await handle.stat()).size;
    const length = Math.min(size, maxBytes);
    if (length <= 0) return [];
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    const lines = buffer.toString('utf8').split(/\r?\n/);
    if (size > length) lines.shift();
    return lines.filter(line => line.trim());
  } catch {
    return [];
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export interface JsonlReadResult {
  readonly rows: Record<string, unknown>[];
  readonly malformedLines: number;
  readonly lastMalformedBeforeRow: number;
}

/**
 * Stream-parse a JSONL file strictly read-only, tolerating and counting malformed lines.
 */
export async function readJsonlFile(filePath: string, maxFileBytes = 256 * 1024 * 1024): Promise<JsonlReadResult> {
  const info = await stat(filePath);
  if (info.size > maxFileBytes) {
    throw new Error(`JSONL file exceeds ${Math.round(maxFileBytes / (1024 * 1024))} MiB limit: ${filePath}`);
  }

  const rows: Record<string, unknown>[] = [];
  let malformedLines = 0;
  let lastMalformedBeforeRow = -1;

  const source = createReadStream(filePath);
  let decompressedBytes = 0;
  const limit = new Transform({ transform(chunk, _encoding, callback) {
    decompressedBytes += chunk.length;
    callback(decompressedBytes > maxFileBytes ? new Error('Decompressed JSONL exceeds size limit') : null, chunk);
  } });
  const decoder = filePath.endsWith('.zst') ? createZstdDecompress() : null;
  const decoded = decoder ? source.pipe(decoder) : source;
  const stream = decoded.pipe(limit);
  source.on('error', error => stream.destroy(error));
  decoder?.on('error', error => stream.destroy(error));
  stream.setEncoding('utf8');
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          rows.push(parsed as Record<string, unknown>);
        } else {
          malformedLines += 1;
          lastMalformedBeforeRow = rows.length;
        }
      } catch {
        malformedLines += 1;
        lastMalformedBeforeRow = rows.length;
      }
    }
  } finally {
    rl.close();
    stream.destroy();
    decoder?.destroy();
    source.destroy();
  }

  return { rows, malformedLines, lastMalformedBeforeRow };
}

/**
 * Recursively collect files matching a predicate up to `maxDepth`.
 */
export async function walkFiles(
  dir: string,
  predicate: (fileName: string, fullPath: string) => boolean,
  maxDepth = 5,
): Promise<string[]> {
  const results: string[] = [];

  async function visit(current: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        await visit(fullPath, depth + 1);
      } else if (entry.isFile() && predicate(entry.name, fullPath)) {
        results.push(fullPath);
      }
    }
  }

  await visit(dir, 0);
  return results;
}

export function workspaceDisplayName(workspacePath: string): string {
  const trimmed = workspacePath.replace(/\/+$/, '');
  return basename(trimmed) || workspacePath;
}
