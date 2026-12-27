import { createHash } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { cleanTitleText, computeContentHash, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { scanExportArray } from './export-json-array.ts';
import { editorStorageRoots, jsonFile } from './file-adapter.ts';
import { kiloLegacyActiveContext, kiloLegacyArchiveRecords, kiloLegacyPublicRow } from './kilo-legacy-context.ts';
import { localProject } from './local-project.ts';
import { recordText, sessionFromRecords, type RecordData } from './message-records.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const agent = 'kilo-code-legacy', name = 'Kilo Code (Legacy IDE)', extension = 'kilocode.kilo-code';
const modern = 'api_conversation_history.json', legacy = 'claude_messages.json';
const idPattern = /^[A-Za-z0-9_-]{1,200}$/;
const note = 'Legacy Kilo task API history. Current Kilo CLI storage and UI-only records are not migrated here.';
const object = (item: unknown): item is RecordData => !!item && typeof item === 'object' && !Array.isArray(item);
const info = (path: string) => lstat(path, { bigint: true }).catch(error => {
  if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  return undefined;
});
const stamp = (s: NonNullable<Awaited<ReturnType<typeof info>>>) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
function identity(path: string) {
  const folder = dirname(path), tasks = dirname(folder), id = basename(folder);
  if (![modern, legacy].includes(basename(path)) || basename(tasks) !== 'tasks' || !idPattern.test(id)) return;
  return { id, folder, profile: dirname(tasks) };
}
export const isKiloLegacyHistoryFile = (path: string) => !!identity(path);

async function defaultRoots() {
  const roots = editorStorageRoots(extension);
  const profiles = await Promise.all(roots.map(async root => {
    const dir = join(dirname(dirname(root)), 'profiles');
    return (await readdir(dir, { withFileTypes: true }).catch(() => []))
      .filter(entry => entry.isDirectory()).map(entry => join(dir, entry.name, 'globalStorage', extension));
  }));
  return [...roots, ...profiles.flat()];
}

async function folders(roots: readonly string[]) {
  const result = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    if (isKiloLegacyHistoryFile(root) && (await info(root))?.isFile()) {
      result.add(dirname(root));
    } else if (basename(dirname(root)) === 'tasks' && idPattern.test(basename(root)) && (await info(root))?.isDirectory()) {
      result.add(root);
    } else {
      const tasks = basename(root) === 'tasks' ? root : join(root, 'tasks');
      if (!(await info(tasks))?.isDirectory()) continue;
      for (const e of await readdir(tasks, { withFileTypes: true }).catch(() => [])) {
        if (e.isDirectory() && idPattern.test(e.name)) result.add(join(tasks, e.name));
      }
    }
  }
  return result;
}

function uniqueEntries(value: unknown) {
  const entries = new Map<string, RecordData | undefined>();
  if (Array.isArray(value)) for (const row of value) {
    if (object(row) && typeof row.id === 'string' && idPattern.test(row.id)) {
      entries.set(row.id, entries.has(row.id) ? undefined : row);
    }
  }
  return entries;
}

async function catalog(profile: string) {
  if (basename(profile).toLowerCase() === extension) {
    const path = join(dirname(profile), 'state.vscdb');
    if (await info(path)) {
      for (const suffix of ['', '-wal', '-journal']) {
        const file = path + suffix, stat = await info(file);
        if (!stat && suffix) continue;
        if (!stat?.isFile() || await realpath(file) !== file) fail('invalid', 'Invalid Kilo editor catalog path');
      }
      const db = openReadOnly(path);
      try {
        const fields = columns(db, 'ItemTable');
        if (fields.has('key') && fields.has('value')) {
          const rows = db.prepare('SELECT CASE WHEN length(CAST(value AS BLOB))<=? THEN value END AS value FROM ItemTable WHERE key=? COLLATE NOCASE LIMIT 2')
            .all(16 * 1024 * 1024, extension);
          if (rows.length > 1) fail('invalid', 'Ambiguous Kilo editor catalog key');
          if (rows.length === 1) {
            const raw = rows[0]!.value;
            if (typeof raw !== 'string' && !(raw instanceof Uint8Array)) fail('invalid', 'Invalid Kilo editor catalog value');
            const value: unknown = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder('utf-8', { fatal: true }).decode(raw));
            if (!object(value)) fail('invalid', 'Invalid Kilo editor catalog');
            return uniqueEntries(value.taskHistory);
          }
        }
      } finally { db.close(); }
    }
  }
  const path = join(profile, 'state', 'taskHistory.json'), stat = await info(path);
  if (!stat) return uniqueEntries(undefined);
  if (!stat.isFile() || stat.size > 16n * 1024n * 1024n || await realpath(path) !== path) {
    fail('invalid', 'Invalid Kilo legacy catalog path');
  }
  const value = await jsonFile(path), after = await info(path);
  if (!after || stamp(after) !== stamp(stat)) fail('conflict', 'Kilo legacy catalog changed while reading');
  return uniqueEntries(value);
}

async function bodyPath(folder: string) {
  const path = join(folder, modern), old = join(folder, legacy);
  return await info(path) ? path : await info(old) ? old : path;
}

async function transcript(path: string, keep: boolean) {
  const stat = await info(path);
  if (!stat) return;
  if (!stat.isFile()) fail('invalid', 'Kilo history must be a regular file');
  if (stat.size > 512n * 1024n * 1024n) fail('too-large', 'Kilo history exceeds its scan limit');
  const rows: RecordData[] = [], hash = keep ? createHash('sha256') : undefined;
  let first: string | undefined, count = 0, turns = 0, bytes = 0, incomplete = false;
  let createdAt = 0, updatedAt = 0;
  await scanExportArray(path, raw => {
    if (++count > 250_000) fail('too-large', 'Kilo history exceeds its record limit');
    const time = normalizeTimestamp(raw.ts, 0);
    if (time) { createdAt ||= time; updatedAt = Math.max(updatedAt, time); }
    const row = kiloLegacyPublicRow(raw);
    if (!row) return;
    if (!['user', 'assistant'].includes(row.role) || (typeof row.content !== 'string' && !Array.isArray(row.content))) {
      incomplete = true;
      return;
    }
    const prompt = row.role === 'user' && row.isSummary !== true && row.isTruncationMarker !== true ? recordText(row) : '';
    if (prompt.trim()) { first ||= titleCandidateFromUserText(prompt); turns++; }
    const serialized = JSON.stringify(row);
    bytes += Buffer.byteLength(serialized);
    if (bytes > 64 * 1024 * 1024) fail('too-large', 'Kilo public history exceeds its projection limit');
    if (keep) { rows.push(row); hash!.update(serialized).update('\n'); }
  });
  const after = await info(path);
  if (!after || stamp(stat) !== stamp(after)) fail('conflict', 'Kilo history changed while reading');
  return { rows, first, turns, incomplete, hash: hash?.digest('hex'), stamp: stamp(stat), size: Number(stat.size),
    createdAt: createdAt || Math.floor(Number(stat.birthtimeMs)), updatedAt: updatedAt || Math.floor(Number(stat.mtimeMs)) };
}

const validId = (value: unknown, self: string) => typeof value === 'string' && idPattern.test(value) && value !== self ? value : undefined;
const absolute = (value: unknown) => typeof value === 'string' && isAbsolute(value) && !value.includes('\0') ? value : undefined;
const titleOf = (value: unknown) => typeof value === 'string' ? truncateTitle(cleanTitleText(value)) : '';

function describe(path: string, meta: RecordData | undefined, body: Awaited<ReturnType<typeof transcript>>): DiscoveredSession {
  const { id, profile } = identity(path)!;
  const cwd = absolute(meta?.workspace) ?? absolute(meta?.cwdOnTaskInitialization) ?? absolute(meta?.cwd);
  const parentSessionId = validId(meta?.parentTaskId, id), rootSessionId = validId(meta?.rootTaskId, id);
  const project = localProject(agent, cwd ? 'cwd' : 'fallback', JSON.stringify([profile, cwd ?? null]), cwd ?? null,
    cwd ? undefined : 'Kilo Legacy Tasks');
  return { agentId: agent, sessionId: id, sourcePath: path, sourceProfile: profile, workspacePath: cwd,
    title: titleOf(meta?.task) || titleOf(meta?.title) || body?.first || id, project, projectSource: project.projectSource,
    createdAt: body?.createdAt ?? normalizeTimestamp(meta?.ts, 0),
    updatedAt: Math.max(body?.updatedAt ?? 0, normalizeTimestamp(meta?.ts, 0)), archived: false,
    bodyAvailable: !!body?.turns && !body.incomplete, estimatedTurns: body?.turns ?? 0, sizeBytes: body?.size ?? 0,
    ...(parentSessionId ? { parentSessionId, relation: 'subagent' as const } : {}), ...(rootSessionId ? { rootSessionId } : {}) };
}

export class KiloCodeLegacyAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = name;
  readonly vendor = 'Kilo';
  readonly storageKind = 'json' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const roots = await resolveExistingRoots([process.env.KILO_CODE_HOME ?? '', ...await defaultRoots(), ...overrides], true);
    return { agentId: agent, displayName: name, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [], catalogs = new Map<string, ReturnType<typeof catalog>>();
    let warning: string | undefined;
    for (const folder of await folders(roots)) try {
      const path = await bodyPath(folder), { id, profile } = identity(path)!;
      if (!catalogs.has(profile)) catalogs.set(profile, catalog(profile).catch(() => {
        warning ??= 'A Kilo editor catalog could not be verified.';
        return uniqueEntries(undefined);
      }));
      const meta = (await catalogs.get(profile))?.get(id);
      const body = await transcript(path, false).catch(() => {
        warning ??= 'A Kilo API transcript could not be verified.';
        return undefined;
      });
      if (body || meta) sessions.push(describe(path, meta, body));
    } catch { warning ??= 'A Kilo task could not be verified.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const item of (await this.discoverLocal(roots)).sessions) {
      const project = item.project!, prior = groups.get(project.id), path = project.path;
      groups.set(project.id, { agentId: agent, id: project.id, displayName: project.displayName, path: path ?? project.id,
        sourceRoot: item.sourceProfile!, sourceRoots: roots, existsOnDisk: prior?.existsOnDisk ?? (!!path && await isDirectory(path)),
        sessionCount: 1 + (prior?.sessionCount ?? 0), lastActiveAt: Math.max(item.updatedAt, prior?.lastActiveAt ?? 0) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(item => item.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath, location = identity(path);
    if (ref.agentId !== agent || !isAbsolute(path) || normalize(path) !== path || !location || ref.sessionId !== location.id ||
      (ref.sourceProfile !== undefined && ref.sourceProfile !== location.profile)) fail('conflict', 'Kilo source identity changed');
    if (await bodyPath(location.folder) !== path) fail('conflict', 'Kilo task layout changed; refresh the local index');
    const body = await transcript(path, true);
    if (body?.incomplete) fail('invalid', 'Unsupported Kilo API history record');
    if (!body?.turns) fail('missing', 'Kilo task has no readable public prompts');
    const meta = (await catalog(location.profile).catch(() => uniqueEntries(undefined))).get(location.id);
    const s = describe(path, meta, body), after = await info(path);
    if (!after || stamp(after) !== body.stamp || await bodyPath(location.folder) !== path ||
      (ref.workspacePath !== undefined && ref.workspacePath !== s.workspacePath)) fail('conflict', 'Kilo task changed; preview again');
    const activeContext = kiloLegacyActiveContext(body.rows);
    const sourceHash = computeContentHash(JSON.stringify([s, body.hash]));
    const source = await sessionFromRecords({ agent, id: s.sessionId, path, cwd: s.workspacePath, title: s.title,
      created: s.createdAt, updated: s.updatedAt, rows: kiloLegacyArchiveRecords(body.rows), sourceHash, warnings: [note] });
    return { ...source, ...(activeContext ? { activeContext } : {}),
      ...(s.parentSessionId ? { parentSessionId: s.parentSessionId, relation: s.relation } : {}),
      ...(s.rootSessionId ? { rootSessionId: s.rootSessionId } : {}) };
  }
}
