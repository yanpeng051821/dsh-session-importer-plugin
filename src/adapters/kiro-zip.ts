import { once } from 'node:events';
import { close, constants, fstat, open } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { crc32 } from 'node:zlib';
import yauzl, { type Entry, type ZipFile } from 'yauzl';
import { fail, ImporterError, type DiscoveredSession, type ExternalSessionRef } from '../ir/types.ts';
import { fromCwd } from './local-project.ts';
import { kiroBodyLimit, kiroMetadataLimit, kiroV3Canonical, kiroV3SessionName,
  parseKiroV3Metadata, parseKiroV3Transcript } from './kiro-v3.ts';

const openFd = promisify(open), closeFd = promisify(close), statFd = promisify(fstat);
const maxArchiveBytes = 512 * 1024 * 1024;
export const isKiroZip = (path: string) => /\.zip$/i.test(path);

async function withKiroZip<T>(path: string, read: (zip: ZipFile) => Promise<T>) {
  const fd = await openFd(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let zip: ZipFile | undefined;
  try {
    const before = await statFd(fd, { bigint: true });
    if (!before.isFile()) fail('invalid', 'Kiro ZIP must be a regular file');
    if (before.size > BigInt(maxArchiveBytes)) fail('too-large', 'Kiro ZIP exceeds its read limit');
    try { zip = await yauzl.fromFdPromise(fd, { autoClose: false, strictFileNames: true }); }
    catch { fail('invalid', 'Invalid Kiro ZIP archive'); }
    if (zip.entryCount > 8192) fail('too-large', 'Kiro ZIP has too many entries');
    const result = await read(zip);
    const after = await lstat(path, { bigint: true }).catch(() => undefined);
    if (!after?.isFile() || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      fail('conflict', 'Kiro ZIP changed while reading; preview again');
    }
    return result;
  } finally {
    if (zip) {
      const closed = once(zip, 'close');
      zip.close();
      await closed;
    } else {
      await closeFd(fd);
    }
  }
}

function checkEntry(entry: Entry, limit: number) {
  const type = (entry.externalFileAttributes >>> 16) & 0o170000;
  if ((type && type !== 0o100000) || entry.isEncrypted() || ![0, 8].includes(entry.compressionMethod)) {
    fail('invalid', 'Unsupported Kiro ZIP entry type');
  }
  if (entry.uncompressedSize > limit) fail('too-large', 'Kiro ZIP entry exceeds its read limit');
}

async function* readEntry(zip: ZipFile, entry: Entry) {
  let crc = 0, size = 0;
  try {
    const stream = await zip.openReadStreamPromise(entry);
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      crc = crc32(chunk, crc);
      size += chunk.length;
      yield chunk;
    }
  } catch { fail('invalid', 'Unreadable Kiro ZIP entry'); }
  if (crc !== entry.crc32 || size !== entry.uncompressedSize) fail('invalid', 'Kiro ZIP entry failed integrity checks');
}

async function sessionEntries(zip: ZipFile) {
  const entries = new Map<string, Entry>();
  try {
    for await (const entry of zip.eachEntry()) {
      if (entries.has(entry.fileName)) fail('invalid', 'Duplicate entry in Kiro ZIP');
      entries.set(entry.fileName, entry);
    }
  } catch (error) {
    if (error instanceof ImporterError) throw error;
    fail('invalid', 'Invalid Kiro ZIP directory');
  }
  const manifests = [...entries.values()].filter(entry => /(?:^|\/)session\.json$/.test(entry.fileName));
  if (manifests.length !== 1) fail('invalid', 'Kiro ZIP must contain one V3 session manifest');
  const manifest = manifests[0]!;
  const prefix = manifest.fileName.slice(0, -'session.json'.length);
  const folderId = prefix ? prefix.slice(0, -1) : undefined;
  if (folderId && !kiroV3SessionName.test(folderId)) fail('invalid', 'Invalid Kiro ZIP session directory');
  if (prefix && entries.has('messages.jsonl')) fail('invalid', 'Ambiguous Kiro ZIP transcript');
  checkEntry(manifest, kiroMetadataLimit);
  const chunks: Buffer[] = [];
  for await (const chunk of readEntry(zip, manifest)) chunks.push(chunk);
  return { meta: parseKiroV3Metadata(Buffer.concat(chunks), folderId), body: entries.get(`${prefix}messages.jsonl`) };
}

export async function discoverKiroZip(agentId: string, sourcePath: string): Promise<DiscoveredSession | undefined> {
  try {
    return await withKiroZip(sourcePath, async zip => {
      const { meta, body } = await sessionEntries(zip);
      const size = body?.uncompressedSize ?? 0;
      const bodyAvailable = !!body && size > 0 && (() => {
        try { checkEntry(body, kiroBodyLimit); return true; } catch { return false; }
      })();
      return fromCwd({ agentId, sessionId: meta.id, sourcePath, workspacePath: meta.cwd, title: meta.title || meta.id,
        createdAt: meta.created, updatedAt: meta.updated, sizeBytes: size, bodyAvailable });
    });
  } catch { return undefined; }
}

export function readKiroZip(ref: ExternalSessionRef) {
  return withKiroZip(ref.sourcePath, async zip => {
    const { meta, body } = await sessionEntries(zip);
    if (meta.id !== ref.sessionId) fail('conflict', 'Kiro ZIP manifest names another session');
    if (!body) fail('missing', 'Kiro ZIP has no transcript');
    checkEntry(body, kiroBodyLimit);
    return kiroV3Canonical(ref, meta, await parseKiroV3Transcript(readEntry(zip, body)));
  });
}
