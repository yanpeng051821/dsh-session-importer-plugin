import { createHash } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, normalize } from 'node:path';
import { fail, ImporterError, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords } from './message-records.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';
import { editorChatCatalog, editorChatMetadata, editorChatRows, editorChatWorkspace, fileUri, localEditorChatEntry,
  readEditorChatFile } from './editor-chat-storage.ts';

const agent = 'positron';
const note = 'Positron local IDE chat history, not the native model context. Posit Assistant uses a different store.';
const filenames = /^[A-Za-z0-9_-]{1,200}\.jsonl?$/;
const stat = (p: string) => lstat(p, { bigint: true }).catch(error => {
  if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  return undefined;
});
const tag = (s: NonNullable<Awaited<ReturnType<typeof stat>>>) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const here = (p: string) => realpath(p).then(real => p === real);

export function isPositronSession(path: string) {
  const dir = dirname(path);
  return filenames.test(basename(path)) && basename(dir) === 'chatSessions' &&
    basename(dirname(dirname(dir))) === 'workspaceStorage';
}

async function sources(roots: readonly string[]) {
  const dirs = new Map<string, Set<string> | undefined>();
  for (const root of await resolveExistingRoots(roots, true)) {
    if ((await stat(root))?.isFile()) {
      if (!isPositronSession(root)) continue;
      const dir = dirname(root);
      if (!dirs.has(dir)) dirs.set(dir, new Set());
      dirs.get(dir)?.add(basename(root, extname(root)));
      continue;
    }
    if (isPositronSession(join(root, 'test.json'))) { dirs.set(root, undefined); continue; }
    const ws = basename(root) === 'workspaceStorage' ? root : join(root, 'workspaceStorage');
    if ((await stat(ws))?.isDirectory() && await here(ws)) {
      for (const entry of await readdir(ws, { withFileTypes: true })) {
        if (entry.isDirectory()) dirs.set(join(ws, entry.name, 'chatSessions'), undefined);
      }
    } else if (basename(dirname(root)) === 'workspaceStorage') dirs.set(join(root, 'chatSessions'), undefined);
  }
  const result = new Set<string>();
  for (const [dir, allow] of dirs) {
    if (!(await stat(dir))?.isDirectory() || !await here(dir)) continue;
    const files = new Map<string, string>();
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const ext = extname(entry.name), stem = basename(entry.name, ext);
      if (!filenames.test(entry.name) || allow && !allow.has(stem)) continue;
      // A present but unusable mutation log still shadows its old snapshot.
      if (ext === '.jsonl' || !files.has(stem)) files.set(stem, join(dir, entry.name));
    }
    for (const path of files.values()) if ((await stat(path))?.isFile() && await here(path)) result.add(path);
  }
  return result;
}

async function read(path: string, id?: string) {
  const current = async () => {
    const s = await stat(path);
    if (!s?.isFile() || !await here(path)) fail('invalid', 'Positron source must be a regular, non-linked file');
    if (extname(path) === '.json' && await stat(`${path}l`)) fail('conflict', 'Positron mutation log supersedes the snapshot; refresh the session list');
    return tag(s);
  };
  const before = await current();
  const body = await readEditorChatFile(path, id, { requireMatchingFilename: false, requireResponder: false });
  const dir = dirname(path), sessionId: string = body.data.sessionId;
  const workspace = await editorChatWorkspace(dir), catalog = editorChatCatalog(dir);
  if (Object.hasOwn(catalog ?? {}, sessionId) && catalog?.[sessionId]?.isExternal === true) {
    fail('missing', 'Positron session is an external reference');
  }
  const entry = localEditorChatEntry(catalog, sessionId);
  const meta = editorChatMetadata(body.data, entry, body.updatedAt);
  const cwd = fileUri(body.data.workingDirectory ?? entry?.workingDirectory) ?? workspace?.folder;
  const signature = JSON.stringify([workspace, entry, meta.title, meta.createdAt, meta.updatedAt]);
  const afterCatalog = editorChatCatalog(dir);
  if (before !== await current() || JSON.stringify(workspace) !== JSON.stringify(await editorChatWorkspace(dir)) ||
      afterCatalog?.[sessionId]?.isExternal === true ||
      JSON.stringify(entry) !== JSON.stringify(localEditorChatEntry(afterCatalog, sessionId))) {
    fail('conflict', 'Positron source changed; preview again');
  }
  return { body, meta, cwd, sessionId, signature, workspace };
}

export class PositronAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'Positron Assistant';
  readonly vendor = 'Posit';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const home = homedir();
    const bases = [join(home, 'Library/Application Support'), process.env.XDG_CONFIG_HOME || join(home, '.config'),
      process.env.APPDATA || join(home, 'AppData/Roaming')];
    const roots = await resolveExistingRoots([process.env.POSITRON_DIR ?? '', ...bases.map(dir => join(dir, 'Positron/User')), ...overrides], true);
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!(await sources(roots)).size, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of await sources(roots)) try {
      const { body, meta, cwd, workspace, sessionId } = await read(path);
      const bucket = dirname(dirname(path)), profile = dirname(dirname(bucket));
      const project = localProject(agent, 'native', bucket, workspace?.workspace ?? workspace?.folder ?? null,
        workspace?.workspace || workspace?.folder ? undefined : basename(bucket));
      sessions.push({ agentId: agent, sourcePath: path, sourceProfile: profile, sessionId, workspacePath: cwd,
        title: meta.title || sessionId, createdAt: meta.createdAt, updatedAt: meta.updatedAt, sizeBytes: body.sizeBytes,
        bodyAvailable: !!meta.firstVisible, archived: false, project, projectSource: project.projectSource });
    } catch { warning = 'Some Positron sessions could not be indexed safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const row of (await this.discoverLocal(roots)).sessions) {
      const p = row.project!, prior = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.path ?? '', displayName: p.displayName, sourceRoot: row.sourceProfile!,
        sourceRoots: roots, existsOnDisk: !!p.path && (prior?.existsOnDisk ?? await isDirectory(p.path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, row.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(row => row.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath, profile = dirname(dirname(dirname(dirname(path))));
    if (ref.agentId !== agent || !isAbsolute(path) || normalize(path) !== path || !isPositronSession(path) ||
        !filenames.test(`${ref.sessionId}.json`) || ref.sourceProfile !== undefined && ref.sourceProfile !== profile) {
      fail('invalid', 'Invalid Positron session reference');
    }
    try {
      const { body, cwd, meta, signature } = await read(path, ref.sessionId);
      if (ref.workspacePath !== undefined && ref.workspacePath !== cwd) fail('conflict', 'Positron workspace changed; preview again');
      const rows = editorChatRows(body.data.requests);
      if (!rows.length) fail('missing', 'Positron session has no readable public requests');
      const sourceHash = createHash('sha256').update('positron-v1\0').update(body.digest).update(signature).update(JSON.stringify(cwd ?? null)).digest('hex');
      return sessionFromRecords({ agent, id: ref.sessionId, path, cwd, title: meta.title,
        created: meta.createdAt, updated: meta.updatedAt, rows, sourceHash, warnings: [note] });
    } catch (error) {
      if (error instanceof ImporterError) throw error;
      fail('invalid', 'Positron session could not be read safely');
    }
  }
}
