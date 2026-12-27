import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { cleanTitleText, computeContentHash, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { scanExportArray } from './export-json-array.ts';
import { editorStorageRoots } from './file-adapter.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const agent = 'kodu', name = 'Claude Coder (Kodu)', extension = 'kodu-ai.claude-dev-experimental';
const transcript = 'claude_messages.json';
const note = 'Kodu visible task history. API request history and subagent payloads are excluded; native continuation is not established.';
const taskId = /^\d{13}$/;
const object = (value: unknown): value is RecordData => !!value && typeof value === 'object' && !Array.isArray(value);
const time = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const pathInfo = (path: string) => {
  const task = dirname(path), tasks = dirname(task), id = basename(task);
  if (basename(path) !== transcript || basename(tasks) !== 'tasks' || !taskId.test(id)) return;
  return { id, profile: dirname(tasks) };
};
export const isKoduTranscript = (path: string) => !!pathInfo(path);
const stat = (path: string) => lstat(path).catch(error => {
  if (error?.code !== 'ENOENT') throw error;
  return undefined;
});

async function defaultRoots() {
  const roots = editorStorageRoots(extension);
  const profiles = await Promise.all(roots.map(async root => {
    const dir = join(dirname(dirname(root)), 'profiles');
    try {
      return (await readdir(dir, { withFileTypes: true })).filter(entry => entry.isDirectory())
        .map(entry => join(dir, entry.name, 'globalStorage', extension));
    } catch { return []; }
  }));
  return [...roots, ...profiles.flat()];
}

async function *paths(roots: readonly string[]) {
  const seen = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    const info = await stat(root);
    let paths: string[];
    if (info?.isFile()) paths = [root];
    else if (basename(dirname(root)) === 'tasks' && taskId.test(basename(root))) paths = [join(root, transcript)];
    else {
      const tasks = basename(root) === 'tasks' ? root : join(root, 'tasks');
      if (!(await stat(tasks))?.isDirectory()) continue;
      paths = (await readdir(tasks, { withFileTypes: true })).filter(e => e.isDirectory() && taskId.test(e.name))
        .map(e => join(tasks, e.name, transcript));
    }
    for (const path of paths) {
      if (!pathInfo(path) || seen.has(path) || !(await stat(path))?.isFile()) continue;
      seen.add(path);
      yield path;
    }
  }
}

// The extension's memento belongs to the same editor profile, not the project.
async function catalog(profile: string) {
  const entries = new Map<string, RecordData | undefined>();
  if (basename(profile) !== extension) return entries;
  const path = join(dirname(profile), 'state.vscdb');
  for (const suffix of ['', '-wal', '-journal']) {
    const file = path + suffix, info = await stat(file);
    if (!info && suffix) continue;
    if (!info?.isFile() || await realpath(file) !== file) return entries;
  }
  const db = openReadOnly(path);
  try {
    const fields = columns(db, 'ItemTable');
    if (!fields.has('key') || !fields.has('value')) return entries;
    const rows = db.prepare('SELECT value FROM ItemTable WHERE key=? AND length(CAST(value AS BLOB))<=? LIMIT 2')
      .all(extension, 8 * 1024 * 1024);
    if (rows.length !== 1) return entries;
    const raw = rows[0]!.value;
    if (typeof raw !== 'string' && !(raw instanceof Uint8Array)) return entries;
    const data: unknown = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder('utf-8', { fatal: true }).decode(raw));
    if (!object(data) || !Array.isArray(data.taskHistory)) return entries;
    for (const row of data.taskHistory) {
      if (!object(row) || typeof row.id !== 'string' || !taskId.test(row.id)) continue;
      // Duplicate catalog records do not define a unique title or project.
      entries.set(row.id, entries.has(row.id) ? undefined : row);
    }
    return entries;
  } finally {
    db.close();
  }
}

async function readTranscript(path: string, archive: boolean) {
  const rows: RecordData[] = [];
  const count = { turns: 0, reasoning: 0, updatedAt: 0 };
  let position = 0, first: string | undefined, bytes = 0;
  const add = (role: 'user' | 'assistant', raw: unknown, timestamp: number) => {
    const text = portableText(role === 'assistant' && typeof raw === 'string'
      ? raw.replace(/<thinking>[\s\S]*?(?:<\/thinking>|$)/gi, () => { count.reasoning++; return ''; })
      : raw);
    if (!text.trim() || role === 'assistant' && !first) return;
    bytes += Buffer.byteLength(text);
    if (bytes > 48 * 1024 * 1024) fail('too-large', 'Kodu visible history exceeds its decode limit');
    if (role === 'user') { count.turns++; first ??= text; }
    if (archive) rows.push({ role, content: text, timestamp });
  };
  await scanExportArray(path, row => {
    if (++position > 100_000) fail('too-large', 'Kodu task exceeds its message limit');
    if (row.v !== 1 || !time(row.ts) || !['say', 'ask'].includes(row.type as string) ||
      typeof (row.type === 'say' ? row.say : row.ask) !== 'string') {
      fail('invalid', 'Unsupported Kodu message format');
    }
    count.updatedAt = Math.max(count.updatedAt, row.ts);
    if (object(row.reasoning) && typeof row.reasoning.content === 'string') count.reasoning++;
    if (row.type === 'say') {
      if (position === 1 && ['text', 'task'].includes(row.say as string) && row.isSubMessage !== true || row.say === 'user_feedback') {
        // An image-only follow-up is saved as the UI placeholder "New message".
        if (!(row.text === 'New message' && Array.isArray(row.images) && row.images.length)) add('user', row.text, row.ts);
      } else if (row.say === 'text' && row.isSubMessage === true && row.isFetching !== true) {
        add('assistant', row.text, row.ts);
      }
    } else if (row.ask === 'tool' && typeof row.text === 'string') {
      let tool: unknown;
      try { tool = JSON.parse(row.text); } catch { return; }
      if (!object(tool)) return;
      // Only these cards contain public conversational text. Other cards may
      // contain tool arguments, output or an in-progress patch.
      if (tool.tool === 'ask_followup_question') add('assistant', tool.question, row.ts);
      if (tool.tool === 'attempt_completion') add('assistant', tool.result, row.ts);
    }
  });
  return { rows, first, ...count };
}

const title = (value: unknown) => typeof value === 'string' ? truncateTitle(cleanTitleText(value)) : '';

async function inspect(path: string, meta: RecordData | undefined, archive = false) {
  const location = pathInfo(path);
  if (!location) fail('invalid', 'Invalid Kodu transcript path');
  const { id, profile } = location, info = await stat(path);
  if (!info?.isFile()) fail('missing', 'Kodu transcript is missing');
  const body = await readTranscript(path, archive);
  const cwd = meta?.dirAbsolutePath;
  const workspacePath = typeof cwd === 'string' && isAbsolute(cwd) && !cwd.includes('\0') ? cwd : undefined;
  const project = workspacePath ? localProject(agent, 'cwd', JSON.stringify([profile, workspacePath]), workspacePath) :
    localProject(agent, 'fallback', profile, null, 'Kodu Tasks');
  const createdAt = Number(id);
  const summary: DiscoveredSession = { agentId: agent, sourcePath: path, sourceProfile: profile, sessionId: id, workspacePath,
    title: title(meta?.name) || titleCandidateFromUserText(body.first) ||
      titleCandidateFromUserText(typeof meta?.task === 'string' ? meta.task : undefined) || id,
    createdAt, updatedAt: Math.max(createdAt, body.updatedAt, time(meta?.ts) ? meta.ts : 0), project, projectSource: project.projectSource,
    bodyAvailable: !!body.first, estimatedTurns: body.turns, sizeBytes: info.size, archived: false };
  return { summary, body };
}

export class KoduAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = name;
  readonly vendor = 'Kodu AI';
  readonly storageKind = 'json' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const roots: string[] = [];
    for (const root of await resolveExistingRoots([process.env.KODU_STORAGE_DIR ?? '', ...overrides, ...await defaultRoots()], true)) {
      for await (const _ of paths([root])) { roots.push(root); break; }
    }
    return { agentId: agent, displayName: name, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const catalogs = new Map<string, Awaited<ReturnType<typeof catalog>>>();
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for await (const path of paths(roots)) {
      const { profile, id } = pathInfo(path)!;
      if (!catalogs.has(profile)) catalogs.set(profile, await catalog(profile).catch(() => {
        warning ??= 'A Kodu task catalog was unreadable; its title and project metadata were not used.';
        return new Map();
      }));
      try { sessions.push((await inspect(path, catalogs.get(profile)?.get(id))).summary); }
      catch { warning ??= 'A Kodu task transcript could not be verified.'; }
    }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const project = s.project!, prior = groups.get(project.id);
      groups.set(project.id, { agentId: agent, id: project.id, displayName: project.displayName, path: project.path ?? project.id,
        sourceRoot: s.sourceProfile!, sourceRoots: roots, existsOnDisk: prior?.existsOnDisk ?? (!!project.path && await isDirectory(project.path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(s.updatedAt, prior?.lastActiveAt ?? 0) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath, identity = pathInfo(path);
    if (ref.agentId !== agent || !isAbsolute(path) || normalize(path) !== path || !identity ||
      identity.id !== ref.sessionId || ref.sourceProfile !== undefined && identity.profile !== ref.sourceProfile) {
      fail('invalid', 'Invalid Kodu task reference');
    }
    const meta = await catalog(identity.profile).catch(() => new Map<string, RecordData>()).then(entries => entries.get(identity.id));
    const { summary: s, body } = await inspect(path, meta, true);
    if (!body.first) fail('missing', 'Kodu task has no readable user messages');
    if (ref.workspacePath !== undefined && ref.workspacePath !== s.workspacePath) fail('conflict', 'Kodu task project changed; preview again');
    const sourceHash = computeContentHash(JSON.stringify([s.sessionId, s.title, s.workspacePath, s.updatedAt, body.rows, body.reasoning]));
    const result = await sessionFromRecords({ agent, id: s.sessionId, path, title: s.title, cwd: s.workspacePath,
      created: s.createdAt, updated: s.updatedAt, rows: body.rows, sourceHash, warnings: [note] });
    return { ...result, droppedThinkingCount: body.reasoning };
  }
}
