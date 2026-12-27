import { readFile, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { cleanTitleText, computeContentHash, normalizeTimestamp, truncateTitle } from '../ir/normalize.ts';
import { fail, type CanonicalContextMessage, type CanonicalToolCall, type DiscoveredSession,
  type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { home } from './file-adapter.ts';
import { fromCwd, localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const dbName = 'crush.db', catalogName = 'projects.json';
export const isCrushDatabase = (path: string) => basename(path) === dbName;
const limit = 128 * 1024 * 1024;
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const absolute = (v: unknown): v is string => typeof v === 'string' && !v.includes('\0') && isAbsolute(v);
type Db = ReturnType<typeof openReadOnly>;
type Store = { path: string; project?: string; ambiguous?: boolean };
type Message = { id: string; role: string; time: number; summary: boolean; finished: boolean; parts: unknown[] };

function globalData() {
  return process.env.CRUSH_GLOBAL_DATA ||
    (process.env.XDG_DATA_HOME ? join(process.env.XDG_DATA_HOME, 'crush') :
      process.platform === 'win32' ? join(process.env.LOCALAPPDATA || home('AppData/Local'), 'crush') : home('.local/share/crush'));
}

async function catalog(root: string) {
  try {
    const file = join(root, catalogName);
    const info = await stat(file);
    if (!info.isFile() || info.size > 4 * 1024 * 1024) return [];
    const data: unknown = JSON.parse(await readFile(file, 'utf8'));
    return object(data) && Array.isArray(data.projects)
      ? data.projects.filter(p => object(p) && absolute(p.path) && absolute(p.data_dir)) as Array<{ path: string; data_dir: string }>
      : [];
  } catch { return []; }
}

async function findStores(roots: readonly string[]) {
  const result = new Map<string, Store>();
  const add = async (path: string, project?: string) => {
    const [real] = await resolveExistingRoots([path], true);
    if (!real || !(await stat(real).catch(() => undefined))?.isFile()) return;
    const previous = result.get(real);
    if (previous?.ambiguous) return;
    const ambiguous = !!previous?.project && !!project && previous.project !== project;
    result.set(real, ambiguous ? { path: real, ambiguous } : { path: real, project: previous?.project ?? project });
  };
  for (const root of new Set(roots)) for (const entry of await catalog(root)) {
    await add(join(entry.data_dir, dbName), entry.path);
  }
  for (const root of roots) {
    if (isCrushDatabase(root)) {
      if (!(await resolveExistingRoots([root], true)).some(path => result.has(path))) {
        const parent = dirname(root);
        await add(root, basename(parent) === '.crush' ? dirname(parent) : undefined);
      }
      continue;
    }
    for (const path of [join(root, dbName), join(root, '.crush', dbName)]) {
      const [real] = await resolveExistingRoots([path], true);
      if (real && !result.has(real)) await add(path, path === join(root, '.crush', dbName) ? root :
        basename(root) === '.crush' ? dirname(root) : undefined);
    }
  }
  return [...result.values()];
}

function schema(db: Db) {
  const s = columns(db, 'sessions'), m = columns(db, 'messages');
  if (!['id', 'title', 'created_at', 'updated_at', 'parent_session_id'].every(key => s.has(key)) ||
    !['id', 'session_id', 'role', 'parts', 'created_at', 'finished_at'].every(key => m.has(key))) {
    fail('invalid', 'Unsupported Crush SQLite session schema');
  }
  return { hasSummary: s.has('summary_message_id'), marked: m.has('is_summary_message'),
    summaries: s.has('summary_message_id') ? 's.summary_message_id' : 'NULL AS summary_message_id' };
}

function partText(parts: unknown[]) {
  return portableText(parts.flatMap(part => object(part) && part.type === 'text' && object(part.data) &&
    part.data.hidden !== true && typeof part.data.text === 'string' ? [part.data.text] : []).join(''));
}

function decode(row: RecordData): Message {
  let parts: unknown;
  try { parts = typeof row.parts === 'string' ? JSON.parse(row.parts) : undefined; }
  catch { fail('invalid', 'Malformed Crush message parts'); }
  if (!Array.isArray(parts) || typeof row.id !== 'string' || typeof row.role !== 'string') fail('invalid', 'Malformed Crush message');
  return { id: row.id, role: row.role, time: normalizeTimestamp(row.created_at, 0), summary: row.summary === 1,
    finished: typeof row.finished_at === 'number' && row.finished_at > 0, parts };
}

function toolCall(part: RecordData): Omit<CanonicalToolCall, 'resultText' | 'isError'> | undefined {
  if (typeof part.id !== 'string' || !part.id || typeof part.name !== 'string' || !part.name ||
    typeof part.input !== 'string' || part.provider_executed === true) return;
  try { if (!object(JSON.parse(part.input))) return; } catch { return; }
  return { callId: part.id, name: part.name, argumentsJson: part.input };
}

function project(rows: Message[], summaryId: string | undefined, forContext: boolean) {
  const archive: RecordData[] = [], messages: CanonicalContextMessage[] = [];
  let omitted = 0, portable = true;
  for (const row of rows) {
    if (row.summary || (row.role === 'assistant' && row.id === summaryId)) {
      const summary = partText(row.parts);
      if (!forContext && row.role === 'assistant' && summary.trim()) {
        archive.push({ type: 'compaction', summary, sourceBoundary: true, timestamp: row.time });
      } else if (forContext) portable = false;
      continue;
    }
    if (row.role === 'system') { omitted++; continue; }
    const text = partText(row.parts);
    if (forContext && row.role === 'assistant' && !row.finished) portable = false;
    const calls: NonNullable<ReturnType<typeof toolCall>>[] = [];
    let nonPrompt = false;
    for (const part of row.parts) {
      if (!object(part) || !object(part.data)) { portable = false; continue; }
      const data = part.data;
      if (part.type === 'tool_call' && row.role === 'assistant') {
        const call = toolCall(data);
        if (call) calls.push(call);
        if (!call || data.finished !== true) portable = false;
      } else if (part.type === 'tool_result' && row.role === 'tool' && typeof data.tool_call_id === 'string' &&
        data.tool_call_id && typeof data.content === 'string') {
        const result = portableText(data.content);
        archive.push({ role: 'tool', toolCallId: data.tool_call_id, content: result, timestamp: row.time, isError: data.is_error === true });
        messages.push({ role: 'tool', callId: data.tool_call_id, text: result, isError: data.is_error === true });
      } else if (part.type === 'text' && typeof data.text === 'string') {
        if (data.hidden === true || data.context) omitted++;
        if (data.hidden !== undefined && typeof data.hidden !== 'boolean') portable = false;
      } else if (part.type === 'finish') continue;
      else if (['reasoning', 'image_url', 'binary'].includes(part.type)) omitted++;
      else if (part.type === 'shell_command' || part.type === 'sub_agent_report') {
        nonPrompt = true;
        portable = false;
      } else portable = false;
    }
    if (row.role === 'user' && !nonPrompt && text.trim()) {
      archive.push({ role: 'user', content: text, timestamp: row.time });
      messages.push({ role: 'user', text });
    } else if (row.role === 'assistant' && (text.trim() || calls.length)) {
      archive.push({ role: 'assistant', content: text, timestamp: row.time, toolCalls: calls.map(call =>
        ({ id: call.callId, type: 'function', function: { name: call.name, arguments: call.argumentsJson } })) });
      messages.push({ role: 'assistant', text, calls });
    } else if (!['user', 'assistant', 'tool'].includes(row.role)) portable = false;
  }
  return { archive, messages, portable, omitted };
}

function activeWindow(rows: Message[], summaryId: string | undefined, layout: ReturnType<typeof schema>) {
  if (!layout.hasSummary) return;
  const index = summaryId ? rows.findIndex(row => row.id === summaryId) : -1;
  const anchor = index >= 0 ? rows[index] : undefined;
  const summary = anchor ? partText(anchor.parts) : '';
  if (summaryId && (!anchor || (layout.marked && !anchor.summary) || anchor.role !== 'assistant' || !anchor.finished || !summary.trim() ||
    anchor.parts.some(part => !object(part) || !['text', 'reasoning', 'finish'].includes(part.type)))) return;
  const tail = project(rows.slice(index + 1), undefined, true);
  if (!tail.portable) return;
  return portableSnapshot([
    ...(summary ? [{ role: 'user' as const, text: `[Imported Crush conversation summary]\n\n${summary}` }] : []), ...tail.messages,
  ], tail.omitted, 'native-resume');
}

function summary(store: Store, row: RecordData, readable: boolean): DiscoveredSession {
  const base = fromCwd({ agentId: 'crush', sessionId: row.id, sourcePath: store.path, sourceProfile: store.path, workspacePath: store.project,
    title: truncateTitle(cleanTitleText(typeof row.title === 'string' ? row.title : '')) || row.id,
    createdAt: normalizeTimestamp(row.created_at, 0), updatedAt: normalizeTimestamp(row.updated_at, 0),
    sizeBytes: 0, bodyAvailable: readable,
    ...(typeof row.parent_session_id === 'string' && row.parent_session_id ? { parentSessionId: row.parent_session_id, relation: 'subagent' } : {}),
  }, localProject('crush', 'fallback', store.path, null, basename(dirname(store.path))));
  return store.project ? { ...base, projectSource: 'native',
    project: localProject('crush', 'native', JSON.stringify([store.path, store.project]), store.project) } : base;
}

export class CrushAdapter implements ProviderAdapter {
  readonly id = 'crush';
  readonly displayName = 'Crush';
  readonly vendor = 'Charm';
  readonly storageKind = 'sqlite' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'Project-local SQLite and registered project catalogs. Continuation uses the saved summary reference.';

  async detect(overrides: string[] = []) {
    const paths = await resolveExistingRoots([globalData(), process.env.CRUSH_DATA_DIR ?? '', ...overrides], true);
    const stores = await findStores(paths);
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind,
      detected: stores.length > 0, roots: stores.length ? paths : [] };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const store of await findStores(roots)) {
      try {
        const db = openReadOnly(store.path);
        try {
          const s = schema(db);
          const visible = db.prepare(`SELECT 1 FROM messages WHERE session_id=? AND role='user' AND
            ${s.marked ? 'NOT coalesce(is_summary_message,0) AND' : ''}
            CASE WHEN json_valid(parts) THEN json_type(parts)='array' AND
              NOT EXISTS(SELECT 1 FROM json_each(parts) b WHERE CASE WHEN b.type='object' THEN
                json_extract(b.value,'$.type') IN ('shell_command','sub_agent_report') ELSE 0 END)
              AND EXISTS(SELECT 1 FROM json_each(parts) b WHERE CASE WHEN b.type='object' THEN
                json_extract(b.value,'$.type')='text' AND NOT COALESCE(json_extract(b.value,'$.data.hidden'),0) AND
                json_type(b.value,'$.data.text')='text' AND trim(json_extract(b.value,'$.data.text'), char(9,10,13,32))<>''
                ELSE 0 END) ELSE 0 END LIMIT 1`);
          for (const row of db.prepare(`SELECT s.id,s.title,s.created_at,s.updated_at,s.parent_session_id,${s.summaries}
            FROM sessions s`).iterate()) if (typeof row.id === 'string' && row.id) {
            sessions.push(summary(store, row, !!visible.get(row.id)));
          }
        } finally { db.close(); }
      } catch { warning = 'A Crush project database did not have a readable session schema.'; }
    }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const project = s.project!, prior = groups.get(project.id), path = project.path ?? '';
      groups.set(project.id, { agentId: this.id, id: project.id, path, displayName: project.displayName,
        sourceRoot: s.sourcePath, sourceRoots: roots, existsOnDisk: !!path && (prior?.existsOnDisk ?? await isDirectory(path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, s.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    if (!isCrushDatabase(ref.sourcePath)) fail('invalid', 'Crush requires a project crush.db file');
    if (ref.agentId !== this.id || ref.sourceProfile !== undefined && ref.sourceProfile !== ref.sourcePath) {
      fail('conflict', 'Crush source identity changed; preview again');
    }
    const store = (await findStores([globalData(), ref.sourcePath])).find(s => s.path === ref.sourcePath);
    if (store?.project && ref.workspacePath !== undefined && store.project !== ref.workspacePath) {
      fail('conflict', 'Crush project registration changed; refresh the local index');
    }
    const db = openReadOnly(ref.sourcePath);
    try {
      const s = schema(db);
      const row = db.prepare(`SELECT s.id,s.title,s.created_at,s.updated_at,s.parent_session_id,${s.summaries}
        FROM sessions s WHERE s.id=?`).get(ref.sessionId);
      if (!row) fail('missing', 'Crush session is not in this project database');
      const bounds = db.prepare(`SELECT COUNT(*) AS n,SUM(length(CAST(parts AS BLOB))) AS bytes FROM messages WHERE session_id=?`).get(ref.sessionId);
      if (Number(bounds?.n) > 1_000_000 || Number(bounds?.bytes) > limit) fail('too-large', 'Crush session exceeds the read limit');
      const stored: Message[] = [];
      for (const r of db.prepare(`SELECT id,role,parts,created_at,finished_at,${s.marked ? 'is_summary_message' : '0'} AS summary
        FROM messages WHERE session_id=? ORDER BY created_at,rowid`).iterate(ref.sessionId)) stored.push(decode(r));
      const summaryId = typeof row.summary_message_id === 'string' && row.summary_message_id ? row.summary_message_id : undefined;
      const archived = project(stored, s.marked ? undefined : summaryId, false).archive;
      if (!archived.some(item => item.role === 'user')) fail('missing', 'Crush session has no readable public prompts');
      const activeContext = activeWindow(stored, summaryId, s);
      const info = summary({ path: ref.sourcePath, project: store?.project ??
        (!store?.ambiguous && absolute(ref.workspacePath) ? ref.workspacePath : undefined) }, row, true);
      const session = await sessionFromRecords({ agent: this.id, id: ref.sessionId, path: ref.sourcePath, cwd: info.workspacePath,
        title: info.title, created: info.createdAt, updated: info.updatedAt, rows: archived,
        sourceHash: computeContentHash(JSON.stringify([archived, activeContext, summaryId, info.title, info.workspacePath,
          info.createdAt, info.updatedAt, info.parentSessionId])),
        warnings: activeContext ? [] : ['No verified Crush model window; continuation uses the saved public archive.'] });
      return { ...session, ...(activeContext ? { activeContext } : {}),
        ...(info.parentSessionId ? { parentSessionId: info.parentSessionId, relation: info.relation } : {}) };
    } finally { db.close(); }
  }
}
