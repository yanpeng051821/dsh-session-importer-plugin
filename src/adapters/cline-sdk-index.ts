import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { resolveExistingRoots, safeRealpath } from './utils.ts';

const sessionIdPattern = /^[a-zA-Z0-9_-]{1,128}$/;
export const isClineSdkId = (id: string) => sessionIdPattern.test(id);

export type ClineIndexEntry = {
  id: string;
  source: string;
  cwd?: string;
  workspaceRoot?: string;
  startedAt: string;
  updatedAt?: string;
  title?: string;
  child: boolean;
  parentSessionId?: string;
  agentId?: string;
};

const text = (value: unknown) => typeof value === 'string' && value.trim() ? value : undefined;
const configuredDirs = () => {
  const data = process.env.CLINE_DATA_DIR?.trim() || join(process.env.CLINE_DIR?.trim() || join(homedir(), '.cline'), 'data');
  return {
    artifacts: resolve(process.env.CLINE_SESSION_DATA_DIR?.trim() || join(data, 'sessions')),
    index: resolve(process.env.CLINE_DB_DATA_DIR?.trim() || join(data, 'db')),
  };
};

export function clineSdkDefaultRoots() {
  const { artifacts, index } = configuredDirs();
  return [artifacts, index];
}

export async function clineSdkArtifactRoots(roots: readonly string[]) {
  const { artifacts, index } = configuredDirs();
  const configuredIndex = await safeRealpath(index);
  const existing = await resolveExistingRoots(roots);
  const artifactRoots = new Set<string>();
  for (const root of existing) {
    if (root === configuredIndex || basename(root) === 'db') {
      // Index-only sessions remain discoverable even before the artifact directory exists.
      artifactRoots.add(await safeRealpath(root === configuredIndex ? artifacts : join(dirname(root), 'sessions')));
    } else {
      artifactRoots.add(root);
      for (const base of [root, join(root, 'data')]) {
        const candidate = join(base, 'sessions');
        const [present] = await resolveExistingRoots([candidate]);
        if (present || (await resolveExistingRoots([join(base, 'db', 'sessions.db')], true)).length) {
          artifactRoots.add(present ?? candidate);
        }
      }
    }
  }
  return [...artifactRoots];
}

export async function clineSdkIndexPath(artifactRoot: string) {
  const { artifacts, index } = configuredDirs();
  if (await safeRealpath(artifactRoot) === await safeRealpath(artifacts)) return join(await safeRealpath(index), 'sessions.db');
  if (basename(artifactRoot) === 'sessions') return join(dirname(artifactRoot), 'db', 'sessions.db');
}

export function readClineSdkIndex(path: string | undefined, id?: string): Map<string, ClineIndexEntry> {
  const entries = new Map<string, ClineIndexEntry>();
  if (!path) return entries;
  let db: ReturnType<typeof openReadOnly> | undefined;
  try {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return entries;
    db = openReadOnly(path);
    const fields = columns(db, 'sessions');
    const required = ['session_id', 'source', 'started_at', 'cwd', 'workspace_root', 'is_subagent', 'parent_session_id'];
    if (required.some(name => !fields.has(name))) return entries;
    const projection = [...required, ...['metadata_json', 'updated_at', 'ended_at', 'agent_id']
      .map(name => fields.has(name) ? name : `NULL AS ${name}`)];
    const query = db.prepare(`SELECT ${projection.join(', ')} FROM sessions${id === undefined ? '' : ' WHERE session_id = ?'}`);
    for (const row of id === undefined ? query.iterate() : query.iterate(id)) {
      const id = text(row.session_id), source = text(row.source), startedAt = text(row.started_at);
      if (!id || !isClineSdkId(id) || !source || !startedAt || (row.is_subagent !== 0 && row.is_subagent !== 1)) continue;
      let title: string | undefined;
      if (typeof row.metadata_json === 'string' && row.metadata_json.length <= 1024 * 1024) {
        try { title = text(JSON.parse(row.metadata_json)?.title); } catch { /* Metadata is optional. */ }
      }
      entries.set(id, { id, source, startedAt, cwd: text(row.cwd), workspaceRoot: text(row.workspace_root),
        title, updatedAt: text(row.updated_at) ?? text(row.ended_at),
        child: row.is_subagent === 1 || !!text(row.parent_session_id),
        parentSessionId: text(row.parent_session_id), agentId: text(row.agent_id) });
    }
    return entries;
  } catch {
    // An unreadable index does not hide portable artifacts with valid manifests.
    return new Map();
  } finally {
    db?.close();
  }
}
