import { lstat, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { computeContentHash, deriveTitle, normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, ImporterError, type CanonicalSession, type DiscoveredSession, type ExternalSessionRef,
  type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { isMateCli, mateCli, mateCliRecords, mateKey } from './icodemate-cli.ts';
import { mateDatabase, mateSqlHistory, mateSqlTitle } from './icodemate-sqlite.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords } from './message-records.ts';
import { canonicalFromMessages, openReadOnly } from './sqlite-utils.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const agent = 'icodemate';
const dbName = 'icodemate.db';
const note = 'iCodeMate local SQLite and CLI archives. DSH uses a budgeted archive excerpt when needed; no verified native context.';
export const isIcodeMateFile = (path: string) => basename(path) === dbName || isMateCli(path);
const cwdOf = (v: unknown) => typeof v === 'string' && !v.includes('\0') && isAbsolute(v) ? normalize(v) : undefined;
const info = (path: string) => lstat(path, { bigint: true }).catch(error => {
  if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  return undefined;
});
const stamp = (s: Awaited<ReturnType<typeof info>>) => s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const mtime = (s: NonNullable<Awaited<ReturnType<typeof info>>>) => Number(s.mtimeNs / 1_000_000n);
const cliProfile = (path: string) => dirname(dirname(path));
const profileOf = (path: string) => basename(path) === dbName ? path : cliProfile(path);
const readDir = (path: string) => readdir(path, { withFileTypes: true }).catch(error => {
  if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  return [];
});

async function candidates(roots: readonly string[]) {
  const files = new Set<string>();
  const add = async (path: string) => {
    if (isIcodeMateFile(path) && (await info(path))?.isFile() && await realpath(path) === path) files.add(path);
  };
  for (const root of await resolveExistingRoots(roots, true)) {
    if ((await info(root))?.isFile()) { await add(root); continue; }
    await add(join(root, dbName));
    const projects = basename(root) === 'projects' ? root : join(root, 'projects');
    for (const folder of new Set([root, projects])) {
      if (!(await info(folder))?.isDirectory() || await realpath(folder) !== folder) continue;
      for (const entry of await readDir(folder)) {
        if (entry.isFile() && isMateCli(entry.name) && basename(folder) !== 'projects') await add(join(folder, entry.name));
        if (!entry.isDirectory() || ['storage', 'subagents', 'tool-results', 'projects'].includes(entry.name)) continue;
        const dir = join(folder, entry.name);
        for (const item of await readDir(dir)) if (item.isFile() && isMateCli(item.name)) await add(join(dir, item.name));
      }
    }
  }
  return files;
}

async function readCli(path: string) {
  const s = await info(path);
  if (!s?.isFile() || await realpath(path) !== path) fail('invalid', 'iCodeMate source must be a regular, non-linked file');
  const data = await mateCli(path, mtime(s));
  if (stamp(s) !== stamp(await info(path)) || await realpath(path) !== path) fail('conflict', 'iCodeMate transcript changed; preview again');
  return { ...data, updated: mtime(s), size: Number(s.size), cwd: cwdOf(data.cwd) };
}

type Catalog = ReturnType<typeof mateDatabase>['catalog'];
type Item = ReturnType<Catalog> extends Generator<infer T> ? T : never;
function describeDb(path: string, { meta, project: native }: Item, readable: boolean): DiscoveredSession {
  const id = String(meta.id), cwd = cwdOf(meta.directory), projectId = mateKey(meta.project_id) && meta.project_id !== 'global'
    ? meta.project_id : mateKey(meta.workspace_id) ? meta.workspace_id : undefined;
  const project = projectId ? localProject(agent, 'native', JSON.stringify([path, projectId]), cwdOf(native?.worktree) ?? null,
    titleCandidateFromUserText(typeof native?.name === 'string' ? native.name : undefined) || undefined) :
    cwd ? localProject(agent, 'cwd', JSON.stringify([path, cwd]), cwd) : localProject(agent, 'fallback', path, null, 'iCodeMate');
  const parent = mateKey(meta.fork_session_id) ? meta.fork_session_id : mateKey(meta.parent_id) ? meta.parent_id : undefined;
  const createdAt = normalizeTimestamp(meta.time_created, 0), updatedAt = normalizeTimestamp(meta.time_updated, createdAt);
  return { agentId: agent, sessionId: id, sourcePath: path, sourceProfile: path, project, projectSource: project.projectSource,
    workspacePath: cwd, title: mateSqlTitle(meta) ?? id, sizeBytes: 0, createdAt, updatedAt, bodyAvailable: readable,
    archived: meta.time_archived != null, parentSessionId: parent, relation: parent ? meta.fork_session_id === parent ? 'fork' : 'child' : undefined };
}

export class IcodeMateAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'iCodeMate';
  readonly vendor = 'iCodeMate';
  readonly storageKind = 'sqlite' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const home = homedir();
    const roots = await resolveExistingRoots([process.env.ICODEMATE_DIR ?? '',
      join(process.env.XDG_DATA_HOME || join(home, '.local/share'), 'icodemate'),
      join(home, '.icodemate/cli/projects'), ...overrides], true);
    const sources = (await candidates(roots)).size;
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: sources > 0, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    try {
      for (const path of await candidates(roots)) try {
        if (basename(path) === dbName) {
          const db = openReadOnly(path);
          try {
            const index = mateDatabase(db);
            for (const item of index.catalog()) {
              const first = index.firstPrompt(item.table, String(item.meta.id));
              const summary = describeDb(path, item, !!first);
              sessions.push({ ...summary, title: mateSqlTitle(item.meta) ?? titleCandidateFromUserText(first) ?? summary.sessionId });
            }
          } finally { db.close(); }
          continue;
        }
        const data = await readCli(path), projectDir = dirname(path), profile = cliProfile(path);
        const project = localProject(agent, 'native', JSON.stringify([profile, basename(projectDir)]), null,
          data.cwd ? basename(data.cwd) || basename(projectDir) : basename(projectDir));
        for (const branch of data.branches) {
          const first = branch.history.find(row => row.role === 'user' && row.text);
          const branchId = branch.key !== data.id ? branch.key.slice(data.id.length + 1) : undefined;
          const title = data.title ?? titleCandidateFromUserText(first?.text) ?? data.id;
          sessions.push({ agentId: agent, sourcePath: path, sourceProfile: profile, sessionId: branch.key, workspacePath: data.cwd,
            project, projectSource: project.projectSource, title: branchId ? `${title} (${branchId.slice(0, 8)})` : title,
            createdAt: data.created, updatedAt: data.updated, sizeBytes: data.size, bodyAvailable: !!first, archived: false,
            rootSessionId: branchId ? data.id : undefined });
        }
      } catch { warning = 'Some iCodeMate sessions could not be indexed safely.'; }
    } catch { warning = 'Some iCodeMate directories could not be indexed safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const row of (await this.discoverLocal(roots)).sessions) {
      const project = row.project!, old = groups.get(project.id), path = project.path ?? row.workspacePath ?? '';
      groups.set(project.id, { agentId: agent, id: project.id, path, displayName: project.displayName,
        sourceRoot: row.sourceProfile!, sourceRoots: roots, existsOnDisk: !!path && await isDirectory(path),
        sessionCount: (old?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(old?.lastActiveAt ?? 0, row.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(row => row.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef): Promise<CanonicalSession> {
    const path = ref.sourcePath, id = ref.sessionId;
    if (ref.agentId !== agent || !isAbsolute(path) || normalize(path) !== path || !isIcodeMateFile(path) ||
        ref.sourceProfile !== undefined && ref.sourceProfile !== profileOf(path)) fail('invalid', 'Invalid iCodeMate session reference');
    try {
      if (basename(path) === dbName) {
        if (!mateKey(id) || !(await info(path))?.isFile() || await realpath(path) !== path) fail('invalid', 'Invalid iCodeMate database selection');
        const db = openReadOnly(path);
        try {
          const item = mateDatabase(db).catalog(id).next().value;
          if (!item) fail('missing', 'iCodeMate session not found');
          const s = describeDb(path, item, true);
          if (ref.workspacePath !== undefined && ref.workspacePath !== s.workspacePath) fail('conflict', 'iCodeMate workspace changed; preview again');
          const history = mateSqlHistory(db, item.table, id);
          if (!history.users) fail('missing', 'No readable iCodeMate user turns');
          const canonical = canonicalFromMessages({ agent, path, id, cwd: s.workspacePath, title: mateSqlTitle(item.meta) ?? '',
            created: s.createdAt, updated: s.updatedAt, messages: history.messages, dropped: history.dropped, warnings: [note] });
          return { ...canonical, parentSessionId: s.parentSessionId, relation: s.relation, compactions: history.compactions,
            sourceHash: computeContentHash(JSON.stringify([history.sourceDigest, item.meta, item.project])) };
        } finally { db.close(); }
      }
      const parsed = await readCli(path), branch = parsed.branches.find(b => b.key === id);
      if (!branch || ref.workspacePath !== undefined && ref.workspacePath !== parsed.cwd) fail('conflict', 'iCodeMate branch or workspace changed; preview again');
      const { rows, compactions, users } = mateCliRecords(branch.history);
      if (!users) fail('missing', 'No readable iCodeMate user turns');
      const canonical = await sessionFromRecords({ agent, path, id, cwd: parsed.cwd, title: parsed.title,
        created: parsed.created, updated: parsed.updated, rows, warnings: [note],
        sourceHash: computeContentHash(JSON.stringify([parsed.hash, id])) });
      return { ...canonical, compactions, title: branch.key === parsed.id ? canonical.title || deriveTitle(canonical.turns, id)
        : `${canonical.title} (${id.slice(parsed.id.length + 1, parsed.id.length + 9)})`,
        rootSessionId: branch.key === parsed.id ? undefined : parsed.id };
    } catch (error) {
      if (error instanceof ImporterError) throw error;
      fail('invalid', 'iCodeMate session could not be read safely');
    }
  }
}
