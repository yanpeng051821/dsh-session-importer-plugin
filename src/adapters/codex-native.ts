import { readdir, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { DiscoveredSession, LocalDiscovery, LocalProject, SessionRelation } from '../ir/types.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { isDirectory, isFile, safeRealpath, walkFiles } from './utils.ts';
import { localProject, fromCwd } from './local-project.ts';
import { nearestTitleIndex } from './titles.ts';
import { legacyProjects } from './codex-legacy-projects.ts';
import { computeContentHash, computeFileHash } from '../ir/normalize.ts';
import { codexPageChain, codexPageName, type CodexPage, type CodexPageSegment } from '../compiler/codex-pages.ts';

const stateFile = /^state(?:_\d+)?\.sqlite$/;
const transcript = /\.jsonl(?:\.zst)?$/;
export const plainCodexRolloutPath = (path: string) => path.endsWith('.jsonl.zst') ? path.slice(0, -4) : path;
const sessionDir = (dir: string) => ['sessions','archived_sessions'].includes(basename(dir));
const text = (v: unknown) => typeof v === 'string' && v.trim() ? v.trim() : undefined;
const contained = (dir: string, path: string) => {
  const r = relative(dir, path);
  return r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r);
};

export const codexRefKey = (thread: string, source: string) => JSON.stringify([thread,source]);
export interface CodexSourceSet {
  readonly profile: string;
  readonly id: string;
  readonly paths: readonly string[];
  readonly pages?: readonly CodexPageSegment[];
  readonly nativeTitle?: string;
}

/** Metadata can rule out copies, but only the complete ordered physical bytes
 * can establish equality. Never merge partial matches or two native profiles. */
async function collapseExportCopies(sessions: DiscoveredSession[], refs: Map<string,CodexSourceSet>, homes: string[]) {
  const candidates = new Map<string,DiscoveredSession[]>();
  for (const s of sessions) {
    if (!s.sourceSetId) continue;
    const key = JSON.stringify([s.sessionId,s.segmentCount,s.sizeBytes]);
    const group = candidates.get(key) ?? [];
    group.push(s); candidates.set(key,group);
  }
  const copies = new Set<DiscoveredSession>();
  for (const group of candidates.values()) {
    if (group.length < 2 || group.every(s => homes.includes(s.sourceProfile!))) continue;
    group.sort((a,b) => Number(homes.includes(b.sourceProfile!))-Number(homes.includes(a.sourceProfile!)) ||
      a.sourcePath.localeCompare(b.sourcePath));
    const seen = new Set<string>();
    for (const s of group) {
      const set = refs.get(codexRefKey(s.sessionId,s.sourcePath))!;
      try {
        const hashes: string[] = [];
        for (const path of set.paths) {
          const before = await stat(path,{bigint:true});
          const hash = await computeFileHash(path);
          const after = await stat(path,{bigint:true});
          if (before.ino !== after.ino || before.ctimeNs !== after.ctimeNs || before.size !== after.size) throw Error();
          hashes.push(hash);
        }
        const digest = JSON.stringify([hashes, set.pages?.map(p => p.end)]);
        if (seen.has(digest) && !homes.includes(set.profile)) copies.add(s);
        seen.add(digest);
      } catch { /* A changing or unreadable export is not a verified copy. */ }
    }
  }
  return sessions.filter(s => !copies.has(s));
}

export async function codexLayout(roots: readonly string[]) {
  const dirs = new Set<string>(), databases = new Set<string>();
  const homes = new Set<string>();
  for (const root of roots) {
    if (stateFile.test(basename(root)) && await isFile(root)) { homes.add(dirname(root)); continue; }
    if (sessionDir(root)) {
      dirs.add(root);
      homes.add(dirname(root));
    } else {
      const entries = await readdir(root).catch((): string[] => []);
      if (entries.some(n => stateFile.test(n) || sessionDir(n) || n === '.codex-global-state.json')) homes.add(root);
      else dirs.add(root);
    }
  }
  for (const home of homes) {
    // Only native transcript directories, never recursively scan a Codex home.
    for (const name of ['sessions','archived_sessions']) {
      const dir = join(home, name);
      if (await isDirectory(dir)) dirs.add(dir);
    }
    for (const name of await readdir(home).catch((): string[] => [])) {
      if (stateFile.test(name)) databases.add(join(home,name));
    }
  }
  return { dirs: [...dirs], databases: [...databases], homes: [...homes] };
}

export interface CodexHead {
  sessionId: string; cwd?: string; title?: string; createdAt?: number;
  rootSessionId?: string; parentSessionId?: string; relation?: SessionRelation; agentLabel?: string;
  clientHint?: DiscoveredSession['sourceClient'] | 'cli-source';
  hasMetadataId?: boolean;
  page?: CodexPage | null;
  bodyAvailable?: boolean;
}

// Desktop and the VS Code extension can both write source=vscode. Retain only
// known categories, and prefer an explicit originator to a generic CLI source.
export function codexClientHint(originator: unknown, source: unknown): CodexHead['clientHint'] {
  switch (text(originator)?.toLowerCase()) {
    case 'codex desktop': case 'codex_desktop': return 'desktop';
    case 'codex_cli_rs': case 'codex cli': return 'cli';
    case 'codex_vscode': return 'ide';
  }
  return source === 'cli' || source === 'codex_cli_rs' ? 'cli-source' : undefined;
}

interface NativeThread extends CodexHead {
  home: string; rollout?: string; project?: LocalProject; membershipKnown: boolean;
  updatedAt?: number; archived?: boolean;
  paginated: boolean;
}

function databaseRows(path: string) {
  const home = dirname(path);
  const db = openReadOnly(path);
  try {
    const cols = columns(db, 'threads');
    if (!cols.has('id')) throw new Error('Unsupported Codex thread schema');
    const projects = new Map<string, LocalProject>();
    const pCols = columns(db, 'projects'), rootCols = columns(db, 'project_roots');
    const roots = new Map<string,string[]>();
    if (rootCols.has('project_id') && rootCols.has('path')) {
      const order = rootCols.has('position') ? 'position,path' : 'path';
      for (const r of db.prepare(`SELECT project_id,path FROM project_roots ORDER BY ${order}`).all()) {
        const key = String(r.project_id), p = text(r.path);
        if (!p) continue;
        const list = roots.get(key) ?? [];
        if (!list.includes(p)) list.push(p);
        roots.set(key,list);
      }
    }
    const project = (key: string, label?: string) => {
      const paths = roots.get(key) ?? [];
      return { ...localProject('codex', 'native', key, paths[0] ?? null, label || key), roots: paths };
    };
    if (pCols.has('id')) for (const r of db.prepare(`SELECT id,${pCols.has('name') ? 'name' : 'NULL AS name'} FROM projects`).all()) {
      projects.set(String(r.id),project(String(r.id), text(r.name)));
    }
    const edges = new Map<string,string>();
    const eCols = columns(db, 'thread_spawn_edges');
    if (eCols.has('child_thread_id') && eCols.has('parent_thread_id')) {
      for (const r of db.prepare('SELECT parent_thread_id,child_thread_id FROM thread_spawn_edges').all()) {
        edges.set(String(r.child_thread_id),String(r.parent_thread_id));
      }
    }
    const selected = ['id','project_id','cwd','rollout_path','name','title','archived','created_at','updated_at',
      'created_at_ms','updated_at_ms','agent_nickname','agent_role','source','originator','parent_thread_id','attached_thread_parent_id',
      'forked_from_id','thread_source','session_id','root_thread_id','history_mode'].filter(c => cols.has(c));
    const threads: NativeThread[] = db.prepare(`SELECT ${selected.join(',')} FROM threads`).all().map(r => {
      const id = String(r.id), key = text(r.project_id);
      let spawn: {parent_thread_id?: string; agent_nickname?: string; agent_role?: string} | undefined;
      if (typeof r.source === 'string' && r.source.startsWith('{')) {
        try { spawn = JSON.parse(r.source)?.subagent?.thread_spawn; } catch { /* Unknown source variant. */ }
      }
      const parent = edges.get(id) ?? text(r.parent_thread_id) ?? text(spawn?.parent_thread_id);
      const fork = text(r.forked_from_id), attached = text(r.attached_thread_parent_id);
      const time = (ms: unknown, seconds: unknown) => typeof ms === 'number' ? ms :
        typeof seconds === 'number' ? seconds * 1000 : undefined;
      return { sessionId:id, home, paginated: r.history_mode === 'paginated', project: key ? projects.get(key) ?? project(key) : undefined,
        clientHint:codexClientHint(r.originator,r.source),
        membershipKnown: cols.has('project_id'), rollout:text(r.rollout_path), cwd:text(r.cwd),
        title:text(r.name) ?? text(r.title), createdAt:time(r.created_at_ms,r.created_at), updatedAt:time(r.updated_at_ms,r.updated_at),
        archived:r.archived == null ? undefined : !!Number(r.archived), agentLabel:text(r.agent_nickname) ?? text(r.agent_role) ?? text(spawn?.agent_nickname),
        parentSessionId:parent ?? fork ?? attached, rootSessionId:text(r.root_thread_id) ?? text(r.session_id),
        relation: parent ? 'subagent' : fork ? 'fork' : attached ? 'child' : r.thread_source === 'subagent' ? 'subagent' : undefined };
    });
    return { threads, projects };
  } finally { db.close(); }
}

export async function discoverCodex(roots: string[], peek: (path: string, lines?: number, bytes?: number) => Promise<CodexHead>,
  remember?: (segments: Map<string,CodexSourceSet>) => void): Promise<LocalDiscovery> {
  const layout = await codexLayout(roots);
  const native = new Map<string,NativeThread>(), projects = new Map<string, LocalProject>();
  const sources = new Map<string,string>(), files = new Set<string>();
  const identities = new Map<string,{profile:string; id:string}>();
  const identity = (profile:string,id:string) => {
    const key = codexRefKey(id,profile);
    identities.set(key,{profile,id}); return key;
  };
  const scopes = [...new Set([...layout.homes,...layout.dirs.filter(d => !layout.homes.some(h =>
    d === join(h,'sessions') || d === join(h,'archived_sessions')))])].sort((a,b) => b.length-a.length);
  const profileOf = (path:string) => scopes.find(dir => contained(dir,path));
  const warnings: string[] = [];
  const legacy = new Map<string,Awaited<ReturnType<typeof legacyProjects>>>();
  for (const home of layout.homes) {
    const data = await legacyProjects(home);
    legacy.set(home,data);
    for (const p of data.projects.values()) projects.set(p.id,p);
    if (data.warning) warnings.push(data.warning);
  }
  for (const db of layout.databases) {
    try {
      const data = databaseRows(db);
      for (const [id,p] of data.projects) {
        const old = projects.get(p.id);
        const merged = { ...p, displayName:p.displayName === id ? old?.displayName ?? p.displayName : p.displayName,
          path:p.path ?? old?.path ?? null, roots:p.roots?.length ? p.roots : old?.roots };
        projects.set(p.id,merged);
      }
      for (const t of data.threads) {
        const key = identity(t.home,t.sessionId), old = native.get(key);
        if (!old || (old.updatedAt ?? 0) < (t.updatedAt ?? 0)) native.set(key,t);
        if (!t.rollout || !transcript.test(t.rollout)) continue;
        const plain = plainCodexRolloutPath(resolve(t.home,t.rollout));
        for (const candidate of [plain, `${plain}.zst`]) {
          if (profileOf(candidate) !== t.home) continue;
          const real = await safeRealpath(candidate);
          if (profileOf(real) !== t.home || !await isFile(real)) continue;
          sources.set(real,t.sessionId); files.add(real);
        }
      }
    } catch (error) { warnings.push(`${basename(db)}: ${error instanceof Error ? error.message : 'unavailable'}`); }
  }
  const titleMaps = new Map<string, Map<string,string>>();
  for (const dir of [...layout.dirs,...layout.homes]) titleMaps.set(dir,await nearestTitleIndex(dir));
  for (const dir of layout.dirs) {
    for (const path of await walkFiles(dir,n => transcript.test(n) && n !== 'session_index.jsonl' && n !== 'history.jsonl',6)) files.add(path);
  }
  // Resolve the two encodings of the same path before reading headers. A stale
  // compressed header must not become a separate thread or override the plain one.
  const representations = new Map<string,string>();
  for (const path of files) {
    const plain = plainCodexRolloutPath(path);
    if (path === plain || !representations.has(plain)) representations.set(plain,path);
  }
  type Segment = {path:string; head:CodexHead; size:number; updated:number; created:number; archived:boolean; indexed?:string};
  const groups = new Map<string,Segment[]>();
  const bodyByPath = new Map<string, boolean | undefined>();
  const pagesByProfile = new Map<string,Map<string,CodexPageSegment[]>>();
  for (const path of representations.values()) {
    try {
      const info = await stat(path);
      if (!info.size || !info.isFile()) continue;
      const owner = layout.dirs.find(dir => contained(dir,path)) ?? dirname(path);
      const dbId = sources.get(path);
      let head = await peek(path);
      const name = codexPageName(path);
      const id = head.page ? head.page.threadId : name && name.threadId !== name.rolloutId ? name.threadId :
        head.hasMetadataId ? head.sessionId : dbId ?? head.sessionId;
      const profile = profileOf(path) ?? owner;
      const key = identity(profile,id);
      const indexed = titleMaps.get(owner)?.get(id);
      if (!indexed && !native.get(key)?.title && !head.title) head = await peek(path,120,512*1024);
      bodyByPath.set(path, head.bodyAvailable);
      const list = groups.get(key) ?? [];
      list.push({path,head,size:info.size,updated:Math.round(info.mtimeMs),created:head.createdAt ?? Math.round(info.birthtimeMs || info.mtimeMs),
        archived:path.split(sep).includes('archived_sessions'),indexed});
      groups.set(key,list);
      if (head.page) {
        const inventory = pagesByProfile.get(profile) ?? new Map<string,CodexPageSegment[]>();
        const matches = inventory.get(head.page.rolloutId) ?? [];
        matches.push({path,page:head.page});
        inventory.set(head.page.rolloutId,matches);
        pagesByProfile.set(profile,inventory);
      }
    } catch { /* One incomplete or unreadable rollout must not drop its native thread. */ }
  }
  const sessions: DiscoveredSession[] = [];
  const refs = new Map<string,CodexSourceSet>();
  let unresolvedPages = 0;
  for (const [key,{profile,id}] of identities) {
    const t = native.get(key);
    const indexed = t?.rollout && representations.get(plainCodexRolloutPath(resolve(t.home,t.rollout)));
    // Only coalesce copies inside one profile. A second home may have
    // independently continued the same UUID with entirely different content.
    const distinct = new Map<string,Segment>();
    for (const part of groups.get(key) ?? []) {
      const name = basename(plainCodexRolloutPath(part.path));
      const key = /^rollout-\d{4}-\d{2}-\d{2}T/.test(name) ? name : part.path;
      const old = distinct.get(key);
      // Equal-sized copies must resolve to the same physical path from either cold entry.
      if (!old || part.path === indexed || (old.path !== indexed &&
        (part.size > old.size || (part.size === old.size &&
          (part.archived !== old.archived ? !part.archived : part.path < old.path))))) distinct.set(key,part);
    }
    const order = (s:Segment) => {
      const stamp = /^rollout-(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)/.exec(basename(s.path));
      return stamp ? Date.parse(`${stamp[1]}T${stamp[2]}:${stamp[3]}:${stamp[4]}Z`) || s.created : s.created;
    };
    const segments = [...distinct.values()].sort((a,b) => order(a)-order(b) || a.path.localeCompare(b.path));
    const candidates = groups.get(key) ?? [];
    const paginated = t?.paginated || candidates.some(s => s.head.page !== undefined);
    const first = segments[0], last = segments.at(-1);
    const selected = paginated
      ? candidates.find(s => s.path === indexed) ?? (!t?.paginated && !t?.rollout && candidates.length === 1 ? candidates[0] : undefined)
      : segments.find(s => s.path === indexed) ?? last;
    const pages = paginated && selected?.head.page
      ? codexPageChain({path:selected.path,page:selected.head.page},pagesByProfile.get(profile)!) : undefined;
    const paths = paginated ? pages?.map(p => p.path) ?? [] : segments.map(s => s.path);
    const sourceSetId = paths.length ? computeContentHash(JSON.stringify(pages ? [profile,id,pages] : [profile,id,paths])) : undefined;
    if (paginated && !sourceSetId) unresolvedPages++;
    if (sourceSetId) {
      const set: CodexSourceSet = {profile,id:sourceSetId,paths,pages,nativeTitle:t?.title};
      // A raw reference to an abandoned page may not silently select the current page.
      for (const copy of paginated ? [selected!] : candidates) {
        const plain = plainCodexRolloutPath(copy.path);
        refs.set(codexRefKey(id,plain),set);
        refs.set(codexRefKey(id,`${plain}.zst`),set);
      }
    }
    const linked = paginated ? selected?.head : segments.find(s => s.head.relation)?.head;
    const hints = [t?.clientHint, selected?.head.clientHint, paginated ? undefined : first?.head.clientHint];
    const explicit = new Set(hints.filter(h => h !== undefined && h !== 'cli-source'));
    // A resumed conversation can carry conflicting originators. Leave those unlabeled.
    const sourceClient = explicit.size ? (explicit.size === 1 ? [...explicit][0] : undefined)
      : hints.includes('cli-source') ? 'cli' : undefined;
    const assignment = legacy.get(profile)?.memberships.get(id);
    const project = t?.project ?? assignment;
    const membershipKnown = t?.membershipKnown || assignment !== undefined;
    const s = fromCwd({agentId:'codex', sessionId:id, sourcePath:selected?.path ?? '', workspacePath:t?.cwd ?? selected?.head.cwd,
      title:t?.title ?? selected?.indexed ?? (paginated ? selected?.head.title : first?.head.title) ?? id,
      createdAt:t?.createdAt ?? (paginated ? selected?.created : first?.created) ?? 0,
      updatedAt:t?.updatedAt ?? (paginated ? selected?.updated ?? 0 : segments.length ? Math.max(...segments.map(s => s.updated)) : 0),
      segmentCount:paths.length, sizeBytes:paginated ? selected?.size ?? 0 : segments.reduce((n,s) => n+s.size,0),
      parentSessionId:t?.parentSessionId ?? linked?.parentSessionId, relation:t?.relation ?? linked?.relation,
      rootSessionId:t?.rootSessionId ?? linked?.rootSessionId ?? selected?.head.rootSessionId,
      agentLabel:t?.agentLabel ?? linked?.agentLabel ?? selected?.head.agentLabel });
    // Legacy multipart replay handles inherited headers differently from single-file replay.
    // For paginated history a parent may have a prompt beyond its cutoff; preview verifies that boundary.
    const bodyAvailable = (!paginated && paths.length > 1) || paths.some(path => bodyByPath.get(path) !== false);
    sessions.push({ ...s, sourceProfile:profile, sourceSetId, bodyAvailable, archived:t?.archived ?? !!selected?.archived,
      ...(sourceClient ? { sourceClient } : {}),
      ...(membershipKnown ? {project:project ? projects.get(project.id) ?? project : undefined,
        projectSource:project ? 'native' : 'unassigned'} : {}) });
  }
  if (unresolvedPages) warnings.push(`${unresolvedPages} Codex paginated thread(s) have an unsupported or unresolved rollout lineage.`);
  const byId = new Map(sessions.map(s => [codexRefKey(s.sessionId,s.sourceProfile!),s]));
  for (const [i,s] of sessions.entries()) {
    if (s.rootSessionId || s.relation !== 'subagent' || !s.parentSessionId) continue;
    const seen = new Set([s.sessionId]);
    let parent: string | undefined = s.parentSessionId;
    while (parent && !seen.has(parent)) {
      seen.add(parent);
      const ancestor: DiscoveredSession | undefined = byId.get(codexRefKey(parent,s.sourceProfile!));
      if (!ancestor?.parentSessionId || ancestor.rootSessionId || ancestor.relation !== 'subagent') {
        sessions[i] = { ...s, rootSessionId:ancestor?.rootSessionId ?? parent }; break;
      }
      parent = ancestor.parentSessionId;
    }
  }
  const distinct = await collapseExportCopies(sessions,refs,layout.homes);
  remember?.(refs);
  return { sessions:distinct, projects:[...projects.values()], warning:warnings.length ? warnings.join('; ') : undefined };
}
