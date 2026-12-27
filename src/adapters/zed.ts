import { stat } from 'node:fs/promises';
import { basename, isAbsolute, join, win32 } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { cleanTitleText, computeContentHash, normalizeTimestamp, truncateTitle } from '../ir/normalize.ts';
import { fail, type CanonicalContextMessage, type CanonicalToolCall, type DiscoveredSession,
  type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { home } from './file-adapter.ts';
import { fromCwd, localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';
import { discoverZedSavedContexts, isZedSavedContext, readZedSavedContext, zedSavedContexts } from './zed-saved-context.ts';

const dbName = 'threads.db';
const maxBytes = 128 * 1024 * 1024;
const retainedBytes = 80_000;
const object = (value: unknown): value is RecordData => !!value && typeof value === 'object' && !Array.isArray(value);
const pathsOf = (value: unknown) => typeof value === 'string' ?
  [...new Set(value.split('\n').filter(path => !path.includes('\0') && (isAbsolute(path) || win32.isAbsolute(path))))].sort() : [];
export const isZedDatabase = (path: string) => basename(path) === dbName;
type ToolCall = Omit<CanonicalToolCall, 'resultText' | 'isError'>;
type Result = Extract<CanonicalContextMessage, { role: 'tool' }>;
type Message =
  | { kind: 'user'; segments: string[]; portable: boolean; omitted: number }
  | { kind: 'assistant'; text: string; calls: ToolCall[]; results: Result[]; portable: boolean; omitted: number }
  | { kind: 'summary'; text: string }
  | { kind: 'opaque' | 'native-compaction' | 'resume' };

function selector(db: ReturnType<typeof openReadOnly>) {
  const col = columns(db, 'threads');
  const required = ['id', 'summary', 'updated_at', 'data_type', 'data'];
  if (!required.every(key => col.has(key))) fail('invalid', 'Unsupported Zed thread database');
  const optional = ['created_at', 'parent_id', 'folder_paths'].filter(key => col.has(key));
  return `SELECT id,summary,updated_at,data_type,length(CAST(data AS BLOB)) AS size${optional.length ? ',' + optional.join(',') : ''}`;
}

function fromRow(path: string, row: RecordData): DiscoveredSession {
  const roots = pathsOf(row.folder_paths);
  const cwd = roots.length === 1 && isAbsolute(roots[0]!) ? roots[0] : undefined;
  const updatedAt = normalizeTimestamp(row.updated_at, 0);
  const base = fromCwd({ agentId: 'zed', sessionId: row.id, sourcePath: path, workspacePath: cwd,
    title: truncateTitle(cleanTitleText(typeof row.summary === 'string' ? row.summary : '')) || row.id,
    createdAt: normalizeTimestamp(row.created_at, updatedAt), updatedAt,
    sizeBytes: Number(row.size), bodyAvailable: ['json', 'zstd'].includes(row.data_type) && row.size > 0 && row.size <= maxBytes,
    ...(typeof row.parent_id === 'string' && row.parent_id ? { parentSessionId: row.parent_id, relation: 'subagent' } : {}),
  });
  return roots.length ? { ...base, projectSource: 'native',
    project: { ...localProject('zed', 'native', JSON.stringify(roots), cwd ?? null,
      roots.map(path => basename(path) === path ? win32.basename(path) || path : basename(path) || path).join(' + ')), roots } } : base;
}

function decodeData(data: unknown, kind: string) {
  if (!(data instanceof Uint8Array) && typeof data !== 'string') fail('invalid', 'Unsupported Zed thread body');
  try {
    const raw = typeof data === 'string' ? Buffer.from(data) : data;
    if (kind !== 'json' && kind !== 'zstd') fail('invalid', 'Unsupported Zed thread encoding');
    const bytes = kind === 'zstd' ? zstdDecompressSync(raw, { maxOutputLength: maxBytes }) : raw;
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (object(value) && Array.isArray(value.messages)) return value;
  } catch { /* Report a bounded error without including saved bytes. */ }
  fail('invalid', 'Invalid or unsupported Zed thread payload');
}

function readToolResult(value: unknown, id: string, name: string, legacy: boolean) {
  if (!object(value) || value.tool_use_id !== id || (!legacy && value.tool_name !== name) ||
    typeof value.is_error !== 'boolean' || value.content === undefined) return;
  const content: unknown[] = Array.isArray(value.content) ? value.content : [value.content];
  const chunks: string[] = [];
  let complete = true;
  for (const block of content) {
    if (typeof block === 'string') chunks.push(block);
    else if (object(block) && typeof (block.Text ?? block.text) === 'string') chunks.push(block.Text ?? block.text);
    else complete = false;
  }
  if (!chunks.length && !complete) return;
  return { result: { role: 'tool' as const, callId: id, text: portableText(chunks.join('')), isError: value.is_error }, complete };
}

function assistant(content: unknown[], results: RecordData, legacy = false): Message {
  const chunks: string[] = [], calls: ToolCall[] = [], replies: Result[] = [], used = new Set<string>();
  let portable = true, omitted = 0;
  for (const part of content) {
    if (!object(part) || Object.keys(part).length !== 1) { portable = false; continue; }
    if (typeof part.Text === 'string') chunks.push(part.Text);
    else if (Object.hasOwn(part, 'Thinking') || Object.hasOwn(part, 'RedactedThinking')) omitted++;
    else if (object(part.ToolUse)) {
      const call = part.ToolUse;
      const input = legacy ? call.input : call.input?.type === 'json' ? call.input.value : undefined;
      if (typeof call.id !== 'string' || !call.id || typeof call.name !== 'string' || !call.name ||
        !object(input) || used.has(call.id) || (!legacy && call.is_input_complete !== true)) { portable = false; continue; }
      used.add(call.id);
      calls.push({ callId: call.id, name: call.name, argumentsJson: JSON.stringify(input) });
      const reply = Object.hasOwn(results, call.id) ? readToolResult(results[call.id], call.id, call.name, legacy) : undefined;
      if (reply) replies.push(reply.result);
      if (!reply?.complete) portable = false;
    } else portable = false;
  }
  if (Object.keys(results).some(key => !used.has(key))) portable = false;
  return { kind: 'assistant', text: portableText(chunks.join('')), calls, results: replies, portable, omitted };
}

function modern(value: unknown): Message {
  if (value === 'Resume') return { kind: 'resume' };
  if (!object(value) || Object.keys(value).length !== 1) return { kind: 'opaque' };
  if (object(value.User) && Array.isArray(value.User.content)) {
    const segments: string[] = [];
    let portable = true, omitted = 0;
    for (const part of value.User.content) {
      if (object(part) && Object.keys(part).length === 1 && typeof part.Text === 'string') segments.push(part.Text);
      else { portable = false; omitted++; }
    }
    return { kind: 'user', segments, portable, omitted };
  }
  if (object(value.Agent) && Array.isArray(value.Agent.content) && object(value.Agent.tool_results)) {
    return assistant(value.Agent.content, value.Agent.tool_results);
  }
  if (object(value.Compaction) && typeof value.Compaction.Summary === 'string') {
    return { kind: 'summary', text: portableText(value.Compaction.Summary) };
  }
  if (object(value.Compaction) && object(value.Compaction.ProviderNative)) return { kind: 'native-compaction' };
  return { kind: 'opaque' };
}

function legacy(value: unknown, version: unknown): Message {
  if (!object(value)) return { kind: 'opaque' };
  const segments: unknown[] = version === undefined ? [{ type: 'text', text: value.text }] : value.segments ?? [];
  if (!Array.isArray(segments)) return { kind: 'opaque' };
  const chunks = segments.flatMap(segment => object(segment) && segment.type === 'text' &&
    typeof segment.text === 'string' ? [segment.text] : []);
  if (value.role === 'user' && value.is_hidden !== true) return { kind: 'user', segments: chunks, portable: false, omitted: 0 };
  if (value.role !== 'assistant' || value.is_hidden === true) return { kind: 'opaque' };
  const results = Object.fromEntries((Array.isArray(value.tool_results) ? value.tool_results : [])
    .filter(result => object(result) && typeof result.tool_use_id === 'string').map(result => [result.tool_use_id, result]));
  return assistant([...chunks.map(Text => ({ Text })),
    ...(Array.isArray(value.tool_uses) ? value.tool_uses.map(ToolUse => ({ ToolUse })) : [])], results, true);
}

function archive(messages: Message[]) {
  const rows: RecordData[] = [], calls = new Set<string>();
  for (const message of messages) {
    if (message.kind === 'user') {
      const text = portableText(message.segments.join(''));
      if (text.trim()) rows.push({ role: 'user', content: text });
    } else if (message.kind === 'summary') {
      if (message.text.trim()) rows.push({ type: 'compaction', summary: message.text, sourceBoundary: true });
    } else if (message.kind === 'assistant') {
      const toolCalls = message.calls.filter(call => {
        if (calls.has(call.callId)) return false;
        calls.add(call.callId);
        return true;
      }).map(call => ({ type: 'function', id: call.callId, function: { name: call.name, arguments: call.argumentsJson } }));
      if (message.text.trim() || toolCalls.length) rows.push({ role: 'assistant', content: message.text, toolCalls });
      const ids = new Set(toolCalls.map(call => call.id));
      for (const reply of message.results) if (ids.has(reply.callId)) {
        rows.push({ role: 'tool', toolCallId: reply.callId, content: reply.text, isError: reply.isError });
      }
    }
  }
  return rows;
}

function retainUsers(previous: Message[]) {
  const retained: CanonicalContextMessage[] = [];
  let remaining = retainedBytes;
  for (let i = previous.length - 1; i >= 0; i--) {
    const message = previous[i]!;
    if (message.kind === 'opaque') return;
    if (message.kind !== 'user') continue;
    // Mentions and images affect Zed's byte count even though they are not portable.
    if (!message.portable) return;
    const raw = message.segments.join(''), bytes = Buffer.from(raw);
    let end = Math.min(bytes.length, remaining);
    while (end < bytes.length && end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
    const projected = portableText(bytes.subarray(0, end).toString('utf8'));
    if (projected.trim()) retained.push({ role: 'user', text: projected });
    if (bytes.length > remaining) break;
    remaining -= bytes.length;
  }
  return retained.reverse();
}

function continuation(raw: unknown[], messages: Message[]) {
  let boundary = -1;
  for (const [i, row] of raw.entries()) if (object(row) && Object.hasOwn(row, 'Compaction')) boundary = i;
  const selected = boundary < 0 ? undefined : messages[boundary];
  if (selected && (selected.kind !== 'summary' || !selected.text.trim())) return;
  const projected = selected ? retainUsers(messages.slice(0, boundary)) : [];
  if (!projected) return;
  if (selected?.kind === 'summary') projected.push({ role: 'user', text: `[Imported Zed conversation summary]\n\n${selected.text}` });
  let omitted = 0;
  for (const row of messages.slice(boundary + 1)) {
    if (row.kind === 'resume') { omitted++; continue; }
    if (row.kind !== 'user' && row.kind !== 'assistant' || !row.portable) return;
    omitted += row.omitted;
    if (row.kind === 'user') {
      const text = portableText(row.segments.join(''));
      if (text.trim()) projected.push({ role: 'user', text });
    } else if (row.text.trim() || row.calls.length) {
      projected.push({ role: 'assistant', text: row.text, calls: row.calls }, ...row.results);
    }
  }
  return portableSnapshot(projected, omitted, 'native-resume');
}

async function databases(roots: readonly string[]) {
  const candidates = roots.flatMap(path => isZedDatabase(path) ? [path] : [join(path, dbName), join(path, 'threads', dbName)]);
  return (await Promise.all((await resolveExistingRoots(candidates, true)).map(async path =>
    (await stat(path).catch(() => undefined))?.isFile() ? path : undefined))).filter((path): path is string => !!path);
}

export class ZedAdapter implements ProviderAdapter {
  readonly id = 'zed';
  readonly displayName = 'Zed Agent';
  readonly vendor = 'Zed';
  readonly storageKind = 'sqlite' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'Zed thread database and legacy .zed.json saved contexts. External ACP entries are not imported.';

  async detect(overrides: string[] = []) {
    const native = await databases([...overrides, home('Library/Application Support/Zed'),
      join(process.env.FLATPAK_XDG_DATA_HOME || process.env.XDG_DATA_HOME || home('.local/share'), 'zed'),
      ...(process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, 'Zed')] : [])]);
    const roots = [...native, ...await zedSavedContexts(overrides, true)];
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind,
      detected: roots.length > 0, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of await databases(roots)) {
      try {
        const db = openReadOnly(path);
        try {
          for (const row of db.prepare(`${selector(db)} FROM threads ORDER BY updated_at DESC`).iterate()) {
            if (typeof row.id === 'string' && row.id) sessions.push(fromRow(path, row));
          }
        } finally { db.close(); }
      } catch { warning = 'A Zed database did not contain a readable threads table.'; }
    }
    const saved = await discoverZedSavedContexts(this.id, roots);
    return { sessions: [...sessions, ...saved.sessions], warning: warning ?? saved.warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const item of (await this.discoverLocal(roots)).sessions) {
      const id = item.project?.id ?? 'unassigned', path = item.project?.path ?? '';
      const prior = groups.get(id);
      groups.set(id, { agentId: this.id, id, path, displayName: item.project?.displayName ?? 'Unassigned',
        sourceRoot: item.sourcePath, sourceRoots: roots, existsOnDisk: !!path && (prior?.existsOnDisk ?? await isDirectory(path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, item.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(item => (item.project?.id ?? 'unassigned') === workspace.id);
  }

  async readSession(ref: ExternalSessionRef) {
    if (isZedSavedContext(ref.sourcePath)) return readZedSavedContext({ ...ref, agentId: this.id });
    if (!isZedDatabase(ref.sourcePath)) fail('invalid', 'Zed requires its native threads.db');
    const db = openReadOnly(ref.sourcePath);
    try {
      const row = db.prepare(`${selector(db)} FROM threads WHERE id=?`).get(ref.sessionId);
      if (!row) fail('missing', 'Zed thread is not in this database');
      if (Number(row.size) > maxBytes) fail('too-large', 'Zed thread exceeds its read limit');
      const data = decodeData(db.prepare('SELECT data FROM threads WHERE id=?').get(ref.sessionId)?.data, String(row.data_type));
      const raw: unknown[] = data.messages;
      const modernFormat = data.version === '0.3.0';
      if (!modernFormat && ![undefined, '0.1.0', '0.2.0'].includes(data.version)) fail('invalid', 'Unsupported Zed thread version');
      const messages = modernFormat ? raw.map(modern) : raw.map(value => legacy(value, data.version));
      const rows = archive(messages);
      if (!rows.some(item => item.role === 'user')) fail('missing', 'Zed thread has no readable public prompts');
      const activeContext = modernFormat ? continuation(raw, messages) : undefined;
      const info = fromRow(ref.sourcePath, row);
      const session = await sessionFromRecords({ agent: this.id, id: ref.sessionId, path: ref.sourcePath, cwd: info.workspacePath,
        title: info.title, created: info.createdAt, updated: info.updatedAt, rows,
        sourceHash: computeContentHash(JSON.stringify([rows, activeContext, info.title, info.project?.roots,
          info.createdAt, info.updatedAt, info.parentSessionId])),
        warnings: activeContext ? [] : ['No verified Zed model window; continuation uses the saved public archive.'] });
      return { ...session, ...(activeContext ? { activeContext } : {}),
        ...(info.parentSessionId ? { parentSessionId: info.parentSessionId, relation: info.relation } : {}) };
    } finally { db.close(); }
  }
}
