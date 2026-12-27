import { basename, isAbsolute } from 'node:path';
import type { DiscoveredSession, ExternalSessionSummary, LocalProject, ProjectSource } from '../ir/types.ts';

export function searchText(value: string) {
  return value.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\s]+/gu,'');
}

export function localProject(agentId: string, source: ProjectSource, key: string, path: string | null, label?: string): LocalProject {
  return { id: JSON.stringify([agentId, source, key]), agentId, path, projectSource:source,
    displayName: label || (path && (basename(path) || path)) || key || 'Unassigned' };
}

export function fromCwd(s: ExternalSessionSummary & { bodyAvailable?:boolean }, fallback?: LocalProject): DiscoveredSession {
  const cwd = s.workspacePath && isAbsolute(s.workspacePath) ? s.workspacePath : undefined;
  return { ...s, workspacePath: cwd, bodyAvailable: s.bodyAvailable ?? true, archived: false,
    project: cwd ? localProject(s.agentId, 'cwd', cwd, cwd) : fallback,
    projectSource: cwd ? 'cwd' : fallback ? 'fallback' : 'unassigned' };
}
