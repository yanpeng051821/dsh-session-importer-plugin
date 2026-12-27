import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { PassThrough, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createZstdDecompress } from 'node:zlib';
import { fail } from '../ir/types.ts';
import { flattenContentBlocks } from '../ir/normalize.ts';
import { codexPageHeader, codexPageName, type CodexPageSegment } from './codex-pages.ts';

type Row = Record<string, unknown>;
const MAX_LINE_BYTES = 32 * 1024 * 1024;

export async function *rolloutJsonRows(path: string, hash: ReturnType<typeof createHash>,
  counts: { malformedLines: number; unterminatedMalformedLine?: boolean },
  provider = 'Codex', strict = false, prefixBytes?: number) {
  const tap = new Transform({ transform(chunk, _enc, cb) {
    if (prefixBytes === undefined) hash.update(chunk);
    cb(null, chunk);
  } });
  const output = new PassThrough();
  const fd = strict ? await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) : undefined;
  if (fd && !(await fd.stat().catch(() => undefined))?.isFile()) {
    await fd.close();
    fail('invalid', `${provider} rollout must be a regular file`);
  }
  const source = fd ? fd.createReadStream({ autoClose: false }) : createReadStream(path);
  const decoderStream = /\.(?:zst|zstd)$/.test(path) ? createZstdDecompress() : path.endsWith('.gz') ? createGunzip() : undefined;
  const done = decoderStream ? pipeline(source, tap, decoderStream, output) : pipeline(source, tap, output);
  // Stream errors also reach the iterator; observe the pipeline immediately on early cancellation.
  void done.catch(() => {});
  let parts: Buffer[] = [], bytes = 0;
  let remaining = prefixBytes;
  const decoder = strict ? new TextDecoder('utf-8', { fatal: true }) : undefined;
  function add(part: Buffer) {
    bytes += part.length;
    if (bytes > MAX_LINE_BYTES) fail('too-large', `${provider} JSONL record exceeds 32 MiB; no partial history was imported`);
    if (part.length) parts.push(part);
  }
  function finish(unterminated = false): Row | undefined {
    const buffer = parts.length === 1 ? parts[0]! : Buffer.concat(parts, bytes);
    parts = []; bytes = 0;
    try {
      const line = (decoder ? decoder.decode(buffer) : buffer.toString('utf8')).trim();
      if (!line) return;
      const row: unknown = JSON.parse(line);
      if (row && typeof row === 'object' && !Array.isArray(row)) return row as Row;
    } catch { /* count malformed records without retaining their contents */ }
    counts.malformedLines++;
    if (unterminated) counts.unterminatedMalformedLine = true;
  }
  try {
    for await (const chunk of output) {
      const data: Buffer = remaining === undefined ? chunk : chunk.subarray(0, remaining);
      if (remaining !== undefined) {
        hash.update(data);
        remaining -= data.length;
      }
      let start = 0;
      for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, start)) {
        add(data.subarray(start, end));
        const row = finish();
        if (row) yield row;
        start = end + 1;
      }
      add(data.subarray(start));
      if (remaining === 0) {
        if (bytes) fail('invalid', 'Codex history cutoff does not end at a JSONL record boundary');
        return;
      }
    }
    if (remaining !== undefined) fail('invalid', 'Codex history cutoff exceeds the decoded source');
    if (bytes) {
      const row = finish(true);
      if (row) yield row;
    }
    await done;
  } finally {
    output.destroy();
    await done.catch(() => {});
    await fd?.close();
  }
}

async function revision(path: string) {
  const s = await stat(path, { bigint: true });
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
}

function messageKey(role: string, text: string): string {
  return `${role}:${createHash('sha256').update(text.trim()).digest('hex')}`;
}

/** Old segments use event_msg; newer ones may duplicate a message in response_item.
 * Count matching public messages per segment, then replay without caching raw bodies.
 * Hash both physical passes (including compressed bytes); reject concurrent rewrites. */
export function streamCodexRollouts(
  segments: readonly string[], threadId: string,
  observe?: (row: Row, position: number, segment: number) => void,
  pages?: readonly CodexPageSegment[],
) {
  let sourceHash: string | undefined;
  let position = 0;
  const counts = { malformedLines: 0 };
  async function *read(path: string, hash: ReturnType<typeof createHash>, state: typeof counts, page?: CodexPageSegment) {
    const name = codexPageName(path);
    let needsHeader = !page && !!name && name.threadId !== name.rolloutId;
    let ordinal = page?.page.start ?? 0;
    let first = true;
    for await (const row of rolloutJsonRows(path, hash, state, 'Codex', !!page, page?.end?.bytes)) {
      if (page) {
        if ((first && JSON.stringify(codexPageHeader(path, row)) !== JSON.stringify(page.page)) ||
            (!first && row.type === 'session_meta') || row.ordinal !== ordinal ||
            (page.end && ordinal >= page.end.ordinal)) {
          fail('invalid', 'Codex paginated history header or ordinal does not match its lineage');
        }
        ordinal++;
      } else if ((needsHeader && row.type !== 'session_meta') ||
        (row.type === 'session_meta' && codexPageHeader(path, row) !== undefined)) {
        fail('invalid', 'Codex paginated history requires a verified source lineage');
      }
      needsHeader = false;
      first = false;
      yield row;
    }
    if (page && (first || state.malformedLines || (page.end && ordinal !== page.end.ordinal))) {
      fail('invalid', 'Codex paginated history does not match its recorded cutoff');
    }
    if (needsHeader) fail('invalid', 'Codex rollout does not have a verified session header');
  }
  async function *scan() {
    const hashes: string[] = [];
    const revisions = await Promise.all(segments.map(revision));
    let observed = 0;
    const probes = [];
    for (const [segment, path] of segments.entries()) {
      const responseCounts = new Map<string, number>();
      let identity: string | undefined;
      const probe = createHash('sha256');
      for await (const row of read(path, probe, { malformedLines: 0 }, pages?.[segment])) {
        observe?.(row, ++observed, segment);
        const raw = (row.payload ?? row) as Row;
        const p = (row.type === 'response_item' ? raw.item ?? raw : raw) as Row;
        if (row.type === 'session_meta' && typeof p.id === 'string' && p.id.trim()) {
          identity = p.id.trim();
        }
        if (row.type === 'response_item' && p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) {
          const key = messageKey(p.role, flattenContentBlocks(p.content).text);
          responseCounts.set(key, 1 + (responseCounts.get(key) ?? 0));
        }
      }
      // Fork preambles can contain an ancestor's session_meta before the actual identity.
      if (!pages && threadId && identity && identity !== threadId) {
        fail('conflict', 'Codex rollout identity changed after discovery; refresh the local index');
      }
      probes.push({ digest: probe.digest('hex'), responseCounts });
    }
    for (const [i, path] of segments.entries()) {
      const { digest: probed, responseCounts } = probes[i]!;
      const replay = createHash('sha256');
      for await (const row of read(path, replay, counts, pages?.[i])) {
        position++;
        const p = (row.payload ?? row) as Row;
        if (row.type === 'event_msg' && (p?.type === 'user_message' || p?.type === 'agent_message') && typeof p.message === 'string') {
          const role = p.type === 'user_message' ? 'user' : 'assistant';
          const key = messageKey(role, p.message);
          const duplicates = responseCounts.get(key) ?? 0;
          if (duplicates > 1) responseCounts.set(key, duplicates - 1);
          else if (duplicates === 1) responseCounts.delete(key);
          else yield { ...row, type: 'response_item', payload: { type: 'message', role, content: p.message } };
          continue;
        }
        yield row;
      }
      const digest = replay.digest('hex');
      if (digest !== probed) fail('conflict', 'Codex rollout changed while reading; preview again');
      hashes.push(digest);
    }
    const after = await Promise.all(segments.map(revision));
    if (after.some((v, i) => v !== revisions[i])) fail('conflict', 'Codex rollout changed while reading; preview again');
    sourceHash = hashes.length === 1 ? hashes[0]! : createHash('sha256').update(hashes.join(':')).digest('hex');
  }
  return { rows: scan(), position: () => position, result() {
    if (!sourceHash) throw new Error('Codex scan did not finish');
    return { sourceHash, malformedLines: counts.malformedLines };
  } };
}
