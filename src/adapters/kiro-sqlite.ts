import { lstat, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { cleanTitleText, computeContentHash, truncateTitle } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef } from '../ir/types.ts';
import { home } from './file-adapter.ts';
import { fromCwd, localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { expandHome } from './utils.ts';

const dbName = 'data.sqlite3';
const maxBytes = 64 * 1024 * 1024;
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && !v.includes('\0');
const abs = (v: unknown): v is string => text(v) && isAbsolute(v);
export const isKiroDatabase = (path: string) => basename(path) === dbName;
const hasSchema = (db: ReturnType<typeof openReadOnly>) => {
  const cols = columns(db, 'conversations_v2');
  return ['key', 'conversation_id', 'value', 'created_at', 'updated_at'].every(c => cols.has(c));
};

export async function kiroDatabases(roots: readonly string[], defaults = false) {
  const data = process.platform === 'darwin' ? home('Library/Application Support') :
    process.platform === 'win32' ? process.env.LOCALAPPDATA || home('AppData/Local') :
      process.env.XDG_DATA_HOME || home('.local/share');
  const candidates = roots.filter(root => !!root && !root.includes('\0')).map(expandHome)
    .map(root => isKiroDatabase(root) ? root : join(root, dbName));
  if (defaults) candidates.push(join(data, 'kiro-cli', dbName));
  const paths = await Promise.all([...new Set(candidates.map(path => resolve(path)))].map(async path => {
    if ((await lstat(path).catch(() => undefined))?.isFile()) return realpath(path).catch(() => undefined);
  }));
  return [...new Set(paths.filter((path): path is string => path !== undefined))];
}

// Select a revision using native millisecond timestamps, not JSON/content or SQL row order.
const rank = `SELECT key, conversation_id, created_at, updated_at,
  row_number() OVER (PARTITION BY conversation_id ORDER BY updated_at DESC, created_at DESC) AS priority,
  count(*) OVER (PARTITION BY conversation_id, updated_at, created_at) AS revisions
  FROM conversations_v2 WHERE typeof(conversation_id)='text'
  AND typeof(updated_at)='integer' AND typeof(created_at)='integer'
  AND created_at BETWEEN 0 AND 9007199254740991 AND updated_at BETWEEN 0 AND 9007199254740991`;
const selected = (one: boolean) => `WITH latest AS (${rank}${one ? ' AND conversation_id=?' : ''})
  SELECT key, conversation_id, created_at, updated_at, revisions FROM latest WHERE priority=1 ORDER BY conversation_id`;
const sourceSetId = (id: string, key: string) => computeContentHash(JSON.stringify([id, key]));
type Db = ReturnType<typeof openReadOnly>;

function load(db: Db, id: string, key: string) {
  const raw = db.prepare(`SELECT CASE WHEN typeof(value)='text'
    AND length(CAST(value AS BLOB)) <= ${maxBytes} THEN value END AS body
    FROM conversations_v2 WHERE conversation_id=? AND key=?`).get(id, key)?.body;
  if (typeof raw !== 'string') fail('invalid', 'Invalid or oversized Kiro CLI SQLite conversation');
  let state: unknown;
  try { state = JSON.parse(raw); } catch { fail('invalid', 'Invalid Kiro CLI SQLite conversation JSON'); }
  if (!object(state) || state.conversation_id !== id || !Array.isArray(state.history)) {
    fail('invalid', 'Kiro CLI SQLite conversation identity or history is invalid');
  }
  return { raw, history: state.history as unknown[] };
}

function inspect(history: unknown[], key: string, archive = false) {
  let first = '';
  const dirs = new Set<string>();
  const rows: RecordData[] = [];
  const seenCalls = new Set<string>();
  const pending = new Set<string>();
  for (const turn of history) {
    if (!object(turn) || !object(turn.user) || !object(turn.user.content) ||
        Object.keys(turn.user.content).length !== 1 ||
        !['Prompt', 'ToolUseResults', 'CancelledToolUses'].some(kind => Object.hasOwn(turn.user.content, kind))) {
      pending.clear();
      continue;
    }
    const user = turn.user, cwd = user.env_context?.env_state?.current_working_directory;
    if (abs(cwd)) dirs.add(cwd);
    const timestamp = user.timestamp;
    const rawPrompt = user.content.Prompt?.prompt ?? user.content.CancelledToolUses?.prompt;
    const prompt = typeof rawPrompt === 'string' ? portableText(rawPrompt) : '';
    const results = user.content.ToolUseResults?.tool_use_results ?? user.content.CancelledToolUses?.tool_use_results;
    if (archive && first && Array.isArray(results)) for (const result of results) {
      if (!object(result) || !Array.isArray(result.content) ||
          !['Success', 'Error'].includes(result.status) || !pending.has(result.tool_use_id)) continue;
      const parts = result.content.flatMap((block: unknown) => object(block) && Object.keys(block).length === 1
        && typeof block.Text === 'string' ? [portableText(block.Text)] : []);
      if (!parts.length) continue;
      pending.delete(result.tool_use_id);
      rows.push({ role: 'tool', toolCallId: result.tool_use_id, content: parts.join('\n'), isError: result.status === 'Error', timestamp });
    }
    pending.clear();
    if (prompt.trim()) {
      first ||= prompt;
      if (archive) rows.push({ role: 'user', content: prompt, timestamp });
    }
    if (!archive || !first) continue;
    const variant = turn.assistant;
    if (!object(variant) || Object.keys(variant).length !== 1) continue;
    const answer = variant.Response ?? variant.ToolUse;
    if (!object(answer)) continue;
    const content = typeof answer.content === 'string' ? portableText(answer.content) : '';
    const blocks: RecordData[] = content.trim() ? [{ type: 'text', text: content }] : [];
    if (Array.isArray(variant.ToolUse?.tool_uses)) for (const call of variant.ToolUse.tool_uses) {
      if (!object(call) || !text(call.id) || !text(call.name) || !object(call.args) || seenCalls.has(call.id)) continue;
      seenCalls.add(call.id);
      pending.add(call.id);
      blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.args });
    }
    if (blocks.length) rows.push({ role: 'assistant', content: blocks, timestamp: turn.request_metadata?.stream_end_timestamp_ms ?? timestamp });
  }
  return { rows, hasPrompt: !!first, title: truncateTitle(cleanTitleText(first)),
    cwd: abs(key) ? key : key === '' && dirs.size === 1 ? dirs.values().next().value : undefined };
}

export async function discoverKiroDatabases(agentId: string, roots: readonly string[]) {
  const sessions: DiscoveredSession[] = [];
  let warning: string | undefined;
  for (const path of await kiroDatabases(roots)) {
    try {
      const db = openReadOnly(path);
      try {
        if (!hasSchema(db)) fail('invalid', 'Unsupported Kiro CLI SQLite schema');
        for (const row of db.prepare(selected(false)).iterate()) {
          const { key, conversation_id: id, created_at, updated_at, revisions } = row;
          if (typeof key !== 'string' || key.includes('\0') || !text(id) || id.length > 256) continue;
          if (revisions !== 1) {
            warning = 'Some Kiro CLI SQLite conversations have ambiguous revisions.';
            continue;
          }
          let meta: ReturnType<typeof inspect> | undefined, sizeBytes = 0;
          try {
            const { raw, history } = load(db, id, key);
            sizeBytes = Buffer.byteLength(raw);
            meta = inspect(history, key);
          } catch { warning = 'Some Kiro CLI SQLite conversations were unreadable or used an unsupported format.'; }
          sessions.push(fromCwd({ agentId, sessionId: id, sourcePath: path, sourceProfile: path, sourceSetId: sourceSetId(id, key),
            workspacePath: meta?.cwd ?? (abs(key) ? key : undefined), title: meta?.title || id,
            createdAt: Number(created_at), updatedAt: Number(updated_at), sizeBytes, bodyAvailable: meta?.hasPrompt ?? false },
          localProject(agentId, 'fallback', path, null, 'Kiro CLI SQLite')));
        }
      } finally { db.close(); }
    } catch { warning = 'A Kiro CLI SQLite database was unreadable or used an unsupported schema.'; }
  }
  return { sessions, warning };
}

export async function readKiroDatabase(ref: ExternalSessionRef) {
  const path = ref.sourcePath;
  if (ref.sourceProfile !== undefined && ref.sourceProfile !== path ||
      (await lstat(path).catch(() => undefined))?.isFile() !== true) fail('invalid', 'Invalid Kiro CLI SQLite source');
  const db = openReadOnly(path);
  try {
    if (!hasSchema(db)) fail('invalid', 'Unsupported Kiro CLI SQLite schema');
    const match = db.prepare(selected(true)).get(ref.sessionId);
    if (!match) fail('missing', 'Kiro CLI SQLite conversation not found');
    if (match.revisions !== 1) fail('conflict', 'Kiro CLI SQLite conversation revision is ambiguous');
    const { key, created_at, updated_at } = match;
    if (typeof key !== 'string' || key.includes('\0') ||
        ref.sourceSetId !== undefined && ref.sourceSetId !== sourceSetId(ref.sessionId, key)) {
      fail('conflict', 'Kiro CLI SQLite conversation changed project; refresh the local index');
    }
    const { raw, history } = load(db, ref.sessionId, key);
    const meta = inspect(history, key, true);
    if (ref.workspacePath !== undefined && ref.workspacePath !== meta.cwd) fail('conflict', 'Kiro CLI SQLite workspace changed');
    if (!meta.hasPrompt) fail('missing', 'Kiro CLI SQLite conversation has no readable user messages');
    return sessionFromRecords({ agent: ref.agentId, id: ref.sessionId, path, cwd: meta.cwd, title: meta.title,
      created: Number(created_at), updated: Number(updated_at), rows: meta.rows,
      sourceHash: computeContentHash(JSON.stringify([key, created_at, updated_at, raw])),
      warnings: ['Kiro CLI SQLite provides persisted conversation history, not a verified model context window.'] });
  } finally { db.close(); }
}
