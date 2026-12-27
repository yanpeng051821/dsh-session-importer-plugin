import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { CanonicalActiveContext, DiscoveredSession, ExternalSessionRef, ExternalWorkspace, ProviderAdapter, SessionRelation } from '../ir/types.ts';
import { fail } from '../ir/types.ts';
import { cleanTitleText, computeContentHash, normalizeTimestamp, truncateTitle } from '../ir/normalize.ts';
import { fromCwd, localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { isDirectory, readHeadLines, readJsonlFile, resolveExistingRoots, walkFiles } from './utils.ts';

export type FileMetadata = {
  id: string; cwd?: string; title?: string; created?: unknown;
  fallbackGroup?: string; bodyAvailable?: boolean;
  /** Identity of imported metadata read from a separate source file. */
  sidecarRevision?: string;
  parentSessionId?: string;
  relation?: SessionRelation;
};
export type FileSource = { path: string; root: string; head: RecordData[] };
export type FileAdapterDefinition = {
  id: string; name: string; vendor: string; env: string; roots: () => string[];
  matches: (name: string, path: string) => boolean; note: string;
  kind?: 'json' | 'jsonl';
  metadata: (file: FileSource) => FileMetadata | Promise<FileMetadata>;
  records: (rows: RecordData[]) => RecordData[];
  activeContext?: (rows: RecordData[], ref: ExternalSessionRef) =>
    CanonicalActiveContext | undefined | Promise<CanonicalActiveContext | undefined>;
  readonly sidecarContext?: true;
};

export async function jsonFile(path: string): Promise<RecordData | RecordData[]> {
  if ((await stat(path)).size > 256 * 1024 * 1024) fail('too-large', 'JSON conversation exceeds 256 MiB');
  return JSON.parse(await readFile(path, 'utf8'));
}

export async function optionalJson(path: string): Promise<RecordData> {
  try { const data = await jsonFile(path); return Array.isArray(data) ? {} : data ?? {}; } catch { return {}; }
}

export const home = (path: string) => join(homedir(), path);

export function editorStorageRoots(extension: string): string[] {
  const bases = [home('Library/Application Support'), process.env.XDG_CONFIG_HOME || home('.config'), process.env.APPDATA || ''].filter(Boolean);
  return bases.flatMap(base => ['Code', 'Code - Insiders', 'VSCodium', 'Cursor', 'Windsurf', 'Trae', 'CodeBuddy']
    .map(editor => join(base, editor, 'User/globalStorage', extension)));
}

export const unchangedRecords = (rows: RecordData[]) => rows;

/** File I/O and catalog projection only. Product formats belong to the provider modules. */
export class FileAdapter implements ProviderAdapter {
  readonly compatibility = 'partial' as const;
  private readonly definition: FileAdapterDefinition;
  constructor(definition: FileAdapterDefinition) { this.definition = definition; }
  get id() { return this.definition.id; }
  get displayName() { return this.definition.name; }
  get vendor() { return this.definition.vendor; }
  get storageKind() { return this.definition.kind ?? 'jsonl'; }
  get formatNote() { return this.definition.note; }

  async detect(overrides: string[] = []) {
    const env = process.env[this.definition.env];
    const roots = await resolveExistingRoots([...(env ? [env] : []), ...this.definition.roots(), ...overrides]);
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const files = new Map<string, string>();
    for (const root of roots) for (const path of await walkFiles(root, this.definition.matches, 6)) {
      if (!files.has(path) || root.length > files.get(path)!.length) files.set(path, root);
    }
    const sessions: DiscoveredSession[] = [];
    for (const [path, root] of files) {
      try {
        const info = await stat(path);
        const head = this.storageKind === 'jsonl' ? (await readHeadLines(path)).flatMap(line => {
          try {
            const row = JSON.parse(line);
            return row && typeof row === 'object' && !Array.isArray(row) ? [row as RecordData] : [];
          } catch { return []; }
        }) : [];
        const meta = await this.definition.metadata({ path, root, head });
        const fallback = meta.fallbackGroup ? localProject(this.id, 'fallback', meta.fallbackGroup, null,
          meta.fallbackGroup.split(/[\\/]/).at(-1)) : undefined;
        sessions.push(fromCwd({ agentId: this.id, sessionId: meta.id, sourcePath: path, workspacePath: meta.cwd,
          ...(meta.parentSessionId ? { parentSessionId: meta.parentSessionId, relation: meta.relation } : {}),
          title: truncateTitle(cleanTitleText(String(meta.title ?? '')) || meta.id),
          createdAt: normalizeTimestamp(meta.created, info.birthtimeMs), updatedAt: info.mtimeMs,
          sizeBytes: info.size, bodyAvailable: meta.bodyAvailable ?? (this.storageKind === 'jsonl' && head.length > 0) }, fallback));
      } catch { /* Other records in this store remain discoverable. */ }
    }
    return { sessions };
  }

  private projectOf(s: DiscoveredSession) {
    return s.project ?? localProject(this.id, 'unassigned', '', null);
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, { project: ReturnType<typeof localProject>; count: number; updated: number }>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const project = this.projectOf(s);
      const group = groups.get(project.id) ?? {project, count:0, updated:0};
      group.count++;
      group.updated = Math.max(group.updated, s.updatedAt);
      groups.set(project.id, group);
    }
    return Promise.all([...groups.values()].sort((a,b) => b.updated-a.updated).map(async ({project,count,updated}) => ({
      agentId:this.id,id:project.id,path:project.path ?? project.id,displayName:project.displayName,
      sourceRoot:roots[0]!,sourceRoots:roots,existsOnDisk:!!project.path && await isDirectory(project.path),
      sessionCount:count,lastActiveAt:updated,
    })));
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => this.projectOf(s).id === workspace.id).sort((a,b) => b.updatedAt-a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const info = await stat(ref.sourcePath), warnings = [this.formatNote];
    let rows: RecordData[];
    let malformed = false;
    if (this.storageKind === 'json') {
      const value = await jsonFile(ref.sourcePath);
      rows = Array.isArray(value) ? value : value?.messages;
      if (!Array.isArray(rows)) fail('invalid', 'Unsupported conversation JSON schema');
    } else {
      const parsed = await readJsonlFile(ref.sourcePath);
      rows = parsed.rows;
      malformed = parsed.malformedLines > 0;
      if (parsed.malformedLines) warnings.push(`${parsed.malformedLines} malformed JSONL lines were skipped.`);
    }
    const header = rows.find(r => r.type === 'session' || r.type === 'session_start');
    const records = this.definition.records(rows);
    const meta = await this.definition.metadata({ path:ref.sourcePath, root:dirname(ref.sourcePath), head: rows });
    if (meta.id !== ref.sessionId) fail('conflict', 'Selected transcript identity changed');
    const title = truncateTitle(cleanTitleText(meta.title));
    const canonical = await sessionFromRecords({ agent:this.id,id:ref.sessionId,path:ref.sourcePath,
      cwd:ref.workspacePath ?? meta.cwd ?? header?.cwd,title,created:normalizeTimestamp(meta.created, info.birthtimeMs),
      updated:info.mtimeMs,rows:records,warnings });
    const session = meta.parentSessionId ? { ...canonical, parentSessionId: meta.parentSessionId, relation: meta.relation } : canonical;
    if (!this.definition.activeContext && !meta.sidecarRevision) return session;
    const activeContext = malformed ? undefined : await this.definition.activeContext?.(rows, ref);
    const after = await stat(ref.sourcePath);
    if (info.ino !== after.ino || info.size !== after.size || info.mtimeMs !== after.mtimeMs || info.ctimeMs !== after.ctimeMs) {
      fail('conflict', 'Source changed while reconstructing context; preview again');
    }
    const sourceHash = meta.sidecarRevision
      ? computeContentHash(JSON.stringify([session.sourceHash, meta.sidecarRevision, this.definition.sidecarContext ? activeContext : undefined]))
      : activeContext && this.definition.sidecarContext
        ? computeContentHash(JSON.stringify([session.sourceHash, activeContext])) : session.sourceHash;
    return { ...session, sourceHash, ...(activeContext ? { activeContext } : {}) };
  }
}
