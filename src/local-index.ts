import { safeCatalogTitle } from './ir/normalize.ts';
import { isLocalAgent } from './adapters/local-agent-ids.ts';
import type { AdapterRegistry } from './adapters/registry.ts';
import { isAbsolute } from 'node:path';
import { fromCwd, localProject, searchText } from './adapters/local-project.ts';
import { catalogName, labelUnnamedSessions } from './catalog-title.ts';
import type { DetectResult, DiscoveredSession, LocalDiscovery, LocalIndexResponse, LocalIndexSession, ProviderAdapter } from './ir/types.ts';

type IndexedSession = Omit<LocalIndexSession, 'importedDshSessionId'|'importedWorkspaceId'|'importedAt'>;
type IndexPage = Omit<LocalIndexResponse, 'machine'|'sessions'> & { sessions: IndexedSession[] };
type Folder = LocalIndexResponse['projects'][number];
interface Snapshot extends Pick<LocalIndexResponse, 'indexedAt'|'providers'|'projects'> {
  sessions: IndexedSession[];
}

function projectName(p: Folder) {
  return p.projectSource === 'unassigned' ? '未分配项目' : p.displayName;
}

// Keep directory totals independent from search and pagination. Derive them
// from the same child visibility rule as the rows, without changing the cache.
function directoryCounts(snapshot: Snapshot, counts: Map<string, number>, pagedAgent?: string | null) {
  const providers = snapshot.providers.map(p => ({ ...p, sessionCount: 0, workspaceCount: 0 }));
  const byAgent = new Map(providers.map(p => [p.agentId, p]));
  const byProject = new Map(snapshot.projects.map(p => [p.id, p]));
  const projects: Folder[] = [];
  // Keys are inserted in descending session activity order.
  for (const [id, sessionCount] of counts) {
    const p = byProject.get(id)!;
    const agent = byAgent.get(p.agentId);
    if (agent) {
      agent.sessionCount += sessionCount;
      if (p.projectSource !== 'unassigned') agent.workspaceCount++;
    }
    if (pagedAgent === undefined) projects.push({ ...p, sessionCount });
    else if (pagedAgent === p.agentId) projects.push(p);
  }
  // Only older clients request the entire catalog, including empty folders.
  if (pagedAgent === undefined) {
    for (const p of snapshot.projects) if (!counts.has(p.id)) projects.push({ ...p, sessionCount: 0 });
  }
  return { providers, projects, byProject };
}

async function legacyDiscovery(adapter: ProviderAdapter, roots: string[]): Promise<LocalDiscovery> {
  const sessions: DiscoveredSession[] = [];
  for (const ws of await adapter.listWorkspaces(roots)) {
    for (const s of await adapter.listSessions(ws)) {
      // A user-selected export directory is useful grouping evidence, not a recorded cwd.
      const fallback = localProject(adapter.id, 'fallback', ws.path, isAbsolute(ws.path) ? ws.path : null, ws.displayName);
      sessions.push(fromCwd(adapter.id === 'custom-jsonl' ? {...s, workspacePath: undefined, bodyAvailable:s.sizeBytes > 0} : s, fallback));
    }
  }
  return { sessions };
}

export class LocalSessionIndex {
  private current?: Promise<Snapshot>;
  private expires = 0;
  private readonly registry: AdapterRegistry;
  private readonly roots: () => Record<string, string[]>;

  constructor(registry: AdapterRegistry, roots: () => Record<string, string[]>) {
    this.registry = registry;
    this.roots = roots;
  }

  invalidate() { this.current = undefined; this.expires = 0; }

  // History may reuse already-visible, sanitized labels. It must never launch
  // a scan or read transcripts. Match paths too, as IDs recur across profiles.
  async cachedTitleLookup() {
    const labels = new Map<string, string>();
    const key = (agent:string, id:string, path:string) => JSON.stringify([agent,id,path]);
    const snapshot = await this.current?.catch(() => undefined);
    for (const s of snapshot?.sessions ?? []) {
      const k = key(s.agentId,s.sessionId,s.sourcePath);
      if (labels.has(k) && labels.get(k) !== s.title) labels.set(k,'');
      else labels.set(k,s.title);
    }
    return (agent:string, id:string, path:string) => labels.get(key(agent,id,path)) || undefined;
  }

  snapshot(refresh = false): Promise<Snapshot> {
    if (this.current && (this.expires === Infinity || (!refresh && Date.now() < this.expires))) return this.current;
    this.expires = Infinity;
    const pending = this.build(this.roots()).then(result => {
      if (this.current === pending) this.expires = Date.now() + 300_000;
      return result;
    }, error => {
      if (this.current === pending) this.invalidate();
      throw error;
    });
    return this.current = pending;
  }

  private async build(roots: Record<string, string[]>): Promise<Snapshot> {
    const agents = this.registry.listLocal(roots);
    const discover = async (adapter: ProviderAdapter) => {
      let provider: DetectResult = { agentId: adapter.id, displayName: adapter.displayName, vendor: adapter.vendor,
        storageKind: adapter.storageKind, roots: [], detected: false };
      let discovery: LocalDiscovery = { sessions: [] };
      try {
        provider = { ...await adapter.detect(roots[adapter.id] ?? []),
          compatibility: adapter.compatibility ?? 'structured', formatNote: adapter.formatNote };
        if (provider.detected) discovery = adapter.discoverLocal
          ? await adapter.discoverLocal(provider.roots) : await legacyDiscovery(adapter, provider.roots);
        if (discovery.warning) provider = { ...provider, warning: discovery.warning };
      } catch (error) {
        provider = { ...provider, warning: error instanceof Error ? error.message : 'Local discovery failed' };
      }
      return { provider, discovery };
    };
    // Keep the catalog order stable and cap simultaneous filesystem/database readers.
    const results: { provider: DetectResult; discovery: LocalDiscovery }[] = [];
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(6, agents.length) }, async () => {
      while (next < agents.length) {
        const i = next++;
        results[i] = await discover(agents[i]);
      }
    }));
    const projects = new Map<string, LocalIndexResponse['projects'][number]>();
    const sessions: IndexedSession[] = [], providers: DetectResult[] = [];
    for (const { provider, discovery } of results) {
      const seen = new Set<string>(), groups = new Set<string>();
      for (const p of discovery.projects ?? []) {
        projects.set(p.id, { ...p, sessionCount: 0 }); groups.add(p.id);
      }
      for (const { project, ...s } of discovery.sessions) {
        const key = JSON.stringify([s.sessionId,s.sourcePath,s.sourceProfile]);
        if (seen.has(key)) continue;
        seen.add(key);
        const p = project ?? localProject(s.agentId, 'unassigned', '', null);
        projects.set(p.id, {...p, sessionCount: 1 + (projects.get(p.id)?.sessionCount ?? 0)});
        groups.add(p.id);
        sessions.push({ ...s, title: isLocalAgent(s.agentId) ? (catalogName(s.title, s.sessionId) ?? '') : safeCatalogTitle(s.title), projectId: p.id });
      }
      providers.push({...provider, sessionCount: seen.size, workspaceCount: groups.size});
    }
    labelUnnamedSessions(sessions, projects);
    sessions.sort((a,b) => b.updatedAt - a.updatedAt || a.agentId.localeCompare(b.agentId) ||
      a.sessionId.localeCompare(b.sessionId) || a.sourcePath.localeCompare(b.sourcePath));
    return { indexedAt: Date.now(), providers, projects: [...projects.values()].sort((a,b) =>
      a.displayName.localeCompare(b.displayName) || a.id.localeCompare(b.id)), sessions };
  }

  async query(params: URLSearchParams): Promise<IndexPage> {
    const agent = params.get('agent'), project = params.get('projectId') || params.get('project');
    const snapshot = await this.snapshot(params.get('refresh') === '1');
    const q = params.get('q')?.trim().toLowerCase(), rootsOnly = params.get('children') === 'roots';
    const pageNumber = (key: string, fallback: number) => {
      const value = Number(params.get(key) ?? fallback);
      return Number.isSafeInteger(value) ? Math.max(1, value) : fallback;
    };
    const page = pageNumber('page', 1), pageSize = Math.min(200, pageNumber('pageSize', 50));
    const paged = params.has('projectPage') || params.has('projectPageSize');
    const projectQuery = searchText(q ?? '');
    const matchingProjects = q ? new Set(snapshot.projects.filter(p =>
      (projectQuery && searchText(paged ? projectName(p) : p.displayName).includes(projectQuery)) ||
      [p.displayName,p.path,...(p.roots ?? [])].some(v => v?.toLowerCase().includes(q))).map(p => p.id)) : undefined;
    const matchingAgents = q ? new Set(snapshot.providers.filter(p => p.displayName.toLowerCase().includes(q)).map(p => p.agentId)) : undefined;
    const counts = paged || params.get('directory') === '1' ? new Map<string, number>() : undefined;
    const summary = params.get('summary') === '1', offset = (page - 1) * pageSize;
    const sessions: IndexedSession[] = [];
    let total = 0;
    for (const s of snapshot.sessions) {
      if (rootsOnly && (s.relation === 'subagent' || s.relation === 'child')) continue;
      if (counts) counts.set(s.projectId, (counts.get(s.projectId) ?? 0) + 1);
      if ((agent && s.agentId !== agent) || (project && s.projectId !== project)) continue;
      if (q && !matchingProjects?.has(s.projectId) && !matchingAgents?.has(s.agentId) &&
        ![s.agentId,s.title,s.sessionId,s.workspacePath,s.agentLabel].some(v => v?.toLowerCase().includes(q))) continue;
      if (!summary && total >= offset && sessions.length < pageSize) sessions.push(s);
      total++;
    }
    const result = { indexedAt: snapshot.indexedAt, page, pageSize, total, sessions };
    if (!counts) return { ...result, providers: snapshot.providers, projects: snapshot.projects };
    const { providers, projects, byProject } = directoryCounts(snapshot, counts, paged ? agent : undefined);
    if (!paged) return { ...result, providers, projects };

    const projectPageSize = Math.min(100, pageNumber('projectPageSize', 10));
    const projectTotal = projects.length;
    const last = Math.max(1, Math.ceil(projectTotal / projectPageSize));
    // An expanded folder can move when a refresh changes activity order.
    const anchor = project ? projects.findIndex(p => p.id === project) : -1;
    const projectPage = anchor >= 0 ? Math.floor(anchor / projectPageSize) + 1 : Math.min(last, pageNumber('projectPage', 1));
    const start = (projectPage - 1) * projectPageSize;
    const directory = { ...result, providers, projectPage, projectPageSize, projectTotal };
    if (!q) {
      const folders = projects.slice(start, start + projectPageSize).map(p =>
        ({ ...p, displayName: projectName(p), sessionCount: counts.get(p.id)! }));
      return { ...directory, projects: folders };
    }

    const matchedProjects = Array.from(new Set(sessions.map(s => s.projectId)), id => {
      const p = byProject.get(id)!;
      const { sessionCount, ...metadata } = p;
      return { ...metadata, displayName: projectName(p) };
    });
    return { ...directory, projects: [], matchedProjects };
  }
}
