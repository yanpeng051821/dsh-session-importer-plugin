import { lstat, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { DiscoveredSession, ExternalSessionRef, ExternalWorkspace, LocalDiscovery, LocalProject, ProviderAdapter } from '../ir/types.ts';
import { fail } from '../ir/types.ts';
import { fromCwd, localProject } from './local-project.ts';
import { isDirectory, isFile, readHeadLines, resolveExistingRoots, walkFiles } from './utils.ts';
import { openReadOnly, columns } from './sqlite-utils.ts';
import { listIndexedMessageCache, readIndexedMessageCache } from './indexed-message-cache.ts';
import { peekWorkBuddyTitle, readWorkBuddyHistory } from './workbuddy-history.ts';
import { assertWorkBuddySubagentFile, isWorkBuddySubagentTree, workBuddySubagentIdentity, workBuddySubagentPath } from './workbuddy-subagent.ts';
import { recordText, type RecordData } from './message-records.ts';
import { normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';

const DB_NAME = 'workbuddy.db';
const pathValue = (value: unknown) => typeof value === 'string' && isAbsolute(value) ? value : undefined;
const groupKey = (account: unknown, id: unknown) => JSON.stringify([account, id]);
const localSessions = "is_playground=0 AND transport='local' AND (deleted_at IS NULL OR deleted_at=-1)";
const nativeTitle = (row: { custom_title?: unknown; title?: unknown }) =>
  [row.custom_title, row.title].find((value): value is string => typeof value === 'string' && !!value.trim())?.trim();

const contains = (root: string, path: string) => {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
};
const cacheWorkspace = (s: { sourcePath: string; workspacePath?: string }, cwd?: string) => {
  if (!cwd) return true;
  if (s.workspacePath && isAbsolute(s.workspacePath)) return s.workspacePath === cwd;
  const bucket = basename(dirname(dirname(s.sourcePath)));
  return !/^[a-f0-9]{32}$/i.test(bucket) || createHash('md5').update(cwd).digest('hex') === bucket.toLowerCase();
};

async function sourceProfile(path: string, cache: boolean) {
  if (!cache) {
    const parent = dirname(path), projects = basename(parent) === 'projects' ? parent : dirname(parent);
    return basename(projects) === 'projects' ? dirname(projects) : undefined;
  }
  let profile = dirname(dirname(dirname(path)));
  while (profile !== dirname(profile)) {
    if (await isFile(join(profile, DB_NAME))) return profile;
    profile = dirname(profile);
  }
}

async function readNativeSession(profile: string, id: string) {
  const path = join(profile, DB_NAME);
  if (!await isFile(path)) return undefined;
  let matches;
  try {
    const db = openReadOnly(path);
    try {
      const fields = columns(db, 'sessions');
      if (!['id','cwd','transport','deleted_at','is_playground'].every(field => fields.has(field))) return undefined;
      const titleFields = ['custom_title', 'title'].filter(field => fields.has(field));
      matches = db.prepare(`SELECT cwd,(${localSessions}) AS allowed${titleFields.map(field => `,${field}`).join('')}
        FROM sessions WHERE id=? LIMIT 2`).all(id);
    } finally { db.close(); }
  } catch { return undefined; }
  if (matches.length > 1) fail('conflict', 'Ambiguous WorkBuddy session identity in the source profile');
  const row = matches[0];
  if (row && row.allowed !== 1) fail('missing', 'WorkBuddy session is no longer an eligible local session');
  return row && { cwd: pathValue(row.cwd), title: nativeTitle(row) };
}

function loadNativeIndex(root: string) {
  const db = openReadOnly(join(root, DB_NAME));
  try {
    const spaces = columns(db, 'spaces'), sessions = columns(db, 'sessions'), folders = columns(db, 'space_folders');
    if (!['id','user_id','name','status','transport','deleted_at'].every(k => spaces.has(k)) ||
        !['id','user_id','space_id','cwd','transport','deleted_at','is_playground','created_at','updated_at'].every(k => sessions.has(k))) {
      throw new Error('Unsupported WorkBuddy native schema');
    }
    const optional = (fields: Set<string>, field: string) => fields.has(field) ? field : `NULL AS ${field}`;
    const identities = db.prepare('SELECT id, count(*) AS copies FROM sessions GROUP BY id').all();
    return {
      spaces: db.prepare(`SELECT id,user_id,name,${optional(spaces, 'primary_folder_path')},
        ${optional(spaces, 'create_folder_path')} FROM spaces
        WHERE status='active' AND transport='local' AND (deleted_at IS NULL OR deleted_at=-1)`).all(),
      folders: ['space_id','path','sort_order'].every(k => folders.has(k))
        ? db.prepare('SELECT space_id,path FROM space_folders ORDER BY sort_order,path').all() : [],
      sessions: db.prepare(`SELECT id,user_id,space_id,cwd,created_at,updated_at,${optional(sessions, 'last_activity_at')},
        ${optional(sessions, 'title')},${optional(sessions, 'custom_title')} FROM sessions WHERE ${localSessions}`).all(),
      knownIds: new Set(identities.map(row => String(row.id))),
      uniqueIds: new Set(identities.filter(row => row.copies === 1).map(row => String(row.id))),
    };
  } finally { db.close(); }
}

async function discoverNative(root: string) {
  const data = loadNativeIndex(root), projects = new Map<string, LocalProject>(), folders = new Map<string, string[]>();
  for (const row of data.folders) {
    const folder = pathValue(row.path);
    if (!folder) continue;
    const id = String(row.space_id);
    if (!folders.has(id)) folders.set(id, []);
    folders.get(id)!.push(folder);
  }
  for (const row of data.spaces) {
    const key = groupKey(row.user_id, row.id);
    const folder = pathValue(row.primary_folder_path) ?? pathValue(row.create_folder_path);
    const roots = [...new Set([folder, ...(folders.get(String(row.id)) ?? [])].filter((p): p is string => !!p))];
    projects.set(key, { ...localProject('workbuddy', 'native', JSON.stringify([root, key]),
      roots[0] ?? null, String(row.name || row.id)), roots });
  }

  const files = new Map<string, string[]>();
  for (const file of await walkFiles(join(root, 'projects'), name => name.endsWith('.jsonl'), 1)) {
    const id = basename(file, '.jsonl');
    if (!data.knownIds.has(id)) continue;
    if (!files.has(id)) files.set(id, []);
    files.get(id)!.push(file);
  }
  const sessions: DiscoveredSession[] = [];
  const parents = new Map<string, DiscoveredSession>();
  for (const row of data.sessions) {
    const id = String(row.id), candidates = files.get(id) ?? [];
    const body = data.uniqueIds.has(id) && candidates.length === 1 ? candidates[0] : undefined;
    const size = body ? (await stat(body).catch(() => undefined))?.size ?? 0 : 0;
    const bodyAvailable = size > 0 && (await readHeadLines(body!, 40, 256 * 1024).catch(() => [])).some(line => {
      try {
        const item = JSON.parse(line);
        return item.sessionId === id && item.type === 'message' && ['user','assistant'].includes(item.role);
      } catch { return false; }
    });
    const project = projects.get(groupKey(row.user_id, row.space_id));
    const summary = fromCwd({ agentId: 'workbuddy', sessionId: id, sourcePath: size ? body! : join(root, DB_NAME),
      sourceProfile: root, workspacePath: pathValue(row.cwd),
      title: nativeTitle(row) ?? (bodyAvailable ? await peekWorkBuddyTitle(body!, id) : undefined) ?? id,
      createdAt: Number(row.created_at), updatedAt: Number(row.last_activity_at ?? row.updated_at),
      sizeBytes: size, bodyAvailable });
    const parent: DiscoveredSession = row.space_id == null ? summary : { ...summary, project, projectSource: project ? 'native' : 'unassigned' };
    sessions.push(parent);
    if (body && size) parents.set(body, parent);
  }
  for (const path of await walkFiles(join(root, 'projects'), name => name.startsWith('agent-') && name.endsWith('.jsonl'), 3)) {
    const child = workBuddySubagentPath(path);
    if (!child || child.profile !== root) continue;
    const parent = parents.get(join(child.project, `${child.parent}.jsonl`));
    if (!parent) continue;
    try {
      await assertWorkBuddySubagentFile(path);
      const info = await stat(path);
      const rows: RecordData[] = (await readHeadLines(path, 40, 256 * 1024)).flatMap(line => {
        try {
          const value = JSON.parse(line);
          return value && typeof value === 'object' && !Array.isArray(value) ? [value] : [];
        } catch { return []; }
      });
      const id = workBuddySubagentIdentity(rows, child);
      const cwd = rows.map(row => pathValue(row.cwd)).find(Boolean);
      const user = rows.find(row => row.type === 'message' && row.role === 'user' && recordText(row));
      const text = user && recordText(user);
      const prompt = text?.match(/<user_query>([\s\S]*?)<\/user_query>/)?.[1]?.trim() ?? text;
      sessions.push({
        agentId: 'workbuddy', sessionId: child.id, sourcePath: path, sourceProfile: root,
        parentSessionId: child.parent, relation: 'subagent', workspacePath: cwd,
        title: await peekWorkBuddyTitle(path, id) ?? titleCandidateFromUserText(prompt) ?? child.id,
        createdAt: normalizeTimestamp(rows[0]?.timestamp, info.birthtimeMs || info.mtimeMs),
        updatedAt: Math.round(info.mtimeMs), sizeBytes: info.size, bodyAvailable: !!prompt,
        project: parent.project, projectSource: parent.projectSource, archived: false,
      });
    } catch { /* An unverified child is not part of the catalog. */ }
  }
  return { projects: [...projects.values()], sessions, knownIds: data.knownIds, uniqueIds: data.uniqueIds };
}

export class WorkBuddyAdapter implements ProviderAdapter {
  readonly id = 'workbuddy';
  readonly displayName = 'WorkBuddy';
  readonly vendor = 'Tencent';
  readonly storageKind = 'sqlite' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'Native local spaces, session and subagent JSONL, with an IDE cache fallback. Cloud and Playground sessions are not imported.';

  async detect(overrides: string[] = []) {
    const roots = await resolveExistingRoots([
      join(homedir(), '.workbuddy'),
      join(homedir(), 'Library/Application Support/WorkBuddyExtension/Data'),
      ...(process.env.APPDATA ? [join(process.env.APPDATA, 'WorkBuddyExtension/Data')] : []),
      ...overrides,
    ], true);
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, roots, detected: !!roots.length };
  }

  async discoverLocal(roots: readonly string[]): Promise<LocalDiscovery> {
    const sessions: DiscoveredSession[] = [], projects: LocalProject[] = [], cacheRoots: string[] = [];
    const nativeRoots = new Set<string>(), stores = new Map<string, Awaited<ReturnType<typeof discoverNative>>>();
    let nativeUnreadable = false;
    for (const root of roots) {
      const dir = basename(root) === DB_NAME ? dirname(root) : root;
      if (!await isFile(join(dir, DB_NAME))) { cacheRoots.push(root); continue; }
      if (nativeRoots.has(dir)) continue;
      nativeRoots.add(dir);
      try {
        const native = await discoverNative(dir);
        stores.set(dir, native);
        sessions.push(...native.sessions);
        projects.push(...native.projects);
      } catch { nativeUnreadable = true; }
      cacheRoots.push(join(dir, 'history'));
    }
    const orderedProfiles = [...nativeRoots].sort((a, b) => b.length - a.length);
    const caches = await listIndexedMessageCache(cacheRoots, this.id);
    const fallbacks = new Map<DiscoveredSession, (typeof caches)[number][]>();
    for (const s of caches) {
      const profile = orderedProfiles.find(root => contains(root, s.sourcePath)), store = profile && stores.get(profile);
      if (store && store.knownIds.has(s.sessionId)) {
        // Only the owning catalog can suppress a cache. A deleted/remote
        // entry in that catalog must not be resurrected by stale UI data.
        if (!store.uniqueIds.has(s.sessionId)) continue;
        const native = store.sessions.find(row => row.sessionId === s.sessionId);
        if (native && !native.bodyAvailable && s.bodyAvailable && cacheWorkspace(s, native.workspacePath)) {
          const options = fallbacks.get(native) ?? [];
          options.push(s);
          fallbacks.set(native, options);
        }
        continue;
      }
      sessions.push(fromCwd(s, localProject(this.id, 'fallback', dirname(dirname(s.sourcePath)), null,
        basename(dirname(dirname(s.sourcePath))))));
    }
    for (const [native, options] of fallbacks) {
      if (options.length !== 1) continue;
      const cached = options[0]!;
      sessions[sessions.indexOf(native)] = { ...native, title: native.title === native.sessionId ? cached.title : native.title,
        sourcePath: cached.sourcePath, bodyAvailable: true, sizeBytes: cached.sizeBytes, estimatedTurns: cached.estimatedTurns };
    }
    return { projects, sessions, warning: nativeUnreadable ? 'WorkBuddy native project index unavailable; available IDE cache is shown as a fallback.' : undefined };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const { projects, sessions } = await this.discoverLocal(roots);
    const groups = new Map((projects ?? []).map(p => [p.id, { project: p, count: 0, lastActiveAt: 0 }]));
    for (const s of sessions) {
      const project = s.project ?? localProject(this.id, 'unassigned', '', null);
      const group = groups.get(project.id) ?? { project, count: 0, lastActiveAt: 0 };
      group.count++;
      group.lastActiveAt = Math.max(group.lastActiveAt, s.updatedAt);
      groups.set(project.id, group);
    }
    return Promise.all([...groups.values()].sort((a,b) => b.lastActiveAt-a.lastActiveAt)
      .map(async ({project,count,lastActiveAt}) => ({ agentId: this.id, id: project.id,
        path: project.path ?? project.id, displayName: project.displayName, sourceRoot: roots[0]!,
        sourceRoots: roots, existsOnDisk: !!project.path && await isDirectory(project.path), sessionCount: count, lastActiveAt })));
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => (s.project?.id ?? localProject(this.id, 'unassigned', '', null).id) === workspace.id)
      .sort((a,b) => b.updatedAt-a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    if (ref.agentId !== this.id) fail('invalid', 'Invalid WorkBuddy source Agent');
    const child = workBuddySubagentPath(ref.sourcePath);
    if (!child && isWorkBuddySubagentTree(resolve(ref.sourcePath))) fail('invalid', 'Unsupported WorkBuddy subagent layout');
    if (child) {
      if (ref.sessionId !== child.id || ref.sourceProfile !== undefined && resolve(ref.sourceProfile) !== child.profile) {
        fail('conflict', 'WorkBuddy subagent selection identity changed; preview again');
      }
      await assertWorkBuddySubagentFile(ref.sourcePath);
      const parent = await readNativeSession(child.profile, child.parent);
      const paths = parent ? await walkFiles(join(child.profile, 'projects'), name => name === `${child.parent}.jsonl`, 1) : [];
      if (paths.length !== 1 || paths[0] !== join(child.project, `${child.parent}.jsonl`) ||
          !(await lstat(paths[0]).catch(() => undefined))?.isFile()) {
        fail('missing', 'WorkBuddy subagent requires a unique eligible local parent transcript');
      }
      return readWorkBuddyHistory(ref, undefined, child);
    }
    const cache = basename(ref.sourcePath) === 'index.json';
    if (!ref.sessionId || (cache ? basename(dirname(ref.sourcePath)) !== ref.sessionId :
      basename(ref.sourcePath) !== `${ref.sessionId}.jsonl`)) fail('missing', 'WorkBuddy conversation has no uniquely located local transcript');
    const profile = await sourceProfile(resolve(ref.sourcePath), cache);
    if (ref.sourceProfile !== undefined && resolve(ref.sourceProfile) !== profile) fail('conflict', 'WorkBuddy source profile changed');
    const native = profile ? await readNativeSession(profile, ref.sessionId) : undefined;
    if (native && ref.workspacePath !== undefined && native.cwd !== ref.workspacePath ||
      cache && native && !cacheWorkspace(ref, native.cwd)) fail('conflict', 'WorkBuddy project changed; preview again');
    const selected = native?.cwd ? { ...ref, workspacePath: native.cwd } : ref;
    const result = cache ? await readIndexedMessageCache(selected) : await readWorkBuddyHistory(selected, native?.title);
    if (!native) return result;
    const title = native.title ?? result.title;
    return { ...result, title, sourceHash: createHash('sha256').update(JSON.stringify([result.sourceHash, title, result.originalCwd])).digest('hex') };
  }
}
