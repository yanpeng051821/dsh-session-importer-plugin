import { stat } from 'node:fs/promises';
import { fail, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { home } from './file-adapter.ts';
import { localProject } from './local-project.ts';
import { discoverKiroV1, isKiroV1Journal, readKiroV1 } from './kiro-v1.ts';
import { discoverKiroV3, isKiroV3Metadata, isKiroV3SubExecution, readKiroV3, readKiroV3SubExecution } from './kiro-v3.ts';
import { discoverKiroZip, isKiroZip, readKiroZip } from './kiro-zip.ts';
import { discoverKiroDatabases, isKiroDatabase, kiroDatabases, readKiroDatabase } from './kiro-sqlite.ts';
import { isDirectory, resolveExistingRoots, walkFiles } from './utils.ts';

export class KiroCliAdapter implements ProviderAdapter {
  readonly id = 'kiro-cli';
  readonly displayName = 'Kiro CLI';
  readonly vendor = 'AWS';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'Kiro CLI v1 journal, V3 local transcript and ZIP, and conversations_v2 SQLite. Private runtime state is not imported.';

  async detect(overrides: string[] = []) {
    const base = await resolveExistingRoots([process.env.KIRO_HOME ?? '', home('.kiro'), process.env.KIRO_V3_SESSIONS_DIR ?? '',
      ...overrides], true);
    const databases = await kiroDatabases([...base, ...overrides], true);
    const roots = [...new Set([...base, ...databases])];
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind,
      detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const [legacy, current, sqlite] = await Promise.all([
      discoverKiroV1(roots), discoverKiroV3(this.id, roots), discoverKiroDatabases(this.id, roots),
    ]);
    const archives = new Set<string>();
    for (const root of await resolveExistingRoots(roots, true)) {
      if (isKiroZip(root) && (await stat(root).catch(() => undefined))?.isFile()) archives.add(root);
      else for (const path of await walkFiles(root, isKiroZip, 1)) archives.add(path);
    }
    const sessions = [...legacy.sessions, ...current, ...sqlite.sessions];
    for (const path of archives) {
      const session = await discoverKiroZip(this.id, path);
      if (session) sessions.push(session);
    }
    return { sessions, warning: [legacy.warning, sqlite.warning].filter(Boolean).join(' ') || undefined };
  }

  private projectOf(session: DiscoveredSession) {
    return session.project ?? localProject(this.id, 'unassigned', '', null);
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const project = this.projectOf(s), previous = groups.get(project.id);
      groups.set(project.id, { agentId: this.id, id: project.id, path: project.path ?? project.id,
        displayName: project.displayName, sourceRoot: s.sourceProfile ?? roots[0]!, sourceRoots: roots,
        existsOnDisk: previous?.existsOnDisk ?? (!!project.path && await isDirectory(project.path)),
        lastActiveAt: Math.max(previous?.lastActiveAt ?? 0, s.updatedAt), sessionCount: (previous?.sessionCount ?? 0) + 1 });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => this.projectOf(s).id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  readSession(ref: ExternalSessionRef) {
    if (ref.agentId !== this.id) fail('invalid', 'Invalid Kiro CLI agent reference');
    if (isKiroDatabase(ref.sourcePath)) return readKiroDatabase(ref);
    if (isKiroZip(ref.sourcePath)) return readKiroZip(ref);
    if (isKiroV3SubExecution(ref.sourcePath)) return readKiroV3SubExecution(ref);
    if (isKiroV3Metadata(ref.sourcePath)) return readKiroV3(ref);
    if (isKiroV1Journal(ref.sourcePath)) return readKiroV1(ref);
    fail('invalid', 'Unsupported Kiro CLI session reference');
  }
}
