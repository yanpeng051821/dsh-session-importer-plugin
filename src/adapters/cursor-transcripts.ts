import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { fail } from '../ir/types.ts';
import { canonicalFromMessages } from './sqlite-utils.ts';
import { readHeadLines, readJsonlFile } from './utils.ts';
import type { ExternalSessionRef } from '../ir/types.ts';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const maxBytes = 64 * 1024 * 1024;

function layout(path: string) {
  const id = basename(path, '.jsonl'), dir = dirname(path), name = basename(dir);
  if (!path.endsWith('.jsonl') || !uuid.test(id)) return;
  if (name === 'agent-transcripts') return { id, directory: dir, rank: 2 };
  if (name === id && basename(dirname(dir)) === 'agent-transcripts') {
    return { id, directory: dirname(dir), rank: 3 };
  }
  const parent = basename(dirname(dir));
  const directory = dirname(dirname(dir));
  if (name === 'subagents' && uuid.test(parent) && basename(directory) === 'agent-transcripts') {
    return { id, directory, parent, rank: 1 };
  }
}

function textFromRow(row: Record<string, unknown>) {
  if (row.role !== 'user' && row.role !== 'assistant') return;
  if (!row.message || typeof row.message !== 'object') return;
  const content = (row.message as Record<string, unknown>).content;
  const text = Array.isArray(content) ? content.flatMap(part =>
    part?.type === 'text' && typeof part.text === 'string' ? [part.text] : []).join('\n') : '';
  if (text.trim()) return { role: row.role, text };
}

export function isCursorTranscriptPath(path: string) {
  return !!layout(path);
}

const entries = (dir: string) => readdir(dir, { withFileTypes: true }).catch(() => []);

export async function listCursorTranscripts(root: string) {
  const result: Array<NonNullable<ReturnType<typeof layout>> & { path: string; created: number; updated: number; size: number; candidate: boolean }> = [];
  async function add(path: string) {
    const source = layout(path);
    if (!source) return;
    try {
      const info = await lstat(path);
      if (!info.isFile() || !info.size || info.size > maxBytes) return;
      const lines = await readHeadLines(path, 24, 96 * 1024);
      const candidate = lines.some(line => {
        try { return textFromRow(JSON.parse(line))?.role === 'user'; } catch { return false; }
      });
      result.push({ ...source, path, size: info.size, created: Math.round(info.birthtimeMs),
        updated: Math.round(info.mtimeMs), candidate });
    } catch { /* An active transcript can be rotated during discovery. */ }
  }
  for (const project of await entries(root)) {
    if (!project.isDirectory()) continue;
    const base = join(root, project.name, 'agent-transcripts');
    const info = await lstat(base).catch(() => null);
    if (!info?.isDirectory()) continue;
    for (const first of await entries(base)) {
      if (first.isFile()) await add(join(base, first.name));
      if (!first.isDirectory() || !uuid.test(first.name)) continue;
      const dir = join(base, first.name);
      for (const second of await entries(dir)) {
        if (second.isFile() && second.name === `${first.name}.jsonl`) await add(join(dir, second.name));
        if (second.isDirectory() && second.name === 'subagents') {
          const children = join(dir, second.name);
          for (const child of await entries(children)) if (child.isFile()) await add(join(children, child.name));
        }
      }
    }
  }
  return result.sort((a,b) => b.rank-a.rank || b.updated-a.updated || a.path.localeCompare(b.path));
}

export async function readCursorTranscript(ref: ExternalSessionRef) {
  const source = layout(ref.sourcePath);
  if (!source || source.id !== ref.sessionId) fail('invalid', 'Cursor transcript identity does not match the selected session');
  const profile = dirname(dirname(source.directory));
  if (ref.sourceProfile !== undefined && ref.sourceProfile !== profile) {
    fail('conflict', 'Cursor transcript source profile changed; refresh the local index');
  }
  const info = await lstat(ref.sourcePath);
  if (!info.isFile() || await realpath(ref.sourcePath) !== join(await realpath(profile), relative(profile, ref.sourcePath))) {
    fail('invalid', 'Cursor transcript must be a regular file inside its source project');
  }
  if (info.size > maxBytes) fail('too-large', 'Cursor transcript exceeds the supported size limit');
  const { rows, malformedLines } = await readJsonlFile(ref.sourcePath, maxBytes);
  const created = Math.round(info.birthtimeMs), updated = Math.round(info.mtimeMs);
  const messages = rows.flatMap(row => {
    const item = textFromRow(row);
    return item ? [{ ...item, time: created }] : [];
  });
  if (!messages.some(m => m.role === 'user')) fail('missing', 'Cursor transcript contains no locally readable user messages');
  const session = await canonicalFromMessages({ agent: 'cursor', id: ref.sessionId, path: ref.sourcePath, cwd: ref.workspacePath,
    created, updated, messages, warnings: [
      'Cursor transcript imports public conversation text only; tool internals and private reasoning are not migrated.',
      ...(malformedLines ? [`Cursor transcript contains ${malformedLines} unreadable JSONL lines.`] : []),
    ] });
  return source.parent ? { ...session, relation: 'subagent' as const, parentSessionId: source.parent, rootSessionId: source.parent } : session;
}
