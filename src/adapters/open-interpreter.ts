import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { cleanTitleText, computeFileHash, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { discoverPythonInterpreter, isPythonInterpreterHistory, pythonInterpreterPaths, pythonInterpreterRoot,
  readPythonInterpreter } from './open-interpreter-legacy.ts';
import { portableText } from './portable-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { isDirectory, readHeadLines, resolveExistingRoots, walkFiles } from './utils.ts';

const agent = 'open-interpreter';
const note = 'Open Interpreter local history. Only the observed archive is portable; native model state is not restored.';
const uuidPattern = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const rollout = new RegExp(`^rollout-\\d{4}-\\d\\d-\\d\\dT\\d\\d-\\d\\d-\\d\\d-(${uuidPattern})(?:_${uuidPattern})?\\.jsonl(?:\\.zst)?$`, 'i');
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && !v.includes('\0');
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const idValue = (v: unknown) => typeof v === 'string' && uuid.test(v) ? v : undefined;
const titleOf = (v: unknown) => typeof v === 'string' ? truncateTitle(cleanTitleText(v)) : '';
const stamp = (s: Awaited<ReturnType<typeof revision>>) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const revision = (path: string) => lstat(path, { bigint: true });
const storeDirs = ['sessions', 'archived_sessions'];

const isInterpreterRollout = (path: string) => rollout.test(basename(path));
export const isInterpreterSource = (path: string) => isInterpreterRollout(path) || isPythonInterpreterHistory(path);

function location(path: string) {
  for (let dir = dirname(path); dirname(dir) !== dir; dir = dirname(dir)) {
    if (storeDirs.includes(basename(dir))) return { profile: dirname(dir), archived: basename(dir) === 'archived_sessions', native: true };
  }
  return { profile: dirname(path), archived: false, native: false };
}

async function rootsOf(paths: readonly string[]) {
  const roots = new Set<string>();
  for (const path of await resolveExistingRoots(paths, true)) {
    if (isInterpreterSource(path)) { roots.add(path); continue; }
    if (!await isDirectory(path)) continue;
    const children = await resolveExistingRoots(storeDirs.map(name => join(path, name)));
    for (const child of children.length ? children : [path]) roots.add(child);
  }
  return [...roots];
}

function metadata(row: unknown, id: string) {
  if (!object(row) || row.type !== 'session_meta' || !object(row.payload)) return;
  const p = row.payload;
  if (p.id !== id || p.history_mode !== undefined && !['legacy', 'paginated'].includes(p.history_mode)) return;
  const spawn = p.source?.subagent?.thread_spawn;
  const parent = idValue(p.parent_thread_id) ?? idValue(spawn?.parent_thread_id);
  const fork = idValue(p.forked_from_id);
  const roots = Array.isArray(p.runtime_workspace_roots)
    ? [...new Set<string>(p.runtime_workspace_roots.filter((value: unknown) => text(value) && isAbsolute(value)))].sort()
    : [];
  return {
    cwd: text(p.cwd) && isAbsolute(p.cwd) ? p.cwd : undefined, roots, created: p.timestamp ?? row.timestamp,
    title: titleOf(p.thread_name ?? p.title), mode: p.history_mode === 'paginated' ? 'paginated' : 'legacy', inherited: !!p.history_base,
    cutoff: Number.isSafeInteger(p.subagent_history_start_ordinal) && p.subagent_history_start_ordinal >= 0
      ? p.subagent_history_start_ordinal as number : undefined,
    parentSessionId: parent ?? fork, rootSessionId: idValue(p.session_id),
    relation: parent ? 'subagent' as const : fork ? 'fork' as const : undefined,
    agentLabel: [p.agent_nickname, spawn?.agent_nickname, p.agent_role, spawn?.agent_role].find(text),
  };
}

async function threadNames(profile: string, wanted: ReadonlySet<string>) {
  const titles = new Map<string, string>();
  const path = join(profile, 'session_index.jsonl');
  const before = await revision(path).catch(error => {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!before?.isFile() || before.size > 32n * 1024n * 1024n) return titles;
  for await (const row of rolloutJsonRows(path, createHash('sha256'), { malformedLines: 0 }, 'Open Interpreter index', true)) {
    if (typeof row.id === 'string' && wanted.has(row.id) && typeof row.thread_name === 'string') titles.set(row.id, titleOf(row.thread_name));
  }
  if (stamp(await revision(path)) !== stamp(before)) fail('conflict', 'Open Interpreter title index changed; preview again');
  return titles;
}

async function databaseNames(profile: string, wanted: ReadonlySet<string>) {
  const titles = new Map<string, { path: string; name: string; title: string }>();
  const path = join(profile, 'state_5.sqlite');
  const before = await revision(path).catch(error => {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!before?.isFile()) return titles;
  const db = openReadOnly(path);
  try {
    const schema = columns(db, 'threads');
    if (!['id', 'rollout_path', 'title'].every(column => schema.has(column))) return titles;
    const query = db.prepare(`SELECT rollout_path,
      CASE WHEN length(CAST(title AS BLOB)) <= 65536 THEN title END AS title,
      ${schema.has('name') ? 'CASE WHEN length(CAST(name AS BLOB)) <= 65536 THEN name END' : 'NULL'} AS name
      FROM threads WHERE id=? LIMIT 2`);
    for (const id of wanted) {
      const rows = query.all(id);
      if (rows.length === 1 && typeof rows[0]?.rollout_path === 'string') {
        titles.set(id, { path: rows[0].rollout_path, name: titleOf(rows[0].name), title: titleOf(rows[0].title) });
      }
    }
  } finally { db.close(); }
  return titles;
}

async function titleLookup(profile: string, wanted: ReadonlySet<string>) {
  const [db, index] = await Promise.all([databaseNames(profile, wanted), threadNames(profile, wanted)]);
  return (id: string, path: string, mode: ParsedMeta['mode']) => {
    const saved = db.get(id);
    // Do not apply the active revision's DB title to an unrelated copy.
    const match = saved && saved.path.replace(/\.zst$/, '') === path.replace(/\.zst$/, '');
    return (match ? mode === 'paginated' ? saved.name : saved.title : '') || index.get(id) || '';
  };
}

function itemOf(row: RecordData) {
  return row.type === 'response_item' && object(row.payload)
    ? (object(row.payload.item) ? row.payload.item : row.payload) : undefined;
}

function message(item: RecordData | undefined) {
  if (item?.type !== 'message' || !['user', 'assistant'].includes(item.role)) return '';
  const kinds: unknown = item.internal_chat_message_metadata_passthrough?.content_item_kinds;
  if (item.role === 'user' && Array.isArray(kinds) && kinds.length && !kinds.some(k => typeof k === 'string' && k.startsWith('user.'))) return '';
  return portableText(item.content);
}

type ParsedMeta = NonNullable<ReturnType<typeof metadata>>;
function projectOf(meta: ParsedMeta, profile: string) {
  if (meta.roots.length > 1) return { ...localProject(agent, 'native', JSON.stringify(meta.roots), null,
    meta.roots.map(path => basename(path) || path).join(' + ')), roots: meta.roots };
  const root = meta.roots[0];
  return root ? localProject(agent, 'native', root, root) : meta.cwd ? localProject(agent, 'cwd', meta.cwd, meta.cwd) :
    localProject(agent, 'fallback', profile, null, basename(profile));
}

export class OpenInterpreterAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'Open Interpreter';
  readonly vendor = 'Open Interpreter';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const home = process.env.INTERPRETER_HOME || join(homedir(), '.openinterpreter');
    const roots = await rootsOf([...storeDirs.map(dir => join(home, dir)), pythonInterpreterRoot(),
      process.env.OPEN_INTERPRETER_SESSIONS_DIR ?? '', ...overrides]);
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const paths = new Set<string>(), python = new Set<string>();
    let warning: string | undefined;
    for (const root of await rootsOf(roots)) try {
      for (const path of await pythonInterpreterPaths(root)) python.add(path);
      if (isInterpreterRollout(root)) paths.add(root);
      else if (!isPythonInterpreterHistory(root) && basename(root) !== 'conversations') {
        for (const path of await walkFiles(root, name => isInterpreterRollout(name), 5)) paths.add(path);
      }
    } catch { warning = 'An Open Interpreter source directory could not be inspected safely.'; }
    const sessions: DiscoveredSession[] = [], profiles = new Map<string, Set<string>>();
    const groups = new Map<string, DiscoveredSession[]>();
    const modes = new Map<string, ParsedMeta['mode']>();
    for (const path of python) try { sessions.push(await discoverPythonInterpreter(path)); }
    catch { warning = 'An Open Interpreter Python history could not be inspected safely.'; }
    for (const path of paths) try {
      const id = rollout.exec(basename(path))![1]!, info = await lstat(path), place = location(path);
      if (!info.isFile() || await realpath(path) !== path) continue;
      const head = (await readHeadLines(path)).flatMap(line => {
        try { const row: unknown = JSON.parse(line); return object(row) ? [row] : []; } catch { return []; }
      });
      const meta = metadata(head[0], id);
      if (!meta) continue;
      modes.set(path, meta.mode);
      const first = head.find(row => {
        const item = itemOf(row);
        return (meta.cutoff === undefined || Number.isSafeInteger(row.ordinal) && row.ordinal >= meta.cutoff) &&
          (item?.role === 'user' && message(item).trim() || row.type === 'event_msg' &&
            row.payload?.type === 'user_message' && portableText(row.payload.message).trim());
      });
      const prompt = first && (itemOf(first) ? message(itemOf(first)) : first.payload.message);
      const project = projectOf(meta, place.profile);
      const entry: DiscoveredSession = { agentId: agent, sessionId: id, sourcePath: path, sourceProfile: place.profile,
        workspacePath: meta.cwd, project, projectSource: project.projectSource, archived: place.archived,
        title: meta.title || titleCandidateFromUserText(prompt) || id,
        createdAt: normalizeTimestamp(meta.created, Math.round(info.birthtimeMs)), updatedAt: Math.round(info.mtimeMs),
        sizeBytes: info.size, bodyAvailable: !!prompt || head.length === 40 || info.size > 128 * 1024 || path.endsWith('.zst'),
        parentSessionId: meta.parentSessionId, rootSessionId: meta.rootSessionId, relation: meta.relation, agentLabel: meta.agentLabel };
      const key = JSON.stringify([place.profile, id]), duplicates = groups.get(key) ?? [];
      duplicates.push(entry); groups.set(key, duplicates);
      if (place.native) {
        const ids = profiles.get(place.profile) ?? new Set<string>();
        ids.add(id); profiles.set(place.profile, ids);
      }
    } catch { warning = 'An Open Interpreter rollout could not be inspected safely.'; }
    const names = new Map<string, Awaited<ReturnType<typeof titleLookup>>>();
    for (const [profile, ids] of profiles) try { names.set(profile, await titleLookup(profile, ids)); }
    catch { warning = 'An Open Interpreter title index could not be read safely.'; }
    for (const entries of groups.values()) {
      const seen = new Set<string>();
      entries.sort((a,b) => Number(a.archived) - Number(b.archived) || a.sourcePath.localeCompare(b.sourcePath));
      for (const entry of entries) {
        if (entries.length > 1) {
          const hash = await computeFileHash(entry.sourcePath).catch(() => undefined);
          if (hash && seen.has(hash)) continue;
          if (hash) seen.add(hash);
        }
        sessions.push({ ...entry, title: names.get(entry.sourceProfile!)?.(entry.sessionId, entry.sourcePath, modes.get(entry.sourcePath)!) || entry.title });
      }
    }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const entry of (await this.discoverLocal(roots)).sessions) {
      const p = entry.project!, prior = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.path ?? '', displayName: p.displayName, sourceRoot: entry.sourceProfile!,
        sourceRoots: roots, existsOnDisk: !!p.path && (prior?.existsOnDisk ?? await isDirectory(p.path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, entry.updatedAt) });
    }
    return [...groups.values()].sort((a,b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(row => row.project?.id === workspace.id).sort((a,b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath, place = location(path);
    if (isPythonInterpreterHistory(path)) return readPythonInterpreter(ref);
    if (ref.agentId !== agent || !isAbsolute(path) || rollout.exec(basename(path))?.[1] !== ref.sessionId ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== place.profile) fail('invalid', 'Invalid Open Interpreter session reference');
    const before = await revision(path);
    if (!before.isFile() || await realpath(path) !== path) fail('invalid', 'Open Interpreter requires a regular rollout file');
    const hash = createHash('sha256'), counts = { malformedLines: 0 }, rows: RecordData[] = [];
    const lookup = () => titleLookup(place.profile, new Set([ref.sessionId]));
    const savedTitles = place.native ? await lookup() : undefined;
    let meta: ParsedMeta | undefined, ordinal: number | undefined, usedOrdinal: boolean | undefined, updated = 0, users = 0;
    const pending = new Map<string, string>(), seen = new Set<string>();
    const countsByMessage = new Map<string, number>(), scope: { row: RecordData; legacyKey?: string }[] = [];
    const append = (row: RecordData, legacy = false) => {
      const key = row.content && ['user', 'assistant'].includes(row.role) ?
        `${row.role}:${createHash('sha256').update(row.content.trim()).digest('hex')}` : undefined;
      if (!legacy && key) countsByMessage.set(key, 1 + (countsByMessage.get(key) ?? 0));
      scope.push({ row, legacyKey: legacy ? key : undefined });
    };
    const flush = () => {
      for (const { row, legacyKey } of scope) {
        const duplicate = legacyKey ? countsByMessage.get(legacyKey) ?? 0 : 0;
        if (duplicate && legacyKey) { countsByMessage.set(legacyKey, duplicate - 1); continue; }
        if (row.role === 'user') users++;
        if (users) rows.push(row);
      }
      scope.length = 0; countsByMessage.clear();
    };
    for await (const row of rolloutJsonRows(path, hash, counts, 'Open Interpreter', true)) {
      const p = row.payload;
      if (row.ordinal !== undefined) {
        if (usedOrdinal === false || typeof row.ordinal !== 'number' || !Number.isSafeInteger(row.ordinal) || row.ordinal < 0 ||
            ordinal !== undefined && row.ordinal <= ordinal) fail('invalid', 'Invalid Open Interpreter rollout ordinals');
        ordinal = row.ordinal; usedOrdinal = true;
      } else {
        if (usedOrdinal) fail('invalid', 'Missing Open Interpreter rollout ordinal');
        usedOrdinal = false;
      }
      updated = Math.max(updated, normalizeTimestamp(row.timestamp, 0));
      if (!meta) {
        meta = metadata(row, ref.sessionId);
        if (!meta) fail('invalid', 'Open Interpreter rollout header or history mode is not supported');
        if (meta.cutoff !== undefined && !usedOrdinal) fail('invalid', 'Open Interpreter subagent boundary has no ordinals');
        continue;
      }
      if (!object(p)) fail('invalid', 'Invalid Open Interpreter rollout record');
      if (meta.cutoff !== undefined && ordinal! < meta.cutoff) continue;
      if (row.type === 'session_meta') {
        if (!meta.parentSessionId && p.id !== ref.sessionId) fail('conflict', 'Conflicting Open Interpreter rollout identity');
        continue;
      }
      if (row.type === 'turn_context' || row.type === 'event_msg' &&
          ['task_started', 'task_complete', 'turn_started', 'turn_complete', 'turn_aborted'].includes(p.type)) flush();
      if (row.type === 'event_msg' && ['task_started', 'turn_started'].includes(p.type)) pending.clear();
      if (row.type === 'history_mutation' || row.type === 'event_msg' && p.type === 'thread_rolled_back') {
        fail('invalid', 'Open Interpreter history rewrite is not supported');
      }
      if (row.type === 'compacted') {
        flush();
        const summary = portableText(p.message);
        if (summary.trim()) rows.push({ type: 'compaction', summary, timestamp: row.timestamp, sourceBoundary: true });
        continue;
      }
      if (row.type === 'event_msg' && ['user_message', 'agent_message'].includes(p.type)) {
        const content = portableText(p.message);
        if (content.trim()) append({ role: p.type === 'user_message' ? 'user' : 'assistant', content, timestamp: row.timestamp }, true);
        continue;
      }
      const item = itemOf(row);
      if (!item) continue;
      const content = message(item);
      if (content.trim()) {
        if (item.role === 'user') pending.clear();
        append({ role: item.role, content, timestamp: row.timestamp });
      } else if (['function_call', 'custom_tool_call'].includes(item.type) && text(item.call_id) && text(item.name)) {
        const raw = item.type === 'function_call' ? item.arguments : undefined;
        let args: unknown = item.type === 'custom_tool_call' && typeof item.input === 'string' ? { input: item.input } : undefined;
        if (typeof raw === 'string') try { args = JSON.parse(raw); } catch { /* malformed tool arguments are not portable */ }
        if (!object(args)) continue;
        if (seen.has(item.call_id)) fail('invalid', 'Duplicate Open Interpreter tool call ID');
        seen.add(item.call_id); pending.set(item.call_id, `${item.type}_output`);
        append({ role: 'assistant', tool_calls: [{ type: 'function', id: item.call_id, function: { name: item.name, arguments: args } }], timestamp: row.timestamp });
      } else if (text(item.call_id) && pending.get(item.call_id) === item.type) {
        pending.delete(item.call_id);
        const output = object(item.output) ? item.output.content : item.output;
        if (typeof output === 'string' || Array.isArray(output)) append({ role: 'tool', toolCallId: item.call_id,
          content: portableText(output), isError: item.is_error === true || item.output?.success === false, timestamp: row.timestamp });
      }
    }
    flush();
    if (stamp(await revision(path)) !== stamp(before)) fail('conflict', 'Open Interpreter rollout changed; preview again');
    if (!meta || counts.malformedLines) fail('invalid', 'Incomplete or malformed Open Interpreter rollout');
    if (!users) fail('missing', 'No readable user turns in the Open Interpreter rollout');
    if (ref.workspacePath !== undefined && ref.workspacePath !== meta.cwd) fail('conflict', 'Open Interpreter workspace changed');
    const title = savedTitles?.(ref.sessionId, path, meta.mode);
    if (place.native && title !== (await lookup())(ref.sessionId, path, meta.mode)) fail('conflict', 'Open Interpreter title changed; preview again');
    const warnings = [note];
    if (meta.inherited) warnings.push('This rollout references an inherited prefix; only locally observed turns are imported.');
    const sourceHash = createHash('sha256').update(JSON.stringify([hash.digest('hex'), title ?? ''])).digest('hex');
    const session = await sessionFromRecords({ agent, id: ref.sessionId, path, title: title || meta.title, cwd: meta.cwd, rows,
      created: normalizeTimestamp(meta.created, Number(before.birthtimeMs)), updated: updated || Number(before.mtimeMs), sourceHash, warnings });
    return { ...session, parentSessionId: meta.parentSessionId, rootSessionId: meta.rootSessionId, relation: meta.relation, agentLabel: meta.agentLabel };
  }
}
