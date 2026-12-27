import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { cleanTitleText, computeContentHash, truncateTitle } from '../ir/normalize.ts';
import { fail } from '../ir/types.ts';
import type { RecordData } from './message-records.ts';
import { readTailLines } from './utils.ts';

const sessionKey = (id: unknown): id is string =>
  typeof id === 'string' && /^(?:[a-f\d]{32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i.test(id);
const displayTitle = (text: unknown) =>
  typeof text === 'string' ? truncateTitle(cleanTitleText(text)) || undefined : undefined;

async function readTitleSidecar(path: string) {
  if (!path.endsWith('.jsonl')) return undefined;
  const sidecar = path.replace(/\.jsonl$/, '.title.json');
  const handle = await open(sidecar, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
  if (!handle) return undefined;
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size > 8192n) return undefined;
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) return undefined;
      offset += bytesRead;
    }
    const after = await lstat(sidecar, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.ctimeNs !== after.ctimeNs) {
      fail('conflict', 'Qwen title changed while reading; preview again');
    }
    let row;
    try { row = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { return undefined; }
    if (row?.version !== 1 || !['manual', 'auto', 'prompt'].includes(row.source) ||
        typeof row.displayName !== 'string' || Array.from(row.displayName.trim()).length > 256) return undefined;
    const title = displayTitle(row.displayName);
    return title && { title, promptFallback: row.source === 'prompt', revision: computeContentHash(bytes.toString('utf8')) };
  } finally { await handle.close(); }
}

export async function qwenPublicMetadata(path: string, rows: RecordData[], id: string, fallbackTitle?: string) {
  const parents = new Set<string>(), forks = new Set<string>();
  let title: string | undefined;
  const tail = (await readTailLines(path, 64 * 1024)).flatMap(line => {
    try {
      const row = JSON.parse(line);
      return row && typeof row === 'object' && !Array.isArray(row) ? [row as RecordData] : [];
    } catch { return []; }
  });
  for (const row of [...rows, ...tail]) {
    if (row.isSidechain) continue;
    if (row.sessionId !== undefined && row.sessionId !== id) fail('conflict', 'Mixed Qwen public transcript identities');
    if (row.type === 'system' && row.subtype === 'custom_title') title = displayTitle(row.systemPayload?.customTitle) ?? title;
    if (row.type === 'system' && row.subtype === 'parent_session') {
      const parent = row.systemPayload?.parentSessionId;
      if (!sessionKey(parent) || parent === id) fail('conflict', 'Invalid Qwen parent session identity');
      parents.add(parent);
    }
    if (row.forkedFrom !== undefined) {
      const parent = row.forkedFrom?.sessionId;
      if (!sessionKey(parent) || parent === id || typeof row.forkedFrom?.messageUuid !== 'string' ||
          !row.forkedFrom.messageUuid) fail('conflict', 'Invalid Qwen fork source identity');
      forks.add(parent);
    }
  }
  if (parents.size + forks.size > 1) fail('conflict', 'Conflicting Qwen parent or fork identities');
  const parentSessionId = parents.values().next().value ?? forks.values().next().value;
  const sidecar = title ? undefined : await readTitleSidecar(path);
  const usedSidecar = sidecar && (!sidecar.promptFallback || !fallbackTitle);
  return { title: title ?? (usedSidecar ? sidecar.title : fallbackTitle),
    sidecarRevision: usedSidecar ? sidecar.revision : undefined,
    ...(parentSessionId ? { parentSessionId, relation: parents.size ? 'subagent' as const : 'fork' as const } : {}) };
}
