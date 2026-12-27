import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { cleanTitleText, computeContentHash, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { editorStorageRoots } from './file-adapter.ts';
import { localProject } from './local-project.ts';
import { recordText, sessionFromRecords, type RecordData } from './message-records.ts';
import { rooActiveContext, rooArchiveRecords } from './roo-context.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const modern = 'api_conversation_history.json', legacy = 'claude_messages.json';
const idPattern = /^[A-Za-z0-9_-]{1,200}$/;
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const titleOf = (v: unknown) => typeof v === 'string' ? truncateTitle(cleanTitleText(v)) : '';
const cwdOf = (v: unknown) => typeof v === 'string' && !v.includes('\0') && isAbsolute(v) ? v : undefined;
const revision = (s: { ino: bigint; dev: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const info = (path: string) => lstat(path, { bigint: true }).catch(error => {
  if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  return undefined;
});
export const isRooHistoryFile = (path: string) => [modern, legacy].includes(basename(path));

async function snapshot(path: string, limit: number, hashBody = false) {
  const before = await info(path);
  if (!before) return;
  if (!before.isFile() || await realpath(path) !== path) fail('invalid', 'Roo requires a regular, non-linked history file');
  if (before.size > BigInt(limit)) fail('too-large', 'Roo JSON file exceeds its read limit');
  const stamp = revision(before);
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (revision(await fd.stat({ bigint: true })) !== stamp) fail('conflict', 'Roo history changed while reading');
    const data = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < data.length;) {
      const { bytesRead } = await fd.read(data, offset, data.length - offset, offset);
      if (!bytesRead) fail('conflict', 'Roo history changed while reading');
      offset += bytesRead;
    }
    const after = await info(path);
    if (!after || revision(after) !== stamp || revision(await fd.stat({ bigint: true })) !== stamp || await realpath(path) !== path) {
      fail('conflict', 'Roo history changed while reading');
    }
    let value: unknown;
    try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)); }
    catch { fail('invalid', 'Malformed Roo JSON history'); }
    return { value, stamp, size: data.length, hash: hashBody ? createHash('sha256').update(data).digest('hex') : undefined,
      updated: Math.floor(Number(before.mtimeMs)),
      created: Math.floor(Number(before.birthtimeMs)) };
  } finally { await fd.close(); }
}

function scope(folder: string) {
  const tasks = dirname(folder);
  return basename(tasks) === 'tasks' ? dirname(tasks) : folder;
}

async function taskMetadata(folder: string, oldIndex: () => Promise<unknown>) {
  const id = basename(folder);
  const item = await snapshot(join(folder, 'history_item.json'), 1024 * 1024);
  if (item) {
    if (!object(item.value) || item.value.id !== id) fail('conflict', 'Roo task metadata identity differs from its folder');
    return item.value;
  }
  const sidecar = (await snapshot(join(folder, 'task_metadata.json'), 1024 * 1024))?.value;
  if (object(sidecar) && sidecar.id !== undefined && sidecar.id !== id) fail('conflict', 'Roo task metadata identity differs from its folder');
  const old = await oldIndex();
  const entries = Array.isArray(old) ? old.filter(entry => object(entry) && entry.id === id) : [];
  return { ...(object(sidecar) ? sidecar : {}), ...(entries.length === 1 ? entries[0] : {}) };
}

function oldIndex(root: string) {
  return snapshot(join(root, 'state', 'taskHistory.json'), 16 * 1024 * 1024).then(result => result?.value);
}

async function taskBody(folder: string) {
  const current = join(folder, modern), before = await info(current);
  return before ? current : await info(join(folder, legacy)) ? join(folder, legacy) : current;
}

async function transcript(path: string, hashBody = false) {
  const saved = await snapshot(path, 128 * 1024 * 1024, hashBody);
  if (!saved) return;
  if (!Array.isArray(saved.value) || !saved.value.every(object)) fail('invalid', 'Unsupported Roo API transcript');
  const raw = saved.value, rows = rooArchiveRecords(raw);
  const prompt = rows.find(row => row.role === 'user' && recordText(row).trim());
  return { ...saved, raw, rows, prompt };
}

function describe(folder: string, meta: RecordData, body: Awaited<ReturnType<typeof transcript>>) {
  const id = basename(folder), profile = scope(folder);
  const cwd = cwdOf(meta.workspace) ?? cwdOf(meta.cwdOnTaskInitialization) ?? cwdOf(meta.cwd);
  const parent = typeof meta.parentTaskId === 'string' && idPattern.test(meta.parentTaskId) && meta.parentTaskId !== id
    ? meta.parentTaskId : undefined;
  const root = typeof meta.rootTaskId === 'string' && idPattern.test(meta.rootTaskId) && meta.rootTaskId !== id ? meta.rootTaskId : undefined;
  const title = titleOf(meta.task) || titleOf(meta.title) || (body?.prompt && titleCandidateFromUserText(recordText(body.prompt))) || id;
  const created = body?.raw.find(row => normalizeTimestamp(row.ts, 0))?.ts;
  return { id, profile, cwd, parent, root, title,
    createdAt: normalizeTimestamp(created, body?.created ?? normalizeTimestamp(meta.ts, 0)),
    updatedAt: normalizeTimestamp(meta.ts, body?.updated ?? 0) };
}

async function folders(roots: readonly string[]) {
  const result = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    // Selecting either API filename registers the task, not a competing revision.
    if (isRooHistoryFile(root) && (await info(root))?.isFile()) { result.add(dirname(root)); continue; }
    const tasks = basename(root) === 'tasks' ? root : join(root, 'tasks');
    if ((await info(tasks))?.isDirectory()) {
      for (const entry of await readdir(tasks, { withFileTypes: true }).catch(() => [])) {
        if (entry.isDirectory() && idPattern.test(entry.name)) result.add(join(tasks, entry.name));
      }
    } else if (idPattern.test(basename(root)) && basename(dirname(root)) === 'tasks' && (await info(root))?.isDirectory()) {
      result.add(root);
    }
  }
  return result;
}

export class RooCodeAdapter implements ProviderAdapter {
  readonly id = 'roo-code';
  readonly displayName = 'Roo Code';
  readonly vendor = 'Roo Code';
  readonly storageKind = 'json' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'Roo Code API task history. UI-only messages are not used as model history.';

  async detect(overrides: string[] = []) {
    const roots = await resolveExistingRoots([process.env.ROO_CODE_HOME ?? '',
      ...editorStorageRoots('rooveterinaryinc.roo-cline'), ...overrides], true);
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind,
      detected: roots.length > 0, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [], indexes = new Map<string, Promise<unknown>>();
    let warning: string | undefined;
    for (const folder of await folders(roots)) try {
      const path = await taskBody(folder), profile = scope(folder);
      const body = await transcript(path).catch(() => {
        warning ??= 'A Roo transcript could not be read safely.';
        return undefined;
      });
      const meta = await taskMetadata(folder, () => {
        const index = indexes.get(profile) ?? oldIndex(profile).catch(() => undefined);
        indexes.set(profile, index);
        return index;
      });
      if (!body && !Object.keys(meta).length) continue;
      const s = describe(folder, meta, body);
      const project = localProject(this.id, s.cwd ? 'cwd' : 'fallback', JSON.stringify([profile, s.cwd ?? null]),
        s.cwd ?? null, s.cwd ? undefined : basename(profile));
      sessions.push({ agentId: this.id, sessionId: s.id, sourcePath: path, sourceProfile: profile,
        project, projectSource: project.projectSource, workspacePath: s.cwd, title: s.title,
        createdAt: s.createdAt, updatedAt: s.updatedAt, sizeBytes: body?.size ?? 0,
        bodyAvailable: !!body?.prompt, archived: false,
        ...(s.parent ? { parentSessionId: s.parent, relation: 'subagent' as const } : {}),
        ...(s.root ? { rootSessionId: s.root } : {}) });
    } catch { warning ??= 'A Roo task or its metadata could not be read safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const item of (await this.discoverLocal(roots)).sessions) {
      const p = item.project!, prior = groups.get(p.id), path = p.path ?? '';
      groups.set(p.id, { agentId: this.id, id: p.id, displayName: p.displayName, path,
        sourceRoot: item.sourceProfile!, sourceRoots: roots, existsOnDisk: !!path && (prior?.existsOnDisk ?? await isDirectory(path)),
        sessionCount: 1 + (prior?.sessionCount ?? 0), lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, item.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(item => item.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    if (ref.agentId !== this.id || !isAbsolute(ref.sourcePath) || !isRooHistoryFile(ref.sourcePath) ||
        basename(dirname(ref.sourcePath)) !== ref.sessionId || !idPattern.test(ref.sessionId)) {
      fail('conflict', 'Roo source identity changed');
    }
    const folder = await realpath(dirname(ref.sourcePath)), profile = scope(folder);
    const path = join(folder, basename(ref.sourcePath));
    if (ref.sourceProfile !== undefined && (ref.sourceProfile !== profile || path !== ref.sourcePath)) {
      fail('conflict', 'Roo source identity changed');
    }
    if (await taskBody(folder) !== path) fail('conflict', 'Roo history layout changed; refresh the local index');
    const body = await transcript(path, true);
    if (!body?.prompt) fail('missing', 'Roo task has no readable public prompts');
    const s = describe(folder, await taskMetadata(folder, () => oldIndex(profile).catch(() => undefined)), body);
    if ((ref.workspacePath !== undefined && ref.workspacePath !== s.cwd) || await taskBody(folder) !== path) {
      fail('conflict', 'Roo task changed; refresh the local index');
    }
    const current = await info(path);
    if (!current || revision(current) !== body.stamp) fail('conflict', 'Roo history changed while reading');
    const activeContext = rooActiveContext(body.raw);
    const source = await sessionFromRecords({ agent: this.id, id: s.id, path, cwd: s.cwd, title: s.title,
      created: s.createdAt, updated: s.updatedAt, rows: body.rows,
      sourceHash: computeContentHash(JSON.stringify([s, body.hash])), warnings: [this.formatNote] });
    return { ...source, ...(activeContext ? { activeContext } : {}),
      ...(s.parent ? { parentSessionId: s.parent, relation: 'subagent' as const } : {}),
      ...(s.root ? { rootSessionId: s.root } : {}) };
  }
}
