import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanTitleText, computeContentHash, normalizeTimestamp, truncateTitle } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { home } from './file-adapter.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const name = 'state.vscdb', storage = 'workspaceStorage';
export const isWindsurfDatabase = (path: string) => basename(path) === name;
const chatKeys = ['workbench.panel.aichat.view.aichat.chatdata', 'aiChat.chatdata', 'cascade.sessionData'];
const maxContainer = 512 * 1024 * 1024, maxMember = 64 * 1024 * 1024;
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const idOf = (v: unknown) => typeof v === 'string' && v.length <= 256 && !!v.trim() && !/[\x00-\x1f]/.test(v) ? v : undefined;
const titleOf = (v: unknown) => typeof v === 'string' ? truncateTitle(cleanTitleText(v)) : '';
const visible = (v: unknown): v is RecordData => object(v) && v.hidden !== true && v.visible !== false &&
  v.isHidden !== true && v.hiddenFromTranscript !== true && v.requestHiddenFromTranscript !== true &&
  v.isSystemInitiated !== true && v.shouldBeRemovedOnSend == null;
const text = (v: unknown) => typeof v === 'string' ? portableText(v) : '';
const fileInfo = (path: string) => lstat(path).catch(() => undefined);
const decoder = new TextDecoder('utf-8', { fatal: true });

async function workspaceManifest(path: string) {
  const manifestPath = join(dirname(path), 'workspace.json');
  const file = await open(manifestPath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
      if (error?.code === 'ENOENT') return;
      throw error;
    });
  if (!file) return;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 256 * 1024) fail('invalid', 'Unsupported Windsurf workspace manifest');
    const bytes = Buffer.alloc(stat.size);
    for (let i = 0; i < bytes.length;) {
      const { bytesRead } = await file.read(bytes, i, bytes.length - i, i);
      if (!bytesRead) fail('conflict', 'Windsurf workspace manifest changed while reading');
      i += bytesRead;
    }
    const unchanged = (after: typeof stat | undefined) => after && after.dev === stat.dev && after.ino === stat.ino &&
      after.size === stat.size && after.ctimeMs === stat.ctimeMs && after.mtimeMs === stat.mtimeMs;
    if (!unchanged(await file.stat()) || !unchanged(await fileInfo(manifestPath))) {
      fail('conflict', 'Windsurf workspace manifest changed while reading');
    }
    let value: unknown;
    try { value = JSON.parse(decoder.decode(bytes)); }
    catch { fail('invalid', 'Unsupported Windsurf workspace manifest'); }
    if (!object(value)) fail('invalid', 'Unsupported Windsurf workspace manifest');
    const folder = typeof value.folder === 'string';
    const uri = folder ? value.folder : value.workspace;
    if (typeof uri !== 'string' || !uri.trim()) return;
    // A remote URI or a multi-root workspace identifies a project, not a local CWD.
    let local: string | undefined;
    try {
      if (uri.startsWith('file:')) {
        const decoded = fileURLToPath(uri);
        if (isAbsolute(decoded) && !decoded.includes('\0')) local = decoded;
      }
    } catch { /* Keep the URI as a non-local identity. */ }
    return { key: local ?? uri, path: local ?? null, cwd: folder ? local : undefined, label: basename(local ?? uri) || 'Windsurf workspace' };
  } finally { await file.close(); }
}

type Format = 'requests' | 'tabs' | 'sessions';
type PublicRow = { role: 'user' | 'assistant'; content: string; timestamp?: number };

function publicRows(data: RecordData, format: Format) {
  const rows: PublicRow[] = [];
  const append = (role: PublicRow['role'], content: string, time: unknown) => {
    if (content.trim() && (role === 'user' || rows.length)) {
      rows.push({ role, content, timestamp: typeof time === 'number' && time > 0 ? time : undefined });
    }
  };
  if (format === 'requests') {
    for (const request of data.requests) {
      if (!visible(request)) continue;
      const prompt = visible(request.message) ? text(request.message.text) : text(request.message);
      if (!prompt.trim()) continue;
      append('user', prompt, request.timestamp);
      if (!Array.isArray(request.response)) continue;
      const answer = request.response.map((part: unknown) =>
        visible(part) && part.presentation !== 'hidden' && part.presentation !== 'hiddenAfterComplete' &&
        part.isAttachedToThinking !== true
          ? part.kind === undefined ? text(part.value)
            : part.kind === 'markdownContent' && object(part.content) ? text(part.content.value) : ''
          : '').join('');
      append('assistant', text(answer), request.responseTimestamp ?? request.timestamp);
    }
  } else {
    const messages: unknown = format === 'tabs' ? data.bubbles : data.messages;
    let publicTurn = false;
    for (const item of Array.isArray(messages) ? messages : []) {
      if (!object(item)) continue;
      const kind = format === 'tabs' ? String(item.type).toLowerCase() : item.role;
      const role = (format === 'tabs' ? ['1', 'user'].includes(kind) : kind === 'user') ? 'user' :
        (format === 'tabs' ? ['2', 'ai', 'assistant'].includes(kind) : kind === 'assistant') ? 'assistant' : undefined;
      if (!role) continue;
      if (role === 'user') publicTurn = false;
      if (!visible(item)) continue;
      const content = format === 'tabs' ? [item.text, item.rawText, item.initText].map(text).find(value => value.trim()) ?? '' : text(item.content);
      if (role === 'user' && content.trim()) publicTurn = true;
      if (publicTurn) append(role, content, item.timestamp);
    }
  }
  return rows;
}

function metadata(data: RecordData, format: Format, id: string) {
  const rows = publicRows(data, format);
  const title = titleOf(format === 'requests' ? data.customTitle : format === 'tabs' ? data.chatTitle : data.title) ||
    titleOf(rows[0]?.content.split('\n', 1)[0]) || id;
  let lastTime: number | undefined;
  for (let i = rows.length - 1; i >= 0 && lastTime === undefined; i--) lastTime = rows[i]?.timestamp;
  const createdAt = normalizeTimestamp(format === 'requests' ? data.creationDate : data.createdAt,
    normalizeTimestamp(rows.find(r => r.timestamp)?.timestamp, 0));
  const updatedAt = normalizeTimestamp(format === 'requests' ? data.lastMessageDate : data.updatedAt,
    normalizeTimestamp(lastTime, createdAt));
  return { rows, title, createdAt, updatedAt };
}

function scanStore(path: string, visit: (entry: { id: string; body: string | null; size: number; format: Format }) => void,
  target?: string) {
  const db = openReadOnly(path);
  let warning: string | undefined;
  try {
    const fields = columns(db, 'ItemTable');
    if (!fields.has('key') || !fields.has('value')) fail('invalid', 'Unsupported Windsurf SQLite store');
    for (const key of chatKeys) {
      const lengths = db.prepare('SELECT length(CAST(value AS BLOB)) AS bytes FROM ItemTable WHERE key=? LIMIT 2').all(key);
      if (!lengths.length) continue;
      if (lengths.length !== 1 || !(Number(lengths[0]?.bytes) > 0) || Number(lengths[0]?.bytes) > maxContainer) {
        warning = 'A Windsurf chat record is ambiguous, empty, or exceeds the container read limit.';
        continue;
      }
      const valid = db.prepare(`SELECT json_valid(CAST(value AS TEXT)) AS valid FROM ItemTable WHERE key=?`).get(key);
      if (valid?.valid !== 1) {
        warning = 'A Windsurf chat record is not valid JSON.';
        continue;
      }
      const shape = db.prepare(`SELECT json_type(CAST(value AS TEXT)) AS kind,
        json_type(CAST(value AS TEXT),'$.requests') AS requests, json_type(CAST(value AS TEXT),'$.tabs') AS tabs,
        json_type(CAST(value AS TEXT),'$.sessions') AS sessions FROM ItemTable WHERE key=?`).get(key);
      const formats: Format[] = key === 'cascade.sessionData' ? ['sessions'] : ['requests', 'tabs'];
      if (shape?.kind !== 'object' || !formats.some(format => shape[format] === 'array')) {
        warning = 'A Windsurf chat record uses an unsupported format.';
        continue;
      }
      for (const format of formats) {
        if (shape[format] !== 'array') continue;
        const idKey = format === 'tabs' ? 'tabId' : 'sessionId';
        const identifier = `json_extract(body,'$.${idKey}')`;
        const members = format === 'requests' ? 'SELECT CAST(value AS TEXT) AS body FROM ItemTable WHERE key=?' :
          `SELECT member.value AS body FROM ItemTable, json_each(CAST(ItemTable.value AS TEXT),'$.${format}') member
           WHERE ItemTable.key=? AND member.type='object'`;
        // Extract individual members in SQLite so unrelated histories never enter the JS heap.
        const fallback = `workspace-${basename(dirname(path))}`;
        const memberId = format === 'requests' ? `COALESCE(${identifier}, ?)` : identifier;
        const bytes = 'length(CAST(body AS BLOB))';
        const statement = db.prepare(`WITH members AS (${members}), named AS (SELECT ${memberId} AS id, body FROM members)
          SELECT id, ${bytes} AS size, CASE WHEN ${bytes}<=? THEN body END AS payload FROM named
          WHERE (? IS NULL OR id=?)`);
        const values = format === 'requests' ? [key, fallback, maxMember, target ?? null, target ?? null] :
          [key, maxMember, target ?? null, target ?? null];
        for (const row of statement.iterate(...values)) {
          const id = idOf(row.id);
          if (!id) {
            warning = 'A Windsurf conversation has no usable session identity.';
            continue;
          }
          visit({ id, format, size: Number(row.size), body: typeof row.payload === 'string' ? row.payload : null });
        }
      }
    }
    return warning;
  } finally { db.close(); }
}

type StoreMember = Parameters<Parameters<typeof scanStore>[1]>[0];
function readMember(entry: StoreMember) {
  if (entry.body === null) return;
  const data: unknown = JSON.parse(entry.body);
  if (!object(data) || entry.format === 'requests' && ![undefined, 1].includes(data.version) ||
    entry.format === 'tabs' && !Array.isArray(data.bubbles) ||
    entry.format === 'sessions' && !Array.isArray(data.messages)) return;
  return metadata(data, entry.format, entry.id);
}

const signature = (meta: NonNullable<ReturnType<typeof readMember>>) => computeContentHash(JSON.stringify(meta));

async function stores(roots: readonly string[]) {
  const paths = new Set<string>();
  const add = async (path: string) => { if ((await fileInfo(path))?.isFile()) paths.add(path); };
  for (const root of await resolveExistingRoots(roots, true)) {
    if (isWindsurfDatabase(root)) { await add(root); continue; }
    if (!(await fileInfo(root))?.isDirectory()) continue;
    await add(join(root, name));
    for (const user of [root, join(root, 'User')]) {
      const base = basename(user) === storage ? user : join(user, storage);
      for (const entry of await readdir(base, { withFileTypes: true }).catch(() => [])) {
        if (entry.isDirectory()) await add(join(base, entry.name, name));
      }
    }
  }
  return [...paths].sort();
}

export class WindsurfAdapter implements ProviderAdapter {
  readonly id = 'windsurf';
  readonly displayName = 'Windsurf';
  readonly vendor = 'Windsurf';
  readonly storageKind = 'sqlite' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'Windsurf workspace SQLite text history only. Cascade binary data and the native model window are not restored.';

  async detect(overrides: string[] = []) {
    const bases = [home('Library/Application Support'), process.env.XDG_CONFIG_HOME || home('.config'), process.env.APPDATA];
    const roots = await resolveExistingRoots([...overrides, process.env.WINDSURF_DIR ?? '',
      ...bases.filter((base): base is string => !!base).flatMap(base =>
        ['Windsurf', 'Windsurf - Next'].map(app => join(base, app, 'User')))], true);
    const binary = (await fileInfo(home('.codeium/windsurf/cascade')))?.isDirectory();
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind,
      roots, detected: roots.length > 0 || binary === true,
      ...(binary && !roots.length ? { warning: 'Windsurf Cascade binary storage is not supported.' } : {}) };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of await stores(roots)) try {
      const location = await workspaceManifest(path);
      const project = location ? localProject(this.id, 'native', JSON.stringify([path, location.key]), location.path, location.label) :
        localProject(this.id, 'fallback', dirname(path), null, basename(dirname(path)));
      const found = new Map<string, { entry: DiscoveredSession; digest?: string; ambiguous: boolean }>();
      const issue = scanStore(path, member => {
        const meta = readMember(member);
        const digest = meta && signature(meta), previous = found.get(member.id);
        if (previous) {
          if (!digest || digest !== previous.digest) {
            previous.ambiguous = true;
            warning = 'A Windsurf workspace contains conflicting copies of a session.';
          }
          return;
        }
        found.set(member.id, { digest, ambiguous: false, entry: {
          agentId: this.id, sessionId: member.id, sourcePath: path, sourceProfile: path, workspacePath: location?.cwd,
          title: meta?.title ?? member.id, createdAt: meta?.createdAt ?? 0, updatedAt: meta?.updatedAt ?? 0,
          sizeBytes: member.size, estimatedTurns: meta?.rows.filter(row => row.role === 'user').length,
          bodyAvailable: !!meta?.rows.length, archived: false, project, projectSource: project.projectSource,
        } });
      });
      warning ??= issue;
      for (const { entry, ambiguous } of found.values()) {
        sessions.push(ambiguous ? { ...entry, bodyAvailable: false } : entry);
      }
    } catch { warning = 'A Windsurf workspace database or manifest could not be read.'; }
    if (!sessions.length && !warning && (await fileInfo(home('.codeium/windsurf/cascade')))?.isDirectory()) {
      warning = 'Windsurf Cascade binary storage is not supported.';
    }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const item of (await this.discoverLocal(roots)).sessions) {
      const project = item.project!, prior = groups.get(project.id), path = project.path ?? '';
      groups.set(project.id, { agentId: this.id, id: project.id, path, displayName: project.displayName,
        sourceRoot: item.sourcePath, sourceRoots: roots, existsOnDisk: !!path && (prior?.existsOnDisk ?? await isDirectory(path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, item.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(item => item.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath;
    if (ref.agentId !== this.id || !isAbsolute(path) || !isWindsurfDatabase(path) || !idOf(ref.sessionId) ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== path || !(await fileInfo(path))?.isFile()) {
      fail('invalid', 'Invalid Windsurf session reference');
    }
    const location = await workspaceManifest(path);
    let chosen: ReturnType<typeof readMember>, digest: string | undefined, count = 0, oversize = false;
    scanStore(path, member => {
      const meta = readMember(member), next = meta && signature(meta);
      if (count++ && (!next || digest !== next)) fail('conflict', 'Windsurf session identity is ambiguous');
      chosen = meta;
      digest = next;
      oversize ||= member.body === null;
    }, ref.sessionId);
    const current = await workspaceManifest(path);
    if (JSON.stringify(location) !== JSON.stringify(current) || ref.workspacePath !== undefined && ref.workspacePath !== current?.cwd) {
      fail('conflict', 'Windsurf workspace changed; refresh to retry');
    }
    if (oversize) fail('too-large', 'Windsurf session exceeds the member read limit');
    if (!chosen?.rows.length) fail('missing', 'Windsurf session has no readable public messages');
    return sessionFromRecords({ agent: this.id, id: ref.sessionId, path, cwd: current?.cwd, title: chosen.title,
      rows: chosen.rows, created: chosen.createdAt, updated: chosen.updatedAt,
      sourceHash: computeContentHash(JSON.stringify([current ?? null, digest])), warnings: [this.formatNote] });
  }
}
