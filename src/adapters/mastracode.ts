import { lstat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { platform } from 'node:os';
import { cleanTitleText, computeContentHash, normalizeTimestamp, safeJsonStringify, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { home } from './file-adapter.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const agent = 'mastracode', databaseName = 'mastra.db';
const note = 'MastraCode local LibSQL history. Runtime signals, attachments and observational memory are not replayed as model context.';
const maxRecordBytes = 16 * 1024 * 1024, maxThreadBytes = 64 * 1024 * 1024, maxRows = 250_000;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown) => typeof v === 'string' ? v : '';
const key = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= 512 && !v.includes('\0');
const cwdOf = (v: unknown): string | undefined => typeof v === 'string' && !v.includes('\0') && isAbsolute(v) ? v : undefined;
const nativeTitle = (v: unknown) => truncateTitle(cleanTitleText(str(v)));
type Reader = ReturnType<typeof openReadOnly>;

export const isMastraCodeDatabase = (path: string) => /\.(?:db|sqlite|sqlite3)$/i.test(path);
async function databases(roots: readonly string[]) {
  const files = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    const path = (await lstat(root)).isDirectory() ? join(root, databaseName) : root;
    if (isMastraCodeDatabase(path) && (await lstat(path).catch(() => undefined))?.isFile()) files.add(path);
  }
  return [...files];
}

function checkSchema(db: Reader) {
  const kinds = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('mastra_threads','mastra_messages')").all();
  const columnsOfThreads = columns(db, 'mastra_threads'), columnsOfMessages = columns(db, 'mastra_messages');
  if (kinds.length !== 2 ||
    !['id', 'resourceId', 'title', 'metadata', 'createdAt', 'updatedAt'].every(c => columnsOfThreads.has(c)) ||
    !['id', 'thread_id', 'content', 'role', 'type', 'createdAt', 'resourceId'].every(c => columnsOfMessages.has(c))) {
    fail('invalid', 'Unsupported MastraCode database schema');
  }
}

// Both JSON text and the native SQLite JSONB blob are decoded by the bundled SQLite.
const threadColumns = `id, resourceId, title, createdAt, updatedAt,
  json_extract(CASE WHEN length(CAST(metadata AS BLOB)) <= 1048576 AND json_valid(metadata, 9)
    THEN metadata END, '$.projectPath') AS projectPath`;
type Thread = { id: string; resourceId: string; title: unknown; createdAt: unknown; updatedAt: unknown; projectPath: unknown };
const thread = (row: Record<string, unknown>): Thread | undefined => key(row.id) && key(row.resourceId)
  ? { id: row.id, resourceId: row.resourceId, title: row.title, createdAt: row.createdAt,
      updatedAt: row.updatedAt, projectPath: row.projectPath } : undefined;

function describe(path: string, t: Thread, sizeBytes: number, prompt: string | undefined): DiscoveredSession {
  const workspacePath = cwdOf(t.projectPath);
  const project = localProject(agent, 'native', JSON.stringify([path, t.resourceId]), workspacePath ?? null,
    workspacePath ? undefined : t.resourceId);
  const createdAt = normalizeTimestamp(t.createdAt, 0), updatedAt = Math.max(createdAt, normalizeTimestamp(t.updatedAt, createdAt));
  return { agentId: agent, sessionId: t.id, sourcePath: path, sourceProfile: path, project, projectSource: project.projectSource,
    workspacePath, title: nativeTitle(t.title) || titleCandidateFromUserText(prompt) || t.id,
    createdAt, updatedAt, sizeBytes, archived: false, bodyAvailable: !!prompt };
}

function firstPrompt(db: Reader, t: Thread) {
  // Limit the directory pass to user candidates. Validate all message ownership and
  // formats again from a single SQLite snapshot when the user opens the import.
  const get = db.prepare(`SELECT id, role, type, content FROM mastra_messages
    WHERE thread_id=? AND (resourceId=? OR resourceId IS NULL OR resourceId='')
      AND (role='user' OR role='signal' AND type='user') AND id<>'om-continuation'
      AND length(CAST(content AS BLOB))<=? ORDER BY createdAt,id`);
  for (const row of get.iterate(t.id, t.resourceId, maxRecordBytes)) {
    const content = parseContent(row.content);
    if (!content || roleOf(row.role, row.type, content) !== 'user' || tagOf(content)) continue;
    const prompt = userText(content.parts);
    if (prompt.trim()) return prompt;
  }
}

type Content = Record<string, unknown> & { parts: Record<string, unknown>[] };
function parseContent(v: unknown): Content | undefined {
  if (typeof v !== 'string') return;
  try {
    const value: unknown = JSON.parse(v);
    if (object(value) && value.format === 2 && Array.isArray(value.parts) && value.parts.every(object)) return value as Content;
  } catch { /* A corrupt message does not become a readable user candidate. */ }
}
function tagOf(content: Content) {
  const tag = object(content.metadata) ? content.metadata.sessionMigrate : undefined;
  return object(tag) ? tag.internal === true ? 'internal' : tag.kind === 'compaction' ? 'compaction' : undefined : undefined;
}
function roleOf(role: unknown, type: unknown, content: Content) {
  if (role === 'user' || role === 'assistant') return role;
  const signal = object(content.metadata) ? content.metadata.signal : undefined;
  if (role === 'signal' && type === 'user' && object(signal) && signal.type === 'user') return 'user';
}
function userText(parts: Content['parts']) {
  const visible = portableText(parts.filter(p => p.type === 'text'));
  if (visible.trim()) return visible;
  return parts.filter(p => p.type === 'data-user-message').flatMap(p => object(p.data)
    ? [portableText(p.data.message) || portableText(p.data.content)] : []).filter(Boolean).join('\n');
}
function resultOf(value: unknown) {
  if (object(value) && value.schema === 'session-migrate.mastracode-tool-result.v1' && typeof value.text === 'string') return value.text;
  return typeof value === 'string' ? value : safeJsonStringify(value);
}

function readArchive(db: Reader, t: Thread) {
  const rows: RecordData[] = [], ids = new Set<string>();
  const selected = db.prepare(`SELECT id, role, type, resourceId, createdAt, length(CAST(content AS BLOB)) AS bytes,
      CASE WHEN length(CAST(content AS BLOB)) <= ? THEN content END AS content
    FROM mastra_messages WHERE thread_id=? ORDER BY createdAt,id`);
  let omitted = 0, reasoning = 0, size = 0, seenPrompt = false, prompt: string | undefined, call = 0;
  for (const row of selected.iterate(maxRecordBytes, t.id)) {
    if (!key(row.id) || ids.has(row.id)) fail('invalid', 'Invalid or duplicate MastraCode message identity');
    ids.add(row.id);
    if (ids.size > maxRows) fail('too-large', 'MastraCode thread exceeds its decode limit');
    if (row.resourceId != null && row.resourceId !== '' && row.resourceId !== t.resourceId) {
      fail('conflict', 'MastraCode message resource differs from the thread');
    }
    if (row.id === 'om-continuation' || row.role === 'system') { omitted++; continue; }
    const bytes = Number(row.bytes ?? 0);
    size += bytes;
    if (bytes > maxRecordBytes || size > maxThreadBytes) fail('too-large', 'MastraCode thread exceeds its decode limit');
    const content = parseContent(row.content);
    if (!content) fail('invalid', 'Unsupported or malformed MastraCode message format');
    const tag = tagOf(content), timestamp = normalizeTimestamp(row.createdAt, normalizeTimestamp(t.createdAt, 0));
    if (tag === 'internal') { omitted++; continue; }
    if (tag === 'compaction') {
      const summary = portableText(content.parts.filter(p => p.type === 'text'));
      if (summary.trim()) rows.push({ type: 'compaction', summary, sourceBoundary: true, timestamp });
      continue;
    }
    const role = roleOf(row.role, row.type, content);
    if (role === 'user') {
      const text = userText(content.parts);
      omitted += content.parts.filter(p => p.type !== 'text' && p.type !== 'data-user-message').length;
      seenPrompt = !!text.trim();
      if (seenPrompt) { prompt ??= text; rows.push({ role, content: text, timestamp }); }
      continue;
    }
    if (role !== 'assistant' || !seenPrompt) { omitted++; continue; }
    let text: Record<string, unknown>[] = [];
    const flush = () => {
      const publicText = portableText(text);
      if (publicText.trim()) rows.push({ role, content: publicText, timestamp });
      text = [];
    };
    for (const part of content.parts) {
      if (part.type === 'text') { text.push(part); continue; }
      if (part.type === 'reasoning') { reasoning++; continue; }
      const invocation = part.toolInvocation;
      if (part.type !== 'tool-invocation' || !object(invocation) || !key(invocation.toolName) || !key(invocation.toolCallId)) {
        omitted++; continue;
      }
      flush();
      const id = `mastra-tool-${++call}`;
      rows.push({ role, tool_calls: [{ id, type: 'function',
        function: { name: invocation.toolName, arguments: object(invocation.args) ? invocation.args : {} } }], timestamp });
      if (invocation.state === 'result' && Object.hasOwn(invocation, 'result')) {
        rows.push({ role: 'tool', toolCallId: id, content: resultOf(invocation.result), isError: invocation.isError === true, timestamp });
      } else if (invocation.state === 'output-error' && typeof invocation.errorText === 'string') {
        rows.push({ role: 'tool', toolCallId: id, content: invocation.errorText, isError: true, timestamp });
      }
    }
    flush();
  }
  return { rows, omitted, reasoning, prompt };
}

export class MastraCodeAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'MastraCode';
  readonly vendor = 'Mastra';
  readonly storageKind = 'sqlite' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const defaultBase = platform() === 'darwin' ? home('Library/Application Support') : platform() === 'win32'
      ? process.env.APPDATA || home('AppData/Roaming') : process.env.XDG_DATA_HOME || home('.local/share');
    const configured = process.env.MASTRA_DB_PATH ||
      join(process.env.MASTRA_APP_DATA_DIR || join(defaultBase, agent), databaseName);
    const roots = await databases([configured, ...overrides]);
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of await databases(roots)) try {
      const db = openReadOnly(path);
      try {
        checkSchema(db);
        for (const row of db.prepare(`SELECT ${threadColumns} FROM mastra_threads`).iterate()) {
          const t = thread(row);
          if (!t) continue;
          sessions.push(describe(path, t, 0, firstPrompt(db, t)));
        }
      } finally { db.close(); }
    } catch { warning ??= 'A MastraCode database could not be inspected safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, previous = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.path ?? p.id, displayName: p.displayName, sourceRoot: s.sourcePath,
        sourceRoots: roots, existsOnDisk: !!p.path && (previous?.existsOnDisk ?? await isDirectory(p.path)),
        sessionCount: (previous?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(previous?.lastActiveAt ?? 0, s.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath;
    if (ref.agentId !== agent || !key(ref.sessionId) || !isAbsolute(path) || !isMastraCodeDatabase(path) ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== path || !(await lstat(path).catch(() => undefined))?.isFile()) {
      fail('invalid', 'Invalid MastraCode session reference');
    }
    const db = openReadOnly(path);
    try {
      checkSchema(db);
      const row = db.prepare(`SELECT ${threadColumns} FROM mastra_threads WHERE id=?`).get(ref.sessionId);
      const t = row && thread(row);
      if (!t) fail('missing', 'MastraCode thread is missing');
      if (ref.workspacePath !== undefined && ref.workspacePath !== cwdOf(t.projectPath)) fail('conflict', 'MastraCode thread workspace changed');
      const { rows, prompt, omitted, reasoning } = readArchive(db, t);
      if (!prompt) fail('missing', 'MastraCode thread has no public user text');
      const info = describe(path, t, 0, prompt);
      const source = await sessionFromRecords({ agent, id: t.id, path, cwd: info.workspacePath, title: info.title,
        created: info.createdAt, updated: info.updatedAt, rows,
        sourceHash: computeContentHash(JSON.stringify([t.resourceId, info.title, info.workspacePath, info.createdAt, info.updatedAt, rows, omitted, reasoning])),
        warnings: [note, ...(omitted ? [`${omitted} non-portable or runtime records were omitted.`] : [])] });
      return { ...source, droppedThinkingCount: reasoning };
    } finally { db.close(); }
  }
}
