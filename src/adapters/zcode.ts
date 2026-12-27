import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { cleanTitleText, extractChangedFiles, normalizeTimestamp, truncateTitle } from '../ir/normalize.ts';
import { fail, ImporterError, type CanonicalCompaction, type CanonicalContextMessage, type CanonicalSession,
  type CanonicalToolCall, type CanonicalTurn, type DiscoveredSession, type ExternalSessionRef,
  type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import type { RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const agent = 'zcode';
const dbName = 'db.sqlite';
const note = 'ZCode local CLI database. Only validated disk history is eligible for continuation.';
const maxRow = 16 * 1024 * 1024;
const maxBody = 64 * 1024 * 1024;
const maxRows = 250_000;
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && !v.includes('\0');
const titleOf = (v: unknown) => text(v) ? truncateTitle(cleanTitleText(v)) : '';
const pathOf = (v: unknown) => text(v) && isAbsolute(v) ? v : undefined;
const stamp = (v: unknown, fallback: number) =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : normalizeTimestamp(v, fallback);
const time = (v: unknown) => typeof v === 'number' ? v : v == null ? 0 : Date.parse(String(v));
const regular = (p: string) => lstat(p).catch(e => {
  if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') throw e;
  return undefined;
});
export const isZCodeDatabase = (path: string) => basename(path) === dbName;

async function stores(roots: readonly string[]) {
  const files = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    const options = isZCodeDatabase(root) ? [root] : [join(root, 'db', dbName), join(root, 'cli', 'db', dbName), join(root, dbName)];
    for (const path of options) if ((await regular(path))?.isFile() && await realpath(path) === path) {
      files.add(path);
      break;
    }
  }
  return [...files];
}

type Db = ReturnType<typeof openReadOnly>;
function schema(db: Db) {
  const s = columns(db, 'session'), m = columns(db, 'message'), p = columns(db, 'part');
  if (!['id','project_id','workspace_id','directory','title','time_created','time_updated'].every(k => s.has(k)) ||
      !['id','session_id','time_created','data'].every(k => m.has(k)) ||
      !['id','session_id','message_id','data'].every(k => p.has(k))) fail('invalid', 'Unsupported ZCode database schema');
  return { s, m, p };
}

const safeColumn = (key: string) => `CASE WHEN length(CAST(${key} AS BLOB)) <= 65536 THEN ${key} END AS ${key}`;
const dataColumn = `CASE WHEN typeof(data) = 'text' AND length(CAST(data AS BLOB)) <= ${maxRow} THEN data END AS body`;
function select(s: Set<string>) {
  const extras = ['parent_id','time_archived','task_type'].map(k => s.has(k) ? safeColumn(k) : `NULL AS ${k}`);
  extras.push(s.has('revert') ? "CASE WHEN length(CAST(revert AS BLOB)) > 65536 THEN 'oversized' ELSE revert END AS revert" : 'NULL AS revert');
  return `SELECT id, ${['project_id','workspace_id','directory','title'].map(safeColumn).join(', ')},
    time_created, time_updated, ${extras.join(', ')} FROM session WHERE ${s.has('time_deleted') ? 'COALESCE(time_deleted,0) = 0' : '1=1'}`;
}

function parse(v: string) {
  let data: unknown;
  try { data = JSON.parse(v); } catch { fail('invalid', 'Malformed ZCode JSON record'); }
  if (!object(data)) fail('invalid', 'Invalid ZCode JSON record');
  return data;
}

type Message = { id: string; time: number; info: RecordData; parts: RecordData[] };
function readMessages(db: Db, s: ReturnType<typeof schema>, id: string, created: number, hash: ReturnType<typeof createHash>) {
  const rows = new Map<string, Message>(), partIds = new Set<string>();
  let bytes = 0, count = 0;
  function decode(row: RecordData) {
    if (++count > maxRows || typeof row.body !== 'string' || (bytes += Buffer.byteLength(row.body)) > maxBody) {
      fail('too-large', 'Missing or oversized ZCode message history');
    }
    hash.update(JSON.stringify(row)).update('\n');
    return parse(row.body);
  }
  for (const row of db.prepare(`SELECT id,time_created,${dataColumn} FROM message WHERE session_id=?
    ORDER BY ${s.m.has('sequence') ? 'sequence IS NULL,sequence,' : ''}time_created,rowid`).iterate(id)) {
    if (!text(row.id) || rows.has(row.id)) fail('invalid', 'Invalid ZCode message identity');
    const info = decode(row);
    if ((info.id != null && info.id !== row.id) || (info.sessionID != null && info.sessionID !== id)) fail('conflict', 'Mixed ZCode message identity');
    rows.set(row.id, { id: row.id, time: stamp(row.time_created, created), info, parts: [] });
  }
  for (const row of db.prepare(`SELECT id,message_id,${dataColumn} FROM part WHERE session_id=?
    ORDER BY message_id,${s.p.has('sequence') ? 'sequence IS NULL,sequence,' : ''}${s.p.has('time_created') ? 'time_created,' : ''}id`).iterate(id)) {
    if (!text(row.id) || partIds.has(row.id) || !text(row.message_id)) fail('invalid', 'Invalid ZCode part identity');
    partIds.add(row.id);
    const message = rows.get(row.message_id);
    if (!message) fail('invalid', 'ZCode part has no owning message');
    const p = decode(row);
    if ((p.sessionID != null && p.sessionID !== id) || (p.messageID != null && p.messageID !== row.message_id)) {
      fail('conflict', 'Mixed ZCode part identity');
    }
    message.parts.push(p);
  }
  return [...rows.values()];
}

function activeBranch(messages: Message[], r: RecordData | undefined) {
  if (!r) return messages;
  if (!text(r.targetMessageID)) {
    if (r.scope === 'workspace' && !r.keptMessageIDs && !r.branchCutAfterMessageID) return messages;
    fail('invalid', 'Unverified ZCode rewind state');
  }
  const position = new Map(messages.map((m, i) => [m.id, i]));
  const target = position.get(r.targetMessageID), cut = position.get(r.branchCutAfterMessageID), tail = position.get(r.createdMessageID);
  if (target === undefined || r.branchCutAfterMessageID != null && (cut === undefined || cut < target) ||
      r.createdMessageID != null && r.branchCutAfterMessageID == null && (tail === undefined || tail < target)) {
    fail('invalid', 'Unverified ZCode rewind boundary');
  }
  let kept = messages.slice(0, target);
  if (r.keptMessageIDs !== undefined) {
    if (!Array.isArray(r.keptMessageIDs) || new Set(r.keptMessageIDs).size !== r.keptMessageIDs.length ||
        r.keptMessageIDs.some((key: unknown) => !text(key) || (position.get(key) ?? Infinity) >= target)) {
      fail('invalid', 'Invalid ZCode kept message IDs');
    }
    kept = r.keptMessageIDs.map((key: string) => messages[position.get(key)!]!);
  }
  return [...kept, ...messages.slice(cut !== undefined ? cut + 1 : tail ?? messages.length)];
}

const boundary = (m: Message) => m.parts.find(p => p.type === 'compaction' && (object(p.compactBoundary) || !p.timelineStatus));
const runtime = (m: Message) => m.info.synthetic === true || m.info.semantics?.transcriptVisibility === 'hidden' ||
  m.info.semantics?.uiVisibility === 'hidden' || m.info.semantics?.uiVisibility === 'debug' ||
  m.info.role === 'user' && m.info.anchor?.origin !== undefined && m.info.anchor.origin !== 'realUser' ||
  m.info.role === 'user' && m.info.semantics?.origin !== undefined &&
  !['user_prompt', 'slash_command'].includes(m.info.semantics.kind);
const plain = (p: RecordData) => p.type === 'text' && !p.ignored && !p.synthetic ? portableText(p.text) : '';
const screenshot = (p: RecordData) => p.type === 'tool' && p.state?.input?.source === 'browser_turn_end';
const ordinalPart = (p: RecordData) => ['text','reasoning','tool'].includes(p.type) && !screenshot(p);
function orderedParts(m: Message) {
  const parts = m.parts.filter(ordinalPart);
  if (!parts.every(p => Number.isSafeInteger(p.blockIndex) && p.blockIndex >= 0)) return m.parts;
  const sorted = [...parts].sort((a,b) => a.blockIndex - b.blockIndex);
  let index = 0;
  return m.parts.map(p => ordinalPart(p) ? sorted[index++]! : p);
}

type Parsed = { turns: CanonicalTurn[]; compactions: CanonicalCompaction[]; groups: Map<string, CanonicalContextMessage[]>;
  unavailable: Set<string>; thinking: number; omitted: number };

function project(messages: Message[]): Parsed {
  const turns: CanonicalTurn[] = [], compactions: CanonicalCompaction[] = [];
  const groups = new Map<string, CanonicalContextMessage[]>(), unavailable = new Set<string>();
  const pending = new Map<string, { call: { -readonly [K in keyof CanonicalToolCall]: CanonicalToolCall[K] }; owner: string }>();
  const seen = new Set<string>();
  let thinking = 0, omitted = 0;
  const add = (id: string, m: CanonicalContextMessage) => groups.get(id)!.push(m);
  for (const m of messages) {
    groups.set(m.id, []);
    const b = boundary(m);
    if (b || m.info.semantics?.kind === 'compact_summary') {
      const summary = portableText(m.info.summary?.body);
      if (summary.trim()) compactions.push({ kind: 'source-boundary', summaryText: summary,
        timestamp: m.time, beforeTurnIndex: turns.length });
      else unavailable.add(m.id);
      continue;
    }
    if (runtime(m)) { omitted++; continue; }
    if (m.info.role === 'user') {
      for (const p of m.parts.filter(p => p.type === 'tool_result')) {
        const id = p.tool_use_id;
        const target = pending.get(id);
        if (!target || typeof p.content !== 'string' && !Array.isArray(p.content)) { unavailable.add(m.id); continue; }
        const content = portableText(p.content);
        target.call.resultText = content; target.call.isError = p.is_error === true;
        pending.delete(id);
        add(m.id, { role: 'tool', callId: id, text: content, isError: target.call.isError });
      }
      const content = m.parts.map(plain).filter(Boolean).join('\n');
      if (content.trim()) {
        for (const call of pending.values()) unavailable.add(call.owner);
        pending.clear();
        turns.push({ index: turns.length, timestamp: m.time, userText: content, steps: [] });
        add(m.id, { role: 'user', text: content });
      }
      omitted += m.parts.filter(p => p.type === 'file' || p.synthetic || p.ignored).length;
      continue;
    }
    if (m.info.role !== 'assistant') { omitted++; unavailable.add(m.id); continue; }
    const turn = turns.at(-1);
    if (m.info.error || !turn) unavailable.add(m.id);
    const discarded = m.info.error?.name === 'StreamRecoveryDiscarded';
    const parts = orderedParts(m);
    for (const p of parts) {
      const body = discarded ? '' : plain(p);
      if (p.type === 'reasoning' || p.type === 'thinking') { thinking++; continue; }
      if (body.trim() && turn) {
        turn.steps.push({ assistantText: body, toolCalls: [], droppedThinkingCount: 0 });
        add(m.id, { role: 'assistant', text: body });
      }
      if (screenshot(p)) { omitted++; continue; }
      if (p.type !== 'tool' && p.type !== 'tool_use') {
        if (!['text','step-start','step-finish','timeline'].includes(p.type)) { omitted++; unavailable.add(m.id); }
        continue;
      }
      const legacy = p.type === 'tool_use';
      const id = legacy ? p.id : p.callID, name = legacy ? p.name : p.tool, args = legacy ? p.input : p.state?.input;
      if (!turn || !text(id) || !text(name) || !object(args) || p.metadata?.providerExecuted === true ||
          p.providerExecuted === true || p.metadata?.providerToolRound || seen.has(id)) {
        unavailable.add(m.id); continue;
      }
      seen.add(id);
      const call: { -readonly [K in keyof CanonicalToolCall]: CanonicalToolCall[K] } =
        { callId: id, name, argumentsJson: JSON.stringify(args) };
      turn.steps.push({ assistantText: '', toolCalls: [call], droppedThinkingCount: 0 });
      add(m.id, { role: 'assistant', text: '', calls: [{ ...call }] });
      if (legacy) { pending.set(id, { call, owner: m.id }); continue; }
      const state = p.state;
      const output = state.status === 'completed' ? state.output : state.status === 'error' ? state.error : undefined;
      if (typeof output !== 'string') { unavailable.add(m.id); continue; }
      call.resultText = output; call.isError = state.status === 'error';
      add(m.id, { role: 'tool', callId: id, text: output, isError: call.isError });
      if (state.attachments?.length || state.time?.compacted || p.time?.compacted || p.metadata?.modelCallWrapper) unavailable.add(m.id);
    }
  }
  for (const call of pending.values()) unavailable.add(call.owner);
  return { turns, compactions, groups, unavailable, thinking, omitted };
}

function continuation(messages: Message[], parsed: Parsed) {
  let index = messages.length - 1;
  while (index >= 0 && !boundary(messages[index]!)) index--;
  if (index < 0) return;
  const m = messages[index]!, b = boundary(m)!, compact = b.compactBoundary;
  const summary = portableText(m.info.summary?.body);
  if (!summary.trim() || !object(compact) || !text(compact.boundaryId) || m.info.semantics?.kind !== 'compact_summary' ||
      !Array.isArray(compact.summaryMessageIds) || compact.summaryMessageIds.length !== 1 || compact.summaryMessageIds[0] !== m.id ||
      compact.attachmentMessageIds?.length || compact.hookResultMessageIds?.length || compact.preCompactDiscoveredTools?.length) return;
  const leading = b.metadata?.compactLeadingMessageIds ?? [];
  const prior = new Map(messages.slice(0, index).map(row => [row.id, row]));
  if (!Array.isArray(leading) || leading.some(id => {
    const row = prior.get(id);
    return !row || !runtime(row);
  })) return;
  const segment = compact.preservedSegment;
  const tail = messages.slice(index + 1), preserved: Message[] = [];
  if (segment !== undefined) {
    if (!object(segment)) return;
    const start = messages.findIndex(row => row.id === segment.headMessageId), end = messages.findIndex(row => row.id === segment.tailMessageId);
    if (start < 0 || end < start || end >= index || segment.anchorMessageId !== m.id) return;
    const priorLeading = new Set(messages.flatMap(row => {
      const ids = boundary(row)?.metadata?.compactLeadingMessageIds;
      return Array.isArray(ids) ? ids : [];
    }));
    preserved.push(...messages.slice(start,end + 1).filter(row => !boundary(row) && !priorLeading.has(row.id) &&
      row.info.semantics?.providerVisibility !== 'hidden' && !(row.info.role === 'assistant' && row.info.error)));
  }
  const window: CanonicalContextMessage[] = [{ role: 'user', text: `[Imported ZCode conversation summary]\n\n${summary}` }];
  let omitted = leading.length;
  for (const row of [...preserved, ...tail]) {
    if (boundary(row) || row.info.semantics?.kind === 'compact_summary') return;
    if (runtime(row) || row.info.semantics?.providerVisibility === 'hidden') { omitted++; continue; }
    if (parsed.unavailable.has(row.id)) return;
    window.push(...(parsed.groups.get(row.id) ?? []));
    omitted += row.parts.filter(p => p.type === 'file' || p.synthetic || p.ignored).length;
  }
  return portableSnapshot(window, omitted, 'native-resume');
}

export class ZCodeAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'ZCode';
  readonly vendor = 'Z.ai';
  readonly storageKind = 'sqlite' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const roots = await stores([join(homedir(), '.zcode', 'cli'), process.env.ZCODE_DIR || '', ...overrides]);
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of await stores(roots)) try {
      const fallback = Math.round((await regular(path))?.mtimeMs ?? 0), db = openReadOnly(path);
      try {
        const s = schema(db), found = new Map<string, DiscoveredSession>(), seen = new Set<string>();
        const body = db.prepare('SELECT 1 FROM message WHERE session_id=? LIMIT 1');
        for (const row of db.prepare(`${select(s.s)} LIMIT ${maxRows + 1}`).iterate()) {
          if (!text(row.id)) continue;
          if (seen.has(row.id)) { found.delete(row.id); continue; }
          if (seen.size >= maxRows) fail('too-large', 'ZCode catalog exceeds the row limit');
          seen.add(row.id);
          const cwd = pathOf(row.directory), key = [row.project_id, row.workspace_id].find(text), created = stamp(row.time_created, fallback);
          const project = key ? localProject(agent, 'native', JSON.stringify([path, key]), null, (cwd && basename(cwd)) || key) :
            cwd ? localProject(agent, 'cwd', cwd, cwd) : localProject(agent, 'fallback', path, null, 'ZCode');
          found.set(row.id, { agentId: agent, sessionId: row.id, sourcePath: path, sourceProfile: path, workspacePath: cwd,
            project, projectSource: project.projectSource, title: titleOf(row.title) || row.id,
            createdAt: created, updatedAt: stamp(row.time_updated, created), sizeBytes: 0, bodyAvailable: !!body.get(row.id),
            archived: time(row.time_archived) > 0, parentSessionId: text(row.parent_id) ? row.parent_id : undefined,
            relation: text(row.parent_id) ? row.task_type === 'subagent' ? 'subagent' : 'child' : undefined });
        }
        for (const s of found.values()) sessions.push(s);
      } finally { db.close(); }
    } catch { warning = 'A ZCode database could not be read safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const row of (await this.discoverLocal(roots)).sessions) {
      const p = row.project!, prior = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.path ?? '', displayName: p.displayName,
        sourceRoot: row.sourcePath, sourceRoots: roots, existsOnDisk: !!p.path && (prior?.existsOnDisk ?? await isDirectory(p.path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, row.updatedAt) });
    }
    return [...groups.values()].sort((a,b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(row => row.project?.id === workspace.id).sort((a,b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef): Promise<CanonicalSession> {
    const { sourcePath: path, sessionId: id } = ref;
    if (ref.agentId !== agent || !isAbsolute(path) || !isZCodeDatabase(path) || !text(id) ||
        ref.sourceProfile !== undefined && ref.sourceProfile !== path) fail('invalid', 'Invalid ZCode session reference');
    const file = await regular(path);
    if (!file?.isFile() || await realpath(path) !== path) fail('missing', 'ZCode database is unavailable');
    try {
      const db = openReadOnly(path);
      try {
        const s = schema(db), selected = db.prepare(`${select(s.s)} AND id=? LIMIT 2`).all(id), entry = selected[0];
        if (selected.length !== 1 || !entry) fail('missing', 'ZCode session is unavailable');
        const cwd = pathOf(entry.directory);
        if (ref.workspacePath !== undefined && ref.workspacePath !== cwd) fail('conflict', 'ZCode working directory changed; preview again');
        const created = stamp(entry.time_created, Math.round(file.mtimeMs)), updated = stamp(entry.time_updated, created);
        const hash = createHash('sha256').update(JSON.stringify(entry)).update('\n');
        const all = readMessages(db, s, id, created, hash);
        if (entry.revert != null && typeof entry.revert !== 'string') fail('invalid', 'Invalid ZCode rewind state');
        const rewind = typeof entry.revert === 'string' && entry.revert ? parse(entry.revert) : undefined;
        const branch = activeBranch(all, rewind), parsed = project(branch);
        if (!parsed.turns.length) fail('missing', 'No readable user turns in the ZCode session');
        const activeContext = !rewind || rewind.branchCutAfterMessageID ? continuation(branch, parsed) : undefined;
        const parent = text(entry.parent_id) ? entry.parent_id : undefined;
        const warnings = [note];
        if (branch.length !== all.length) warnings.push('Only the selected ZCode conversation branch was imported.');
        return { sourceAgent: agent, sourceSessionId: id, sourcePath: path, sourceHash: hash.digest('hex'), originalCwd: cwd,
          title: titleOf(entry.title) || truncateTitle(cleanTitleText(parsed.turns[0]!.userText)) || id,
          createdAt: created, updatedAt: updated, turns: parsed.turns, compactions: parsed.compactions, activeContext,
          changedFiles: [...new Set(parsed.turns.flatMap(t => t.steps.flatMap(step =>
            step.toolCalls.flatMap(c => extractChangedFiles(c.name, c.argumentsJson)))))],
          droppedThinkingCount: parsed.thinking, droppedSystemInjections: parsed.omitted, warnings,
          parentSessionId: parent, relation: parent ? entry.task_type === 'subagent' ? 'subagent' : 'child' : undefined };
      } finally { db.close(); }
    } catch (error) {
      if (error instanceof ImporterError) throw error;
      fail('invalid', 'ZCode database could not be read safely');
    }
  }
}
