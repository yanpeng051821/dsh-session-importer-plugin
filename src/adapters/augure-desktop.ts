import { lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { computeContentHash, normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, ImporterError, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const agent = 'augure-desktop', displayName = 'Augure Desktop', vendor = 'Augure';
const note = 'Augure Desktop v26 SQLite archive. No verified native model window.';
const maxBytes = 64 * 1024 * 1024;
const internalPrompt = /^(?:\[CONTEXT (?:SUMMARY\]|COMPACTION [-\u2013\u2014] REFERENCE ONLY\])|\[STILL IN PROGRESS [-\u2013\u2014] )/;
const object = (value: unknown): value is RecordData => !!value && typeof value === 'object' && !Array.isArray(value);
const string = (value: unknown) => typeof value === 'string' && value.trim() && !value.includes('\0') ? value : undefined;
const title = (value: unknown) => titleCandidateFromUserText(string(value));
export const isAugureDesktopDatabase = (path: string) => basename(path) === 'state.db';

async function databases(roots: readonly string[]) {
  const paths = await resolveExistingRoots(roots, true);
  const found = new Set<string>();
  for (const root of paths) {
    const path = isAugureDesktopDatabase(root) ? root : join(basename(root) === 'sessions' ? dirname(root) : root, 'state.db');
    if ((await lstat(path).catch(() => undefined))?.isFile()) found.add(path);
  }
  return [...found];
}

function schema(db: ReturnType<typeof openReadOnly>) {
  const s = columns(db, 'sessions'), m = columns(db, 'messages');
  if (!['id', 'source', 'parent_session_id', 'started_at', 'title'].every(col => s.has(col)) ||
      !['id', 'session_id', 'role', 'content', 'timestamp', 'tool_calls', 'tool_call_id'].every(col => m.has(col)) ||
      ['active', 'compacted', '_compressed_summary', 'display_kind', 'display_metadata'].some(col => m.has(col))) {
    fail('invalid', 'Unsupported Augure Desktop database layout');
  }
  if (!columns(db, 'schema_version').has('version')) fail('invalid', 'Unsupported Augure Desktop database version');
  const versions = db.prepare('SELECT version FROM schema_version LIMIT 2').all();
  if (versions.length !== 1 || versions[0]?.version !== 26) fail('invalid', 'Unsupported Augure Desktop database version');
  const select = (available: Set<string>, fields: string[]) =>
    fields.map(col => available.has(col) ? col : `NULL AS ${col}`).join(',');
  return {
    sessions: 'id,source,parent_session_id,started_at,title,' + select(s, ['ended_at', 'last_activity_at', 'cwd', 'archived']),
    messages: 'id,role,timestamp,CAST(content AS BLOB) AS content,tool_call_id,CAST(tool_calls AS BLOB) AS tool_calls,' +
      select(m, ['tool_name']),
    publicSessions: `source<>'tool' ${s.has('hidden') ? 'AND COALESCE(hidden,0)=0' : ''}`,
  };
}

function decode(value: unknown) {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(value); } catch { return ''; }
  }
  return '';
}

function parse(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

function publicText(value: unknown) {
  const text = decode(value);
  if (!text.startsWith('\0json:')) return portableText(text);
  const blocks = parse(text.slice(6));
  return portableText(Array.isArray(blocks) ? blocks.filter(b => object(b) && !b.thought && !b.thoughtSignature &&
    ['text', 'input_text', 'output_text'].includes(b.type) && typeof b.text === 'string') : blocks);
}

function publicPrompt(value: unknown) {
  const text = publicText(value);
  return internalPrompt.test(text.trimStart()) ? '' : text;
}

function metadata(path: string, row: RecordData, prompt?: string): DiscoveredSession {
  const profile = dirname(path), savedCwd = string(row.cwd);
  const cwd = savedCwd && isAbsolute(savedCwd) ? savedCwd : undefined;
  const source = string(row.source) ?? 'desktop';
  const projectSource = cwd ? 'cwd' : 'fallback';
  const project = localProject(agent, projectSource, JSON.stringify([profile, cwd ?? source]), cwd ?? null,
    cwd ? undefined : source === 'desktop' ? displayName : `${displayName}: ${source}`);
  const parent = string(row.parent_session_id);
  return { agentId: agent, sessionId: row.id, sourcePath: path, sourceProfile: profile, project, projectSource, workspacePath: cwd,
    title: title(row.title) ?? title(prompt) ?? row.id, createdAt: normalizeTimestamp(row.started_at, 0),
    updatedAt: normalizeTimestamp(row.last_activity_at ?? row.ended_at ?? row.started_at, 0), sizeBytes: 0,
    bodyAvailable: !!prompt, archived: row.archived === 1,
    ...(parent && parent !== row.id ? { parentSessionId: parent, relation: source === 'subagent' ? 'subagent' : 'child' } : {}) };
}

function projectRows(rows: Iterable<RecordData>) {
  const history: RecordData[] = [], pending = new Map<string, { id: string; name: string }>();
  let omitted = 0, sawUser = false;
  for (const row of rows) {
    const text = row.role === 'user' ? publicPrompt(row.content) : publicText(row.content);
    if (row.role === 'user') {
      pending.clear();
      if (!text.trim()) continue;
      sawUser = true;
      history.push({ role: 'user', content: text, timestamp: row.timestamp });
    } else if (row.role === 'assistant' && sawUser) {
      const raw = parse(decode(row.tool_calls));
      const calls: RecordData[] = [];
      if (Array.isArray(raw)) for (const call of raw) {
        const callId = object(call) && string(call.id), fn = object(call) ? call.function : undefined;
        const name = object(fn) && string(fn.name), args = object(fn) && typeof fn.arguments === 'string' ? fn.arguments : undefined;
        if (!callId || !name || call.type !== 'function' || args === undefined || !object(parse(args)) || pending.has(callId)) continue;
        const id = `augure-${row.id}-${calls.length}`;
        pending.set(callId, { id, name });
        calls.push({ type: 'function', id, function: { name, arguments: args } });
      }
      if (text.trim() || calls.length) history.push({ role: 'assistant', content: text, timestamp: row.timestamp, tool_calls: calls });
    } else if (row.role === 'tool') {
      const id = string(row.tool_call_id), toolName = string(row.tool_name), call = id && pending.get(id);
      if (!id || !call || toolName && toolName !== call.name) { omitted++; continue; }
      pending.delete(id);
      history.push({ role: 'tool', toolCallId: call.id, content: text, timestamp: row.timestamp });
    }
  }
  if (!sawUser) fail('missing', 'Augure Desktop session has no readable user turns');
  return { history, omitted };
}

export class AugureDesktopAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = displayName;
  readonly vendor = vendor;
  readonly storageKind = 'sqlite' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const defaultRoot = process.platform === 'win32'
      ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'augure-desktop') : join(homedir(), '.augure-desktop');
    const defaults = (await lstat(defaultRoot).catch(() => undefined))?.isDirectory() ? [defaultRoot] : [];
    const roots = (await databases([process.env.AUGURE_DESKTOP_DIR ?? '', ...defaults, ...overrides])).filter(path => {
      try {
        const db = openReadOnly(path);
        try { schema(db); return true; } finally { db.close(); }
      } catch { return false; }
    });
    return { agentId: agent, displayName, vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of await databases(roots)) try {
      const db = openReadOnly(path);
      try {
        const layout = schema(db);
        const peek = db.prepare(`SELECT CAST(substr(CAST(content AS BLOB),1,65536) AS BLOB) AS text,
          length(CAST(content AS BLOB)) AS bytes FROM messages
          WHERE session_id=? AND role='user' AND length(content)>0 ORDER BY id LIMIT 25`);
        for (const row of db.prepare(`SELECT ${layout.sessions} FROM sessions WHERE ${layout.publicSessions}`).iterate()) {
          if (!string(row.id)) continue;
          let prompt: string | undefined;
          let uncertain = false, inspected = 0;
          for (const candidate of peek.iterate(row.id as string)) {
            if (++inspected > 24) { uncertain = true; break; }
            if (Number(candidate.bytes) > 65536) { uncertain = true; continue; }
            const text = publicPrompt(candidate.text);
            if (text.trim()) { prompt = text; break; }
          }
          sessions.push({ ...metadata(path, row, prompt), bodyAvailable: !!prompt || uncertain });
        }
      } finally { db.close(); }
    } catch { warning ??= 'An Augure Desktop database could not be inspected safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, old = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.path ?? p.id, displayName: p.displayName, sourceRoot: s.sourcePath,
        sourceRoots: roots, existsOnDisk: !!p.path && (old?.existsOnDisk ?? await isDirectory(p.path)),
        sessionCount: (old?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(old?.lastActiveAt ?? 0, s.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath;
    if (ref.agentId !== agent || !isAbsolute(path) || normalize(path) !== path || !isAugureDesktopDatabase(path) ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(path) || !(await lstat(path).catch(() => undefined))?.isFile()) {
      fail('invalid', 'Invalid Augure Desktop session reference');
    }
    try {
      const db = openReadOnly(path);
      try {
        const layout = schema(db);
        const row = db.prepare(`SELECT ${layout.sessions} FROM sessions WHERE id=? AND ${layout.publicSessions}`).get(ref.sessionId);
        if (!row) fail('missing', 'Augure Desktop session is not readable');
        const info = metadata(path, row);
        if (ref.workspacePath !== undefined && ref.workspacePath !== info.workspacePath) fail('conflict', 'Augure Desktop project changed');
        const where = "FROM messages WHERE session_id=? AND role IN ('user','assistant','tool')";
        const bounds = db.prepare(`SELECT COUNT(*) AS rows, SUM(COALESCE(length(CAST(content AS BLOB)),0)+
          COALESCE(length(CAST(tool_calls AS BLOB)),0)+COALESCE(length(tool_call_id),0)+128) AS bytes ${where}`).get(ref.sessionId);
        if (Number(bounds?.rows) > 250_000 || Number(bounds?.bytes) > maxBytes) fail('too-large', 'Augure Desktop session exceeds its read limit');
        const { history, omitted } = projectRows(db.prepare(`SELECT ${layout.messages} ${where} ORDER BY id`).iterate(ref.sessionId));
        const source = await sessionFromRecords({ agent, id: ref.sessionId, path, cwd: info.workspacePath, title: title(row.title),
          rows: history, created: info.createdAt, updated: info.updatedAt,
          sourceHash: computeContentHash(JSON.stringify([26, ref.sessionId, info.workspacePath, info.title, info.createdAt, info.updatedAt,
            info.archived, info.parentSessionId, info.relation, history, omitted])),
          warnings: omitted ? [note, `${omitted} tool results lacked a matching recorded call and were omitted.`] : [note] });
        return { ...source, parentSessionId: info.parentSessionId, relation: info.relation };
      } finally { db.close(); }
    } catch (error) {
      if (error instanceof ImporterError) throw error;
      fail('invalid', 'Augure Desktop database could not be read safely');
    }
  }
}
