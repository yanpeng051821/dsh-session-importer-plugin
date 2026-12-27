import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { fail } from '../ir/types.ts';
import { applyVibePublicJournal, readVibeJournal, vibeHistory, vibeObject } from './vibe-unified-journal.ts';

export { vibeObject } from './vibe-unified-journal.ts';

const storeFormat = 'mistral.vibe.unified-session-store/v1';
const sessionPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const generationPattern = /^[0-9]{16}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const maxBody = 64 * 1024 * 1024;
const maxHeader = 1024 * 1024;
const maxTranscript = 256 * 1024 * 1024;
const inflateGzip = promisify(gunzip);

type Obj = Record<string, unknown>;
const object = (value: unknown) => vibeObject(value) ?? fail('invalid', 'Expected a Vibe Unified JSON object');
const hash = (body: Uint8Array) => createHash('sha256').update(body).digest('hex');
const digest = (value: unknown) => typeof value === 'string' && digestPattern.test(value)
  ? value : fail('invalid', 'Invalid Vibe Unified digest');
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';
const stamp = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

function parse(body: Buffer): unknown {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body)); }
  catch { fail('invalid', 'Invalid Vibe Unified JSON document'); }
}

function withoutNewline(data: Buffer) {
  if (data.at(-1) !== 10) fail('invalid', 'Vibe Unified document must end with a newline');
  return data.subarray(0, -1);
}

export const isVibeSessionId = (id: string) => sessionPattern.test(id);

export function isVibeUnifiedPointer(path: string) {
  const dir = dirname(path);
  return basename(path) === 'CURRENT' && basename(dirname(dir)) === 'unified' && isVibeSessionId(basename(dir));
}

function descriptor(value: unknown) {
  const item = object(value), name = item.path;
  if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[/\\:\0]/.test(name)) {
    fail('invalid', 'Invalid Vibe Unified generation filename');
  }
  if (item.chunks != null && !Array.isArray(item.chunks)) fail('invalid', 'Invalid Vibe Unified chunk list');
  return { name, sha: digest(item.sha256), chunks: (item.chunks as unknown[] | null | undefined)?.map(digest) };
}

class VibeRead {
  private readonly observed = new Map<string, string>();
  private transcriptBytes = 0;

  async directory(path: string) {
    if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) {
      fail('invalid', 'Vibe Unified directories must not be symbolic links');
    }
  }

  async bytes(path: string, limit: number) {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat({ bigint: true });
      if (!info.isFile()) fail('invalid', 'Vibe Unified records must be regular files');
      if (info.size > BigInt(limit)) fail('too-large', 'Vibe Unified record exceeds the read limit');
      const data = Buffer.alloc(Number(info.size));
      for (let offset = 0; offset < data.length;) {
        const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
        if (!bytesRead) fail('conflict', 'Vibe Unified source changed; preview again');
        offset += bytesRead;
      }
      const key = stamp(info);
      if (key !== stamp(await handle.stat({ bigint: true })) ||
          (this.observed.has(path) && this.observed.get(path) !== key)) {
        fail('conflict', 'Vibe Unified source changed; preview again');
      }
      this.observed.set(path, key);
      return { data, updated: Number(info.mtimeMs), created: Number(info.birthtimeMs) };
    } finally { await handle.close(); }
  }

  async confirm() {
    for (const [path, previous] of this.observed) {
      const info = await lstat(path, { bigint: true }).catch(() => undefined);
      if (!info?.isFile() || stamp(info) !== previous) fail('conflict', 'Vibe Unified source changed; preview again');
    }
  }

  async document(path: string, sha: string, limit = maxBody) {
    const body = withoutNewline((await this.bytes(path, limit)).data);
    if (hash(body) !== sha) fail('invalid', 'Vibe Unified document digest mismatch');
    return { value: object(parse(body)), bytes: body.length };
  }

  async *items(items: unknown, dir: string, chunks: string[] | undefined, bytes: number) {
    if (!Array.isArray(items) || chunks && items.length) fail('invalid', 'Invalid Vibe Unified transcript envelope');
    this.charge(bytes);
    if (!chunks) { yield* items; return; }
    if (chunks.length) await this.directory(dir);
    for (const sha of chunks) {
      const gzip = await this.bytes(join(dir, `${sha}.json.gz`), maxBody).catch(error => {
        if (!missing(error)) throw error;
      });
      let data: Buffer;
      if (gzip) {
        try { data = await inflateGzip(gzip.data, { maxOutputLength: maxBody }); }
        catch { fail('invalid', 'Invalid or oversized Vibe Unified gzip chunk'); }
      } else {
        data = (await this.bytes(join(dir, `${sha}.json`), maxBody)).data;
      }
      const body = withoutNewline(data);
      if (hash(body) !== sha) fail('invalid', 'Vibe Unified chunk digest mismatch');
      this.charge(body.length);
      const batch = parse(body);
      if (!Array.isArray(batch)) fail('invalid', 'Invalid Vibe Unified transcript chunk');
      yield* batch;
    }
  }

  private charge(bytes: number) {
    this.transcriptBytes += bytes;
    if (this.transcriptBytes > maxTranscript) fail('too-large', 'Vibe Unified transcripts exceed the combined read limit');
  }
}

export async function openVibeGeneration(path: string, id: string) {
  if (!isVibeUnifiedPointer(path) || basename(dirname(path)) !== id) fail('invalid', 'Invalid Vibe Unified session path');
  // Resolve only the configured root prefix. The store components below it must be real directories.
  const root = await realpath(resolve(dirname(path), '../..'));
  const unified = join(root, 'unified'), dir = join(unified, id);
  const read = new VibeRead();
  await read.directory(unified);
  await read.directory(dir);
  const pointer = await read.bytes(join(dir, 'CURRENT'), maxHeader);
  const current = object(parse(withoutNewline(pointer.data)));
  const minor = current.store_format_minor === undefined ? 1 : current.store_format_minor;
  const generation = current.generation, sequence = current.snapshot_sequence;
  if (current.store_format !== storeFormat || typeof minor !== 'number' || !Number.isInteger(minor) || minor < 1 || minor > 11) {
    fail('invalid', 'Unsupported Vibe Unified store version');
  }
  if (current.session_id !== id || typeof generation !== 'string' || !generationPattern.test(generation) ||
      typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 0 || sequence >= Number.MAX_SAFE_INTEGER) {
    fail('invalid', 'Invalid Vibe Unified generation identity');
  }
  const generations = join(dir, 'generations'), generationDir = join(generations, generation);
  await read.directory(generations);
  await read.directory(generationDir);
  const { value: manifest } = await read.document(join(generationDir, 'manifest.json'), digest(current.manifest_sha256), maxHeader);
  if ((manifest.manifest_version === undefined ? 1 : manifest.manifest_version) !== 1 || manifest.session_id !== id ||
      manifest.generation !== generation || manifest.snapshot_sequence !== sequence) {
    fail('invalid', 'Vibe Unified CURRENT and manifest disagree');
  }
  if (manifest.execution_state !== 'quiescent') fail('invalid', 'Vibe Unified generation is not quiescent');
  const journalRef = object(manifest.recovery_journal_segment);
  const journalName = `${String(sequence + 1).padStart(16, '0')}.jsonl`;
  if (journalRef.path !== `journal/${journalName}` || journalRef.first_sequence !== sequence + 1) {
    fail('invalid', 'Invalid Vibe Unified recovery journal reference');
  }
  await read.directory(join(dir, 'journal'));
  const journalPath = join(dir, 'journal', journalName);
  const journal = await (async () => {
    const { data, updated } = await read.bytes(journalPath, maxBody);
    return { ...readVibeJournal(data, sequence + 1), bytes: data.length, updated };
  })();

  const checkpointDescriptor = descriptor(manifest.checkpoint);
  const projectionDescriptor = descriptor(manifest.projection_state);
  const runtimeDescriptor = descriptor(manifest.runtime_state);
  const checkpointVersion = object(manifest.checkpoint).checkpoint_version;
  if (checkpointVersion !== undefined && checkpointVersion !== 1) {
    fail('invalid', 'Unsupported Vibe Core checkpoint version');
  }
  if (new Set([checkpointDescriptor.name, projectionDescriptor.name, runtimeDescriptor.name, 'manifest.json']).size !== 4) {
    fail('invalid', 'Vibe Unified generation reuses a document filename');
  }
  const chunks = join(dir, 'chunks');
  const load = (ref: typeof checkpointDescriptor) => read.document(join(generationDir, ref.name), ref.sha);
  const requireBinding = (value: Obj, versionKey: string, version: number) => {
    const storedVersion = value[versionKey] === undefined && version === 1 ? 1 : value[versionKey];
    if (storedVersion !== version ||
        value.session_id !== id || value.snapshot_sequence !== sequence) {
      fail('invalid', 'Vibe Unified state version or session binding disagrees with the manifest');
    }
  };

  return {
    created: pointer.created, updated: journal.lastDigest ? Math.max(pointer.updated, journal.updated) : pointer.updated,
    revision: journal.lastDigest ? hash(Buffer.concat([pointer.data, Buffer.from(journal.lastDigest, 'hex')])) : hash(pointer.data),
    hasRecoveryRecords: journal.lastDigest !== null,
    confirm: () => read.confirm(),
    async archiveSize() {
      const paths = [join(generationDir, projectionDescriptor.name)];
      if (projectionDescriptor.chunks?.length) await read.directory(chunks);
      for (const sha of new Set(projectionDescriptor.chunks)) {
        const gzip = join(chunks, `${sha}.json.gz`);
        const compressed = await lstat(gzip).catch(error => {
          if (!missing(error)) throw error;
        });
        paths.push(compressed ? gzip : join(chunks, `${sha}.json`));
      }
      let bytes = journal.bytes;
      for (const file of paths) {
        const info = await lstat(file);
        if (!info.isFile()) fail('invalid', 'Vibe Unified archive requires regular files');
        bytes += info.size;
      }
      return bytes;
    },
    async metadata() {
      let sidecar: Obj | undefined;
      try {
        const row = vibeObject(parse((await read.bytes(join(dir, 'meta.json'), maxHeader)).data));
        if (row?.session_id === id) sidecar = row;
      } catch { /* Optional display metadata does not authorize history reads. */ }
      return sidecar;
    },
    async runtime() {
      const { value } = await load(runtimeDescriptor);
      requireBinding(value, 'runtime_state_version', 3);
      // Fields outside session_metadata are intentionally not projected. Verify the
      // pooled capability reference without parsing it into the portable session.
      if (runtimeDescriptor.chunks) {
        if (runtimeDescriptor.chunks.length !== 1 || value.core_capabilities != null) {
          fail('invalid', 'Invalid Vibe Unified capability envelope');
        }
        let count = 0;
        for await (const _ of read.items([], chunks, runtimeDescriptor.chunks, 0)) count++;
        if (count !== 1) fail('invalid', 'Invalid Vibe Unified capability chunk');
      }
      let metadata = object(value.session_metadata);
      for (const record of journal.publicRecords) {
        if (record.type === 'session_relocated') metadata = object(record.payload.metadata);
      }
      return { metadata, createdAt: manifest.created_at };
    },
    async *archive() {
      const { value, bytes } = await load(projectionDescriptor);
      requireBinding(value, 'projection_state_version', 1);
      const entries = read.items(vibeHistory(value.snapshot, id), chunks, projectionDescriptor.chunks, bytes);
      if (!journal.publicRecords.length) {
        yield* entries;
      } else {
        const base: unknown[] = [];
        for await (const entry of entries) {
          if (base.length >= 1_000_000) fail('too-large', 'Vibe Unified journal history exceeds the entry limit');
          base.push(entry);
        }
        yield* applyVibePublicJournal(base, value.watermark, id, journal.publicRecords);
      }
    },
    async context() {
      const { value, bytes } = await load(checkpointDescriptor);
      if (value.checkpoint_version !== 1) fail('invalid', 'Unsupported Vibe Core checkpoint version');
      const turn = vibeObject(value.turn)?.type;
      if (turn !== 'idle' && turn !== 'terminal') fail('invalid', 'Vibe Core checkpoint has unsettled work');
      return { items: read.items(object(value.context).messages, chunks, checkpointDescriptor.chunks, bytes),
        compacted: typeof value.compaction_count === 'number' && value.compaction_count > 0 };
    },
  };
}
