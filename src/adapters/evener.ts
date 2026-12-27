import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { deriveTitle, extractChangedFiles, normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, ImporterError, type CanonicalSession, type DiscoveredSession, type ExternalSessionRef,
  type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { evenerProjection, evenerPublicRow, nonempty, object } from './evener-turns.ts';
import { localProject } from './local-project.ts';
import type { RecordData } from './message-records.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const agent = 'evener';
const suffix = '.transcript.jsonl';
const catalogLimit = 256 * 1024;
const lineLimit = 32 * 1024 * 1024;
const maxEntries = 250_000;
const note = 'Evener semantic transcript v2. The archive and verified post-compaction continuation are separate.';
const safeId = (id: unknown): id is string => nonempty(id) && id !== '.' && id !== '..' && !/[/\\:\x00-\x1f]/.test(id);
export const isEvenerTranscript = (path: string) => basename(path).endsWith(suffix) &&
  safeId(basename(path).slice(0, -suffix.length));
const maybeStat = (path: string) => lstat(path).catch(error => {
  if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  return undefined;
});
const same = (a: Stats, b?: Stats) => b?.isFile() && a.dev === b.dev && a.ino === b.ino &&
  a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
const pathOf = (v: unknown) => nonempty(v) && isAbsolute(v) ? v : undefined;

function layout(path: string) {
  const dir = dirname(path), projectDir = dirname(dir), projectsDir = dirname(projectDir);
  if (basename(dir) === 'sessions' && basename(projectsDir) === 'projects' && safeId(basename(projectDir))) {
    return { profile: dirname(projectsDir), projectId: basename(projectDir) };
  }
  return { profile: basename(dir) === 'sessions' ? projectDir : dir };
}

const directoryEntries = (path: string) => readdir(path, { withFileTypes: true }).catch(error => {
  if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  return [];
});

async function* sources(roots: readonly string[]) {
  const seen = new Set<string>();
  for (const root of await resolveExistingRoots(roots)) {
    const dirs = new Set([root, join(root, 'sessions')]);
    const projects = join(root, 'projects');
    if ((await maybeStat(projects))?.isDirectory()) for (const entry of await directoryEntries(projects)) {
      if (entry.isDirectory() && safeId(entry.name)) dirs.add(join(projects, entry.name, 'sessions'));
    }
    for (const dir of dirs) if ((await maybeStat(dir))?.isDirectory() && await realpath(dir) === dir) {
      for (const entry of await directoryEntries(dir)) {
        if (!entry.isFile() || !isEvenerTranscript(entry.name)) continue;
        const path = join(dir, entry.name);
        if (!seen.has(path)) { seen.add(path); yield path; }
      }
    }
  }
  for (const path of roots.filter(isEvenerTranscript)) {
    if (!seen.has(path) && isAbsolute(path) && (await maybeStat(path))?.isFile() && await realpath(path) === path) {
      seen.add(path);
      yield path;
    }
  }
}

function decode(line: Buffer) {
  let data: unknown;
  try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line)); }
  catch { fail('invalid', 'Malformed Evener transcript or metadata'); }
  if (!object(data)) fail('invalid', 'Invalid Evener record');
  return data;
}

async function stableFile<T>(path: string, read: (file: Awaited<ReturnType<typeof open>>, info: Stats) => Promise<T>) {
  const info = await maybeStat(path);
  if (!info?.isFile() || await realpath(path) !== path) fail('missing', 'Evener source is not a regular, non-linked file');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!same(info, await file.stat())) fail('conflict', 'Evener source changed; preview again');
    const value = await read(file, info);
    if (!same(info, await file.stat()) || !same(info, await maybeStat(path)) || await realpath(path) !== path) {
      fail('conflict', 'Evener source changed; preview again');
    }
    return { value, info };
  } finally { await file.close(); }
}

function sidecar(path: string, id: string) {
  const metaPath = path.slice(0, -suffix.length) + '.meta.json';
  const read = async () => {
    if (!await maybeStat(metaPath)) return { data: {}, hash: '' } as const;
    const { value } = await stableFile(metaPath, async (file, info) => {
      if (info.size > 2 * 1024 * 1024) fail('too-large', 'Evener metadata exceeds 2 MiB');
      const raw = Buffer.alloc(info.size);
      const { bytesRead } = await file.read(raw, 0, raw.length, 0);
      if (bytesRead !== raw.length) fail('conflict', 'Evener metadata changed; preview again');
      const d = decode(raw);
      if (d.id !== id) fail('conflict', 'Evener metadata identity does not match transcript');
      const data = { name: d.name, original_prompt: d.original_prompt, created_at: d.created_at, updated_at: d.updated_at,
        parent_session_id: d.parent_session_id, is_subagent: d.is_subagent, envCwd: d.env_info?.working_dir };
      return { data, hash: createHash('sha256').update(JSON.stringify(data)).digest('hex') };
    });
    return value;
  };
  return read;
}

// Only newline-terminated records are committed. Bound the in-flight record,
// not the total file, so large diagnostic-heavy sessions remain streamable.
async function* lines(file: Awaited<ReturnType<typeof open>>, size: number, hash: ReturnType<typeof createHash>,
  state: { torn: boolean }, head = false) {
  if (!size) return;
  let fragments: Buffer[] = [], length = 0, bytes = 0;
  const max = head ? Math.min(size, catalogLimit) : size;
  while (bytes < max) {
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, max - bytes));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, bytes);
    if (!bytesRead) fail('conflict', 'Evener transcript changed; preview again');
    const chunk = buffer.subarray(0, bytesRead);
    bytes += bytesRead;
    hash.update(chunk);
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? undefined : end);
      length += part.length;
      if (length <= lineLimit) fragments.push(part);
      else fragments = [];
      if (end < 0) break;
      if (length > lineLimit) fail('too-large', 'Evener record exceeds 32 MiB');
      const line = fragments.length === 1 ? fragments[0]! : Buffer.concat(fragments, length);
      if (line.toString('utf8').trim()) yield line;
      fragments = []; length = 0; start = end + 1;
    }
  }
  state.torn = length > 0 && max === size;
}

function checkHeader(row: RecordData, id: string) {
  if (row.kind !== 'header' || row.format_version !== 2) fail('invalid', 'Unsupported Evener transcript: expected semantic v2');
  if (row.session_id !== id) fail('conflict', 'Evener filename and transcript identity do not match');
}

function entry(row: RecordData, previous: number) {
  if (row.kind !== 'entry' || !Number.isSafeInteger(row.seq) || row.seq <= previous ||
      !object(row.turn) || !nonempty(row.turn.kind)) fail('invalid', 'Invalid Evener entry or sequence');
  return row.seq as number;
}

function metadata(header: RecordData, meta: RecordData, fallback: number) {
  const cwd = pathOf(header.working_dir) ?? pathOf(meta.envCwd);
  const created = normalizeTimestamp(header.created_at ?? meta.created_at, fallback);
  const parent = safeId(header.parent_session_id) ? header.parent_session_id :
    safeId(meta.parent_session_id) ? meta.parent_session_id : undefined;
  if ((header.parent_session_id && meta.parent_session_id && header.parent_session_id !== meta.parent_session_id) ||
      parent === header.session_id) fail('conflict', 'Inconsistent Evener parent session identity');
  return { cwd, created, parent, updated: normalizeTimestamp(meta.updated_at, fallback),
    title: titleCandidateFromUserText(meta.name) ?? titleCandidateFromUserText(meta.original_prompt),
    relation: parent ? (header.parent_session_id || meta.is_subagent === true ? 'subagent' : 'fork') as 'subagent' | 'fork' : undefined };
}

async function readSource(path: string, id: string, head: boolean) {
  const readMeta = sidecar(path, id);
  const before = await readMeta();
  const { value, info } = await stableFile(path, async (file, fileInfo) => {
    const hash = createHash('sha256').update('evener-v2\0').update(before.hash).update('\0');
    const state = { torn: false };
    let header: RecordData | undefined, data: ReturnType<typeof metadata> | undefined;
    let projected: ReturnType<typeof evenerProjection> | undefined;
    let previous = -1, ordinal = 0, firstTitle: string | undefined, firstUser = false;
    for await (const line of lines(file, fileInfo.size, hash, state, head)) {
      const row = decode(line);
      if (!header) {
        checkHeader(row, id);
        header = row;
        data = metadata(header, before.data, Math.round(fileInfo.mtimeMs));
        if (!head) projected = evenerProjection(data.created);
        continue;
      }
      previous = entry(row, previous);
      if (ordinal >= maxEntries) fail('too-large', 'Evener transcript exceeds the entry limit');
      if (head && row.turn.original_ordinal == null) {
        const rowView = evenerPublicRow(row);
        if (rowView.user && rowView.text) {
          firstUser = true;
          firstTitle = titleCandidateFromUserText(rowView.text);
          if (firstTitle || data?.title) break;
        }
      }
      projected?.add(row, ordinal++);
    }
    if (!header || !data) fail('invalid', 'Evener transcript has no committed header');
    if ((await readMeta()).hash !== before.hash) fail('conflict', 'Evener metadata changed; preview again');
    return { data, state, firstTitle, firstUser, sourceHash: hash.digest('hex'), projected: projected?.result(!state.torn) };
  });
  return { ...value, size: info.size };
}

export class EvenerAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'Evener';
  readonly vendor = 'Prime Radiant';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const home = homedir(), state = process.env.XDG_STATE_HOME || join(home, '.local', 'state');
    const candidates = [process.env.EVENER_STATE_DIR ?? '', process.env.EVENER_DIR ?? '', join(state, 'evener'), join(home, '.evener'), ...overrides];
    const roots: string[] = [];
    for (const raw of candidates.filter(p => p && isEvenerTranscript(p))) {
      for await (const path of sources([normalize(raw)])) if (!roots.includes(path)) roots.push(path);
    }
    for (const root of await resolveExistingRoots(candidates)) {
      for await (const _ of sources([root])) { roots.push(root); break; }
    }
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    try {
      for await (const path of sources(roots)) try {
        const id = basename(path).slice(0, -suffix.length), { profile, projectId } = layout(path);
        const { data, firstTitle, firstUser, size } = await readSource(path, id, true);
        const project = projectId ? localProject(agent, 'native', JSON.stringify([profile, projectId]), null, data.cwd ? basename(data.cwd) || projectId : projectId) :
          data.cwd ? localProject(agent, 'cwd', JSON.stringify([profile, data.cwd]), data.cwd) : localProject(agent, 'fallback', profile, null, 'Evener');
        sessions.push({ agentId: agent, sourcePath: path, sessionId: id, sourceProfile: profile, workspacePath: data.cwd, project,
          projectSource: project.projectSource, title: data.title ?? firstTitle ?? id, createdAt: data.created, updatedAt: data.updated,
          sizeBytes: size, bodyAvailable: firstUser || size > catalogLimit, archived: false, parentSessionId: data.parent, relation: data.relation });
      } catch { warning = 'Some Evener session files could not be inspected safely.'; }
    } catch { warning = 'Some Evener session directories could not be inspected safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const row of (await this.discoverLocal(roots)).sessions) {
      const p = row.project!, prior = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.path ?? '', displayName: p.displayName,
        sourceRoot: row.sourceProfile!, sourceRoots: roots, existsOnDisk: !!p.path && (prior?.existsOnDisk ?? await isDirectory(p.path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, row.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(row => row.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef): Promise<CanonicalSession> {
    const { sourcePath: path, sessionId: id } = ref;
    if (ref.agentId !== agent || !isAbsolute(path) || normalize(path) !== path || !safeId(id) || basename(path) !== id + suffix ||
        ref.sourceProfile !== undefined && ref.sourceProfile !== layout(path).profile) fail('invalid', 'Invalid Evener session reference');
    try {
      const { data, state, sourceHash, projected } = await readSource(path, id, false);
      if (ref.workspacePath !== undefined && ref.workspacePath !== data.cwd) fail('conflict', 'Evener working directory changed; preview again');
      if (!projected?.turns.length) fail('missing', 'No readable user turns in the Evener session');
      const { turns, compactions, activeContext, thinking, omitted, lastTime } = projected;
      const warnings = [note];
      if (state.torn) warnings.push('An uncommitted Evener transcript tail was ignored.');
      if (data.relation === 'fork') warnings.push('Observed fork history is retained; inherited entries were not removed using an unverified fork position.');
      return { sourceAgent: agent, sourceSessionId: id, sourcePath: path, sourceHash, originalCwd: data.cwd,
        title: data.title ?? deriveTitle(turns, id), createdAt: data.created, updatedAt: Math.max(lastTime, data.updated),
        turns, compactions, activeContext, changedFiles: [...new Set(turns.flatMap(t => t.steps.flatMap(s =>
          s.toolCalls.flatMap(c => extractChangedFiles(c.name, c.argumentsJson)))))],
        droppedThinkingCount: thinking, droppedSystemInjections: omitted, warnings, parentSessionId: data.parent, relation: data.relation };
    } catch (error) {
      if (error instanceof ImporterError) throw error;
      fail('invalid', 'Evener transcript could not be read safely');
    }
  }
}
