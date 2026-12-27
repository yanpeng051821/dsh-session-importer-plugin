import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize, sep } from 'node:path';
import { cleanTitleText, computeContentHash, normalizeTimestamp, safeJsonStringify, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, ImporterError, type CanonicalContextMessage, type DiscoveredSession, type ExternalSessionRef,
  type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { home } from './file-adapter.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const agent = 'aider-desk', name = 'AiderDesk', contextFile = 'context.json';
const note = 'AiderDesk v2 task history. The saved conversation context excludes runtime instructions, context files and recovery journals.';
const limit = 32 * 1024 * 1024;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const key = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 512 && !v.includes('\0');
const segment = (v: unknown): v is string => key(v) && v !== '.' && v !== '..' && !/[\\/]/.test(v);
const markers = () => new Set(['.aider-desk', ...(segment(process.env.AIDER_DESK_DIR) ? [process.env.AIDER_DESK_DIR] : [])]);
const stat = (path: string) => lstat(path, { bigint: true }).catch(error => {
  if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  return undefined;
});
const stamp = (s: Awaited<ReturnType<typeof stat>>) => s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

function identify(path: string) {
  const task = dirname(path), tasks = dirname(task), projectMarker = dirname(tasks), project = dirname(projectMarker);
  const id = basename(task);
  if (isAbsolute(path) && normalize(path) === path && basename(path) === contextFile && basename(tasks) === 'tasks' &&
    markers().has(basename(projectMarker)) && segment(id) && id !== 'internal') return { task, id, project };
}
export const isAiderDeskContext = (path: string) => !!identify(path);

async function snapshot(path: string, maxBytes: number, missing = false) {
  const info = await stat(path);
  if (!info && missing) return;
  if (!info?.isFile() || await realpath(path) !== path) fail('invalid', 'AiderDesk source is missing, linked or not a regular file');
  if (info.size > maxBytes) fail('too-large', 'AiderDesk source exceeds its decode limit');
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const signature = stamp(info);
    if (signature !== stamp(await fd.stat({ bigint: true }))) fail('conflict', 'AiderDesk source changed while opening');
    const bytes = Buffer.alloc(Number(info.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) fail('conflict', 'AiderDesk source changed while reading');
      offset += bytesRead;
    }
    if (signature !== stamp(await stat(path)) || signature !== stamp(await fd.stat({ bigint: true }))) {
      fail('conflict', 'AiderDesk source changed while reading');
    }
    try {
      const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (!object(value)) fail('invalid', 'Invalid AiderDesk JSON object');
      return { value, signature, hash: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, updated: Number(info.mtimeMs) };
    } catch { fail('invalid', 'Invalid AiderDesk JSON source'); }
  } finally { await fd.close(); }
}

function context(value: Record<string, unknown>) {
  if (value.version !== 2 || !Array.isArray(value.contextMessages) || value.contextMessages.length > 100_000) fail('invalid', 'Unsupported AiderDesk context version');
  const ids = new Set<string>();
  for (const row of value.contextMessages) {
    if (!object(row) || !key(row.id) || ids.has(row.id) || !key(row.role)) fail('invalid', 'Invalid AiderDesk message identity');
    ids.add(row.id);
  }
  return value.contextMessages as RecordData[];
}
const checkpointName = /^context\.pre-compaction\.\d{1,9}\.json$/;
function boundary(rows: RecordData[]) {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (row.role !== 'log' || !Array.isArray(row.actions)) continue;
    const action = row.actions.find(a => object(a) && a.id === 'undoContextChange' && object(a.data) && Object.hasOwn(a.data, 'checkpointId'));
    if (action) return { index: i, file: action.data.checkpointId as unknown };
  }
}
const userText = (row: RecordData) => portableText(typeof row.content === 'string' ? row.content :
  Array.isArray(row.content) ? row.content.filter(b => object(b) && b.type === 'text') : undefined);

async function archiveOf(current: RecordData[], task: string) {
  const used = new Map<string, { signature: string | undefined; hash: string }>();
  let unavailable = false, bytes = 0;
  const walk = async (rows: RecordData[], depth: number): Promise<RecordData[]> => {
    const marker = boundary(rows);
    if (!marker) return rows;
    if (depth >= 8 || typeof marker.file !== 'string' || !checkpointName.test(marker.file)) { unavailable = true; return rows; }
    const path = join(task, marker.file);
    if (used.has(path)) { unavailable = true; return rows; }
    try {
      const saved = await snapshot(path, limit - bytes, true);
      if (!saved) { unavailable = true; return rows; }
      bytes += saved.size;
      const previous = context(saved.value);
      const prompts = rows.slice(0, marker.index).filter(r => r.role === 'user');
      const priorPrompts = new Map(previous.filter(r => r.role === 'user').map(r => [r.id, userText(r)]));
      const first = previous.find(r => r.role === 'user');
      const previousIds = new Set(previous.map(r => r.id));
      const tail = rows.slice(marker.index + 1);
      if (!first || !prompts.length || prompts[0]!.id !== first.id ||
        prompts.some(r => !userText(r).trim() || priorPrompts.get(r.id) !== userText(r)) ||
        tail.some(r => r.role !== 'log' && previousIds.has(r.id))) { unavailable = true; return rows; }
      used.set(path, { signature: saved.signature, hash: saved.hash });
      const older = await walk(previous, depth + 1);
      const olderIds = new Set(older.map(r => r.id));
      if (tail.some(r => r.role !== 'log' && olderIds.has(r.id))) { unavailable = true; return rows; }
      return [...older, ...tail];
    } catch (error) {
      if (error instanceof ImporterError && error.code === 'conflict') throw error;
      unavailable = true;
      return rows;
    }
  };
  return { rows: await walk(current, 0), used, unavailable };
}

function project(rows: RecordData[]) {
  const records: RecordData[] = [], messages: CanonicalContextMessage[] = [];
  let omitted = 0, reasoning = 0, callCount = 0, haveUser = false;
  let prompt: string | undefined, exact = true;
  const pending = new Map<string, { id: string; name: string }>();
  for (const row of rows) {
    const { role, timestamp } = row;
    if (role === 'log') continue;
    if (role === 'user') {
      const text = userText(row);
      if (pending.size) exact = false;
      pending.clear();
      haveUser = !!text.trim();
      if (!haveUser) { omitted++; exact = false; continue; }
      if (Array.isArray(row.content) && row.content.some((b: unknown) => !object(b) || !['text', 'image', 'file'].includes(String(b.type)))) exact = false;
      if (Array.isArray(row.content)) omitted += row.content.filter((b: unknown) => !object(b) || b.type !== 'text').length;
      prompt ??= text;
      records.push({ role, content: text, timestamp });
      messages.push({ role, text });
      continue;
    }
    if (!haveUser || !['tool', 'assistant'].includes(role)) { omitted++; exact = false; continue; }
    const parts = Array.isArray(row.content) ? row.content : [];
    if (role === 'assistant') {
      if (pending.size) { exact = false; pending.clear(); }
      if (typeof row.content !== 'string' && !Array.isArray(row.content)) exact = false;
      const text = userText(row);
      const calls = [];
      for (const p of parts) {
        if (object(p) && p.type === 'text') continue;
        if (object(p) && (p.type === 'reasoning' || p.type === 'reasoning-file')) { reasoning++; continue; }
        if (!object(p) || p.type !== 'tool-call' || p.providerExecuted === true ||
          !key(p.toolCallId) || !key(p.toolName) || !object(p.input)) { omitted++; exact = false; continue; }
        if (pending.has(p.toolCallId)) fail('invalid', 'Duplicate AiderDesk tool call within a step');
        const callId = `aider-desk-${++callCount}`, argumentsJson = JSON.stringify(p.input);
        pending.set(p.toolCallId, { id: callId, name: p.toolName });
        calls.push({ callId, name: p.toolName, argumentsJson });
      }
      if (text.trim() || calls.length) {
        records.push({ role, content: text, timestamp, tool_calls: calls.map(c => ({ id: c.callId, type: 'function',
          function: { name: c.name, arguments: c.argumentsJson } })) });
        messages.push({ role, text, calls });
      }
    } else {
      if (!parts.length) exact = false;
      for (const p of parts) {
        const target = object(p) && key(p.toolCallId) ? pending.get(p.toolCallId) : undefined;
        if (!target || p.type !== 'tool-result' || p.toolName !== target.name || !object(p.output)) { omitted++; exact = false; continue; }
        const { type, value } = p.output;
        let text: string;
        if ((type === 'text' || type === 'error-text') && typeof value === 'string') text = value;
        else if ((type === 'json' || type === 'error-json') && Object.hasOwn(p.output, 'value')) text = safeJsonStringify(value);
        else if (type === 'content' && Array.isArray(value)) {
          text = portableText(value.filter(b => object(b) && b.type === 'text'));
          omitted += value.filter(b => !object(b) || b.type !== 'text').length;
        } else { omitted++; exact = false; continue; }
        pending.delete(p.toolCallId as string);
        const isError = type === 'error-text' || type === 'error-json';
        records.push({ role, content: text, toolCallId: target.id, timestamp, isError });
        messages.push({ role, text, callId: target.id, isError });
      }
    }
  }
  return { records, prompt, reasoning, omitted, activeContext: exact ? portableSnapshot(messages, omitted, 'native-resume') : undefined };
}

function describe(path: string, place: NonNullable<ReturnType<typeof identify>>, meta: Record<string, unknown>,
  body?: { prompt?: string; size: number; updated: number }) {
  if (meta.id !== place.id || meta.baseDir !== place.project) fail('conflict', 'AiderDesk task identity or project differs from its directory');
  const worktree = object(meta.worktree) ? meta.worktree.path : undefined;
  const expectedWorktree = join(place.task, 'worktree');
  const workspacePath = worktree === expectedWorktree ? expectedWorktree : worktree == null ? place.project : undefined;
  const project = localProject(agent, 'native', place.project, place.project);
  const title = truncateTitle(cleanTitleText(typeof meta.name === 'string' ? meta.name : undefined)) ||
    titleCandidateFromUserText(body?.prompt) || place.id;
  const createdAt = normalizeTimestamp(meta.createdAt, 0), updatedAt = Math.max(createdAt, normalizeTimestamp(meta.updatedAt, body?.updated ?? 0));
  const parent = segment(meta.parentId) && meta.parentId !== place.id && meta.parentId !== 'internal' ? meta.parentId : undefined;
  return { agentId: agent, sessionId: place.id, sourcePath: path, sourceProfile: place.project, workspacePath, project,
    projectSource: project.projectSource, title, createdAt, updatedAt, sizeBytes: body?.size ?? 0, archived: meta.archived === true,
    bodyAvailable: !!body?.prompt, ...(parent ? { parentSessionId: parent, relation: 'child' as const } : {}) } satisfies DiscoveredSession;
}

async function *sources(roots: readonly string[]) {
  const seen = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    const candidates = [root, join(root, contextFile)];
    if ((await stat(root))?.isDirectory()) {
      const taskRoots = [root, join(root, 'tasks'), ...[...markers()].map(marker => join(root, marker, 'tasks'))];
      for (const dir of taskRoots) {
        if (basename(dir) !== 'tasks' || !markers().has(basename(dirname(dir))) || await realpath(dir).catch(() => undefined) !== dir) continue;
        for (const entry of await readdir(dir, { withFileTypes: true })) if (entry.isDirectory()) candidates.push(join(dir, entry.name, contextFile));
      }
    }
    for (const path of candidates) {
      const place = identify(path);
      if (!place || seen.has(path) || !(await stat(join(place.task, 'settings.json')))?.isFile()) continue;
      seen.add(path);
      yield { path, place };
    }
  }
}

async function configuredProjects() {
  const base = process.platform === 'darwin' ? home('Library/Application Support') : process.platform === 'win32'
    ? process.env.APPDATA || home('AppData/Roaming') : process.env.XDG_CONFIG_HOME || home('.config');
  const dataDirs = process.env.AIDER_DESK_DATA_DIR ? [process.env.AIDER_DESK_DATA_DIR] : [
    join(base, 'aider-desk'),
    ...(process.platform === 'linux' ? [join(process.env.XDG_DATA_HOME || home('.local/share'), 'aider-desk-nodejs')] : []),
  ];
  const roots = [];
  for (const dir of await resolveExistingRoots(dataDirs)) {
    const config = await snapshot(join(dir, 'config.json'), 2 * 1024 * 1024, true).catch(() => undefined);
    if (!Array.isArray(config?.value.openProjects)) continue;
    for (const entry of config.value.openProjects) if (object(entry) && key(entry.baseDir) &&
      isAbsolute(entry.baseDir) && normalize(entry.baseDir) === entry.baseDir && entry.baseDir.includes(sep)) roots.push(entry.baseDir);
  }
  return roots;
}

export class AiderDeskAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = name;
  readonly vendor = 'AiderDesk';
  readonly storageKind = 'json' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const roots: string[] = [];
    for (const root of await resolveExistingRoots([...await configuredProjects(), ...overrides], true)) {
      for await (const _ of sources([root])) { roots.push(root); break; }
    }
    return { agentId: agent, displayName: name, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: ReturnType<typeof describe>[] = [];
    let warning: string | undefined;
    for await (const { path, place } of sources(roots)) try {
      const meta = (await snapshot(join(place.task, 'settings.json'), 1024 * 1024))!;
      const body = await snapshot(path, limit, true).then(data => data && ({ size: data.size, updated: data.updated,
        prompt: context(data.value).filter(r => r.role === 'user').map(userText).find(text => !!text.trim()) })).catch(() => {
        warning ??= 'An AiderDesk task context could not be inspected safely.';
        return undefined;
      });
      sessions.push(describe(path, place, meta.value, body));
    } catch { warning ??= 'An AiderDesk task could not be inspected safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project, prior = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.path!, displayName: p.displayName, sourceRoot: s.sourceProfile,
        sourceRoots: roots, existsOnDisk: prior?.existsOnDisk ?? await isDirectory(p.path!),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, s.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath, place = identify(path);
    if (ref.agentId !== agent || !place || place.id !== ref.sessionId ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== place.project) fail('invalid', 'Invalid AiderDesk task reference');
    const settings = join(place.task, 'settings.json');
    const meta = (await snapshot(settings, 1024 * 1024))!, current = (await snapshot(path, limit))!;
    const rows = context(current.value), now = project(rows);
    const info = describe(path, place, meta.value, { size: current.size, updated: current.updated, prompt: now.prompt });
    if (ref.workspacePath !== undefined && ref.workspacePath !== info.workspacePath) fail('conflict', 'AiderDesk task workspace changed');
    const archive = await archiveOf(rows, place.task);
    const body = project(archive.rows);
    if (!body.prompt) fail('missing', 'AiderDesk task has no readable user messages');
    for (const [file, sig] of [[settings, meta.signature], [path, current.signature],
      ...[...archive.used].map(([file, item]) => [file, item.signature] as const)] as const) {
      if (sig !== stamp(await stat(file))) fail('conflict', 'AiderDesk task changed while reading');
    }
    const sourceHash = computeContentHash(JSON.stringify([meta.hash, current.hash, [...archive.used.values()].map(item => item.hash), archive.unavailable]));
    const source = await sessionFromRecords({ agent, id: info.sessionId, path, cwd: info.workspacePath, title: info.title,
      created: info.createdAt, updated: info.updatedAt, rows: body.records, sourceHash,
      warnings: [note, ...(archive.unavailable ? ['An AiderDesk checkpoint could not be verified and was not merged.'] : [])] });
    return { ...source, droppedThinkingCount: body.reasoning, parentSessionId: info.parentSessionId, relation: info.relation,
      ...(now.activeContext ? { activeContext: now.activeContext } : {}) };
  }
}
