import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { cleanTitleText, computeContentHash, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, ImporterError, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { home } from './file-adapter.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const isObject = (value: unknown): value is RecordData => !!value && typeof value === 'object' && !Array.isArray(value);
const nameOf = (value: unknown) => typeof value === 'string' && /^[a-z0-9_-][a-z0-9._-]{0,199}$/i.test(value) ? value : undefined;
const titleOf = (value: unknown) => typeof value === 'string' ? truncateTitle(cleanTitleText(value)) : '';
const cwdOf = (value: unknown) => typeof value === 'string' && !value.includes('\0') && isAbsolute(value) ? value : undefined;
const stringOf = (value: unknown) => typeof value === 'string' && !!value.trim() ? value : undefined;
const regular = (path: string) => lstat(path, { bigint: true }).catch(error => {
  if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return;
  throw error;
});
const stamp = (s: Awaited<ReturnType<typeof regular>>) => s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const directories = (path: string) => readdir(path, { withFileTypes: true }).catch(() => []);
const belongs = (root: string, path: string) => {
  const rel = relative(root, path);
  return !!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
};

function appData() {
  return process.platform === 'win32' ? process.env.APPDATA || home('AppData/Roaming') :
    process.platform === 'darwin' ? home('Library/Application Support') : process.env.XDG_CONFIG_HOME || home('.config');
}

function defaults(base = appData()) {
  return [home('.qoder/projects'), home('.qoder-cn/projects'), home('.qoderwork/projects'),
    join(base, 'Qoder', 'SharedClientCache', 'cli', 'projects')];
}

async function rootsOf(roots: readonly string[]) {
  const found = new Set<string>();
  for (const path of await resolveExistingRoots(roots, true)) {
    if ((await regular(path))?.isFile()) {
      if (isQoderTranscript(path)) found.add(path);
      continue;
    }
    const nested = join(path, 'projects');
    found.add((await regular(nested))?.isDirectory() ? nested : path);
  }
  return [...found];
}

type Source = { id: string; stem: string; project: string; parent?: string; ide?: boolean };
function identify(path: string): Source | undefined {
  const filename = basename(path);
  if (!filename.endsWith('.jsonl')) return;
  const stem = nameOf(filename.slice(0, -6)), dir = dirname(path);
  if (!stem) return;
  if (basename(dir) === 'subagents') {
    const parent = nameOf(basename(dirname(dir)));
    if (parent && stem.startsWith('agent-') && stem.length > 6) {
      const container = dirname(dirname(dir));
      const project = basename(container) === 'transcript' ? dirname(container) : container;
      return { id: `${parent}:subagent:${stem}`, stem, parent, project, ide: basename(container) === 'transcript' };
    }
  } else if (!stem.startsWith('agent-')) {
    const ide = basename(dir) === 'transcript';
    return { id: stem, stem, project: ide ? dirname(dir) : dir, ide };
  }
}

export const isQoderTranscript = (path: string) => !!identify(path);

async function preferredPath(path: string, source: Source) {
  if (source.ide) return path;
  const relativeMember = relative(source.project, path), ide = join(source.project, 'transcript', relativeMember);
  // A damaged current transcript must not silently resurrect a stale SDK copy.
  return await regular(ide) ? ide : path;
}

async function sources(roots: readonly string[]) {
  const paths = new Map<string, Source>();
  const add = (path: string) => {
    const info = identify(path);
    if (info) paths.set(path, info);
  };
  for (const root of await rootsOf(roots)) {
    if ((await regular(root))?.isFile()) {
      add(root);
      continue;
    }
    const project = async (dir: string, scanChildren: boolean) => {
      for (const entry of await directories(dir)) {
        if (entry.isFile()) add(join(dir, entry.name));
        else if (scanChildren && entry.isDirectory() && nameOf(entry.name)) {
          const child = join(dir, entry.name, 'subagents');
          if (!(await regular(child))?.isDirectory()) continue;
          for (const file of await directories(child)) if (file.isFile()) add(join(child, file.name));
        }
      }
    };
    await project(root, true);
    if (basename(root) === 'transcript') continue;
    for (const entry of await directories(root)) {
      if (!entry.isDirectory()) continue;
      const dir = join(root, entry.name);
      // A flat session's artifact directory is not itself a project.
      if ((await regular(join(root, `${entry.name}.jsonl`)))?.isFile()) continue;
      await project(dir, true);
      const ide = join(dir, 'transcript');
      if ((await regular(ide))?.isDirectory()) await project(ide, true);
    }
  }
  const preferred = new Map<string, Source>();
  for (const [path, source] of paths) {
    const current = await preferredPath(path, source);
    preferred.set(current, identify(current)!);
  }
  return preferred;
}

async function titleStores(base: string) {
  const roots = defaults(base);
  const owners = new Map<string, Set<string>>();
  for (const [i, app] of ['com.qoder.app.stable', 'com.qodercn.app.stable'].entries()) {
    for (const root of await resolveExistingRoots([roots[i]!])) {
      const matches = owners.get(root) ?? new Set<string>();
      matches.add(join(base, app, 'main.sqlite'));
      owners.set(root, matches);
    }
  }
  return owners;
}

async function editorTitleStore() {
  const projects = await resolveExistingRoots([home('.qoder/projects')]);
  const ui = await resolveExistingRoots([process.env.QODER_USER_DATA_HOME || join(appData(), 'Qoder', 'User')]);
  const path = ui[0] && join(ui[0], 'globalStorage', 'state.vscdb');
  if (projects[0] && path && (await regular(dirname(path)))?.isDirectory() && (await regular(path))?.isFile()) {
    return { projects: projects[0], path };
  }
}

const historyPrefix = 'lingma.chat.localHistory.';
const questSnapshotKey = 'aicoding.questTaskListSnapshot';
const questArchivedKey = 'aicoding.questArchivedTaskList';

function readEditorIndex(path: string) {
  const db = openReadOnly(path);
  const history = new Map<string, { title: string; timestamp: number }>();
  const tasks = new Map<string, { id: string; title: string } | null>();
  const archived = new Set<string>();
  try {
    const fields = columns(db, 'ItemTable');
    if (!fields.has('key') || !fields.has('value')) fail('invalid', 'Unsupported Qoder IDE history index');
    const rows = db.prepare(`SELECT key, CASE WHEN length(CAST(value AS BLOB))<=4194304 THEN CAST(value AS TEXT) END AS body
      FROM ItemTable WHERE substr(key,1,?)=? OR key IN (?,?)`);
    let bytes = 0;
    for (const row of rows.iterate(historyPrefix.length, historyPrefix, questSnapshotKey, questArchivedKey)) {
      if (typeof row.body !== 'string' || (bytes += Buffer.byteLength(row.body)) > 16 * 1024 * 1024) {
        fail('too-large', 'Qoder IDE history index exceeds its read limit');
      }
      let decoded: unknown;
      try { decoded = JSON.parse(row.body); } catch { continue; }
      if (row.key === questArchivedKey) {
        if (Array.isArray(decoded)) for (const value of decoded) {
          const id = nameOf(value);
          if (id) archived.add(id);
        }
        continue;
      }
      if (row.key === questSnapshotKey) {
        const pending = [decoded];
        while (pending.length) {
          const item = pending.pop();
          if (Array.isArray(item)) { for (const value of item) pending.push(value); continue; }
          if (!isObject(item)) continue;
          for (const value of Object.values(item)) if (value && typeof value === 'object') pending.push(value);
          const execution = nameOf(item.executionSessionId), id = nameOf(item.id ?? item.taskId);
          if (!execution || !id) continue;
          const title = titleOf(item.name ?? item.title);
          const previous = tasks.get(execution);
          if (previous === undefined) tasks.set(execution, { id, title });
          else if (previous && (previous.id !== id || previous.title !== title)) tasks.set(execution, null);
        }
        continue;
      }
      if (!Array.isArray(decoded)) continue;
      for (const item of decoded) {
        if (!isObject(item)) continue;
        const id = nameOf(item.sessionId ?? item.id), title = titleOf(item.title);
        if (!id || !title) continue;
        const timestamp = normalizeTimestamp(item.timestamp, 0);
        const known = history.get(id);
        if (!known || timestamp > known.timestamp) history.set(id, { title, timestamp });
        else if (timestamp === known.timestamp && title !== known.title) history.set(id, { title: '', timestamp });
      }
    }
  } finally { db.close(); }
  return (id: string) => {
    const task = tasks.get(id);
    return { title: task?.title || history.get(id)?.title, archived: !!task && archived.has(task.id) };
  };
}

function titleStore(path: string, owners: Awaited<ReturnType<typeof titleStores>>) {
  const match = [...owners].filter(([root]) => belongs(root, path)).sort(([a], [b]) => b.length - a.length)[0];
  return match?.[1].size === 1 ? [...match[1]][0] : undefined;
}

function readTitles(path: string, selectedId?: string) {
  const titles = new Map<string, string>(), ambiguous = new Set<string>();
  const db = openReadOnly(path);
  try {
    const fields = columns(db, 'chat_sessions');
    if (!fields.has('session_id') || !fields.has('title')) fail('invalid', 'Unsupported Qoder title store');
    const query = `SELECT session_id, CASE WHEN length(CAST(title AS BLOB))<=8192 THEN title END AS title
      FROM chat_sessions${selectedId === undefined ? '' : ' WHERE session_id=?'}`;
    for (const row of db.prepare(query).iterate(...(selectedId === undefined ? [] : [selectedId]))) {
      const id = nameOf(row.session_id);
      if (!id || ambiguous.has(id)) continue;
      if (titles.has(id)) { ambiguous.add(id); titles.delete(id); }
      else titles.set(id, titleOf(row.title));
    }
    return titles;
  } finally { db.close(); }
}

async function sidecar(path: string, source: Source) {
  if (source.parent) return;
  const filename = join(dirname(path), `${source.stem}-session.json`);
  const before = await regular(filename);
  if (!before) return;
  if (!before.isFile() || before.size > 1024n * 1024n) fail('invalid', 'Invalid Qoder session metadata');
  const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (stamp(await handle.stat({ bigint: true })) !== stamp(before)) fail('conflict', 'Qoder metadata changed while reading');
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) fail('conflict', 'Qoder metadata changed while reading');
      offset += bytesRead;
    }
    if (stamp(await handle.stat({ bigint: true })) !== stamp(before) || stamp(await regular(filename)) !== stamp(before)) {
      fail('conflict', 'Qoder metadata changed while reading');
    }
    let data: unknown;
    try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { fail('invalid', 'Invalid Qoder session metadata'); }
    if (!isObject(data)) fail('invalid', 'Invalid Qoder session metadata');
    for (const key of ['session_id', 'sessionId']) if (data[key] !== undefined && data[key] !== source.stem) {
      fail('conflict', 'Qoder metadata belongs to a different session');
    }
    const parent = nameOf(data.parent_session_id), fork = nameOf(data.fork_from);
    if ((fork ?? parent) === source.id) fail('invalid', 'Qoder session cannot be its own parent');
    return { filename, stamp: stamp(before), title: titleOf(data.title), cwd: cwdOf(data.working_dir),
      parent: fork ?? parent, relation: fork ? 'fork' as const : parent ? 'child' as const : undefined };
  } finally { await handle.close(); }
}

const visibleText = (v: unknown) => typeof v === 'string' ? portableText(
  v.replace(/<system-reminder\b[^>]*>[\s\S]*?(?:<\/system-reminder\s*>|$)/gi, '')) : '';
const visibleBlock = (part: unknown): part is RecordData => isObject(part) && part.thought !== true &&
  !Object.hasOwn(part, 'thoughtSignature') && !Object.hasOwn(part, 'signature') &&
  !part.partMetadata?.['qwen-code:memory-catalog-snapshot'] && part.hidden !== true && part.visible !== false;
const partsOf = (message: RecordData): unknown[] => Array.isArray(message.content) ? message.content :
  Array.isArray(message.parts) ? message.parts : [{ text: message.content }];
const textOf = (parts: unknown[]) => parts.flatMap(part => visibleBlock(part) &&
  (part.type === undefined || part.type === 'text') ? [visibleText(part.text)] : []).filter(value => value.trim()).join('\n');

function toolOutput(value: unknown, structured: boolean) {
  if (typeof value === 'string') return visibleText(value);
  if (Array.isArray(value)) return textOf(value) || undefined;
  // Gemini functionResponse.response is a typed, public tool payload, not
  // the model/router state saved next to it.
  if (structured && isObject(value)) return JSON.stringify(value);
}

function publicRows(row: RecordData, content: unknown[]) {
  const rows: RecordData[] = [], timestamp = row.timestamp;
  const assistant = ['assistant', 'model', 'gemini'].includes(row.type);
  if (assistant) {
    const calls = content.flatMap(part => {
      if (!visibleBlock(part)) return [];
      const call = part.type === 'tool_use' ? part : part.functionCall;
      const id = isObject(call) && stringOf(call.id), name = isObject(call) && stringOf(call.name);
      const args: unknown = call?.input ?? call?.args;
      return id && name && isObject(args) ? [{ type: 'function', id, function: { name, arguments: args } }] : [];
    });
    const text = textOf(content);
    if (text || calls.length) rows.push({ role: 'assistant', content: text, timestamp, toolCalls: calls });
    return rows;
  }
  let toolRecord = row.type !== 'user';
  for (const part of content) {
    if (!isObject(part) || (part.type !== 'tool_result' && !part.functionResponse)) continue;
    toolRecord = true;
    if (!visibleBlock(part)) continue;
    const result = part.functionResponse, id = stringOf(part.tool_use_id ?? result?.id);
    const text = toolOutput(part.content ?? result?.parts ?? result?.response, !!result);
    if (id && text !== undefined) rows.push({ role: 'tool', toolCallId: id, content: text, timestamp,
      isError: part.is_error === true || isObject(result?.response) && Object.hasOwn(result.response, 'error') });
  }
  if (row.type === 'tool_result' && !rows.length && isObject(row.toolCallResult)) {
    const result = row.toolCallResult, id = stringOf(result.callId), text = toolOutput(result.result, true);
    if (id && text !== undefined) rows.push({ role: 'tool', toolCallId: id, content: text, timestamp, isError: result.status === 'error' });
  }
  const text = toolRecord ? '' : textOf(content);
  if (text) rows.push({ role: 'user', content: text, timestamp });
  return rows;
}

type Entry = { parent?: string; cwd?: string; time: number; title?: string; prompt: boolean; rows?: RecordData[] };
async function transcript(path: string, source: Source, body: boolean) {
  const before = await regular(path);
  if (!before?.isFile() || await realpath(path) !== path) fail('invalid', 'Qoder requires a regular, non-linked transcript file');
  if (before.size > 1024n * 1024n * 1024n) fail('too-large', 'Qoder transcript exceeds its scan limit');
  const meta = await sidecar(path, source);
  const hash = createHash('sha256'), counts = { malformedLines: 0 }, entries: Entry[] = [], ids = new Map<string, Entry>();
  let childIdentity: string | undefined, recognized = false, unsupported = false, hasTitle = false;
  let seenRecords = 0, projectedBytes = 0, overProjectionLimit = false;
  for await (const row of rolloutJsonRows(path, hash, counts, 'Qoder', true)) {
    if (++seenRecords > 250_000) fail('too-large', 'Qoder transcript exceeds its record limit');
    if (row.isSidechain === true && !source.parent) continue;
    if (source.parent && row.agentId !== undefined && row.agentId !== source.stem.slice(6) && row.agentId !== source.stem) {
      fail('conflict', 'Qoder subagent identity differs from its filename');
    }
    if (row.sessionId !== undefined || row.session_id !== undefined) {
      const id = nameOf(row.sessionId ?? row.session_id);
      if (row.sessionId !== undefined && row.session_id !== undefined && row.sessionId !== row.session_id) {
        fail('conflict', 'Qoder transcript contains conflicting session identities');
      }
      if (!id || (source.parent ? childIdentity && id !== childIdentity : id !== source.stem)) {
        fail('conflict', 'Qoder transcript contains a different session identity');
      }
      if (source.parent) childIdentity = id;
    }
    if (row.type === 'agent-setting') { recognized ||= row.sessionId !== undefined || row.session_id !== undefined; continue; }
    if (row.logicalParentUuid != null || row.type === 'system' && ['rewind', 'branch_checkpoint'].includes(String(row.subtype))) {
      unsupported = true;
    }
    const conversation = ['user', 'assistant', 'model', 'gemini', 'tool_result'].includes(String(row.type));
    const systemNode = row.type === 'system' && typeof row.uuid === 'string';
    if (!conversation && !systemNode) continue;
    const message = isObject(row.message) ? row.message : undefined;
    if (conversation && !message && !(row.type === 'tool_result' && isObject(row.toolCallResult))) {
      fail('invalid', 'Qoder conversation record has no supported message body');
    }
    if ((row.type === 'user' && message?.role !== undefined && message.role !== 'user') ||
      (['assistant', 'model', 'gemini'].includes(String(row.type)) && message?.role !== undefined &&
        !['assistant', 'model'].includes(message.role))) fail('invalid', 'Qoder message role does not match its record');
    const uuid = stringOf(row.uuid), parent = stringOf(row.parentUuid);
    if (!uuid || ids.has(uuid) || (row.parentUuid != null && !parent)) fail('invalid', 'Missing or duplicate Qoder message identity');
    if (parent && !ids.has(parent)) fail('invalid', 'Qoder history references a missing or forward parent');
    const rows = conversation && !row.isMeta && !row.isCompactSummary && row.hidden !== true && row.visible !== false
      ? publicRows(row, message ? partsOf(message) : []) : [];
    if (!overProjectionLimit && rows.length) {
      projectedBytes += Buffer.byteLength(JSON.stringify(rows));
      overProjectionLimit = projectedBytes > 64 * 1024 * 1024;
      if (body && overProjectionLimit) fail('too-large', 'Qoder public history exceeds its projection limit');
    }
    const prompt = rows.find(entry => entry.role === 'user');
    const title: string | undefined = hasTitle ? undefined : titleCandidateFromUserText(prompt?.content);
    hasTitle ||= !!title;
    const entry = { parent, cwd: cwdOf(row.cwd), time: normalizeTimestamp(row.timestamp, 0),
      title, prompt: !!prompt, rows: body ? rows : undefined };
    ids.set(uuid, entry);
    entries.push(entry);
    recognized ||= conversation;
  }
  const after = await regular(path);
  if (stamp(before) !== stamp(after) || await realpath(path).catch(() => undefined) !== path || !source.parent &&
    stamp(await regular(meta?.filename ?? join(dirname(path), `${source.stem}-session.json`))) !== meta?.stamp) {
    fail('conflict', 'Qoder transcript or metadata changed while reading; preview again');
  }
  if (counts.malformedLines) fail('invalid', 'Malformed Qoder transcript; no partial history was imported');
  const linked = entries.some(entry => entry.parent);
  if (linked) {
    const used = new Set(entries.flatMap(entry => entry.parent ? [entry.parent] : []));
    if (ids.size - used.size !== 1) unsupported = true;
  }
  if (body && unsupported) fail('invalid', 'Qoder transcript has an unverified branch or rewind');
  return { recognized, entries, meta, unsupported, overProjectionLimit, sourceHash: hash.digest('hex'),
    size: Number(before.size), created: Math.floor(Number(before.birthtimeMs)), updated: Math.floor(Number(before.mtimeMs)) };
}

type Transcript = Awaited<ReturnType<typeof transcript>>;
function describe(source: Source, saved: Transcript, nativeTitle?: string, archived = false) {
  const cwd = saved.entries.find(entry => entry.cwd)?.cwd ?? saved.meta?.cwd;
  const title = nativeTitle || saved.meta?.title || saved.entries.find(entry => entry.title)?.title || source.id;
  const createdAt = saved.entries.find(entry => entry.time)?.time ?? saved.created;
  const updatedAt = saved.entries.reduce((time, entry) => Math.max(time, entry.time), 0) || saved.updated;
  const parentSessionId = source.parent ?? saved.meta?.parent;
  return { cwd, title, createdAt, updatedAt, parentSessionId, archived,
    relation: source.parent ? 'subagent' as const : saved.meta?.relation };
}

export class QoderAdapter implements ProviderAdapter {
  readonly id = 'qoder';
  readonly displayName = 'Qoder';
  readonly vendor = 'Alibaba';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'Qoder transcript archive. No verified native model window or live execution state.';

  async detect(overrides: string[] = []) {
    const roots = await rootsOf([...overrides, process.env.QODER_PROJECTS_DIR ?? '', ...defaults()]);
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const owners = await titleStores(appData()), caches = new Map<string, Map<string, string>>();
    const editor = await editorTitleStore();
    let editorIndex: ReturnType<typeof readEditorIndex> | undefined;
    let editorChecked = false;
    const sessions = new Map<string, { row: DiscoveredSession; ide: boolean }>();
    let warning: string | undefined;
    for (const [path, source] of await sources(roots)) try {
      const saved = await transcript(path, source, false);
      if (!saved.recognized) continue;
      const dbPath = source.parent ? undefined : titleStore(path, owners);
      if (dbPath && !caches.has(dbPath)) {
        let nativeTitles = new Map<string, string>();
        try { if ((await regular(dbPath))?.isFile()) nativeTitles = readTitles(dbPath); }
        catch { warning ??= 'A Qoder title database could not be read.'; }
        caches.set(dbPath, nativeTitles);
      }
      const editorOwned = source.ide && editor && belongs(editor.projects, path);
      if (editorOwned && !editorChecked) {
        editorChecked = true;
        try { editorIndex = readEditorIndex(editor.path); }
        catch { warning ??= 'The Qoder IDE history index could not be read.'; }
      }
      const ui = editorOwned ? editorIndex?.(source.stem) : undefined;
      const meta = describe(source, saved, ui?.title || (dbPath ? caches.get(dbPath)?.get(source.stem) : undefined), ui?.archived);
      const project = localProject(this.id, 'native', source.project, null, basename(source.project));
      const estimatedTurns = saved.entries.filter(entry => entry.prompt).length;
      if (saved.unsupported) warning ??= 'A Qoder history has an unverified branch or rewind.';
      if (saved.overProjectionLimit) warning ??= 'A Qoder history exceeds its public projection limit.';
      const row = { agentId: this.id, sessionId: source.id, sourcePath: path, sourceProfile: source.project,
        workspacePath: meta.cwd, title: meta.title, createdAt: meta.createdAt, updatedAt: meta.updatedAt, sizeBytes: saved.size,
        estimatedTurns, bodyAvailable: estimatedTurns > 0 && !saved.unsupported && !saved.overProjectionLimit,
        archived: meta.archived, project,
        projectSource: project.projectSource, parentSessionId: meta.parentSessionId, relation: meta.relation };
      const key = JSON.stringify([source.project, source.id]);
      const previous = sessions.get(key);
      if (!previous || source.ide && !previous.ide) sessions.set(key, { row, ide: !!source.ide });
    } catch { warning ??= 'A Qoder transcript or its metadata could not be read safely.'; }
    const selected = [...sessions.values()].map(entry => entry.row);
    const locations = new Map<string, Set<string>>();
    for (const session of selected) {
      if (!session.project || !session.workspacePath) continue;
      const paths = locations.get(session.project.id) ?? new Set<string>();
      paths.add(session.workspacePath);
      locations.set(session.project.id, paths);
    }
    return { sessions: selected.map(session => {
      const project = session.project!, paths = locations.get(project.id);
      return { ...session, project: { ...project, path: paths?.size === 1 ? [...paths][0]! : null } };
    }), warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const item of (await this.discoverLocal(roots)).sessions) {
      const p = item.project!, prior = groups.get(p.id), path = p.path ?? '';
      groups.set(p.id, { agentId: this.id, id: p.id, path, displayName: p.displayName,
        sourceRoot: item.sourceProfile!, sourceRoots: roots, existsOnDisk: !!path && (prior?.existsOnDisk ?? await isDirectory(path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, item.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(item => item.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath, source = identify(path);
    if (ref.agentId !== this.id || !isAbsolute(path) || normalize(path) !== path || !source || source.id !== ref.sessionId ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== source.project) fail('invalid', 'Invalid Qoder session reference');
    if (await preferredPath(path, source) !== path) fail('conflict', 'Qoder has a current IDE transcript; refresh the local index');
    const saved = await transcript(path, source, true);
    const dbPath = source.parent ? undefined : titleStore(path, await titleStores(appData()));
    let nativeTitle: string | undefined;
    if (dbPath) try {
      if ((await regular(dbPath))?.isFile()) nativeTitle = readTitles(dbPath, source.stem).get(source.stem);
    } catch (error) {
      if (error instanceof ImporterError && error.code === 'conflict') throw error;
    }
    let archived = false;
    if (source.ide) try {
      const editor = await editorTitleStore();
      if (editor && belongs(editor.projects, path)) {
        const ui = readEditorIndex(editor.path)(source.stem);
        nativeTitle = ui.title || nativeTitle;
        archived = ui.archived;
      }
    } catch (error) {
      if (error instanceof ImporterError && error.code === 'conflict') throw error;
    }
    const meta = describe(source, saved, nativeTitle, archived);
    if (await preferredPath(path, source) !== path) fail('conflict', 'Qoder transcript layout changed; refresh the local index');
    if (ref.workspacePath !== undefined && ref.workspacePath !== meta.cwd) fail('conflict', 'Qoder workspace changed; preview again');
    if (!saved.entries.some(entry => entry.prompt)) fail('missing', 'Qoder has no readable public user messages');
    const rows: RecordData[] = [];
    const used = new Set<string>(), pending = new Set<string>();
    let started = false;
    for (const entry of saved.entries) for (const row of entry.rows ?? []) {
      if (row.role === 'user') { started = true; pending.clear(); }
      if (!started) continue;
      if (row.role === 'tool' && !pending.delete(row.toolCallId)) continue;
      if (row.role === 'assistant') {
        row.toolCalls = row.toolCalls.filter((call: { id: string }) => {
          if (used.has(call.id)) return false;
          used.add(call.id);
          pending.add(call.id);
          return true;
        });
        if (!row.content && !row.toolCalls.length) continue;
      }
      rows.push(row);
    }
    return { ...await sessionFromRecords({ agent: this.id, id: source.id, path, cwd: meta.cwd, title: meta.title, rows,
      created: meta.createdAt, updated: meta.updatedAt, sourceHash: computeContentHash(JSON.stringify([saved.sourceHash, meta])),
      warnings: [this.formatNote] }), parentSessionId: meta.parentSessionId, relation: meta.relation };
  }
}
