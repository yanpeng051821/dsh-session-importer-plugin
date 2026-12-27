import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { cleanTitleText, normalizeTimestamp, truncateTitle } from '../ir/normalize.ts';
import { fail, type CanonicalContextMessage, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { fromCwd, localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const maxBytes = 64 * 1024 * 1024;
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const id = (v: unknown): v is string => typeof v === 'string' && !!v && v.length <= 1024 && !v.includes('\0');
export const isDockerAgentDatabase = (path: string) => /\.(?:db|sqlite3?)$/i.test(path);
type Item = { kind: 'message'; value: RecordData; implicit: boolean } |
  { kind: 'summary'; text: string; keep: unknown; opaque: boolean } |
  { kind: 'other'; known: boolean };
type Db = ReturnType<typeof openReadOnly>;

function schema(db: Db) {
  const s = columns(db, 'sessions'), i = columns(db, 'session_items');
  const modern = i.size > 0;
  if (!['id', 'title', 'created_at', 'working_dir', 'tools_approved'].every(c => s.has(c)) ||
    (modern ? !s.has('parent_id') || !['session_id', 'position', 'item_type', 'message_json', 'implicit', 'summary_text', 'subsession_id']
      .every(c => i.has(c)) : !s.has('messages'))) fail('invalid', 'Unsupported Docker Agent session database');
  return { modern, keep: i.has('first_kept_entry') };
}

type Schema = ReturnType<typeof schema>;
function select(s: Schema) {
  return `SELECT id,title,created_at,working_dir,${s.modern ?
    'parent_id, EXISTS(SELECT 1 FROM session_items WHERE session_id=sessions.id AND item_type=\'message\' AND NOT coalesce(implicit,0)) AS body' :
    'NULL AS parent_id, length(CAST(messages AS BLOB)) AS body'} FROM sessions`;
}

function parse(value: unknown) {
  if (typeof value !== 'string') fail('invalid', 'Invalid Docker Agent JSON record');
  try { return JSON.parse(value) as unknown; } catch { fail('invalid', 'Invalid Docker Agent JSON record'); }
}

function decodeMessage(value: unknown, implicit: boolean): Item {
  if (!object(value) || typeof value.role !== 'string') fail('invalid', 'Invalid Docker Agent message');
  return { kind: 'message', value, implicit };
}

function readItems(db: Db, schema: Schema, key: string, hash: ReturnType<typeof createHash>) {
  let size = 0, aligned = true;
  const consume = (row: unknown) => {
    const raw = JSON.stringify(row);
    size += Buffer.byteLength(raw);
    if (size > maxBytes) fail('too-large', 'Docker Agent session exceeds the read limit');
    hash.update('\0').update(raw);
  };
  if (!schema.modern) {
    const row = db.prepare(`SELECT length(CAST(messages AS BLOB)) AS size,
      CASE WHEN length(CAST(messages AS BLOB))<=${maxBytes} THEN messages END AS body FROM sessions WHERE id=?`).get(key);
    if (Number(row?.size) > maxBytes) fail('too-large', 'Docker Agent session exceeds the read limit');
    const saved = parse(row?.body);
    if (!Array.isArray(saved)) fail('invalid', 'Unsupported Docker Agent legacy items');
    consume(row?.body);
    return { aligned, items: saved.map((item: unknown): Item => {
      if (!object(item)) fail('invalid', 'Invalid Docker Agent legacy item');
      if (object(item.message)) return decodeMessage(item.message.message, item.message.implicit === true);
      if (typeof item.summary === 'string' && item.summary.trim()) {
        return { kind: 'summary', text: item.summary, keep: item.first_kept_entry ?? 0, opaque: item.compaction != null };
      }
      return { kind: 'other', known: !!(item.sub_session || item.error || item.evaluation) };
    }) };
  }
  const items: Item[] = [];
  let previous = -1;
  for (const row of db.prepare(`SELECT position,item_type,implicit,subsession_id,
    CASE WHEN item_type='message' AND length(CAST(message_json AS BLOB))<=${maxBytes} THEN message_json END AS message_body,
    CASE WHEN item_type='summary' AND length(CAST(summary_text AS BLOB))<=${maxBytes} THEN summary_text END AS summary_body,
    item_type='summary' AND coalesce(length(message_json),0)>0 AS opaque,
    ${schema.keep ? 'coalesce(first_kept_entry,0)' : '0'} AS kept
    FROM session_items WHERE session_id=? ORDER BY position`).iterate(key)) {
    if (typeof row.position !== 'number' || !Number.isSafeInteger(row.position) || row.position <= previous) {
      fail('invalid', 'Docker Agent item order is ambiguous');
    }
    if (row.position !== previous + 1) aligned = false;
    previous = row.position;
    consume(row);
    if (row.item_type === 'message') items.push(decodeMessage(parse(row.message_body), !!row.implicit));
    else if (row.item_type === 'summary' && typeof row.summary_body === 'string' && row.summary_body.trim()) {
      items.push({ kind: 'summary', text: row.summary_body, keep: row.kept, opaque: !!row.opaque });
    } else if (row.item_type === 'summary') fail('invalid', 'Invalid Docker Agent summary');
    else {
      if (row.item_type === 'subsession' && (!id(row.subsession_id) ||
        !db.prepare('SELECT 1 FROM sessions WHERE id=? AND parent_id=?').get(row.subsession_id, key))) aligned = false;
      items.push({ kind: 'other', known: ['subsession', 'auxiliary_usage', 'evaluation', 'routing_decision', 'error', 'termination']
        .includes(String(row.item_type)) });
    }
  }
  return { items, aligned };
}

function message(item: Extract<Item, { kind: 'message' }>): {
  valid: boolean; omitted: number; value?: CanonicalContextMessage;
} {
  const v = item.value, role = v.role;
  let valid = true, omitted = 0;
  const parts: string[] = [];
  if (v.multi_content != null && !Array.isArray(v.multi_content)) valid = false;
  if (Array.isArray(v.multi_content) && v.multi_content.length) {
    for (const part of v.multi_content) {
      if (object(part) && part.type === 'text' && typeof part.text === 'string') parts.push(portableText(part.text));
      else { valid = false; omitted++; }
    }
  } else if (typeof v.content === 'string') parts.push(portableText(v.content));
  else if (v.content != null) valid = false;
  const text = parts.join('\n');
  if (item.implicit || v.turn_scoped || role === 'system' || role === 'developer') return { valid: true, omitted: 1 };
  if (v.reasoning_content || v.thinking_signature || v.thought_signature || v.provider_state || v.openai_response) omitted++;
  if (v.function_call || v.compaction) valid = false;
  if (role === 'user') return { valid, omitted, value: text.trim() ? { role, text } as const : undefined };
  if (role === 'tool') return { valid: valid && id(v.tool_call_id), omitted, value: id(v.tool_call_id) ?
    { role, callId: v.tool_call_id, text, isError: v.is_error === true } as const : undefined };
  if (role !== 'assistant') return { valid: false, omitted };
  if (v.tool_calls != null && !Array.isArray(v.tool_calls)) valid = false;
  const calls = (Array.isArray(v.tool_calls) ? v.tool_calls : []).flatMap(call => {
    try {
      const fn = call?.function;
      if (!id(call?.id) || !id(fn?.name) || typeof fn.arguments !== 'string' || !object(JSON.parse(fn.arguments))) throw Error();
      return [{ callId: call.id, name: fn.name, argumentsJson: fn.arguments }];
    } catch { valid = false; return []; }
  });
  return { valid, omitted, value: text.trim() || calls.length ? { role, text, calls } as const : undefined };
}

function projection(items: Item[], aligned: boolean) {
  const rows: RecordData[] = [];
  const messages = items.map(item => item.kind === 'message' ? message(item) : undefined);
  const seen = new Set<string>();
  let started = false, pending = new Set<string>(), lastSummary = -1;
  for (const [i, item] of items.entries()) {
    if (item.kind === 'summary') {
      lastSummary = i;
      const summary = portableText(item.text);
      if (summary.trim()) rows.push({ type: 'compaction', summary, sourceBoundary: true });
      pending = new Set();
      continue;
    }
    const m = messages[i]?.value;
    if (!m) continue;
    const timestamp = item.kind === 'message' ? item.value.created_at : undefined;
    if (m.role === 'user') {
      started = true;
      pending = new Set();
      rows.push({ role: 'user', content: m.text, timestamp });
    } else if (started && m.role === 'assistant') {
      pending = new Set();
      const toolCalls = (m.calls ?? []).filter(call => {
        if (seen.has(call.callId)) return false;
        seen.add(call.callId);
        pending.add(call.callId);
        return true;
      }).map(call => ({ type: 'function', id: call.callId, function: { name: call.name, arguments: call.argumentsJson } }));
      if (m.text.trim() || toolCalls.length) rows.push({ role: 'assistant', content: m.text, toolCalls, timestamp });
    } else if (m.role === 'tool' && pending.delete(m.callId)) {
      rows.push({ role: 'tool', toolCallId: m.callId, content: m.text, isError: m.isError, timestamp });
    }
  }
  const context: CanonicalContextMessage[] = [];
  const summary = items[lastSummary];
  let from = lastSummary + 1, omitted = 0;
  if (summary?.kind === 'summary') {
    const { keep, opaque } = summary;
    const text = portableText(summary.text);
    if (opaque || !text.trim() || typeof keep !== 'number' || !Number.isSafeInteger(keep) ||
      keep < -1 || keep >= lastSummary && keep > 0) return { rows, started };
    if (keep > 0) from = keep;
    context.push({ role: 'user', text: `[Imported Docker Agent conversation summary]\n\n${text}` });
  }
  if (aligned) for (let i = from; i < items.length; i++) {
    const item = items[i]!, m = messages[i];
    if (item.kind === 'other' && !item.known || m && !m.valid) return { rows, started };
    if (m?.value) context.push(m.value);
    omitted += m?.omitted ?? 0;
  }
  return { rows, started, activeContext: aligned ? portableSnapshot(context, omitted, 'native-resume') : undefined };
}

async function stores(roots: readonly string[]) {
  const locations = new Set<string>();
  for (const root of roots) {
    const info = await lstat(root).catch(() => undefined);
    if (info?.isFile() && isDockerAgentDatabase(root)) locations.add(root);
    else if (info?.isDirectory()) {
      const path = join(root, 'session.db');
      if ((await lstat(path).catch(() => undefined))?.isFile()) locations.add(path);
    }
  }
  return locations;
}

function metadata(row: RecordData) {
  const cwd = typeof row.working_dir === 'string' && !row.working_dir.includes('\0') && isAbsolute(row.working_dir) ? row.working_dir : undefined;
  const created = normalizeTimestamp(row.created_at, 0);
  return { cwd, created, updated: created, title: truncateTitle(cleanTitleText(typeof row.title === 'string' ? row.title : '')) || row.id };
}

export class DockerAgentAdapter implements ProviderAdapter {
  readonly id = 'docker-agent';
  readonly displayName = 'Docker Agent';
  readonly vendor = 'Docker';
  readonly storageKind = 'sqlite' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'Local Docker Agent (cagent) SQLite. Disk continuation is not the complete runtime model request.';

  async detect(overrides: string[] = []) {
    const defaults = [join(homedir(), '.cagent', 'session.db'), process.env.DOCKER_AGENT_DATA_DIR ?
      join(process.env.DOCKER_AGENT_DATA_DIR, 'session.db') : ''];
    const roots = [...await stores(await resolveExistingRoots([...defaults, ...overrides], true))];
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of await stores(roots)) try {
      const db = openReadOnly(path);
      try {
        const s = schema(db);
        for (const row of db.prepare(select(s)).iterate()) {
          if (!id(row.id)) continue;
          const meta = metadata(row);
          sessions.push(fromCwd({ agentId: this.id, sessionId: row.id, sourcePath: path,
            sourceProfile: path, workspacePath: meta.cwd, title: meta.title, createdAt: meta.created,
            updatedAt: meta.updated, sizeBytes: s.modern ? 0 : Number(row.body ?? 0),
            bodyAvailable: s.modern ? !!row.body : Number(row.body) > 2 && Number(row.body) <= maxBytes,
            ...(id(row.parent_id) ? { parentSessionId: row.parent_id, relation: 'subagent' } : {}) },
          localProject(this.id, 'fallback', path, null, basename(path))));
        }
      } finally { db.close(); }
    } catch { warning = 'A Docker Agent database was unreadable or used an unsupported session schema.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const entry of (await this.discoverLocal(roots)).sessions) {
      const project = entry.project!, path = project.path ?? '', prior = groups.get(project.id);
      groups.set(project.id, { agentId: this.id, id: project.id, path: path || project.id, displayName: project.displayName,
        sourceRoot: entry.sourcePath, sourceRoots: roots, existsOnDisk: !!path && (prior?.existsOnDisk ?? await isDirectory(path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, entry.updatedAt) });
    }
    return [...groups.values()].sort((a,b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions.filter(entry => entry.project?.id === workspace.id);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath;
    if (!isDockerAgentDatabase(path) || !(await lstat(path)).isFile()) fail('invalid', 'Docker Agent requires a regular SQLite file');
    const db = openReadOnly(path);
    try {
      const s = schema(db), row = db.prepare(`${select(s)} WHERE id=?`).get(ref.sessionId);
      if (!row) fail('missing', 'Docker Agent session no longer exists');
      const meta = metadata(row);
      if (ref.sourceProfile !== undefined && ref.sourceProfile !== path || ref.workspacePath !== undefined && ref.workspacePath !== meta.cwd) {
        fail('conflict', 'Docker Agent source changed; preview again');
      }
      const hash = createHash('sha256').update(JSON.stringify(row));
      const { items, aligned } = readItems(db, s, ref.sessionId, hash);
      const { rows, started, activeContext } = projection(items, aligned);
      if (!started) fail('missing', 'Docker Agent source has no readable user messages');
      const session = await sessionFromRecords({ ...meta, agent: this.id, id: ref.sessionId, path, rows,
        sourceHash: hash.update(aligned ? '\0aligned' : '\0unaligned').digest('hex'), warnings: [this.formatNote] });
      return { ...session, ...(activeContext ? { activeContext } : {}) };
    } finally { db.close(); }
  }
}
