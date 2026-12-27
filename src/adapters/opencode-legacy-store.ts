import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fail, type ExternalSessionRef } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { projectOpenCodeTranscript } from './opencode-export.ts';

const safe = /^[A-Za-z0-9_-]{1,200}$/;

export function openCodeLegacyLocation(path: string) {
  const groupDir = dirname(path), sessions = dirname(groupDir), store = dirname(sessions);
  const file = basename(path), group = basename(groupDir);
  if (basename(sessions) !== 'session' || basename(store) !== 'storage' ||
      !/^ses_[A-Za-z0-9_-]{1,200}\.json$/.test(file) || !safe.test(group)) return;
  return { id: basename(file, '.json'), group, store, profile: dirname(store) };
}

type Location = NonNullable<ReturnType<typeof openCodeLegacyLocation>>;

export async function listOpenCodeLegacyPaths(root: string) {
  if (openCodeLegacyLocation(root)) return [root];
  const store = basename(root) === 'storage' ? root : join(root, 'storage');
  const dir = join(store, 'session');
  if (await realpath(dir).catch(() => undefined) !== dir) return [];
  const paths: string[] = [];
  for (const group of await readdir(dir, { withFileTypes: true })) {
    if (!group.isDirectory() || !safe.test(group.name)) continue;
    const folder = join(dir, group.name);
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isFile() && openCodeLegacyLocation(path)) paths.push(path);
    }
  }
  return paths;
}

const version = (s: { dev: bigint; ino: bigint; size: bigint; ctimeNs: bigint; mtimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.ctimeNs}:${s.mtimeNs}`;

async function load(path: string, loc: Location) {
  const stamp = new Map<string, string | undefined>();
  const hash = createHash('sha256').update('opencode-legacy-store-v1\0');
  let bytes = 0;
  const snapshot = async (file: string, optional = false): Promise<RecordData | undefined> => {
    const before = await lstat(file, { bigint: true }).catch(error => {
      if (optional && error?.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!before) { stamp.set(file, undefined); return; }
    if (!before.isFile() || await realpath(file) !== file) fail('invalid', 'OpenCode legacy store requires regular, non-linked files');
    if (stamp.size >= 100_000 || before.size > 32n * 1024n * 1024n ||
        bytes + Number(before.size) > 128 * 1024 * 1024) fail('too-large', 'OpenCode legacy session exceeds its read limit');
    const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const observed = version(before);
      if (version(await fd.stat({ bigint: true })) !== observed) fail('conflict', 'OpenCode legacy store changed while reading');
      const data = Buffer.alloc(Number(before.size));
      for (let offset = 0; offset < data.length;) {
        const { bytesRead } = await fd.read(data, offset, data.length - offset, offset);
        if (!bytesRead) fail('conflict', 'OpenCode legacy store changed while reading');
        offset += bytesRead;
      }
      stamp.set(file, observed);
      bytes += data.length;
      hash.update(`${basename(dirname(file))}/${basename(file)}:${data.length}\n`).update(data);
      let row: unknown;
      try { row = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)); }
      catch { fail('invalid', 'Malformed OpenCode legacy store JSON'); }
      if (!row || typeof row !== 'object' || Array.isArray(row)) fail('invalid', 'Invalid OpenCode legacy store record');
      return row as RecordData;
    } finally { await fd.close(); }
  };
  const records = async (dir: string, prefix: 'msg' | 'prt') => {
    const stat = await lstat(dir, { bigint: true }).catch(error => {
      if (error?.code === 'ENOENT') return undefined;
      throw error;
    });
    stamp.set(dir, stat && version(stat));
    if (!stat) return [];
    if (!stat.isDirectory() || await realpath(dir) !== dir) fail('invalid', 'OpenCode legacy store requires regular, non-linked directories');
    const result: RecordData[] = [];
    const pattern = new RegExp(`^${prefix}_[A-Za-z0-9_-]{1,200}\\.json$`);
    const names = (await readdir(dir)).filter(name => pattern.test(name)).sort();
    for (const name of names) {
      const row = (await snapshot(join(dir, name)))!;
      if (row.id !== basename(name, '.json')) fail('invalid', `Invalid OpenCode legacy ${prefix} file identity`);
      result.push(row);
    }
    return result;
  };

  const info = (await snapshot(path))!;
  if (info.id !== loc.id || info.projectID !== loc.group) fail('conflict', 'OpenCode legacy session identity differs from its location');
  const project = await snapshot(join(loc.store, 'project', `${loc.group}.json`), true);
  if (project && project.id !== loc.group) fail('conflict', 'OpenCode legacy project identity differs from its location');
  const messages = [];
  for (const info of await records(join(loc.store, 'message', loc.id), 'msg')) {
    messages.push({ info, parts: await records(join(loc.store, 'part', info.id), 'prt') });
  }
  const transcript = projectOpenCodeTranscript({ info, messages });
  for (const [file, expected] of stamp) {
    const current = await lstat(file, { bigint: true }).catch(() => undefined);
    if ((current && version(current)) !== expected || current && await realpath(file) !== file) {
      fail('conflict', 'OpenCode legacy store changed while reading; preview again');
    }
  }
  return { ...transcript, project, bytes, hash: hash.digest('hex') };
}

export async function discoverOpenCodeLegacy(path: string, loc: Location) {
  const result = await load(path, loc);
  const worktree = typeof result.project?.worktree === 'string' && isAbsolute(result.project.worktree) && loc.group !== 'global'
    ? result.project.worktree : undefined;
  const project = localProject('opencode', loc.group === 'global' ? 'fallback' : 'native',
    loc.group === 'global' ? JSON.stringify([loc.profile, loc.group, result.location]) : JSON.stringify([loc.profile, loc.group]),
    worktree ?? result.location ?? null, typeof result.project?.name === 'string' ? result.project.name :
      worktree || result.location ? undefined : loc.group);
  return { agentId: 'opencode', sessionId: loc.id, sourcePath: path, sourceProfile: loc.profile,
    title: result.title, workspacePath: result.location, project, projectSource: project.projectSource,
    createdAt: result.created, updatedAt: result.updated, sizeBytes: result.bytes, bodyAvailable: result.hasPrompt,
    archived: result.info.time.archived != null,
    ...(result.info.parentID ? { parentSessionId: result.info.parentID as string, relation: 'child' as const } : {}) };
}

export async function readOpenCodeLegacy(ref: ExternalSessionRef, loc: Location) {
  if (ref.agentId !== 'opencode' || ref.sessionId !== loc.id ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== loc.profile || resolve(ref.sourcePath) !== ref.sourcePath) {
    fail('conflict', 'OpenCode legacy source identity changed; refresh the local index');
  }
  const result = await load(ref.sourcePath, loc);
  if (ref.workspacePath !== undefined && ref.workspacePath !== result.location) fail('conflict', 'OpenCode legacy working directory changed');
  if (!result.hasPrompt) fail('missing', 'OpenCode legacy session has no readable public prompts');
  const session = await sessionFromRecords({ agent: 'opencode', id: loc.id, path: ref.sourcePath, cwd: result.location,
    title: result.title, created: result.created, updated: result.updated, rows: result.rows, sourceHash: result.hash,
    warnings: ['OpenCode legacy JSON store is an observed archive, not a verified continuation window.'] });
  return { ...session, ...(result.info.parentID ? { parentSessionId: result.info.parentID as string, relation: 'child' as const } : {}) };
}
