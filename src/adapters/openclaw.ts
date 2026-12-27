import { basename, dirname } from 'node:path';
import type { DiscoveredSession, ExternalSessionRef, ExternalWorkspace, ProviderAdapter } from '../ir/types.ts';
import { home } from './file-adapter.ts';
import { localProject } from './local-project.ts';
import { describeOpenClawLegacy, isOpenClawLegacyName, readOpenClawLegacy } from './openclaw-legacy.ts';
import { discoverOpenClawSqlite, openClawDatabaseName, readOpenClawSqlite } from './openclaw-sqlite.ts';
import { isDirectory, resolveExistingRoots, walkFiles } from './utils.ts';

export class OpenClawAdapter implements ProviderAdapter {
  readonly id = 'openclaw';
  readonly displayName = 'OpenClaw';
  readonly vendor = 'OpenClaw';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'Local JSONL and per-agent SQLite transcripts, including supported archives and portable continuation windows.';

  async detect(overrides: string[] = []) {
    const directories = await resolveExistingRoots([process.env.OPENCLAW_HOME ?? '', home('.openclaw'),
      home('.kimi_openclaw/agents'), process.env.OPENCLAW_STATE_DIR ?? '', process.env.OPENCLAW_DIR ?? '', ...overrides]);
    const roots = await resolveExistingRoots([...directories, ...overrides.filter(path =>
      basename(path) === openClawDatabaseName || isOpenClawLegacyName(basename(path), true))], true);
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind,
      roots, detected: roots.length > 0 };
  }

  async discoverLocal(roots: readonly string[]) {
    const paths = new Set((await Promise.all(roots.map(async path => await isDirectory(path)
      ? walkFiles(path, (name, candidate) => name === openClawDatabaseName ||
        basename(dirname(candidate)) === 'sessions' && isOpenClawLegacyName(name), 5)
      : basename(path) === openClawDatabaseName || isOpenClawLegacyName(basename(path), true) ? [path] : []))).flat());
    const warnings: string[] = [];
    const sessions: DiscoveredSession[] = [];
    for (const path of paths) {
      if (basename(path) === openClawDatabaseName) {
        try { sessions.push(...discoverOpenClawSqlite(path)); }
        catch { warnings.push('An OpenClaw agent database does not have a readable transcript schema.'); }
      } else {
        try { sessions.push(await describeOpenClawLegacy(path)); }
        catch { warnings.push('An OpenClaw legacy transcript could not be identified.'); }
      }
    }
    return { sessions,
    ...(warnings.length ? { warning: warnings[0] } : {}) };
  }

  private projectOf(source: DiscoveredSession) {
    return source.project ?? localProject(this.id, 'unassigned', '', null);
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, { project: ReturnType<typeof localProject>; count: number; updated: number }>();
    for (const source of (await this.discoverLocal(roots)).sessions) {
      const project = this.projectOf(source);
      const group = groups.get(project.id) ?? { project, count: 0, updated: 0 };
      group.count++;
      group.updated = Math.max(group.updated, source.updatedAt);
      groups.set(project.id, group);
    }
    return Promise.all([...groups.values()].sort((a, b) => b.updated - a.updated).map(async ({ project, count, updated }) => ({
      agentId: this.id, id: project.id, path: project.path ?? project.id, displayName: project.displayName,
      sourceRoot: roots[0]!, sourceRoots: roots, existsOnDisk: !!project.path && await isDirectory(project.path),
      sessionCount: count, lastActiveAt: updated,
    })));
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(source => this.projectOf(source).id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    return basename(ref.sourcePath) === openClawDatabaseName ? readOpenClawSqlite(ref) : readOpenClawLegacy(ref);
  }
}
