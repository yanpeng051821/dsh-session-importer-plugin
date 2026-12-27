import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fail } from '../ir/types.ts';
import { computeFileHash } from '../ir/normalize.ts';
import type { RecordData } from './message-records.ts';
import { readJsonlFile } from './utils.ts';

const linkType = 'session.journal_link';
const archiveName = /^[a-z][a-z0-9._-]*[.-]\d+\.jsonl$/i;
const maxBytes = 256 * 1024 * 1024;
const maxParts = 128;
const stamp = (s: Awaited<ReturnType<typeof statJournal>>) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

async function statJournal(path: string) {
  const stats = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') fail('missing', 'Copilot numbered journal predecessor is unavailable');
    throw error;
  });
  if (!stats.isFile()) fail('invalid', 'Copilot journal requires a regular file, not a symbolic link');
  return stats;
}

export function linkedCopilotHead(rows: RecordData[]) {
  return rows.some(row => row.type === linkType);
}

export async function readLinkedCopilotJournal(path: string, id: string) {
  const dir = await realpath(dirname(path));
  const parts: { path: string; stamp: string; digest: string; rows: RecordData[] }[] = [];
  const names = new Set<string>();
  let name = basename(path), remaining = maxBytes;
  while (true) {
    if (parts.length >= maxParts) fail('too-large', 'Copilot journal exceeds the segment limit');
    if (names.has(name)) fail('invalid', 'Copilot journal predecessor cycle');
    names.add(name);
    const file = join(dir, name), info = await statJournal(file);
    if (info.size > BigInt(remaining)) fail('too-large', 'Copilot journal exceeds the combined byte limit');
    const parsed = await readJsonlFile(file, remaining);
    const rows: RecordData[] = parsed.rows;
    remaining -= Number(info.size);
    if (parsed.malformedLines || !rows.length) fail('invalid', 'Copilot numbered journal contains an invalid record');
    const digest = await computeFileHash(file);
    if (stamp(info) !== stamp(await statJournal(file))) fail('conflict', 'Copilot journal changed; preview again');
    parts.push({ path: file, stamp: stamp(info), digest, rows });
    const links = rows.filter(row => row.type === linkType);
    if (!links.length) break;
    if (links.length !== 1 || links[0]?.agentId || links[0]?.ephemeral) {
      fail('invalid', 'Copilot journal contains an invalid predecessor link');
    }
    const link = links[0]!.data;
    if (link?.sessionId !== id || link.version !== 1 ||
      typeof link.previousFile !== 'string' || !archiveName.test(link.previousFile) || basename(link.previousFile) !== link.previousFile) {
      fail('invalid', 'Copilot journal predecessor scope, version or filename is invalid');
    }
    name = link.previousFile;
  }
  if (parts.length === 1) fail('conflict', 'Copilot journal link changed; preview again');
  const physicalHead = parts[0]!.rows;
  const observed: RecordData[] = [], ids = new Set<string>();
  const revision = createHash('sha256');
  for (const part of parts.reverse()) {
    if (part.stamp !== stamp(await statJournal(part.path))) fail('conflict', 'Copilot journal changed; preview again');
    revision.update(part.digest);
    for (const row of part.rows) {
      if (row.type === 'session.start' && row.data?.sessionId !== id) {
        fail('invalid', 'Copilot journal contains a different session identity');
      }
      if (row.type === linkType || row.checkpoint || row.ephemeral) continue;
      if (typeof row.id !== 'string' || !row.id || ids.has(row.id)) fail('invalid', 'Duplicate or missing Copilot original event ID');
      ids.add(row.id);
      observed.push(row);
    }
  }
  const starts = observed.filter(row => row.type === 'session.start' && !row.agentId);
  if (starts.length !== 1 || observed[0] !== starts[0]) fail('invalid', 'Copilot journal does not start at the original session');
  return { observed, physicalHead, sourceHash: revision.digest('hex') };
}
