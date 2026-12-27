import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, normalize } from 'node:path';
import { deriveTitle, extractChangedFiles, normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, ImporterError, type CanonicalCompaction, type CanonicalSession, type CanonicalStep, type CanonicalTurn,
  type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import type { RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const agent = 'omnigent', dbName = 'chat.db', MiB = 1024 * 1024;
const note = 'Omnigent public SQLite history. Host settings, private items and opaque compaction snapshots are not imported.';
const metadata = 'omnigent_conversation_metadata';
type Db = ReturnType<typeof openReadOnly>;
const stat = (path: string) => lstat(path).catch(() => undefined);
export const isOmnigentDatabase = (path: string) => basename(path) === dbName;
const object = (value: unknown): value is RecordData => !!value && typeof value === 'object' && !Array.isArray(value);
const key = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,180}$/.test(value);
const binaryKey = (value: string) => /^[a-f0-9]{32}$/.test(value);
const cwdOf = (v: unknown) => typeof v === 'string' && !v.includes('\0') && isAbsolute(v) ? normalize(v) : undefined;
const completed = (v: unknown) => v === 1 || v === 'completed';
const itemType = (v: unknown) => typeof v === 'number'
  ? ['', 'message', 'function_call', 'function_call_output', 'reasoning', 'error', 'compaction'][v] : v;

async function databases(roots: readonly string[]) {
  const files = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    const path = (await stat(root))?.isDirectory() ? join(root, dbName) : root;
    if (isOmnigentDatabase(path) && (await stat(path))?.isFile() && await realpath(path) === path) files.add(path);
  }
  return [...files];
}

function schema(db: Db) {
  const c = columns(db, 'conversations'), m = columns(db, metadata), i = columns(db, 'conversation_items');
  if (!columns(db, 'alembic_version').has('version_num') ||
      !['workspace_id', 'id', 'title', 'created_at', 'updated_at', 'root_conversation_id', 'parent_conversation_id'].every(k => c.has(k)) ||
      !['workspace_id', 'id', 'kind', 'sub_agent_name', 'workspace'].every(k => m.has(k)) ||
      !['workspace_id', 'conversation_id', 'id', 'position', 'type', 'status', 'data'].every(k => i.has(k))) {
    fail('invalid', 'Unsupported Omnigent SQLite schema; co-located conversation metadata is required');
  }
  const binary = db.prepare('PRAGMA table_info(conversations)').all().some(r =>
    r.name === 'id' && /BLOB|BINARY/i.test(String(r.type)));
  const toId = (field: string) => binary ? `CASE WHEN length(${field})=16 THEN lower(hex(${field})) END` : field;
  const archived = c.has('archived') ? 'c.archived' : m.has('archived') ? 'm.archived' : '0';
  // Read only the transcript columns. The same database can contain auth state.
  const catalog = `SELECT CAST(c.workspace_id AS TEXT) AS tenant, ${toId('c.id')} AS id,
    ${toId('c.parent_conversation_id')} AS parent, ${toId('c.root_conversation_id')} AS root,
    c.title,c.created_at,c.updated_at,m.kind,m.sub_agent_name,m.workspace,root.workspace AS inherited_workspace,
    ${archived} AS archived FROM conversations c
    LEFT JOIN ${metadata} m ON m.workspace_id=c.workspace_id AND m.id=c.id
    LEFT JOIN ${metadata} root ON root.workspace_id=c.workspace_id AND root.id=c.root_conversation_id`;
  const rowTimestamp = i.has('created_at') ? 'created_at' : 'NULL';
  const items = `SELECT ${toId('id')} AS id,position,type,status,${rowTimestamp} AS created_at,
    CASE WHEN length(CAST(data AS BLOB))<=? THEN data END AS data
    FROM conversation_items WHERE workspace_id=? AND conversation_id=?`;
  return { binary, catalog, items };
}

type Config = ReturnType<typeof schema>;

function member(config: Config, id: string) {
  const m = /^(\d{1,19}):([A-Za-z0-9_-]{1,180})$/.exec(id);
  if (!m || config.binary && !binaryKey(m[2]!)) fail('invalid', 'Invalid Omnigent conversation ID');
  const space = BigInt(m[1]!);
  if (space > 9_223_372_036_854_775_807n || space.toString() !== m[1]) fail('invalid', 'Invalid Omnigent workspace ID');
  return [space, config.binary ? Buffer.from(m[2]!, 'hex') : m[2]!] as const;
}

function payload(raw: unknown): RecordData {
  if (typeof raw !== 'string') fail('invalid', 'Invalid or oversized Omnigent item payload');
  try {
    const data: unknown = JSON.parse(raw);
    if (object(data)) return data;
  } catch { /* no source payload in the error */ }
  fail('invalid', 'Malformed Omnigent item payload');
}

function message(data: RecordData) {
  if (data.is_meta === true || data.role !== 'user' && data.role !== 'assistant' || data.role === 'user' && data.origin != null) return;
  if (!Array.isArray(data.content)) fail('invalid', 'Invalid Omnigent message blocks');
  const blockType = data.role === 'user' ? 'input_text' : 'output_text';
  const text = data.content.filter((b: unknown) => object(b) && b.type === blockType)
    .map((b: RecordData) => portableText(b.text).trim()).filter(Boolean).join('\n');
  if (text) return { role: data.role as 'user' | 'assistant', text };
}

function describe(path: string, meta: RecordData, size: number, first?: string, bodyAvailable = !!first): DiscoveredSession {
  const id = `${meta.tenant}:${meta.id}`;
  const workspacePath = cwdOf(meta.workspace) ?? (!meta.workspace ? cwdOf(meta.inherited_workspace) : undefined);
  const project = localProject(agent, 'native', JSON.stringify([path, meta.tenant, workspacePath ?? null]),
    workspacePath ?? null, workspacePath ? undefined : `Omnigent workspace ${meta.tenant}`);
  const createdAt = normalizeTimestamp(meta.created_at, 0);
  const parentSessionId = key(meta.parent) && meta.parent !== meta.id ? `${meta.tenant}:${meta.parent}` : undefined;
  const rootSessionId = key(meta.root) ? `${meta.tenant}:${meta.root}` : undefined;
  const agentLabel = titleCandidateFromUserText(meta.sub_agent_name);
  return { agentId: agent, sourcePath: path, sourceProfile: path, sessionId: id, workspacePath,
    title: titleCandidateFromUserText(meta.title) ?? agentLabel ?? titleCandidateFromUserText(first) ?? id,
    createdAt, updatedAt: normalizeTimestamp(meta.updated_at, createdAt), sizeBytes: size, bodyAvailable,
    archived: meta.archived === 1, project, projectSource: project.projectSource,
    parentSessionId, rootSessionId, relation: String(meta.kind) === '2' || meta.kind === 'sub_agent' ? 'subagent' :
      parentSessionId ? 'child' : undefined, agentLabel };
}

function parseTranscript(db: Db, config: Config, info: DiscoveredSession) {
  const turns: CanonicalTurn[] = [], changedFiles = new Set<string>(), compactions: CanonicalCompaction[] = [];
  const positions = new Map<string, number>();
  const ranges: { start: number; end: number }[] = [];
  const pending = new Map<string, CanonicalStep>();
  const seenCalls = new Set<string>();
  let turn: CanonicalTurn | undefined, last = -1, count = 0, bytes = 0, thinking = 0, omitted = 0;
  let latest: { position: number; summary: string; anchor: unknown; opaque: boolean } | undefined;
  let lastUnmatchedOutput = -1;
  let openTool = false;
  function charge(text: string) {
    bytes += Buffer.byteLength(text);
    if (bytes > 64 * MiB) fail('too-large', 'Omnigent public history exceeds 64 MiB');
    return text;
  }
  const query = db.prepare(`${config.items} ORDER BY position`);
  for (const row of query.iterate(16 * MiB, ...member(config, info.sessionId))) {
    const pos = row.position;
    if (++count > 500_000) fail('too-large', 'Omnigent conversation exceeds the item limit');
    if (typeof pos !== 'number' || !Number.isSafeInteger(pos) || pos <= last || !key(row.id) || positions.has(row.id)) {
      fail('invalid', 'Ambiguous Omnigent item order or identity');
    }
    last = pos;
    positions.set(row.id, pos);
    if (!completed(row.status)) { omitted++; continue; }
    const kind = itemType(row.type);
    if (kind === 'reasoning') { thinking++; continue; }
    if (kind !== 'message' && kind !== 'function_call' && kind !== 'function_call_output' && kind !== 'compaction') { omitted++; continue; }
    const data = payload(row.data), time = normalizeTimestamp(row.created_at, info.createdAt);
    if (kind === 'compaction') {
      const summary = portableText(data.summary).trim();
      latest = { position: pos, summary: charge(summary), anchor: data.last_item_id,
        opaque: data.compacted_messages != null && !(Array.isArray(data.compacted_messages) && !data.compacted_messages.length) };
      if (summary) compactions.push({ kind: 'source-boundary', summaryText: summary, beforeTurnIndex: turns.length, timestamp: time });
      continue;
    }
    if (kind === 'message') {
      const msg = message(data);
      if (data.role === 'user' && !data.is_meta) {
        openTool ||= !!pending.size;
        pending.clear();
        turn = undefined;
      }
      if (!msg) { omitted++; continue; }
      if (msg.role === 'user') {
        turn = { index: turns.length, userText: charge(msg.text), timestamp: time, steps: [] };
        turns.push(turn);
        ranges.push({ start: pos, end: pos });
      } else if (turn) {
        turn.steps.push({ assistantText: charge(msg.text), toolCalls: [], droppedThinkingCount: 0 });
        ranges[turn.index]!.end = pos;
      } else omitted++;
    } else if (!turn) {
      omitted++;
    } else if (kind === 'function_call') {
      if (!key(data.call_id) || typeof data.name !== 'string' || !data.name.trim() || typeof data.arguments !== 'string') {
        fail('invalid', 'Invalid Omnigent function call');
      }
      if (seenCalls.has(data.call_id)) fail('invalid', 'Duplicate Omnigent call ID');
      seenCalls.add(data.call_id);
      const args = payload(data.arguments);
      const call = { callId: data.call_id, name: data.name, argumentsJson: charge(JSON.stringify(args)) };
      const step: CanonicalStep = { assistantText: '', toolCalls: [call], droppedThinkingCount: 0 };
      pending.set(call.callId, step);
      turn.steps.push(step);
      ranges[turn.index]!.end = pos;
      for (const path of extractChangedFiles(call.name, call.argumentsJson)) changedFiles.add(path);
    } else {
      const step = pending.get(data.call_id);
      if (!step || typeof data.output !== 'string') {
        lastUnmatchedOutput = pos;
        omitted++;
        continue;
      }
      step.toolCalls[0] = { ...step.toolCalls[0]!, resultText: charge(portableText(data.output)), isError: data.is_error === true };
      pending.delete(data.call_id);
      ranges[turn.index]!.end = pos;
    }
  }
  let activeContext: CanonicalSession['activeContext'];
  if (latest?.summary && !latest.opaque && key(latest.anchor) && !latest.anchor.startsWith('synthetic_') && !openTool && !pending.size) {
    const anchor = positions.get(latest.anchor);
    const boundary = anchor === undefined ? -1 : ranges.findIndex(range => range.start > anchor);
    if (anchor !== undefined && anchor < latest.position && anchor >= lastUnmatchedOutput &&
        boundary > 0 && ranges[boundary - 1]!.end <= anchor) {
      const index = compactions.length - 1;
      compactions[index] = { ...compactions[index]!, kind: 'native-checkpoint', beforeTurnIndex: boundary };
      activeContext = { kind: 'native-checkpoint', checkpointIndex: index };
    }
  }
  return { turns, changedFiles: [...changedFiles], compactions, activeContext,
    droppedThinkingCount: thinking, droppedSystemInjections: omitted };
}

export class OmnigentAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'Omnigent';
  readonly vendor = 'Omnigent';
  readonly storageKind = 'sqlite' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const roots = await databases([process.env.OMNIGENT_DATA_DIR ?? '', process.env.OMNIGENT_DIR ?? '', join(homedir(), '.omnigent'), ...overrides]);
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of await databases(roots)) try {
      const size = (await stat(path))?.size ?? 0, db = openReadOnly(path);
      try {
        const config = schema(db);
        const probe = db.prepare(`${config.items} AND type IN (1,'message') AND status IN (1,'completed') ORDER BY position LIMIT 129`);
        for (const meta of db.prepare(config.catalog).iterate()) {
          if (!key(meta.id) || typeof meta.tenant !== 'string' || !/^\d{1,19}$/.test(meta.tenant)) continue;
          let first: string | undefined, maybe = false, count = 0;
          try {
            for (const row of probe.iterate(256 * 1024, ...member(config, `${meta.tenant}:${meta.id}`))) {
              if (++count > 128 || row.data === null) { maybe = true; break; }
              const msg = message(payload(row.data));
              if (msg?.role === 'user') { first = msg.text; break; }
            }
          } catch { warning = 'Some Omnigent conversation previews could not be inspected safely.'; }
          sessions.push(describe(path, meta, size, first, !!first || maybe));
        }
      } finally { db.close(); }
    } catch { warning = 'An Omnigent database could not be inspected safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const item of (await this.discoverLocal(roots)).sessions) {
      const p = item.project!, prior = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.path ?? '', displayName: p.displayName, sourceRoot: item.sourcePath,
        sourceRoots: roots, existsOnDisk: !!p.path && (prior?.existsOnDisk ?? await isDirectory(p.path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, item.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef): Promise<CanonicalSession> {
    const path = ref.sourcePath;
    if (ref.agentId !== agent || !isAbsolute(path) || normalize(path) !== path || !isOmnigentDatabase(path) ||
        ref.sourceProfile !== undefined && ref.sourceProfile !== path || !(await stat(path))?.isFile() || await realpath(path) !== path) {
      fail('invalid', 'Invalid Omnigent session reference');
    }
    try {
      const db = openReadOnly(path);
      try {
        const config = schema(db);
        const meta = db.prepare(`${config.catalog} WHERE c.workspace_id=? AND c.id=?`).get(...member(config, ref.sessionId));
        if (!meta) fail('missing', 'Omnigent conversation was not found in the selected workspace');
        const info = describe(path, meta, 0);
        if (ref.workspacePath !== undefined && ref.workspacePath !== info.workspacePath) fail('conflict', 'Omnigent project changed; preview again');
        const history = parseTranscript(db, config, info);
        if (!history.turns.length) fail('missing', 'Omnigent conversation has no readable public user turns');
        const title = info.title === info.sessionId ? deriveTitle(history.turns, info.sessionId) : info.title;
        return { ...history, sourceAgent: agent, sourceSessionId: info.sessionId, sourcePath: path, originalCwd: info.workspacePath,
          sourceHash: createHash('sha256').update(JSON.stringify([info, history])).digest('hex'), title,
          createdAt: info.createdAt, updatedAt: info.updatedAt, parentSessionId: info.parentSessionId, rootSessionId: info.rootSessionId,
          relation: info.relation, agentLabel: info.agentLabel, warnings: [note] };
      } finally { db.close(); }
    } catch (err) {
      if (err instanceof ImporterError) throw err;
      fail('invalid', 'Omnigent database could not be read safely');
    }
  }
}
