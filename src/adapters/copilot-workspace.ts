import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { isMap, isScalar, parseDocument } from 'yaml';
import { cleanTitleText, computeContentHash, truncateTitle } from '../ir/normalize.ts';
import { fail } from '../ir/types.ts';

const token = /^[a-zA-Z0-9_-]{1,160}$/;

export function copilotLocation(path: string) {
  const file = basename(path), dir = dirname(path);
  if (file === 'events.jsonl' && basename(dirname(dir)) === 'session-state' && token.test(basename(dir))) {
    return { id: basename(dir), profile: dirname(dirname(dir)), layout: 'directory' as const };
  }
  const stem = basename(path, '.jsonl');
  if (basename(dir) === 'session-state' && file === `${stem}.jsonl` && token.test(stem)) {
    return { id: stem, profile: dirname(dir), layout: 'flat' as const };
  }
}

export async function copilotWorkspaceTitle(events: string, id: string) {
  if (basename(events) !== 'events.jsonl') return undefined;
  const path = join(dirname(events), 'workspace.yaml');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
  if (!handle) return undefined;
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size > 64n * 1024n) return undefined;
    const bytes = Buffer.alloc(Number(before.size));
    for (let i = 0; i < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, i, bytes.length - i, i);
      if (!bytesRead) fail('conflict', 'Copilot workspace changed; preview again');
      i += bytesRead;
    }
    const after = await lstat(path, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.ctimeNs !== after.ctimeNs) fail('conflict', 'Copilot workspace changed; preview again');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const doc = parseDocument(text, { schema: 'failsafe', uniqueKeys: true });
    if (doc.errors.length || doc.warnings.length || !isMap(doc.contents)) return undefined;
    const recordedId = doc.get('id', true), name = doc.get('name', true);
    if (!isScalar(recordedId) || recordedId.value !== id || !isScalar(name) || typeof name.value !== 'string') return undefined;
    const title = truncateTitle(cleanTitleText(name.value));
    return title ? { title, revision: computeContentHash(text) } : undefined;
  } catch (error) {
    if (error instanceof TypeError) return undefined;
    throw error;
  } finally { await handle.close(); }
}
