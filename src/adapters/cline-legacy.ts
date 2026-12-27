import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { cleanTitleText, computeContentHash, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef } from '../ir/types.ts';
import { clineActiveContext, clinePublicRow } from './cline-context.ts';
import { scanJsonArray } from './export-json-array.ts';
import { editorStorageRoots } from './file-adapter.ts';
import { localProject } from './local-project.ts';
import { recordText, sessionFromRecords, type RecordData } from './message-records.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { resolveExistingRoots } from './utils.ts';

const extension = 'saoudrizwan.claude-dev', bodyName = 'api_conversation_history.json';
const note = 'Cline legacy IDE API history; UI records and runtime state are excluded.';
const validId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(v);
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const info = (path: string) => lstat(path, { bigint: true }).catch(error => {
  if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  return undefined;
});
const stamp = (s: Awaited<ReturnType<typeof info>>) => s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

function location(path: string) {
  const folder = dirname(path), tasks = dirname(folder), id = basename(folder);
  if (basename(path) !== bodyName || !validId(id) || basename(tasks) !== 'tasks') return;
  return { folder, id, profile: dirname(tasks) };
}
export const isClineLegacyHistory = (path: string) => !!location(path);

export async function clineLegacyDefaultRoots() {
  const roots = editorStorageRoots(extension);
  const profiles = await Promise.all(roots.map(async root => {
    const dir = join(dirname(dirname(root)), 'profiles');
    return (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter(e => e.isDirectory())
      .map(e => join(dir, e.name, 'globalStorage', extension));
  }));
  return [process.env.CLINE_HOME ?? '', ...roots, ...profiles.flat()];
}

async function folders(roots: readonly string[]) {
  const result = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    if (isClineLegacyHistory(root) && (await info(root))?.isFile()) {
      result.add(dirname(root));
    } else if (location(join(root, bodyName)) && (await info(root))?.isDirectory()) {
      result.add(root);
    } else {
      const dir = basename(root) === 'tasks' ? root : join(root, 'tasks');
      if (!(await info(dir))?.isDirectory()) continue;
      for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        if (e.isDirectory() && validId(e.name)) result.add(join(dir, e.name));
      }
    }
  }
  return result;
}

const maxSidecar = 16 * 1024 * 1024;
async function jsonSnapshot(path: string) {
  const before = await info(path);
  if (!before) return;
  if (!before.isFile() || before.size > BigInt(maxSidecar) || await realpath(path) !== path) {
    fail('invalid', 'Cline metadata is not a bounded regular file');
  }
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const revision = stamp(before);
    if (revision !== stamp(await fd.stat({ bigint: true }))) fail('conflict', 'Cline metadata changed; preview again');
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) fail('conflict', 'Cline metadata changed; preview again');
      offset += bytesRead;
    }
    if (revision !== stamp(await info(path)) || revision !== stamp(await fd.stat({ bigint: true }))) {
      fail('conflict', 'Cline metadata changed; preview again');
    }
    let value: unknown;
    try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { return { value: undefined, invalid: true }; }
    return { value, invalid: false };
  } finally { await fd.close(); }
}

function catalogRows(value: unknown) {
  const entries = new Map<string, RecordData | undefined>();
  if (Array.isArray(value)) for (const row of value) {
    if (!object(row) || !validId(row.id)) continue;
    entries.set(row.id, entries.has(row.id) ? undefined : {
      id: row.id, task: row.task, title: row.title, ts: row.ts, cwdOnTaskInitialization: row.cwdOnTaskInitialization,
      cwd: row.cwd, conversationHistoryDeletedRange: row.conversationHistoryDeletedRange,
    });
  }
  return entries;
}

async function catalog(profile: string) {
  const index = join(profile, 'state', 'taskHistory.json');
  const saved = await jsonSnapshot(index);
  if (saved) {
    return { source: 'file' as const, entries: catalogRows(saved.value), invalid: !Array.isArray(saved.value) };
  }
  const empty = { source: 'none' as const, entries: catalogRows(undefined), invalid: false };
  if (basename(profile).toLowerCase() !== extension) return empty;
  const path = join(dirname(profile), 'state.vscdb');
  if (!await info(path)) return empty;
  for (const suffix of ['', '-wal', '-journal']) {
    const file = path + suffix, stat = await info(file);
    if (!stat && suffix) continue;
    if (!stat?.isFile() || await realpath(file) !== file) fail('invalid', 'Cline editor catalog must be a regular file');
  }
  const db = openReadOnly(path);
  try {
    const fields = columns(db, 'ItemTable');
    if (!fields.has('key') || !fields.has('value')) return empty;
    const rows = db.prepare('SELECT CASE WHEN length(CAST(value AS BLOB))<=? THEN value END AS value FROM ItemTable WHERE key=? COLLATE NOCASE LIMIT 2')
      .all(maxSidecar, extension);
    if (!rows.length) return empty;
    const raw = rows[0]!.value;
    if (rows.length !== 1 || (typeof raw !== 'string' && !(raw instanceof Uint8Array))) return { ...empty, invalid: true };
    const value: unknown = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder('utf-8', { fatal: true }).decode(raw));
    const history = object(value) ? value.taskHistory : undefined;
    return { source: 'db' as const, entries: catalogRows(history), invalid: history !== undefined && !Array.isArray(history) };
  } finally { db.close(); }
}

async function transcript(path: string, keep = false) {
  const before = await info(path);
  if (!before) return;
  if (!before.isFile()) fail('invalid', 'Cline API history must be a regular file');
  if (before.size > 512n * 1024n * 1024n) fail('too-large', 'Cline API history exceeds its scan limit');
  const rows: RecordData[] = [], digest = keep ? createHash('sha256') : undefined;
  let first: string | undefined, turns = 0, count = 0, bytes = 0;
  let created = 0, updated = 0;
  await scanJsonArray(path, raw => {
    if (++count > 250_000) fail('too-large', 'Cline API history exceeds its record limit');
    const internal = raw.role === 'system' || raw.role === 'developer';
    if (!internal && (raw.role !== 'user' && raw.role !== 'assistant' ||
      (typeof raw.content !== 'string' && !Array.isArray(raw.content)))) {
      fail('invalid', 'Unsupported Cline API record');
    }
    const row = internal ? { role: raw.role, content: '' } : clinePublicRow(raw);
    const text = row.role === 'user' ? recordText(row) : '';
    if (text.trim()) { turns++; first ||= titleCandidateFromUserText(text); }
    const time = normalizeTimestamp(row.timestamp, 0);
    if (time) { created ||= time; updated = Math.max(updated, time); }
    const encoded = JSON.stringify(row);
    bytes += Buffer.byteLength(encoded);
    if (bytes > 64 * 1024 * 1024) fail('too-large', 'Cline public history exceeds its projection limit');
    if (keep) { rows.push(row); digest!.update(encoded).update('\n'); }
  }, undefined, true);
  const revision = stamp(before);
  if (stamp(await info(path)) !== revision) fail('conflict', 'Cline API history changed; preview again');
  return { rows, first, turns, size: Number(before.size), hash: digest?.digest('hex'),
    created: created || Math.floor(Number(before.birthtimeMs)), updated: updated || Math.floor(Number(before.mtimeMs)) };
}

const localCwd = (v: unknown) => typeof v === 'string' && isAbsolute(v) && !v.includes('\0') ? v : undefined;
const titleOf = (v: unknown) => typeof v === 'string' ? truncateTitle(cleanTitleText(v)) : '';
function describe(path: string, meta: RecordData | undefined, body: Awaited<ReturnType<typeof transcript>>): DiscoveredSession {
  const { id, profile } = location(path)!;
  const cwd = localCwd(meta?.cwdOnTaskInitialization) ?? localCwd(meta?.cwd);
  const project = localProject('cline', cwd ? 'cwd' : 'fallback', JSON.stringify([profile, cwd ?? null]), cwd ?? null,
    cwd ? undefined : 'Cline IDE Tasks');
  return { agentId: 'cline', sessionId: id, sourcePath: path, sourceProfile: profile, workspacePath: cwd, project, projectSource: project.projectSource,
    title: titleOf(meta?.task) || titleOf(meta?.title) || body?.first || id,
    bodyAvailable: !!body?.turns, estimatedTurns: body?.turns ?? 0, sizeBytes: body?.size ?? 0, archived: false,
    createdAt: body?.created ?? normalizeTimestamp(meta?.ts, 0), updatedAt: Math.max(body?.updated ?? 0, normalizeTimestamp(meta?.ts, 0)) };
}

export async function discoverClineLegacy(roots: readonly string[]) {
  const sessions: DiscoveredSession[] = [], catalogs = new Map<string, Promise<Awaited<ReturnType<typeof catalog>> | undefined>>();
  let warning: string | undefined;
  for (const folder of await folders(roots)) try {
    const path = join(folder, bodyName), { id, profile } = location(path)!;
    if (!catalogs.has(profile)) catalogs.set(profile, catalog(profile).catch(() => undefined));
    const index = await catalogs.get(profile);
    if (!index || index.invalid) warning ??= 'A Cline IDE task catalog could not be verified.';
    const meta = index?.entries.get(id);
    const body = await transcript(path).catch(() => {
      warning ??= 'A Cline IDE API transcript could not be verified.';
      return undefined;
    });
    if (meta || body) sessions.push(describe(path, meta, body));
  } catch { warning ??= 'A Cline IDE task could not be verified.'; }
  return { sessions, warning };
}

export async function readClineLegacy(ref: ExternalSessionRef) {
  const path = ref.sourcePath, loc = location(path);
  if (ref.agentId !== 'cline' || !loc || !isAbsolute(path) || normalize(path) !== path || loc.id !== ref.sessionId ||
    (ref.sourceProfile !== undefined && loc.profile !== ref.sourceProfile)) fail('conflict', 'Cline source identity changed');
  const indexPath = join(loc.profile, 'state', 'taskHistory.json'), editsPath = join(loc.folder, 'context_history.json');
  const guards = [path, indexPath, editsPath];
  const before = await Promise.all(guards.map(p => info(p).then(stamp)));
  const [body, index, edits] = await Promise.all([
    transcript(path, true), catalog(loc.profile).catch(() => undefined), jsonSnapshot(editsPath).catch(() => undefined),
  ]);
  if (!body?.turns) fail('missing', 'Cline IDE task has no readable public prompts');
  const meta = index?.entries.get(loc.id), s = describe(path, meta, body);
  const activeContext = meta && index && !index.invalid && (!before[2] || edits && !edits.invalid)
    ? clineActiveContext(body.rows, meta?.conversationHistoryDeletedRange, edits?.value ?? []) : undefined;
  const afterIndex = index?.source !== 'file' ? await catalog(loc.profile).catch(() => undefined) : index;
  if ((ref.workspacePath !== undefined && ref.workspacePath !== s.workspacePath) ||
    afterIndex?.source !== index?.source || JSON.stringify(afterIndex?.entries.get(loc.id)) !== JSON.stringify(meta) ||
    (await Promise.all(guards.map(p => info(p).then(stamp)))).some((value, i) => value !== before[i])) {
    fail('conflict', 'Cline IDE source changed; preview again');
  }
  const sourceHash = computeContentHash(JSON.stringify([s, body.hash, activeContext]));
  const source = await sessionFromRecords({ agent: 'cline', id: s.sessionId, path, cwd: s.workspacePath, title: s.title,
    created: s.createdAt, updated: s.updatedAt, rows: body.rows, sourceHash, warnings: [note] });
  return { ...source, ...(activeContext ? { activeContext } : {}) };
}
