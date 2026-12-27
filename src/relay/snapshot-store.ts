import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fail } from '../ir/types.ts';
import { relayRevisionHash, relaySessionDirectory, type RelayCanonicalDocument } from './format.ts';

export interface RelayHead {
  schemaVersion: 2;
  revisionHash: string;
  previousRevisionHash: string | null;
  machine: { id: string; name: string };
  lineage: NonNullable<RelayCanonicalDocument['lineage']>;
  updatedAt: number;
}

async function safePath(root: string, path: string): Promise<string> {
  const absolute = resolve(root, path);
  if (!absolute.startsWith(`${resolve(root)}${sep}`)) fail('invalid', 'Snapshot path escapes mirror');
  let current = absolute;
  while (true) {
    try { if ((await lstat(current)).isSymbolicLink()) fail('forbidden', 'Snapshot paths cannot contain symbolic links'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (current === resolve(root)) break;
    current = dirname(current);
  }
  return absolute;
}

export async function readRelayHead(root: string, directory: string): Promise<RelayHead | undefined> {
  const path = await safePath(root, join(directory, 'head.json'));
  try {
    const head = JSON.parse(await readFile(path, 'utf8')) as RelayHead;
    if (head.schemaVersion !== 2 || !/^[a-f0-9]{64}$/.test(head.revisionHash) || !head.machine?.id || !head.lineage?.id) fail('invalid', 'Invalid shared session head');
    return head;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

export async function writeSnapshot(root: string, document: RelayCanonicalDocument, expectedHead: string | null) {
  const directory = relaySessionDirectory(document);
  const current = await readRelayHead(root, directory);
  const hash = document.revisionHash;
  if (!hash || hash !== relayRevisionHash(document) || document.session.sourceHash !== hash) fail('invalid', 'Invalid snapshot revision hash');
  const revisionPath = join(directory, 'revisions', `${hash}.canonical.json`);
  const path = await safePath(root, revisionPath);
  const headPath = await safePath(root, join(directory, 'head.json'));
  if (current?.revisionHash === hash) {
    const stored = JSON.parse(await readFile(path, 'utf8')) as RelayCanonicalDocument;
    if (relayRevisionHash(stored) !== hash || stored.session.sourceHash !== hash) fail('invalid', 'Stored shared revision failed integrity check');
    return { revisionPath, headPath: join(directory, 'head.json'), previousRevisionHash: current.previousRevisionHash, unchanged: true };
  }
  if ((current?.revisionHash ?? null) !== expectedHead) fail('conflict', 'Shared session has a newer revision; refresh and preview again', { expectedHead, actualHead: current?.revisionHash ?? null });
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try { await writeFile(path, `${JSON.stringify(document, null, 2)}\n`, { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const stored = JSON.parse(await readFile(path, 'utf8')) as RelayCanonicalDocument;
    if (relayRevisionHash(stored) !== hash || stored.session.sourceHash !== hash) fail('conflict', 'Existing immutable revision differs');
  }
  const head: RelayHead = { schemaVersion: 2, revisionHash: hash, previousRevisionHash: current?.revisionHash ?? null,
    machine: document.machine!, lineage: document.lineage!, updatedAt: document.publishedAt };
  const temporary = `${headPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(head, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    await rename(temporary, headPath);
  } finally { await unlink(temporary).catch(() => {}); }
  return { revisionPath, headPath: join(directory, 'head.json'), previousRevisionHash: current?.revisionHash ?? null, unchanged: false };
}

export async function readSnapshot(root: string, directory: string): Promise<RelayCanonicalDocument | undefined> {
  const head = await readRelayHead(root, directory);
  if (!head) return undefined;
  const path = await safePath(root, join(directory, 'revisions', `${head.revisionHash}.canonical.json`));
  if ((await lstat(path)).size > 256 * 1024 * 1024) fail('too-large', 'Shared snapshot exceeds 256 MiB');
  const document = JSON.parse(await readFile(path, 'utf8')) as RelayCanonicalDocument;
  if (document.schemaVersion !== 2 || relayRevisionHash(document) !== head.revisionHash || document.session.sourceHash !== head.revisionHash || document.machine?.id !== head.machine.id || document.lineage?.id !== head.lineage.id || relaySessionDirectory(document) !== directory) fail('invalid', 'Shared snapshot identity or integrity mismatch');
  return document;
}
