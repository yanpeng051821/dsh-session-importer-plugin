import type { DiscoveredSession, ExternalSessionRef, ExternalWorkspace, ProviderAdapter } from '../ir/types.ts';
import { clineLegacyDefaultRoots, discoverClineLegacy, readClineLegacy } from './cline-legacy.ts';
import { clineSdkChildLocation, discoverClineSdk, isClineSdkManifest, readClineSdk, readClineSdkChild } from './cline-sdk.ts';
import { clineSdkArtifactRoots, clineSdkDefaultRoots } from './cline-sdk-index.ts';
import { localProject } from './local-project.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

export class ClineAdapter implements ProviderAdapter {
  readonly id = 'cline';
  readonly displayName = 'Cline';
  readonly vendor = 'Cline';
  readonly storageKind = 'json' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'Cline extension API history and SDK sessions or verified subagent transcripts. UI-only records are not imported.';

  async detect(overrides: string[] = []) {
    const roots = await resolveExistingRoots([...await clineLegacyDefaultRoots(), ...clineSdkDefaultRoots(), ...overrides], true);
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const [legacy, sdk] = await Promise.all([discoverClineLegacy(roots), clineSdkArtifactRoots(roots).then(discoverClineSdk)]);
    return { sessions: [...legacy.sessions, ...sdk], warning: legacy.warning };
  }

  private projectOf(session: DiscoveredSession) {
    return session.project ?? localProject(this.id, 'unassigned', '', null);
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = this.projectOf(s), prev = groups.get(p.id);
      groups.set(p.id, { agentId: this.id, id: p.id, path: p.path ?? p.id, displayName: p.displayName,
        sourceRoot: s.sourceProfile ?? roots[0]!, sourceRoots: roots, existsOnDisk: prev?.existsOnDisk ?? (!!p.path && await isDirectory(p.path)),
        sessionCount: 1 + (prev?.sessionCount ?? 0), lastActiveAt: Math.max(s.updatedAt, prev?.lastActiveAt ?? 0) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => this.projectOf(s).id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  readSession(ref: ExternalSessionRef) {
    const child = clineSdkChildLocation(ref.sourcePath);
    if (child) return readClineSdkChild(ref, child);
    return isClineSdkManifest(ref.sourcePath) ? readClineSdk(ref) : readClineLegacy(ref);
  }
}
