import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { ExternalSessionRef, ExternalSessionSummary } from '../ir/types.ts';
import { fail } from '../ir/types.ts';
import { normalizeTimestamp } from '../ir/normalize.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { walkFiles } from './utils.ts';

async function editorWorkspacePaths(): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const bases = [join(homedir(), 'Library/Application Support'), process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), process.env.APPDATA || ''].filter(Boolean);
  for (const base of bases) for (const editor of ['CodeBuddy', 'CodeBuddy CN', 'WorkBuddy', 'Code', 'Cursor']) {
    for (const path of await walkFiles(join(base, editor, 'User/workspaceStorage'), n => n === 'workspace.json', 1)) {
      try {
        const meta = JSON.parse(await readFile(path, 'utf8'));
        if (typeof meta.folder !== 'string' || !meta.folder.startsWith('file:')) continue;
        const cwd = fileURLToPath(meta.folder);
        result.set(createHash('md5').update(cwd).digest('hex'), cwd);
      } catch { /* Stale editor workspace metadata. */ }
    }
  }
  return result;
}

async function conversationMetadata(folder: string): Promise<RecordData> {
  try {
    const index = JSON.parse(await readFile(join(dirname(folder), 'index.json'), 'utf8'));
    return index.conversations?.find((c: RecordData) => c.id === basename(folder)) ?? {};
  } catch { return {}; }
}

export async function listIndexedMessageCache(roots: readonly string[], agentId: string) {
  const summaries: Array<ExternalSessionSummary & {bodyAvailable:boolean}> = [];
  const workspacePaths = await editorWorkspacePaths();
  const seen = new Set<string>();
  for (const root of roots) for (const path of await walkFiles(root, n => n === 'index.json', 8)) {
    if (seen.has(path)) continue;
    seen.add(path);
    let data: RecordData;
    try { if ((await stat(path)).size > 16 * 1024 * 1024) continue; data = JSON.parse(await readFile(path, 'utf8')); } catch { continue; }
    if (!Array.isArray(data.messages) || !data.messages.length) continue;
    const folder = dirname(path), parent = dirname(folder), id = basename(folder);
    const meta = await conversationMetadata(folder);
    const info = await stat(path);
    const localFiles = new Set((await readdir(join(folder,'messages'),{withFileTypes:true}).catch(() => []))
      .filter(file => file.isFile()).map(file => file.name));
    const bodyAvailable = data.messages.every((m: RecordData) => typeof m?.id === 'string' && /^[a-zA-Z\d_-]+$/.test(m.id) && localFiles.has(`${m.id}.json`));
    summaries.push({ agentId, sessionId: id, sourcePath: path, bodyAvailable, workspacePath: workspacePaths.get(basename(parent)) ?? `${agentId}-workspace:${basename(parent)}`,
      title: String(meta.name || id), createdAt: normalizeTimestamp(meta.createdAt, info.birthtimeMs), updatedAt: normalizeTimestamp(meta.lastMessageAt, info.mtimeMs),
      sizeBytes: info.size, estimatedTurns: data.messages.filter((m: RecordData) => m.role === 'user').length });
  }
  return summaries;
}

export async function readIndexedMessageCache(ref: ExternalSessionRef) {
  const path = ref.sourcePath, folder = dirname(path);
  const index = JSON.parse(await readFile(path, 'utf8'));
  if (!Array.isArray(index.messages)) fail('invalid', 'Unsupported CodeBuddy IDE cache index');
  const rows: RecordData[] = [], hash = createHash('sha256');
  let total = 0;
  for (const entry of index.messages) {
    if (typeof entry.id !== 'string' || !/^[a-zA-Z\d_-]+$/.test(entry.id)) fail('invalid', 'Unsafe CodeBuddy cache message ID');
    const messagePath = join(folder, 'messages', `${entry.id}.json`);
    const info = await stat(messagePath);
    total += info.size;
    if (total > 256 * 1024 * 1024) fail('too-large', 'CodeBuddy cache exceeds 256 MiB');
    const raw = await readFile(messagePath, 'utf8'); hash.update(raw);
    const stored = JSON.parse(raw);
    let message: RecordData;
    try { message = typeof stored.message === 'string' ? JSON.parse(stored.message) : stored.message; }
    catch { message = { role: stored.role, content: stored.message }; }
    if (!message || typeof message !== 'object') fail('invalid', 'Unsupported CodeBuddy cache message');
    if (message.role === 'user' && Array.isArray(message.content)) {
      message = { ...message, content: message.content.map((block: RecordData) => {
        if (block.type !== 'text' || typeof block.text !== 'string') return block;
        const query = block.text.match(/<user_query>([\s\S]*?)<\/user_query>/);
        return query ? { ...block, text: query[1]!.trim() } : block;
      }) };
    }
    rows.push({ ...message, timestamp: stored.createdAt });
  }
  const info = await stat(path);
  const result = await sessionFromRecords({ agent: ref.agentId, id: ref.sessionId, path, cwd: ref.workspacePath?.includes('-workspace:') ? undefined : ref.workspacePath,
    created: info.birthtimeMs, updated: info.mtimeMs, rows, warnings: ['IDE message cache fallback; index order is retained, editor references and runtime metadata are omitted.'] });
  const meta = await conversationMetadata(folder);
  return { ...result, title: typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : result.title,
    sourceHash: hash.digest('hex') };
}
