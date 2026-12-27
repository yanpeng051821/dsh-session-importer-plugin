import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { cleanTitleText, computeContentHash, normalizeTimestamp, truncateTitle } from '../ir/normalize.ts';
import { fail, type CanonicalContextMessage, type CanonicalToolCall, type DiscoveredSession,
  type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { home } from './file-adapter.ts';
import { fromCwd, localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { isDirectory, readHeadLines, readJsonlFile, resolveExistingRoots } from './utils.ts';

const dbName = 'sessions.db';
const maxBytes = 128 * 1024 * 1024;
const legacyLimit = 50 * 1024 * 1024;
const legacyName = /^[a-zA-Z0-9_-]{1,200}\.jsonl$/;
const isExport = (path: string) => /\.json$/i.test(path);
export const isGooseSessionPath = (path: string) => basename(path) === dbName || legacyName.test(basename(path)) || isExport(path);
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const stamp = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const pathOf = (value: unknown) => typeof value === 'string' && !value.includes('\0') && isAbsolute(value) ? value : undefined;

const title = (row: RecordData) => {
  const value = [row.name, row.description].find(text => typeof text === 'string' && text.trim());
  return value ? truncateTitle(cleanTitleText(value)) : '';
};
const time = (v: unknown, fallback = 0) => normalizeTimestamp(typeof v === 'string' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?$/.test(v)
  ? `${v.replace(' ', 'T')}Z` : v, fallback);

type Db = ReturnType<typeof openReadOnly>;
type Message = { role: 'user' | 'assistant'; time: number; content: unknown[]; meta: RecordData; explicit: boolean };

function schema(db: Db) {
  const s = columns(db, 'sessions'), m = columns(db, 'messages');
  if (!['id', 'working_dir', 'created_at', 'updated_at'].every(key => s.has(key)) ||
    !['id', 'session_id', 'role', 'content_json', 'created_timestamp'].every(key => m.has(key))) {
    fail('invalid', 'Unsupported Goose SQLite session schema');
  }
  const extra = ['name', 'description', 'session_type', 'project_id', 'parent_session_id', 'archived_at']
    .filter(key => s.has(key)).map(key => `s.${key}`);
  return { sessions: `SELECT ${['s.id', 's.working_dir', 's.created_at', 's.updated_at', ...extra].join(',')} FROM sessions s`,
    visibility: m.has('metadata_json') ? 'metadata_json' : 'NULL' };
}

function json(value: unknown) {
  if (typeof value !== 'string') fail('invalid', 'Malformed Goose message JSON');
  try { return JSON.parse(value) as unknown; }
  catch { fail('invalid', 'Malformed Goose message JSON'); }
}

function message(role: unknown, timestamp: unknown, content: unknown, meta: unknown): Message {
  if ((role !== 'user' && role !== 'assistant') || !Array.isArray(content)) fail('invalid', 'Unsupported Goose message shape');
  if (meta != null && (!object(meta) || typeof meta.userVisible !== 'boolean' || typeof meta.agentVisible !== 'boolean' ||
    ['compactionSummary', 'turnContext', 'hideResponse'].some(key => Object.hasOwn(meta, key) && typeof meta[key] !== 'boolean'))) {
    fail('invalid', 'Malformed Goose message visibility');
  }
  return { role, time: time(timestamp), content, meta: object(meta) ? meta : {}, explicit: meta != null };
}

function audience(block: RecordData, role: 'user' | 'assistant') {
  const roles = block.annotations?.audience;
  return roles == null || Array.isArray(roles) && roles.includes(role);
}

function text(content: unknown[], view: 'archive' | 'active') {
  return portableText(content.flatMap(block => object(block) && block.type === 'text' && typeof block.text === 'string' &&
    audience(block, 'user') && (view === 'archive' || audience(block, 'assistant')) ? [block.text] : []).join(''));
}

function request(block: RecordData): Omit<CanonicalToolCall, 'resultText' | 'isError'> | undefined {
  const data = block.toolCall?.value;
  if (block.toolCall?.status !== 'success' || !object(data) || typeof data.name !== 'string' || !data.name.trim() ||
    typeof block.id !== 'string' || !block.id) return;
  const args = data.arguments;
  return { callId: block.id, name: data.name, argumentsJson: JSON.stringify(args == null ? {} : object(args) ? args : { value: args }) };
}

function response(block: RecordData, view: 'archive' | 'active'): Extract<CanonicalContextMessage, { role: 'tool' }> | undefined {
  if (typeof block.id !== 'string' || !block.id || !object(block.toolResult)) return;
  const result = block.toolResult;
  if (result.status === 'error') {
    const detail = portableText(result.error_data?.message ?? result.error);
    if (detail) return { role: 'tool', callId: block.id, text: detail, isError: true };
  } else if (result.status === 'success') {
    const raw = result.value;
    const content = Array.isArray(raw) ? raw : raw?.content;
    if (!Array.isArray(content)) return;
    const output: string[] = [];
    for (const part of content) {
      if (!object(part) || !audience(part, 'user') || (view === 'active' && !audience(part, 'assistant'))) continue;
      if (part.type === 'text' && typeof part.text === 'string') output.push(part.text);
      else if (part.type === 'resource' && typeof part.resource?.text === 'string') output.push(part.resource.text);
    }
    return { role: 'tool', callId: block.id, text: portableText(output.join('\n')), isError: raw?.isError === true };
  }
}

function blocks(row: Message, view: 'archive' | 'active') {
  const calls: NonNullable<ReturnType<typeof request>>[] = [];
  const results: NonNullable<ReturnType<typeof response>>[] = [];
  let unknown = false, omitted = 0;
  for (const part of row.content) {
    if (!object(part)) { unknown = true; continue; }
    if (part.type === 'toolRequest') {
      const call = request(part);
      if (call && row.role === 'assistant') calls.push(call);
      else unknown = true;
    } else if (part.type === 'toolResponse') {
      const result = response(part, view);
      if (result && row.role === 'user') results.push(result);
      else unknown = true;
    } else if (part.type === 'text' && typeof part.text === 'string') {
      if (!audience(part, 'user') || (view === 'active' && !audience(part, 'assistant'))) omitted++;
    } else if (['image', 'document', 'thinking', 'redactedThinking', 'reasoning', 'systemNotification', 'conversationCompacted'].includes(part.type)) omitted++;
    else unknown = true;
  }
  return { calls, results, unknown, omitted, text: text(row.content, view) };
}

const summaryOf = (row: Message) => row.meta.compactionSummary === true && row.meta.userVisible === false &&
  row.role === 'user' && row.content.length > 0 && row.content.every(part =>
    object(part) && part.type === 'text' && typeof part.text === 'string' && audience(part, 'assistant'))
  ? portableText(row.content.map(part => (part as RecordData).text).join('')).trim() : '';
const isPrompt = (row: Message) => row.role === 'user' && row.meta.turnContext !== true && row.meta.hideResponse !== true &&
  row.meta.compactionSummary !== true && !row.content.some(part => object(part) &&
    ['toolResponse', 'toolRequest', 'actionRequired'].includes(part.type)) && !!text(row.content, 'archive').trim();

function archiveRows(messages: Message[]) {
  const rows: RecordData[] = [], callIds = new Set<string>(), resultIds = new Set<string>();
  let started = false;
  for (const row of messages) {
    const summary = summaryOf(row);
    if (summary) { rows.push({ type: 'compaction', sourceBoundary: true, summary, timestamp: row.time }); continue; }
    if (row.meta.userVisible === false || row.meta.turnContext === true || row.meta.hideResponse === true || row.meta.compactionSummary === true) continue;
    const prompt = isPrompt(row);
    started ||= prompt;
    if (!started) continue;
    const parsed = blocks(row, 'archive');
    const calls = parsed.calls.flatMap(call => {
      if (callIds.has(call.callId)) fail('invalid', 'Duplicate Goose tool call identity');
      callIds.add(call.callId);
      return [{ id: call.callId, type: 'function', function: { name: call.name, arguments: call.argumentsJson } }];
    });
    for (const result of parsed.results) if (callIds.has(result.callId) && !resultIds.has(result.callId)) {
      rows.push({ role: 'tool', toolCallId: result.callId, content: result.text, isError: result.isError, timestamp: row.time });
      resultIds.add(result.callId);
    }
    if (row.role === 'user' ? prompt : parsed.text.trim() || calls.length) {
      rows.push({ role: row.role, content: parsed.text, toolCalls: calls, timestamp: row.time });
    }
  }
  return rows;
}

function activeWindow(rows: Message[]) {
  if (!rows.every(row => row.explicit)) return;
  const summaries = rows.filter(row => row.meta.agentVisible === true && row.meta.compactionSummary === true);
  if (summaries.length > 1) return;
  const boundary = summaries[0];
  if (boundary && (rows.slice(0, rows.indexOf(boundary)).some(row => row.meta.agentVisible === true) || !summaryOf(boundary))) return;
  let previous: Message | undefined;
  for (let i = boundary ? rows.indexOf(boundary) - 1 : -1; i >= 0; i--) {
    const row = rows[i]!;
    if (row.meta.userVisible === true && isPrompt(row)) { previous = row; break; }
  }
  const messages: CanonicalContextMessage[] = [];
  let omitted = 0, reissued = false, publicTail = false;
  for (const row of rows) {
    if (row.meta.agentVisible !== true) continue;
    if (row === boundary) {
      messages.push({ role: 'user', text: `[Imported Goose conversation summary]\n\n${summaryOf(row)}` });
      continue;
    }
    if (row.meta.turnContext || row.meta.hideResponse) { omitted++; continue; }
    if (row.meta.userVisible !== true) {
      // The native compactor reissues a user prompt without making a second history turn.
      if (!publicTail && !reissued && previous && isPrompt(row) &&
        row.content.every(item => object(item) && ['text', 'image', 'document'].includes(item.type)) &&
        text(previous.content, 'active') === text(row.content, 'active')) {
        const projected = text(row.content, 'active');
        if (projected.trim()) { messages.push({ role: 'user', text: projected }); reissued = true; continue; }
      }
      omitted++;
      continue;
    }
    publicTail = true;
    const parsed = blocks(row, 'active');
    if (parsed.unknown || row.role === 'user' && parsed.text.trim() && parsed.results.length) return;
    omitted += parsed.omitted;
    messages.push(...parsed.results);
    if (row.role === 'assistant' && (parsed.text.trim() || parsed.calls.length)) {
      messages.push({ role: 'assistant', text: parsed.text, calls: parsed.calls });
    } else if (row.role === 'user' && parsed.text.trim()) messages.push({ role: 'user', text: parsed.text });
  }
  return portableSnapshot(messages, omitted, 'native-resume');
}

function legacyHeader(value: unknown, id: string): value is RecordData {
  return object(value) && typeof value.description === 'string' &&
    (typeof value.working_dir === 'string' || typeof value.created_at === 'string' || object(value.extension_data)) &&
    (value.id === undefined || value.id === id) && value.role === undefined;
}

async function readExport(path: string) {
  if (await realpath(path) !== path) fail('invalid', 'Goose export requires a regular, non-linked file');
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile()) fail('invalid', 'Goose export requires a regular file');
    if (before.size > BigInt(legacyLimit)) fail('too-large', 'Goose export exceeds 50 MiB');
    const data = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < data.length;) {
      const { bytesRead } = await fd.read(data, offset, data.length - offset, offset);
      if (!bytesRead) fail('conflict', 'Goose export changed while reading');
      offset += bytesRead;
    }
    const after = await lstat(path, { bigint: true }).catch(() => undefined);
    if (!after || stamp(before) !== stamp(after) || stamp(before) !== stamp(await fd.stat({ bigint: true })) ||
        await realpath(path) !== path) fail('conflict', 'Goose export changed while reading');
    const row = json(new TextDecoder('utf-8', { fatal: true }).decode(data));
    if (!object(row) || typeof row.id !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(row.id) ||
        typeof row.name !== 'string' && typeof row.description !== 'string' || typeof row.working_dir !== 'string' ||
        !time(row.created_at) || !time(row.updated_at) || row.session_type === 'hidden' ||
        row.conversation !== null && !Array.isArray(row.conversation) || !Number.isSafeInteger(row.message_count)) {
      fail('invalid', 'Unsupported Goose session export');
    }
    const messages: Message[] = (row.conversation ?? []).map((m: unknown) => {
      if (!object(m) || !object(m.metadata)) fail('invalid', 'Unsupported Goose export message');
      return message(m.role, m.created, m.content, m.metadata);
    });
    if (row.message_count !== messages.filter(m => m.meta.userVisible === true).length) {
      fail('invalid', 'Goose export visible message count does not match its conversation');
    }
    return { row, messages, bytes: data.length, hash: createHash('sha256').update(data).digest('hex') };
  } finally { await fd.close(); }
}

function candidate(path: string, row: RecordData, data: { sizeBytes?: number; updated?: number; readable: boolean }): DiscoveredSession {
  const agentId = 'goose', key = typeof row.project_id === 'string' && row.project_id.trim() ? row.project_id : undefined;
  const exported = isExport(path), originalCwd = pathOf(row.working_dir), cwd = exported ? undefined : originalCwd;
  const profile = exported ? path : dirname(path), createdAt = time(row.created_at);
  const parent = typeof row.parent_session_id === 'string' && row.parent_session_id && row.parent_session_id !== row.id
    ? row.parent_session_id : undefined;
  const discovered = fromCwd({ agentId, sessionId: row.id, sourcePath: path, sourceProfile: profile, workspacePath: cwd,
    title: title(row) || row.id, createdAt, updatedAt: time(row.updated_at, data.updated ?? createdAt),
    sizeBytes: data.sizeBytes ?? 0, bodyAvailable: data.readable,
    ...(parent ? { parentSessionId: parent, relation: row.session_type === 'sub_agent' ? 'subagent' : 'child' } : {}) });
  const group = key ? localProject(agentId, 'native', JSON.stringify([profile, key]), null, originalCwd ? basename(originalCwd) : key) :
    cwd ? localProject(agentId, 'cwd', JSON.stringify([profile, cwd]), cwd) :
      localProject(agentId, 'fallback', profile, null, exported ? 'Goose exports' : basename(profile));
  return { ...discovered, archived: row.archived_at != null, project: group, projectSource: group.projectSource };
}

function defaultDirs() {
  if (process.env.GOOSE_PATH_ROOT && isAbsolute(process.env.GOOSE_PATH_ROOT)) return [join(process.env.GOOSE_PATH_ROOT, 'data', 'sessions')];
  return [join(process.env.XDG_DATA_HOME || home('.local/share'), 'goose/sessions'),
    home('Library/Application Support/Block/goose/sessions'),
    ...(process.env.APPDATA ? [join(process.env.APPDATA, 'Block', 'goose', 'data', 'sessions')] : [])];
}

async function storePaths(roots: readonly string[]) {
  const result = new Set<string>();
  for (const root of roots) {
    const info = await lstat(root).catch(() => undefined);
    if (info?.isFile() && isGooseSessionPath(root)) { result.add(root); continue; }
    if (!info?.isDirectory()) continue;
    for (const dir of [root, join(root, 'sessions'), join(root, 'data', 'sessions')]) {
      if (!(await lstat(dir).catch(() => undefined))?.isDirectory()) continue;
      for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        if (entry.isFile() && (entry.name === dbName || legacyName.test(entry.name))) result.add(join(dir, entry.name));
      }
    }
  }
  return [...result];
}

export class GooseAdapter implements ProviderAdapter {
  readonly id = 'goose';
  readonly displayName = 'Goose';
  readonly vendor = 'Block';
  readonly storageKind = 'sqlite' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'Goose native SQLite and legacy JSONL. The portable continuation uses verified on-disk visibility.';

  async detect(overrides: string[] = []) {
    const roots = await storePaths(await resolveExistingRoots([...defaultDirs(), ...overrides], true));
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind,
      detected: roots.length > 0, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of await storePaths(roots)) {
      if (isExport(path)) {
        try {
          const { row, messages, bytes } = await readExport(path);
          sessions.push(candidate(path, row, { readable: messages.some(m => m.meta.userVisible !== false && isPrompt(m)), sizeBytes: bytes }));
        } catch { warning ??= 'A Goose export could not be read safely.'; }
        continue;
      }
      if (basename(path) !== dbName) {
        try {
          const info = await lstat(path);
          const [head, ...sample] = await readHeadLines(path);
          const id = basename(path, '.jsonl'), header: unknown = JSON.parse(head ?? '');
          if (legacyHeader(header, id)) {
            const readable = info.size <= legacyLimit && (sample.some(line => {
              try {
                const row = JSON.parse(line);
                return object(row) && row.metadata?.userVisible !== false &&
                  isPrompt(message(row.role, row.created, row.content, row.metadata));
              } catch { return false; }
            }) || (info.size > 128 * 1024 && sample.length > 0));
            sessions.push(candidate(path, { ...header, id }, { readable, updated: Math.floor(info.mtimeMs), sizeBytes: info.size }));
          }
        } catch { /* Other transcripts remain discoverable. */ }
        continue;
      }
      try {
        const db = openReadOnly(path);
        try {
          const s = schema(db);
          const body = db.prepare(`SELECT 1 FROM messages WHERE session_id=? AND role='user' AND
            CASE WHEN json_valid(content_json) AND (${s.visibility} IS NULL OR json_valid(${s.visibility})) THEN
              json_type(content_json)='array' AND
              COALESCE(json_extract(${s.visibility}, '$.userVisible'), 1) = 1 AND
              NOT COALESCE(json_extract(${s.visibility}, '$.compactionSummary'), 0) AND
              NOT COALESCE(json_extract(${s.visibility}, '$.turnContext'), 0) AND
              NOT COALESCE(json_extract(${s.visibility}, '$.hideResponse'), 0) AND
              NOT EXISTS (SELECT 1 FROM json_each(content_json) b WHERE CASE WHEN b.type='object' THEN
                json_extract(b.value, '$.type') IN ('toolRequest','toolResponse','actionRequired') ELSE 0 END) AND
              EXISTS (SELECT 1 FROM json_each(content_json) b WHERE CASE WHEN b.type='object' THEN
                json_extract(b.value, '$.type')='text' AND trim(COALESCE(json_extract(b.value, '$.text'), '')) <> '' AND
                (json_extract(b.value, '$.annotations.audience') IS NULL OR EXISTS (
                  SELECT 1 FROM json_each(b.value, '$.annotations.audience') a WHERE a.value='user'))
                ELSE 0 END)
            ELSE 0 END LIMIT 1`);
          for (const row of db.prepare(s.sessions).iterate()) if (typeof row.id === 'string' && row.id && row.session_type !== 'hidden') {
            sessions.push(candidate(path, row, { readable: !!body.get(row.id) }));
          }
        } finally { db.close(); }
      } catch { warning = 'A Goose database did not have a readable session schema.'; }
    }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const id = s.project?.id ?? 'unassigned', path = s.project?.path ?? '';
      const prior = groups.get(id);
      groups.set(id, { agentId: this.id, id, path, displayName: s.project?.displayName ?? 'Unassigned',
        sourceRoot: roots[0]!, sourceRoots: roots, existsOnDisk: !!path && (prior?.existsOnDisk ?? await isDirectory(path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, s.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => (s.project?.id ?? 'unassigned') === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath;
    if (ref.agentId !== this.id || ref.sourceProfile !== undefined && ref.sourceProfile !== (isExport(path) ? path : dirname(path))) {
      fail('conflict', 'Goose source identity differs');
    }
    let metadata: RecordData, messages: Message[], legacyUpdate = 0, exportHash: string | undefined;
    if (basename(path) === dbName) {
      const db = openReadOnly(path);
      try {
        const s = schema(db);
        const session = db.prepare(`${s.sessions} WHERE s.id=?`).get(ref.sessionId);
        if (!session || session.session_type === 'hidden') fail('missing', 'Goose session is not in this public catalog');
        metadata = session;
        const bound = db.prepare(`SELECT COUNT(*) AS n, SUM(length(CAST(content_json AS BLOB))+
          COALESCE(length(CAST(${s.visibility} AS BLOB)),0)) AS size FROM messages WHERE session_id=?`).get(ref.sessionId);
        if (Number(bound?.size) > maxBytes || Number(bound?.n) > 1_000_000) fail('too-large', 'Goose session exceeds the read limit');
        messages = [];
        for (const row of db.prepare(`SELECT role,content_json,created_timestamp,${s.visibility} AS meta FROM messages
          WHERE session_id=? ORDER BY created_timestamp,id`).iterate(ref.sessionId)) {
          if (row.role === 'user' || row.role === 'assistant') messages.push(message(row.role, row.created_timestamp,
            json(row.content_json), row.meta === null ? null : json(row.meta)));
        }
      } finally { db.close(); }
    } else if (isExport(path)) {
      const exported = await readExport(path);
      if (exported.row.id !== ref.sessionId) fail('conflict', 'Goose export session identity differs');
      metadata = exported.row;
      messages = exported.messages;
      exportHash = exported.hash;
    } else {
      if (!legacyName.test(basename(path)) || basename(path, '.jsonl') !== ref.sessionId) fail('conflict', 'Goose session identity differs');
      const before = await lstat(path, { bigint: true });
      if (!before.isFile()) fail('invalid', 'Goose legacy history is not a regular file');
      const { rows, malformedLines } = await readJsonlFile(path, legacyLimit);
      if (malformedLines) fail('invalid', 'Goose legacy JSONL has malformed records');
      if (!legacyHeader(rows[0], ref.sessionId)) fail('invalid', 'Unsupported Goose legacy transcript');
      if (stamp(before) !== stamp(await lstat(path, { bigint: true }))) fail('conflict', 'Goose legacy transcript changed while reading');
      metadata = { ...rows[0], id: ref.sessionId };
      legacyUpdate = Number(before.mtimeNs / 1_000_000n);
      messages = rows.slice(1).map(row => message(row.role, row.created, row.content, row.metadata));
    }
    const rows = archiveRows(messages);
    if (!rows.some(row => row.role === 'user')) fail('missing', 'Goose session has no readable public requests');
    const activeContext = basename(path) === dbName ? activeWindow(messages) : undefined;
    const info = candidate(path, metadata, { readable: true, updated: legacyUpdate });
    if (ref.workspacePath !== undefined && ref.workspacePath !== info.workspacePath) fail('conflict', 'Goose workspace changed; preview again');
    const archive = await sessionFromRecords({ agent: this.id, id: ref.sessionId, path, cwd: info.workspacePath,
      title: info.title, created: info.createdAt, updated: info.updatedAt, rows,
      sourceHash: exportHash ?? computeContentHash(JSON.stringify([rows, activeContext, info.title, info.workspacePath, info.createdAt,
        info.updatedAt, info.project?.id, info.parentSessionId, info.relation, info.archived])),
      warnings: activeContext ? [] : ['No verified Goose model window; continuation uses the saved public archive.'] });
    return { ...archive, ...(activeContext ? { activeContext } : {}),
      ...(info.parentSessionId ? { parentSessionId: info.parentSessionId, relation: info.relation } : {}) };
  }
}
