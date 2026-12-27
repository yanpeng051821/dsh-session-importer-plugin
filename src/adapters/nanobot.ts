import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { inflateSync } from 'node:zlib';
import { cleanTitleText, isCodexSystemInjection, normalizeTimestamp, truncateTitle } from '../ir/normalize.ts';
import { fail, type CanonicalContextMessage, type DiscoveredSession, type ExternalSessionRef,
  type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { fromCwd, localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const dbName = 'sessions.sqlite3';
const marker = 'Continue the active task from the working-memory checkpoint above.';
const namespace = /^[0-9a-f]{32}$/;
const maxRecord = 16 * 1024 * 1024;
const maxSession = 64 * 1024 * 1024;
const object = (value: unknown): value is RecordData => !!value && typeof value === 'object' && !Array.isArray(value);
const id = (value: unknown): value is string => typeof value === 'string' && !!value && value.length <= 1024 && !value.includes('\0');

function decode(value: unknown, compressed = false) {
  let raw: string;
  if (typeof value === 'string' && Buffer.byteLength(value) <= maxRecord) raw = value;
  else if (compressed && value instanceof Uint8Array && value.length <= maxRecord) {
    try {
      // Node returns the stream and buffer for info:true.
      const result = inflateSync(value, { maxOutputLength: maxRecord, info: true }) as unknown as
        { engine: { bytesWritten: number }; buffer: Buffer };
      if (result.engine.bytesWritten !== value.length) fail('invalid', 'Invalid Nanobot compressed record');
      raw = new TextDecoder('utf-8', { fatal: true }).decode(result.buffer);
    } catch { fail('invalid', 'Invalid Nanobot compressed record'); }
  } else fail('invalid', 'Unsupported Nanobot record encoding');
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { fail('invalid', 'Invalid Nanobot JSON record'); }
  if (!object(parsed)) fail('invalid', 'Nanobot records must be objects');
  return { raw, parsed };
}

async function bytesOf(path: string, max: number) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const stamp = (s: { ino: bigint; dev: bigint; size: bigint; ctimeNs: bigint; mtimeNs: bigint }) =>
    `${s.ino}:${s.dev}:${s.size}:${s.ctimeNs}:${s.mtimeNs}`;
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.size > max) fail('invalid', 'Unsupported Nanobot file size or type');
    const bytes = Buffer.alloc(Number(info.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) fail('conflict', 'Nanobot file changed while reading');
      offset += bytesRead;
    }
    const after = await lstat(path, { bigint: true }).catch(() => undefined);
    if (!after?.isFile() || stamp(after) !== stamp(info) || stamp(await handle.stat({ bigint: true })) !== stamp(info)) {
      fail('conflict', 'Nanobot file changed while reading');
    }
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { fail('invalid', 'Invalid UTF-8 Nanobot file'); }
    return { text, bytes, updated: Number(info.mtimeMs) };
  } finally { await handle.close(); }
}

function legacyKey(path: string) {
  const stem = basename(path, '.jsonl');
  try {
    const key = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(stem, 'base64url'));
    if (id(key) && key.includes(':') && Buffer.from(key).toString('base64url') === stem) return key;
  } catch { /* The oldest format uses a lossy filename, not a base64 key. */ }
  return stem === 'cli_direct' ? 'cli:direct' : stem;
}

async function legacy(path: string) {
  const { text, bytes, updated } = await bytesOf(path, maxSession);
  let header: RecordData | undefined, provider = false;
  const messages: RecordData[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const row = decode(line).parsed;
    if (row._type === 'metadata' && !header && !messages.length) header = row;
    else if (header && row._type === 'provider_state' && !provider) provider = true;
    else if (header && row._type === undefined && typeof row.role === 'string') messages.push(row);
    else fail('invalid', 'Unsupported Nanobot JSONL record order or type');
  }
  if (!header || header.metadata != null && !object(header.metadata) || header.key !== undefined && !id(header.key) ||
    typeof header.created_at !== 'string' || !Number.isFinite(Date.parse(header.created_at))) {
    fail('invalid', 'Missing Nanobot JSONL session metadata');
  }
  return { key: header.key || legacyKey(path), meta: header.metadata ?? {}, messages, size: bytes.length,
    created: normalizeTimestamp(header.created_at, updated), updated: normalizeTimestamp(header.updated_at, updated),
    last: header.last_archived ?? header.last_consolidated, hash: createHash('sha256').update(bytes).digest('hex') };
}

function hidden(row: RecordData) {
  return row._hidden_history === true || object(row._hidden_history) || row._automation_turn === true ||
    object(row._automation_turn) || row._cron_turn === true || row._command === true ||
    row.injected_event === 'subagent_result';
}

function visible(row: RecordData) {
  let content: unknown = row.content, valid = true;
  if (Object.hasOwn(row, '_runtime_context')) {
    const meta = row._runtime_context;
    if (object(meta) && meta.version === 1 && typeof content === 'string' && typeof meta.suffix === 'string' && meta.suffix) {
      if (content === meta.suffix) content = '';
      else if (content.endsWith(`\n\n${meta.suffix}`)) content = content.slice(0, -meta.suffix.length - 2);
      else { content = ''; valid = false; }
    } else if (object(meta) && meta.version === 1 && Array.isArray(content) && Array.isArray(meta.blocks) && meta.blocks.length &&
      isDeepStrictEqual(content.slice(-meta.blocks.length), meta.blocks)) content = content.slice(0, -meta.blocks.length);
    else { content = ''; valid = false; }
  }
  if (Array.isArray(content) && content.some(block => !object(block) || block.type !== 'text' || typeof block.text !== 'string')) valid = false;
  if (content !== null && typeof content !== 'string' && !Array.isArray(content)) valid = false;
  return { text: portableText(content), valid };
}

function checkpoint(messages: RecordData[], last: unknown, meta: RecordData) {
  const summary = meta._last_summary?.text;
  if (typeof last !== 'number' || !Number.isSafeInteger(last) || last < 0 || last >= messages.length) return;
  const boundary = messages[last]!;
  if (boundary.role === 'user' && hidden(boundary) && boundary.content === marker &&
    typeof summary === 'string' && summary.trim() && !/^(?:\(nothing\)|`\(nothing\)`)$/.test(summary.trim()) &&
    !isCodexSystemInjection(summary)) return { index: last, summary };
}

function projected(messages: RecordData[], boundary?: ReturnType<typeof checkpoint>) {
  const rows: RecordData[] = [], context: CanonicalContextMessage[] = [];
  const seen = new Set<string>();
  let hasPrompt = false, valid = true, omitted = 0;
  let pending: { row: RecordData; message: Extract<CanonicalContextMessage, { role: 'assistant' }>;
    replies: Extract<CanonicalContextMessage, { role: 'tool' }>[]; tail: boolean } | undefined;
  const flush = () => {
    if (!pending) return;
    const { row, message, replies, tail } = pending;
    const matched = message.calls?.length === replies.length;
    if (!matched && tail) valid = false;
    if (row.content || matched) {
      if (hasPrompt) rows.push(matched ? row : { ...row, toolCalls: [] });
      if (tail && matched) context.push(message, ...replies);
    }
    if (matched && hasPrompt) for (const r of replies) rows.push({ role: 'tool', toolCallId: r.callId, content: r.text, isError: r.isError });
    pending = undefined;
  };
  for (const [i, row] of messages.entries()) {
    const tail = !boundary || i > boundary.index;
    if (i === boundary?.index) {
      flush();
      rows.push({ type: 'compaction', summary: boundary.summary, sourceBoundary: true, timestamp: row.timestamp });
      context.push({ role: 'user', text: `[Imported Nanobot working-memory summary]\n\n${boundary.summary}` });
      continue;
    }
    if (hidden(row) || !['user', 'assistant', 'tool'].includes(row.role)) {
      flush();
      if (tail) { omitted++; if (row.content === marker) valid = false; }
      continue;
    }
    const content = visible(row);
    if (!content.valid && tail) valid = false;
    if (row.role === 'tool') {
      if (pending?.message.calls?.some(call => call.callId === row.tool_call_id) &&
        !pending.replies.some(reply => reply.callId === row.tool_call_id)) {
        pending.replies.push({ role: 'tool', callId: row.tool_call_id, text: content.text, isError: row.is_error === true });
      } else if (tail) valid = false;
      continue;
    }
    flush();
    if (row.role === 'user') {
      if (!content.text.trim()) continue;
      hasPrompt = true;
      rows.push({ role: 'user', content: content.text, timestamp: row.timestamp });
      if (tail) context.push({ role: 'user', text: content.text });
    } else {
      const calls: NonNullable<Extract<CanonicalContextMessage, { role: 'assistant' }>['calls']>[number][] = [];
      const stored = row.tool_calls;
      if (stored !== undefined && !Array.isArray(stored) && tail) valid = false;
      for (const call of Array.isArray(stored) ? stored : []) {
        try {
          const fn = call?.function;
          const args = typeof fn?.arguments === 'string' ? JSON.parse(fn.arguments) : fn?.arguments;
          if (!id(call?.id) || !id(fn?.name) || !object(args) || seen.has(call.id)) throw Error();
          seen.add(call.id);
          calls.push({ callId: call.id, name: fn.name, argumentsJson: JSON.stringify(args) });
        } catch { if (tail) valid = false; }
      }
      if (calls.length) pending = {
        row: { role: 'assistant', content: content.text, timestamp: row.timestamp, toolCalls: calls.map(call => ({
          type: 'function', id: call.callId, function: { name: call.name, arguments: call.argumentsJson },
        })) }, message: { role: 'assistant', text: content.text, calls }, replies: [], tail,
      };
      else if (content.text.trim()) {
        if (hasPrompt) rows.push({ role: 'assistant', content: content.text, timestamp: row.timestamp });
        if (tail) context.push({ role: 'assistant', text: content.text });
      }
    }
  }
  flush();
  return { rows, active: valid ? portableSnapshot(context, omitted, 'native-resume') : undefined };
}

type Db = ReturnType<typeof openReadOnly>;
function dialect(db: Db) {
  const v = Number(db.prepare('PRAGMA user_version').get()?.user_version);
  const sessions = columns(db, 'sessions'), messages = columns(db, 'messages');
  if (!Number.isInteger(v) || v < 1 || v > 7 ||
    !['key', 'created_at', 'updated_at', 'metadata', 'last_archived', 'generation', 'revision', 'title']
      .every(col => sessions.has(col)) ||
    !['session_key', 'position', 'record'].every(col => messages.has(col))) {
    fail('invalid', 'Unsupported Nanobot SQLite schema');
  }
  return v;
}

function rowData(row: RecordData) {
  if (!id(row.key)) fail('invalid', 'Invalid Nanobot session key');
  return { key: row.key, meta: decode(row.metadata).parsed, title: row.title,
    created: normalizeTimestamp(row.created_at, 0), updated: normalizeTimestamp(row.updated_at, 0) };
}

async function workspaceOf(dir: string) {
  const source = await bytesOf(join(dir, '.workspace'), 64 * 1024).catch(() => undefined);
  const cwd = source?.text.trim();
  return cwd && !cwd.includes('\0') && isAbsolute(cwd) ? cwd : undefined;
}

function titleOf(meta: RecordData, key: string, title: unknown = meta.title) {
  return truncateTitle(cleanTitleText(typeof title === 'string' ? title : '')) || key;
}

function publicSession(meta: RecordData) {
  return meta.session_type === undefined || meta.session_type === 'conversation';
}

function journalRows(db: Db, version: number, key: string, consume: (raw: string) => void) {
  if (version < 2) return [];
  const blob = version >= 7 ? 'coalesce(archived_record, record)' : 'record';
  const rows: RecordData[] = [];
  const index = db.prepare('SELECT ordinal, record_count FROM history_turns WHERE session_key=? ORDER BY ordinal').iterate(key);
  let turn = index.next().value, ordinal = 0, position = 0, hasPrompt = false;
  let merge: string | undefined;
  const reply = (text: string, time?: unknown) => {
    if (hasPrompt && text.trim()) rows.push({ role: 'assistant', content: text, timestamp: time });
  };
  for (const entry of db.prepare(`SELECT turn_ordinal, position, kind,
    CASE WHEN length(CAST(${blob} AS BLOB))<=${maxRecord} THEN ${blob} END AS payload FROM history_entries
    WHERE session_key=? ORDER BY turn_ordinal, position`).iterate(key)) {
    if (entry.turn_ordinal === ordinal + 1 && entry.position === 0) {
      if (merge !== undefined) reply(merge);
      merge = undefined;
      if (turn?.ordinal !== ordinal || turn.record_count !== position) fail('invalid', 'Nanobot display turn count changed');
      turn = index.next().value;
      ordinal++;
      position = 0;
    }
    if (!turn || entry.turn_ordinal !== ordinal || entry.position !== position++) fail('invalid', 'Nanobot display journal has a gap');
    if (!['input', 'answer', 'answer_segment', 'completion'].includes(String(entry.kind))) continue;
    const { parsed: fact, raw } = decode(entry.payload, version >= 7);
    consume(raw);
    if (fact.kind !== entry.kind || !object(fact.content)) fail('invalid', 'Invalid Nanobot display fact');
    const content = fact.content;
    const text = typeof content.text === 'string' ? portableText(content.text) : '';
    if (entry.kind === 'input') {
      if (merge !== undefined) reply(merge);
      merge = undefined;
      if (!text.trim() || text === marker) continue;
      hasPrompt = true;
      rows.push({ role: 'user', content: text, timestamp: fact.created_at_ms });
    } else if (entry.kind === 'answer_segment' && content.resuming === true && content.merge_next === true) {
      if (text && content.transcript_incomplete !== true) merge = text;
    } else {
      if (merge !== undefined && entry.kind !== 'answer_segment') reply(merge);
      merge = undefined;
      if (entry.kind !== 'completion' && content.transcript_incomplete !== true) reply(text, fact.created_at_ms);
    }
  }
  if (merge !== undefined) reply(merge);
  if (turn && (turn.ordinal !== ordinal || turn.record_count !== position || position === 0 || !index.next().done)) {
    fail('invalid', 'Nanobot display journal count does not match its turn index');
  }
  return rows;
}

async function sources(roots: readonly string[]) {
  const dbs = new Set<string>(), logs = new Set<string>();
  for (const root of roots) {
    for (const dir of [root, join(root, 'sessions')]) {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const path = join(dir, entry.name);
        if (entry.isFile() && entry.name === dbName) dbs.add(path);
        else if (entry.isFile() && /\.jsonl$/.test(entry.name)) logs.add(path);
        else if (entry.isDirectory() && namespace.test(entry.name) &&
          (await lstat(join(path, dbName)).catch(() => undefined))?.isFile()) dbs.add(join(path, dbName));
      }
    }
  }
  return { dbs, logs };
}

export class NanobotAdapter implements ProviderAdapter {
  readonly id = 'nanobot';
  readonly displayName = 'Nanobot';
  readonly vendor = 'HKUDS';
  readonly storageKind = 'sqlite' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'Native Nanobot SQLite and legacy session JSONL. Private provider state, automation and recovery checkpoints are not migrated.';

  async detect(overrides: string[] = []) {
    const roots = await resolveExistingRoots([...overrides, join(homedir(), '.nanobot', 'sessions')]);
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const { dbs, logs } = await sources(roots);
    const sessions: DiscoveredSession[] = [];
    const dbDirectories = new Set([...dbs].map(dirname));
    let warning: string | undefined;
    for (const path of [...dbs, ...logs]) try {
      const dir = dirname(path);
      const cwd = await workspaceOf(dir);
      const project = localProject(this.id, cwd ? 'native' : 'fallback', dir, cwd ?? null, cwd ? basename(cwd) : basename(dir));
      const add = (key: string, meta: RecordData, title: string, created: number, updated: number,
        sizeBytes: number, bodyAvailable: boolean, archived = false) => {
        if (!publicSession(meta)) return;
        sessions.push({ ...fromCwd({ agentId: this.id, sessionId: key, sourcePath: path, workspacePath: cwd,
          sourceProfile: dir, title, createdAt: created, updatedAt: updated, sizeBytes, bodyAvailable,
          ...(id(meta.parent_session_key) ? { parentSessionId: meta.parent_session_key, relation: 'child' } : {}),
        }), project, projectSource: project.projectSource, archived });
      };
      if (basename(path) === dbName) {
        const db = openReadOnly(path);
        try {
          const version = dialect(db);
          for (const row of db.prepare(`SELECT key, metadata, title, created_at, updated_at,
            EXISTS(SELECT 1 FROM messages WHERE session_key=s.key) AS has_messages,
            ${version >= 2 ? 'EXISTS(SELECT 1 FROM history_turns WHERE session_key=s.key AND user_count>0)' : '0'} AS has_display,
            ${version >= 3 ? 'EXISTS(SELECT 1 FROM session_archives WHERE key=s.key)' : '0'} AS archived
            FROM sessions s`).iterate()) {
            const { key, meta, title, created, updated } = rowData(row);
            add(key, meta, titleOf(meta, key, title), created, updated, 0, !!(row.has_messages || row.has_display), !!row.archived);
          }
        } finally { db.close(); }
      } else {
        if (dbDirectories.has(dir)) continue;
        const s = await legacy(path);
        add(s.key, s.meta, titleOf(s.meta, s.key), s.created, s.updated, s.size, !!s.messages.some(row =>
          row.role === 'user' && !hidden(row) && visible(row).text.trim()));
      }
    } catch { warning = 'A Nanobot source was unreadable, changed, or used an unsupported session schema.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const entry of (await this.discoverLocal(roots)).sessions) {
      const project = entry.project!, path = project.path ?? '';
      const prior = groups.get(project.id);
      groups.set(project.id, { agentId: this.id, id: project.id, path: path || project.id, displayName: project.displayName,
        sourceRoot: dirname(entry.sourcePath), sourceRoots: roots, existsOnDisk: !!path && (prior?.existsOnDisk ?? await isDirectory(path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, entry.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions.filter(s => s.project?.id === workspace.id)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath, dir = dirname(path), cwd = await workspaceOf(dir);
    if (ref.sourceProfile !== undefined && ref.sourceProfile !== dir ||
      ref.workspacePath !== undefined && ref.workspacePath !== cwd) fail('conflict', 'Nanobot source workspace changed; preview again');
    if (basename(path) !== dbName) {
      if (!path.endsWith('.jsonl')) fail('invalid', 'Unsupported Nanobot source');
      if (await lstat(join(dir, dbName)).catch(() => undefined)) fail('conflict', 'Nanobot SQLite store now exists; preview again');
      const s = await legacy(path);
      if (s.key !== ref.sessionId) fail('conflict', 'Nanobot session identity changed');
      if (!publicSession(s.meta)) fail('forbidden', 'Nanobot session is not public');
      const { rows } = projected(s.messages, checkpoint(s.messages, s.last, s.meta));
      if (!rows.some(row => row.role === 'user')) fail('missing', 'Nanobot source has no readable user messages');
      return sessionFromRecords({ ...s, agent: this.id, id: s.key, path, cwd, rows,
        title: titleOf(s.meta, s.key), sourceHash: createHash('sha256').update(JSON.stringify([s.hash, cwd])).digest('hex'),
        warnings: [this.formatNote] });
    }
    if (!(await lstat(path)).isFile()) fail('invalid', 'Nanobot database must be a regular file');
    const db = openReadOnly(path);
    try {
      const version = dialect(db);
      const row = db.prepare('SELECT key, created_at, updated_at, metadata, last_archived, generation, revision, title FROM sessions WHERE key=?').get(ref.sessionId);
      if (!row) fail('missing', 'Nanobot session no longer exists');
      const s = rowData(row);
      if (!publicSession(s.meta)) fail('forbidden', 'Nanobot session is not public');
      const hash = createHash('sha256').update(JSON.stringify([row, cwd]));
      let size = 0;
      const consume = (raw: string) => {
        size += Buffer.byteLength(raw);
        if (size > maxSession) fail('too-large', 'Nanobot session exceeds the 64 MiB decoded limit');
        hash.update('\0').update(raw);
      };
      const messages: RecordData[] = [];
      for (const item of db.prepare(`SELECT position, CASE WHEN length(CAST(record AS BLOB))<=${maxRecord} THEN record END AS payload
        FROM messages WHERE session_key=? ORDER BY position`).iterate(s.key)) {
        if (item.position !== messages.length) fail('invalid', 'Nanobot message positions have a gap');
        const { parsed, raw } = decode(item.payload, version >= 7);
        if (typeof parsed.role !== 'string') fail('invalid', 'Invalid Nanobot message role');
        consume(raw);
        messages.push(parsed);
      }
      const boundary = checkpoint(messages, row.last_archived, s.meta);
      const saved = projected(messages, boundary);
      const display = journalRows(db, version, s.key, consume);
      const rows = display.some(row => row.role === 'user') ? display : saved.rows;
      if (!rows.some(row => row.role === 'user')) fail('missing', 'Nanobot source has no readable user messages');
      const recovery = columns(db, 'checkpoints').has('session_key') &&
        db.prepare('SELECT 1 FROM checkpoints WHERE session_key=?').get(s.key);
      const activeContext = !recovery && (row.last_archived === 0 && !s.meta._last_summary || boundary) ? saved.active : undefined;
      const session = await sessionFromRecords({ ...s, agent: this.id, id: s.key, path, cwd, rows,
        title: titleOf(s.meta, s.key, s.title), sourceHash: hash.digest('hex'), warnings: [this.formatNote] });
      if (rows === display && boundary) session.compactions.unshift({ kind: 'source-boundary', summaryText: boundary.summary,
        timestamp: normalizeTimestamp(messages[boundary.index]?.timestamp, s.updated) });
      return { ...session, sourceHash: createHash('sha256').update(JSON.stringify([session.sourceHash, !!recovery])).digest('hex'),
        ...(activeContext ? { activeContext } : {}) };
    } finally { db.close(); }
  }
}
