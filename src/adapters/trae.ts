import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanTitleText, normalizeTimestamp, truncateTitle } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { fromCwd, localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';
import { discoverTraeModular, isTraeModularFile, readTraeModular } from './trae-modular.ts';

const name = 'state.vscdb', storageKey = 'memento/icube-ai-agent-storage';
const maxStore = 64 * 1024 * 1024, maxWorkspace = 256 * 1024;
const object = (value: unknown): value is RecordData => !!value && typeof value === 'object' && !Array.isArray(value);
const id = (value: unknown): value is string => typeof value === 'string' && value.length <= 256 && !!value.trim() && !value.includes('\0');
const plainText = (value: unknown) => typeof value === 'string' ? portableText(value) : '';
const stamp = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

async function manifest(path: string) {
  const file = join(dirname(path), 'workspace.json');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
    if (error?.code === 'ENOENT') return;
    throw error;
  });
  if (!handle) return;
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size > maxWorkspace) fail('invalid', 'Unsupported TRAE workspace manifest');
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) fail('conflict', 'TRAE workspace manifest changed; refresh to retry');
      offset += bytesRead;
    }
    if (stamp(await handle.stat({ bigint: true })) !== stamp(before) ||
      stamp(await lstat(file, { bigint: true })) !== stamp(before)) fail('conflict', 'TRAE workspace manifest changed; refresh to retry');
    const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!object(raw)) return;
    const folder = typeof raw.folder === 'string';
    const uri = folder ? raw.folder : raw.workspace;
    if (typeof uri === 'string' && uri.startsWith('file:')) {
      try {
        const local = fileURLToPath(uri);
        if (!local.includes('\0')) return folder ? { cwd: local, project: local } : { project: local };
      } catch { /* Do not interpret an unsupported URI as a local directory. */ }
    }
  } finally { await handle.close(); }
}

function sessionsIn(path: string) {
  const db = openReadOnly(path);
  try {
    const fields = columns(db, 'ItemTable');
    if (!fields.has('key') || !fields.has('value')) fail('invalid', 'Unsupported TRAE SQLite store');
    const items = db.prepare(`SELECT length(CAST(value AS BLOB)) AS size,
      CASE WHEN length(CAST(value AS BLOB))<=? THEN value END AS body FROM ItemTable WHERE key=? LIMIT 2`).all(maxStore, storageKey);
    if (!items.length) return { entries: new Map<string, RecordData>(), ambiguous: new Set<string>() };
    const row = items[0]!;
    if (items.length !== 1) fail('invalid', 'TRAE store has duplicate conversation indexes');
    if (Number(row.size) > maxStore) fail('too-large', 'TRAE conversation store exceeds 64 MiB');
    let value: unknown;
    try {
      const raw = typeof row.body === 'string' ? row.body : row.body instanceof Uint8Array ?
        new TextDecoder('utf-8', { fatal: true }).decode(row.body) : '';
      value = JSON.parse(raw);
    } catch { fail('invalid', 'Invalid TRAE conversation index'); }
    if (!object(value) || !Array.isArray(value.list)) fail('invalid', 'Unsupported TRAE conversation index');
    const entries = new Map<string, RecordData>(), ambiguous = new Set<string>();
    for (const data of value.list) {
      if (!object(data) || !id(data.sessionId) || ambiguous.has(data.sessionId)) continue;
      if (entries.has(data.sessionId)) { entries.delete(data.sessionId); ambiguous.add(data.sessionId); }
      else entries.set(data.sessionId, data);
    }
    return { entries, ambiguous };
  } finally { db.close(); }
}

function visibleRows(data: RecordData) {
  if (!Array.isArray(data.messages)) return [];
  const rows: RecordData[] = [];
  let started = false;
  for (const row of data.messages) {
    if (!object(row) || row.hidden === true || row.visible === false) continue;
    const role = typeof row.role === 'string' ? row.role.trim().toLowerCase() : '';
    if (role !== 'user' && role !== 'assistant') continue;
    let text = plainText(row.content);
    if (!text.trim() && role === 'assistant') {
      const task = row.agentTaskContent;
      text = typeof task === 'string' ? portableText(task) : object(task) ?
        [task.content, task.text].map(plainText).find(value => value.trim()) ?? '' : '';
    }
    if (!text.trim()) continue;
    if (role === 'user') started = true;
    if (started) rows.push({ role, content: text, timestamp: row.timestamp });
  }
  return rows;
}

function metadata(data: RecordData, updated: number) {
  const rows = visibleRows(data);
  const title = truncateTitle(cleanTitleText(rows[0]?.content)) || data.sessionId;
  const created = normalizeTimestamp(data.createdAt, normalizeTimestamp(rows[0]?.timestamp, updated));
  return { rows, title, created, updated: normalizeTimestamp(data.updatedAt, normalizeTimestamp(rows.at(-1)?.timestamp, created)) };
}

async function stores(roots: readonly string[]) {
  const seeds = await resolveExistingRoots(roots, true);
  const found = new Set<string>();
  for (const root of seeds) {
    const s = await lstat(root).catch(() => undefined);
    if (s?.isFile() && basename(root) === name) { found.add(root); continue; }
    if (!s?.isDirectory()) continue;
    const candidate = async (path: string) => {
      if ((await lstat(path).catch(() => undefined))?.isFile()) found.add(path);
    };
    await candidate(join(root, name));
    for (const user of [root, join(root, 'User')]) {
      await candidate(join(user, 'globalStorage', name));
      const folders = basename(user) === 'workspaceStorage' ? user : join(user, 'workspaceStorage');
      for (const entry of await readdir(folders, { withFileTypes: true }).catch(() => [])) {
        if (entry.isDirectory()) await candidate(join(folders, entry.name, name));
      }
    }
  }
  return found;
}

async function unknownModularStore(roots: readonly string[]) {
  for (const root of roots) for (const dir of [root, basename(root) === 'User' ? dirname(root) : root]) {
    if ((await lstat(join(dir, 'ModularData', 'ai-agent', 'database.db')).catch(() => undefined))?.isFile()) return true;
  }
  return false;
}

export class TraeAdapter implements ProviderAdapter {
  readonly id = 'trae';
  readonly displayName = 'TRAE IDE';
  readonly vendor = 'TRAE';
  readonly storageKind = 'sqlite' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'TRAE IDE legacy or explicitly selected plaintext ModularData SQLite; native model context is not imported.';

  async detect(overrides: string[] = []) {
    const bases = [join(homedir(), 'Library', 'Application Support'), process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), process.env.APPDATA]
      .filter((value): value is string => !!value);
    const roots = await resolveExistingRoots([...overrides, ...bases.flatMap(base =>
      ['Trae', 'Trae CN', 'Trae Solo CN'].map(product => join(base, product, 'User')))], true);
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of await stores(roots)) try {
      const location = await manifest(path);
      const updated = Math.floor((await lstat(path)).mtimeMs);
      const source = sessionsIn(path);
      if (source.ambiguous.size) warning = 'A TRAE store contains duplicate session identities.';
      for (const [sessionId, data] of source.entries) {
        const meta = metadata(data, updated);
        const project = location?.project ? localProject(this.id, 'native', location.project, location.project) :
          localProject(this.id, 'fallback', dirname(path), null, basename(dirname(path)));
        sessions.push({ ...fromCwd({ agentId: this.id, sessionId, sourcePath: path, sourceProfile: path, workspacePath: location?.cwd,
          title: meta.title, updatedAt: meta.updated, createdAt: meta.created, bodyAvailable: !!meta.rows.length,
          sizeBytes: Buffer.byteLength(JSON.stringify(data)) }), project, projectSource: project.projectSource });
      }
    } catch { warning = 'A TRAE IDE store was unreadable or used an unsupported format.'; }
    for (const path of await resolveExistingRoots(roots.filter(isTraeModularFile), true)) {
      try { sessions.push(...await discoverTraeModular(this.id, path)); }
      catch { warning = 'The selected TRAE ModularData file is encrypted, unreadable or uses an unsupported schema.'; }
    }
    if (await unknownModularStore(roots)) warning = 'TRAE ModularData is present, but automatic import is not supported; only explicitly selected plaintext SQLite is accepted.';
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const entry of (await this.discoverLocal(roots)).sessions) {
      const p = entry.project!, prior = groups.get(p.id);
      groups.set(p.id, { agentId: this.id, id: p.id, path: p.path ?? p.id, displayName: p.displayName, sourceRoot: entry.sourcePath,
        sourceRoots: roots, existsOnDisk: !!p.path && (prior?.existsOnDisk ?? await isDirectory(p.path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, entry.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath;
    if (isTraeModularFile(path)) return readTraeModular({ ...ref, agentId: this.id });
    if (basename(path) !== name || !id(ref.sessionId) || ref.sourceProfile !== undefined && ref.sourceProfile !== path ||
      !(await lstat(path).catch(() => undefined))?.isFile()) fail('invalid', 'Invalid TRAE IDE session reference');
    const before = await manifest(path);
    const source = sessionsIn(path);
    if (source.ambiguous.has(ref.sessionId)) fail('conflict', 'TRAE session identity is ambiguous');
    const data = source.entries.get(ref.sessionId);
    if (!data) fail('missing', 'TRAE session is no longer present');
    const after = await manifest(path);
    if (JSON.stringify(before) !== JSON.stringify(after) || ref.workspacePath !== undefined && ref.workspacePath !== after?.cwd) {
      fail('conflict', 'TRAE workspace changed; refresh to retry');
    }
    const { rows, title, created, updated } = metadata(data, Math.floor((await lstat(path)).mtimeMs));
    if (!rows.length) fail('missing', 'TRAE session has no readable user messages');
    return sessionFromRecords({ agent: this.id, id: ref.sessionId, path, cwd: after?.cwd, title, created, updated, rows,
      sourceHash: createHash('sha256').update(JSON.stringify([after ?? null, data])).digest('hex'), warnings: [this.formatNote] });
  }
}
