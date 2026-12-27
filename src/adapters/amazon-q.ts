import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { cleanTitleText, normalizeTimestamp, truncateTitle } from '../ir/normalize.ts';
import { fail, type CanonicalContextMessage, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { fromCwd, localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const dbName = 'data.sqlite3';
const maxBytes = 64 * 1024 * 1024;
// Upstream allows 10,000 messages, reserves six, then persists one new exchange.
const maxAfterAppend = (10_000 - 6) / 2 + 1;
const object = (value: unknown): value is RecordData => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && !value.includes('\0');
const cwdPath = (value: unknown): value is string => text(value) && isAbsolute(value);
export const isAmazonQDatabase = (path: string) => /\.(?:db|sqlite3?)$/i.test(path);
export const isAmazonQSourceFile = (path: string) => isAmazonQDatabase(path) || /\.json$/i.test(path);
type Db = ReturnType<typeof openReadOnly>;
type Call = NonNullable<Extract<CanonicalContextMessage, { role: 'assistant' }>['calls']>[number];
type Reply = Extract<CanonicalContextMessage, { role: 'tool' }>;

function variant(value: unknown, kinds: readonly string[]) {
  if (!object(value)) return;
  const keys = Object.keys(value);
  if (keys.length !== 1 || !kinds.includes(keys[0]!) || !object(value[keys[0]!])) return;
  return { kind: keys[0]!, body: value[keys[0]!] as RecordData };
}

function messages(entries: unknown[]) {
  const rows: RecordData[] = [], context: CanonicalContextMessage[] = [];
  const seen = new Set<string>();
  let pending: Call[] = [], valid = true, hasPrompt = false, omitted = 0;
  for (const item of entries) {
    if (!object(item) || !object(item.user)) fail('invalid', 'Invalid Amazon Q history entry');
    const user = variant(item.user.content, ['Prompt', 'CancelledToolUses', 'ToolUseResults']);
    const assistant = variant(item.assistant, ['Response', 'ToolUse']);
    if (!user || !assistant || typeof assistant.body.content !== 'string' ||
      (user.kind === 'Prompt' && typeof user.body.prompt !== 'string')) fail('invalid', 'Unsupported Amazon Q history entry');
    const timestamp = item.user.timestamp;
    if (item.user.images != null && (!Array.isArray(item.user.images) || item.user.images.length)) { omitted++; valid = false; }
    const replies: Reply[] = [], resultIds = new Set<string>();
    if (user.kind !== 'Prompt') {
      if (!Array.isArray(user.body.tool_use_results)) fail('invalid', 'Invalid Amazon Q tool results');
      for (const result of user.body.tool_use_results) {
        if (!object(result) || !text(result.tool_use_id) || resultIds.has(result.tool_use_id) ||
          !pending.some(c => c.callId === result.tool_use_id) || !Array.isArray(result.content) ||
          !['Success', 'Error'].includes(result.status)) { valid = false; continue; }
        const parts: string[] = [];
        for (const block of result.content) {
          if (object(block) && Object.keys(block).length === 1 && typeof block.Text === 'string') parts.push(portableText(block.Text));
          else if (object(block) && Object.keys(block).length === 1 && Object.hasOwn(block, 'Json')) parts.push(JSON.stringify(block.Json));
          else valid = false;
        }
        resultIds.add(result.tool_use_id);
        replies.push({ role: 'tool', callId: result.tool_use_id, text: parts.join('\n'), isError: result.status === 'Error' });
      }
    }
    if (pending.length !== replies.length) valid = false;
    pending = [];
    for (const reply of replies) {
      if (hasPrompt) rows.push({ role: 'tool', toolCallId: reply.callId, content: reply.text, isError: reply.isError, timestamp });
      context.push(reply);
    }
    const prompt = user.kind === 'ToolUseResults' ? '' : portableText(user.body.prompt);
    if (prompt.trim()) {
      hasPrompt = true;
      rows.push({ role: 'user', content: prompt, timestamp });
      context.push({ role: 'user', text: prompt });
    }
    const answer = portableText(assistant.body.content);
    if (assistant.kind === 'ToolUse') {
      if (!Array.isArray(assistant.body.tool_uses)) fail('invalid', 'Invalid Amazon Q tool requests');
      for (const call of assistant.body.tool_uses) {
        if (!object(call) || !text(call.id) || !text(call.name) || seen.has(call.id) || !object(call.args)) {
          valid = false;
          continue;
        }
        seen.add(call.id);
        pending.push({ callId: call.id, name: call.name, argumentsJson: JSON.stringify(call.args) });
      }
    }
    if (answer.trim() || pending.length) {
      if (hasPrompt) rows.push({ role: 'assistant', content: answer, timestamp, tool_calls: pending.map(call => ({
        type: 'function', id: call.callId, function: { name: call.name, arguments: call.argumentsJson },
      })) });
      context.push({ role: 'assistant', text: answer, calls: pending });
    }
  }
  return { rows, hasPrompt, valid: valid && pending.length === 0, context, omitted };
}

async function stores(roots: readonly string[]) {
  const candidates = roots.flatMap(root => [root, join(root, dbName), join(root, 'amazon-q', dbName)]);
  return (await Promise.all((await resolveExistingRoots(candidates, true)).map(async path =>
    isAmazonQDatabase(path) && (await lstat(path).catch(() => undefined))?.isFile() ? path : undefined)))
    .filter((path): path is string => path !== undefined);
}

function assertSchema(db: Db) {
  const table = columns(db, 'conversations');
  if (!table.has('key') || !table.has('value')) fail('invalid', 'Unsupported Amazon Q SQLite schema');
}

// Only query the conversations table; the same SQLite file also stores authentication and settings.
const catalog = `SELECT key, CASE WHEN length(CAST(value AS BLOB)) <= ${maxBytes} THEN
  CASE WHEN json_valid(value) AND typeof(value)='text' THEN value END END AS body
  FROM conversations`;

function conversation(raw: unknown) {
  if (typeof raw !== 'string') fail('invalid', 'Invalid or oversized Amazon Q conversation');
  let state: unknown;
  try { state = JSON.parse(raw); } catch { fail('invalid', 'Invalid Amazon Q conversation JSON'); }
  if (!object(state) || !text(state.conversation_id) || !Array.isArray(state.history)) {
    fail('invalid', 'Unsupported Amazon Q conversation format');
  }
  return state as RecordData & { conversation_id: string; history: unknown[] };
}

function scopedId(id: string, cwd: string) {
  return createHash('sha256').update(JSON.stringify([id, cwd])).digest('hex');
}

function exportCwd(state: ReturnType<typeof conversation>) {
  const paths = new Set(state.history.flatMap(entry => {
    const cwd = object(entry) && object(entry.user) ? entry.user.env_context?.env_state?.current_working_directory : undefined;
    return cwdPath(cwd) ? [cwd] : [];
  }));
  return paths.size === 1 ? [...paths][0] : undefined;
}

async function exported(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const stamp = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
    `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.size > maxBytes) fail('invalid', 'Invalid or oversized Amazon Q export');
    const body = Buffer.alloc(Number(info.size));
    for (let offset = 0; offset < body.length;) {
      const { bytesRead } = await handle.read(body, offset, body.length - offset, offset);
      if (!bytesRead) fail('conflict', 'Amazon Q export changed while reading');
      offset += bytesRead;
    }
    const current = await lstat(path, { bigint: true }).catch(() => undefined);
    if (!current?.isFile() || stamp(info) !== stamp(current) || stamp(info) !== stamp(await handle.stat({ bigint: true }))) {
      fail('conflict', 'Amazon Q export changed while reading');
    }
    let raw: string;
    try { raw = new TextDecoder('utf-8', { fatal: true }).decode(body); }
    catch { fail('invalid', 'Invalid UTF-8 Amazon Q export'); }
    const state = conversation(raw);
    return { body: raw, state, cwd: exportCwd(state), updated: Number(info.mtimeMs), size: body.length };
  } finally { await handle.close(); }
}

function metadata(state: ReturnType<typeof conversation>, fallback: number) {
  const dates: number[] = [];
  let firstPrompt: string | undefined;
  for (const entry of state.history) {
    if (!object(entry) || !object(entry.user)) continue;
    const date = normalizeTimestamp(entry.user.timestamp, 0);
    if (date > 0) dates.push(date);
    const item = variant(entry.user.content, ['Prompt', 'CancelledToolUses']);
    if (!firstPrompt && item) firstPrompt = portableText(item.body.prompt).trim() || undefined;
  }
  return { title: truncateTitle(cleanTitleText(firstPrompt)) || state.conversation_id, hasPrompt: !!firstPrompt,
    created: dates[0] ?? fallback, updated: dates.at(-1) ?? fallback };
}

export class AmazonQAdapter implements ProviderAdapter {
  readonly id = 'amazon-q';
  readonly displayName = 'Amazon Q Developer CLI';
  readonly vendor = 'AWS';
  readonly storageKind = 'sqlite' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'Legacy Amazon Q CLI SQLite. Only the last persisted conversation per working directory is available.';

  async detect(overrides: string[] = []) {
    const data = process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support') :
      process.platform === 'win32' ? process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local') :
        process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
    const roots = [...new Set([...await stores([...overrides, join(data, 'amazon-q', dbName)]),
      ...await resolveExistingRoots(overrides.filter(path => /\.json$/i.test(path)), true)])];
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions = [];
    let warning: string | undefined;
    for (const path of await stores(roots)) try {
      const updated = (await lstat(path)).mtimeMs;
      const db = openReadOnly(path);
      try {
        assertSchema(db);
        for (const row of db.prepare(catalog).iterate()) {
          if (!cwdPath(row.key)) continue;
          try {
            const state = conversation(row.body), meta = metadata(state, updated);
            sessions.push(fromCwd({ agentId: this.id, sessionId: scopedId(state.conversation_id, row.key), sourcePath: path,
              sourceProfile: path, workspacePath: row.key, title: meta.title, createdAt: meta.created, updatedAt: meta.updated,
              sizeBytes: Buffer.byteLength(row.body as string), bodyAvailable: meta.hasPrompt }));
          } catch { warning = 'An Amazon Q conversation was unreadable or used an unsupported format.'; }
        }
      } finally { db.close(); }
    } catch { warning = 'An Amazon Q database was unreadable or used an unsupported schema.'; }
    for (const path of await resolveExistingRoots(roots.filter(path => /\.json$/i.test(path)), true)) try {
      const { state, cwd, updated, size } = await exported(path), meta = metadata(state, updated);
      sessions.push(fromCwd({ agentId: this.id, sessionId: state.conversation_id, sourcePath: path, workspacePath: cwd,
        title: meta.title, createdAt: meta.created, updatedAt: meta.updated, sizeBytes: size, bodyAvailable: meta.hasPrompt },
      localProject(this.id, 'fallback', dirname(path), null, basename(dirname(path)))));
    } catch { warning = 'An Amazon Q export was unreadable or used an unsupported format.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const entry of (await this.discoverLocal(roots)).sessions) {
      const project = entry.project!, path = entry.workspacePath, prior = groups.get(project.id);
      groups.set(project.id, { agentId: this.id, id: project.id, path: path ?? project.id, displayName: project.displayName,
        sourceRoot: entry.sourcePath, sourceRoots: roots, existsOnDisk: !!path && (prior?.existsOnDisk ?? await isDirectory(path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, entry.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions.filter(s => s.project?.id === workspace.id);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath, cwd = ref.workspacePath;
    if (/\.json$/i.test(path)) {
      const saved = await exported(path);
      if (saved.state.conversation_id !== ref.sessionId || cwd !== undefined && saved.cwd !== cwd) {
        fail('conflict', 'Amazon Q export identity changed; preview again');
      }
      return this.project(ref.sessionId, path, saved.cwd, saved.state, saved.body, saved.updated);
    }
    if (!cwdPath(cwd) || !isAmazonQDatabase(path) || ref.sourceProfile !== undefined && ref.sourceProfile !== path) {
      fail('invalid', 'Amazon Q requires a database and the recorded working-directory key');
    }
    const info = await lstat(path);
    if (!info.isFile()) fail('invalid', 'Amazon Q database must be a regular file');
    const db = openReadOnly(path);
    try {
      assertSchema(db);
      const row = db.prepare(`${catalog} WHERE key=?`).get(cwd);
      if (!row) fail('missing', 'Amazon Q project conversation no longer exists');
      const state = conversation(row.body);
      if (scopedId(state.conversation_id, cwd) !== ref.sessionId) fail('conflict', 'Amazon Q project conversation was replaced; preview again');
      return this.project(ref.sessionId, path, cwd, state, row.body as string, info.mtimeMs, true);
    } finally { db.close(); }
  }

  private async project(sessionId: string, path: string, cwd: string | undefined,
    state: ReturnType<typeof conversation>, raw: string, updated: number, afterAppend = false) {
    const archive = messages(state.history), meta = metadata(state, updated);
    if (!archive.hasPrompt) fail('missing', 'Amazon Q has no readable user messages');
    const summary = Array.isArray(state.latest_summary) && typeof state.latest_summary[0] === 'string' ?
      portableText(state.latest_summary[0]).trim() : '';
    const range: unknown = state.valid_history_range;
    let activeContext;
    if (state.tangent_state == null && state.next_message == null && (state.latest_summary == null || summary) &&
      Array.isArray(range) && range.length === 2 &&
      Number.isSafeInteger(range[0]) && range[0] >= 0 &&
      (range[0] < range[1] && range[1] === state.history.length ||
        afterAppend && range[0] === 0 && range[1] === state.history.length - 1 && state.history.length <= maxAfterAppend)) {
      // The SQLite writer persists after appending the response; the saved range can end one pair earlier.
      const selected = range[0] === 0 ? archive : messages(state.history.slice(range[0]));
      if (selected.valid && selected.context[0]?.role === 'user') activeContext = portableSnapshot(summary ?
        [{ role: 'user', text: `[Imported Amazon Q conversation summary]\n\n${summary}` }, ...selected.context] :
        selected.context, selected.omitted, 'native-resume');
    }
    const session = await sessionFromRecords({ ...meta, agent: this.id, id: sessionId, path, cwd, rows: archive.rows,
      sourceHash: createHash('sha256').update(JSON.stringify([cwd, raw])).digest('hex'), warnings: [this.formatNote] });
    if (summary) session.compactions.push({ kind: 'source-boundary', summaryText: summary, timestamp: meta.updated });
    return { ...session, ...(activeContext ? { activeContext } : {}) };
  }
}
