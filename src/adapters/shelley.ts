import { lstat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { cleanTitleText, computeContentHash, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, type CanonicalContextMessage, type DiscoveredSession, type ExternalSessionRef,
  type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { home } from './file-adapter.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const agent = 'shelley', dbName = 'shelley.db', maxRow = 32 * 1024 * 1024;
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const key = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 512 && !/[\x00-\x1f]/.test(v);
const seq = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0;
const cwd = (v: unknown) => typeof v === 'string' && !v.includes('\0') && isAbsolute(v) ? v : undefined;
const title = (v: unknown) => typeof v === 'string' ? truncateTitle(cleanTitleText(v)) : '';
const time = (v: unknown, fallback = 0) => normalizeTimestamp(typeof v === 'string' &&
  /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?$/.test(v) ? `${v.replace(' ', 'T')}Z` : v, fallback);
const stat = (path: string) => lstat(path).catch(() => undefined);
const internal = new Set(['gitinfo', 'modelchange', 'slug', 'error', 'warning', 'mcpapp', 'profileturn', 'livetranscript']);
const userStamps = new Set(['compaction_carried', 'carried_from_sequence_id', 'live_delivery_id']);
type Db = ReturnType<typeof openReadOnly>;
type ToolCall = NonNullable<Extract<CanonicalContextMessage, { role: 'assistant' }>['calls']>[number];
type ToolResult = Extract<CanonicalContextMessage, { role: 'tool' }>;
type Item = { from: number; to: number; original: boolean; kind: string; text: string;
  calls: ToolCall[]; results: ToolResult[]; valid: boolean; omitted: number };
type Stored = { item: Item; generation: number; excludes: boolean; timestamp: number;
  carried?: number; isCopy: boolean; summary: boolean; metadata?: RecordData };

function parse(value: unknown): unknown {
  if (value == null || value === '') return undefined;
  if (typeof value !== 'string') fail('invalid', 'Unsupported Shelley message encoding');
  try { return JSON.parse(value); } catch { fail('invalid', 'Malformed Shelley message'); }
}

function schema(db: Db) {
  const conversations = columns(db, 'conversations'), messages = columns(db, 'messages');
  if (!['conversation_id', 'slug', 'created_at', 'updated_at'].every(c => conversations.has(c)) ||
    !['conversation_id', 'sequence_id', 'type', 'llm_data', 'user_data', 'created_at'].every(c => messages.has(c))) {
    fail('invalid', 'Unsupported Shelley SQLite schema');
  }
  const native = conversations.has('current_generation') && messages.has('generation') && messages.has('excluded_from_context');
  const extra = ['cwd', 'parent_conversation_id', 'archived', 'is_draft', 'user_initiated', 'agent_working', 'current_generation', 'conversation_options'];
  const fields = ['conversation_id', 'slug', 'created_at', 'updated_at', ...extra.filter(c => conversations.has(c))];
  return { fields, native, messages };
}

function publicToolOutput(content: unknown) {
  if (!Array.isArray(content)) return;
  const parts: string[] = [];
  let omitted = 0;
  for (const part of content) {
    if (object(part) && part.Type === 2 && typeof part.Text === 'string') parts.push(portableText(part.Text));
    else omitted++;
  }
  return { text: parts.join('\n'), omitted };
}

function projectRow(db: Db, path: string, meta: RecordData) {
  const vm = columns(db, 'conversation_vms'), vmProject = columns(db, 'profile_vms');
  const remote = vm.has('conversation_id') &&
    !!db.prepare('SELECT 1 FROM conversation_vms WHERE conversation_id=? LIMIT 1').get(meta.conversation_id);
  const opts = parse(meta.conversation_options);
  const profile = object(opts) && key(opts.profile) ? opts.profile : undefined;
  const projects = columns(db, 'profile_projects');
  const row = profile && projects.has('profile') && projects.has('cwd') ?
    db.prepare(`SELECT cwd${projects.has('id') ? ',id' : ''} FROM profile_projects WHERE profile=? LIMIT 1`).get(profile) : undefined;
  const working = remote ? undefined : cwd(meta.cwd);
  const usesVm = profile && vmProject.has('profile') &&
    !!db.prepare('SELECT 1 FROM profile_vms WHERE profile=? LIMIT 1').get(profile);
  const project = row ? localProject(agent, 'native', JSON.stringify([path, row.id ?? profile]), usesVm ? null : cwd(row.cwd) ?? null, profile) :
    working ? localProject(agent, 'cwd', JSON.stringify([path, working]), working) :
      localProject(agent, 'fallback', path, null, basename(dirname(path)));
  return { project, working };
}

function relation(meta: RecordData, explicitFork = false) {
  return key(meta.parent_conversation_id) ? { parentSessionId: meta.parent_conversation_id,
    relation: meta.user_initiated === 0 ? 'subagent' as const : explicitFork ? 'fork' as const : 'child' as const } : {};
}

function describe(path: string, meta: RecordData, project: ReturnType<typeof projectRow>, hasBody: boolean, fallbackTitle?: string, fork = false): DiscoveredSession {
  const createdAt = time(meta.created_at);
  return { agentId: agent, sessionId: meta.conversation_id, sourcePath: path, sourceProfile: path, workspacePath: project.working,
    project: project.project, projectSource: project.project.projectSource, title: title(meta.slug) || fallbackTitle || meta.conversation_id,
    createdAt, updatedAt: time(meta.updated_at, createdAt), sizeBytes: 0, bodyAvailable: hasBody, archived: meta.archived === 1,
    ...relation(meta, fork) };
}

function message(row: RecordData): Stored {
  const kind = String(row.type), n = row.sequence_id;
  const item: Item = { from: n, to: n, original: true, kind, text: '', calls: [], results: [], valid: true, omitted: 0 };
  const base = { item, generation: Number(row.generation ?? 1), excludes: row.excluded_from_context === 1, timestamp: time(row.created_at),
    summary: false, isCopy: false };
  if (internal.has(kind) || kind === 'system') return base;
  const data = kind === 'user' || kind === 'inplacecompaction' ? parse(row.user_data) : undefined;
  const metadata = object(data) ? data : undefined;
  if (kind === 'inplacecompaction') return { ...base, metadata };
  if (!['user', 'agent', 'tool'].includes(kind)) { item.valid = false; return base; }
  const llm = parse(row.llm_data);
  if (!object(llm) || llm.Role !== (kind === 'agent' ? 1 : 0) || !Array.isArray(llm.Content)) {
    item.valid = false;
    return base;
  }
  if (llm.ErrorType || llm.ToolUse || llm.GeminiInteractionsSteps) item.valid = false;
  const text: string[] = [];
  for (const part of llm.Content) {
    if (!object(part)) { item.valid = false; continue; }
    if (part.Type === 2 && typeof part.Text === 'string') {
      if (part.Text.trim()) text.push(portableText(part.Text));
      if (part.MediaType || part.Data) item.omitted++;
    } else if (part.Type === 3 || part.Type === 4 || [7, 8, 9].includes(part.Type)) {
      item.omitted++;
    } else if (part.Type === 5 && kind === 'agent' && key(part.ID) && key(part.ToolName) && (part.ToolInput == null || object(part.ToolInput))) {
      item.calls.push({ callId: part.ID, name: part.ToolName, argumentsJson: JSON.stringify(part.ToolInput ?? {}) });
    } else if (part.Type === 6 && kind !== 'agent' && key(part.ToolUseID)) {
      const output = publicToolOutput(part.ToolResult ?? []);
      if (!output) item.valid = false;
      else {
        item.omitted += output.omitted;
        item.results.push({ role: 'tool', callId: part.ToolUseID, text: output.text, isError: part.ToolError === true });
      }
    } else item.valid = false;
  }
  item.text = text.join('');
  const isCopy = metadata?.compaction_carried === true || metadata?.compaction_carried === 'true';
  const carriedRaw = metadata?.carried_from_sequence_id;
  const carried = typeof carriedRaw === 'string' && /^\d+$/.test(carriedRaw) ? Number(carriedRaw) : carriedRaw;
  if (kind === 'user' && item.results.length) { item.kind = 'tool'; item.text = ''; }
  if (kind === 'user' && item.kind === 'user' && item.text.startsWith('[Messages compacted:')) {
    item.kind = 'host';
    item.valid = false;
  }
  let summary = false;
  if (item.kind === 'user' && data != null && (!metadata || Object.keys(metadata).some(k => !userStamps.has(k)))) {
    if (metadata?.distilled === 'true' && typeof metadata.distillation_content === 'string' && portableText(metadata.distillation_content).trim()) {
      item.text = portableText(metadata.distillation_content);
      summary = true;
    } else item.kind = 'host';
  }
  return { ...base, carried: seq(carried) ? carried : undefined, isCopy, summary };
}

function readRows(db: Db, id: string, config: ReturnType<typeof schema>) {
  const columns = config.messages, rows: Stored[] = [];
  const sized = (col: 'llm_data' | 'user_data') => `CASE WHEN length(CAST(${col} AS BLOB))<=${maxRow} THEN ${col} END AS ${col}`;
  const optional = ['generation', 'excluded_from_context'].filter(c => columns.has(c));
  let previous = 0;
  for (const row of db.prepare(`SELECT sequence_id,type,created_at,${sized('llm_data')},${sized('user_data')},
    (coalesce(length(CAST(llm_data AS BLOB)),0)>${maxRow} OR coalesce(length(CAST(user_data AS BLOB)),0)>${maxRow}) AS oversized
    ${optional.length ? ',' + optional.join(',') : ''} FROM messages WHERE conversation_id=? ORDER BY sequence_id`).iterate(id)) {
    if (!seq(row.sequence_id) || row.sequence_id <= previous) fail('invalid', 'Shelley message order is ambiguous');
    if (row.oversized === 1 && !internal.has(String(row.type)) && row.type !== 'system') fail('too-large', 'Shelley message exceeds 32 MiB');
    if (config.native && (!seq(row.generation) || ![0, 1].includes(Number(row.excluded_from_context)))) {
      fail('invalid', 'Invalid Shelley context membership');
    }
    previous = row.sequence_id;
    rows.push(message(row));
  }
  return rows;
}

function archive(rows: Stored[]) {
  const result: RecordData[] = [], seen = new Map<number, string>();
  const pending = new Set<string>(), used = new Set<string>();
  let started = false, omittedCopies = 0;
  for (const row of rows) {
    const { item, timestamp } = row;
    if (row.summary) {
      if (item.text.trim()) result.push({ type: 'compaction', summary: item.text, timestamp, sourceBoundary: true });
    } else if (item.kind === 'user' && item.text.trim()) {
      if (row.isCopy && row.carried !== undefined) {
        if (row.carried >= item.from) fail('invalid', 'Shelley compaction copy has an invalid origin');
        const original = seen.get(row.carried);
        if (original !== undefined && original !== item.text) fail('conflict', 'Shelley compaction copy differs from its origin');
        if (original !== undefined) { omittedCopies++; continue; }
        seen.set(row.carried, item.text);
      }
      seen.set(item.from, item.text);
      started = true;
      pending.clear();
      result.push({ role: 'user', content: item.text, timestamp });
    } else if (item.kind === 'agent' && started) {
      const toolCalls = item.calls.filter(call => {
        if (used.has(call.callId)) return false;
        used.add(call.callId);
        pending.add(call.callId);
        return true;
      }).map(call => ({ type: 'function', id: call.callId, function: { name: call.name, arguments: call.argumentsJson } }));
      if (item.text.trim() || toolCalls.length) result.push({ role: 'assistant', content: item.text, timestamp, toolCalls });
    } else if (item.kind === 'tool' && started) {
      for (const tool of item.results) if (pending.delete(tool.callId)) {
        result.push({ role: 'tool', toolCallId: tool.callId, content: tool.text, isError: tool.isError, timestamp });
      }
    } else if (item.kind === 'inplacecompaction' && Array.isArray(row.metadata?.squishes)) {
      for (const s of row.metadata.squishes) if (object(s) && seq(s.from_sequence_id) && seq(s.to_sequence_id) &&
        s.from_sequence_id <= s.to_sequence_id && s.to_sequence_id < item.from && typeof s.summary === 'string' && portableText(s.summary).trim()) {
        result.push({ type: 'compaction', summary: portableText(s.summary), timestamp, sourceBoundary: true });
      }
    }
  }
  return { result, omittedCopies };
}

function replay(view: Item[], delta: RecordData | undefined): Item[] | undefined {
  const names = ['trims', 'squishes', 'hidden_sequence_ids', 'hidden_tool_use_ids'];
  if (!delta || Object.keys(delta).some(name => !names.includes(name) || !Array.isArray(delta[name]))) return;
  const locate = (n: unknown) => seq(n) ? view.findIndex(item => item.original && item.from === n) : -1;
  for (const trim of delta.trims ?? []) {
    if (!object(trim) || !key(trim.tool_use_id)) return;
    const index = locate(trim.sequence_id), item = view[index];
    if (!item || item.results.filter(r => r.callId === trim.tool_use_id).length !== 1) return;
    view[index] = { ...item, results: item.results.map(r => r.callId === trim.tool_use_id ?
      { ...r, text: '[Tool output omitted during source compaction]' } : r) };
  }
  for (const range of delta.squishes ?? []) {
    if (!object(range) || !seq(range.from_sequence_id) || !seq(range.to_sequence_id) || typeof range.summary !== 'string') return;
    const first = view.findIndex(item => item.from === range.from_sequence_id);
    const last = view.findIndex(item => item.to === range.to_sequence_id), text = portableText(range.summary);
    if (first < 0 || last < first || !text.trim() || view[first]!.results.length || view[last]!.calls.length) return;
    const inner = new Set(view.slice(first, last + 1).flatMap(item =>
      [...item.calls.map(c => c.callId), ...item.results.map(r => r.callId)]));
    if (view.some((item, i) => (i < first || i > last) && [...item.calls, ...item.results].some(x => inner.has(x.callId)))) return;
    view.splice(first, last - first + 1, { from: range.from_sequence_id, to: range.to_sequence_id, original: false, kind: 'user',
      text: `[Imported Shelley conversation summary]\n\n${text}`, calls: [], results: [], valid: true, omitted: 0 });
  }
  for (const n of delta.hidden_sequence_ids ?? []) {
    const index = locate(n);
    if (index < 0) return;
    view.splice(index, 1);
  }
  for (const id of delta.hidden_tool_use_ids ?? []) {
    if (!key(id) || view.filter(item => item.calls.some(c => c.callId === id)).length !== 1 ||
      view.filter(item => item.results.some(r => r.callId === id)).length !== 1) return;
    view = view.flatMap(item => {
      const calls = item.calls.filter(c => c.callId !== id), results = item.results.filter(r => r.callId !== id);
      if ((calls.length !== item.calls.length && !calls.length) ||
        (results.length !== item.results.length && !results.length && !item.text)) return [];
      return [{ ...item, calls, results }];
    });
  }
  return view;
}

function continuation(rows: Stored[], meta: RecordData, native: boolean) {
  if (!native || !seq(meta.current_generation) || meta.agent_working === 1 ||
    rows.some(row => row.generation > meta.current_generation)) return;
  let view: Item[] = [];
  let omitted = 0;
  for (const row of rows) {
    const { item } = row;
    if (row.generation !== meta.current_generation || row.excludes || internal.has(item.kind)) continue;
    if (item.kind === 'system') { omitted++; continue; }
    if (item.kind === 'inplacecompaction') {
      const next = replay(view, row.metadata);
      if (!next) return;
      view = next;
    } else view.push(row.summary ? { ...item, text: `[Imported Shelley conversation summary]\n\n${item.text}` } : item);
  }
  const messages: CanonicalContextMessage[] = [];
  for (const item of view) {
    if (!item.valid) return;
    omitted += item.omitted;
    if (item.kind === 'host') { omitted++; continue; }
    if (item.kind === 'user' && item.text.trim()) messages.push({ role: 'user', text: item.text });
    else if (item.kind === 'agent' && (item.text.trim() || item.calls.length)) messages.push({ role: 'assistant', text: item.text, calls: item.calls });
    else if (item.kind === 'tool') messages.push(...item.results);
    else if (!['user', 'agent'].includes(item.kind)) return;
  }
  return portableSnapshot(messages, omitted, 'native-resume');
}

async function databases(roots: readonly string[]) {
  const files = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    const path = (await stat(root))?.isDirectory() ? join(root, dbName) : root;
    if ((await stat(path))?.isFile()) files.add(path);
  }
  return [...files];
}

export class ShelleyAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'Shelley';
  readonly vendor = 'exe.dev';
  readonly storageKind = 'sqlite' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'Shelley local SQLite. Provider internals, queued messages, and execution state are not imported.';

  async detect(overrides: string[] = []) {
    const roots = await databases([...overrides, process.env.SHELLEY_DB ?? '', process.env.SHELLEY_DB_PATH ?? '', process.env.SHELLEY_DIR ?? '',
      join(process.env.XDG_CONFIG_HOME || home('.config'), 'shelley')]);
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, roots, detected: !!roots.length };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of await databases(roots)) try {
      const db = openReadOnly(path);
      try {
        const config = schema(db);
        const fork = config.messages.has('forked_from_message_id') ? `,EXISTS(SELECT 1 FROM messages f
          WHERE f.conversation_id=c.conversation_id AND f.forked_from_message_id IS NOT NULL) AS forked` : '';
        const candidates = db.prepare(`SELECT ${config.fields.join(',')}${fork} FROM conversations c`);
        const first = db.prepare(`SELECT p.value AS block FROM messages m, json_each(CASE
          WHEN json_valid(m.llm_data) THEN m.llm_data ELSE '{}' END,'$.Content') p
          WHERE m.conversation_id=? AND m.type='user' AND (m.user_data IS NULL OR m.user_data IN ('','null') OR
            json_type(CASE WHEN json_valid(m.user_data) THEN m.user_data END)='object'
            AND NOT EXISTS(SELECT 1 FROM json_each(CASE WHEN json_valid(m.user_data) THEN m.user_data END) k
              WHERE k.key NOT IN ('compaction_carried','carried_from_sequence_id','live_delivery_id')))
            AND CASE WHEN p.type='object' THEN json_extract(p.value,'$.Type')=2
              AND trim(coalesce(json_extract(p.value,'$.Text'),''))<>'' ELSE 0 END
            AND NOT EXISTS(SELECT 1 FROM json_each(m.llm_data,'$.Content') b WHERE
              CASE WHEN b.type='object' THEN json_extract(b.value,'$.Type')=6 ELSE 0 END)
          ORDER BY m.sequence_id,p.key LIMIT 1`);
        for (const meta of candidates.iterate()) {
          if (!key(meta.conversation_id) || meta.is_draft === 1) continue;
          const candidate = first.get(meta.conversation_id);
          const block = candidate && parse(candidate.block);
          const fallback = object(block) && typeof block.Text === 'string' ? titleCandidateFromUserText(block.Text) : undefined;
          sessions.push(describe(path, meta, projectRow(db, path, meta), !!fallback, fallback, meta.forked === 1));
        }
      } finally { db.close(); }
    } catch { warning = 'A Shelley database could not be read safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, prior = groups.get(p.id), path = p.path ?? '';
      groups.set(p.id, { agentId: agent, id: p.id, path, displayName: p.displayName, sourceRoot: s.sourcePath,
        sourceRoots: roots, existsOnDisk: !!path && (prior?.existsOnDisk ?? await isDirectory(path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, s.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath;
    if (ref.agentId !== agent || !isAbsolute(path) || !key(ref.sessionId) || !(await stat(path))?.isFile() ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== path) fail('invalid', 'Invalid Shelley session reference');
    const db = openReadOnly(path);
    try {
      const config = schema(db);
      const meta = db.prepare(`SELECT ${config.fields.join(',')} FROM conversations WHERE conversation_id=?`).get(ref.sessionId);
      if (!meta || meta.is_draft === 1) fail('missing', 'Shelley conversation is missing or is a draft');
      const project = projectRow(db, path, meta);
      if (ref.workspacePath !== undefined && ref.workspacePath !== project.working) fail('conflict', 'Shelley workspace changed');
      const rows = readRows(db, ref.sessionId, config);
      const { result, omittedCopies } = archive(rows);
      const first = result.find(row => row.role === 'user');
      if (!first) fail('missing', 'Shelley conversation has no readable public user prompts');
      const fork = config.messages.has('forked_from_message_id') && !!db.prepare(`SELECT 1 FROM messages
        WHERE conversation_id=? AND forked_from_message_id IS NOT NULL LIMIT 1`).get(ref.sessionId);
      const info = describe(path, meta, project, true, titleCandidateFromUserText(first.content), fork);
      const activeContext = continuation(rows, meta, config.native);
      const session = await sessionFromRecords({ agent, id: ref.sessionId, path, cwd: info.workspacePath, title: info.title, rows: result,
        created: info.createdAt, updated: info.updatedAt, sourceHash: computeContentHash(JSON.stringify([result, activeContext, info])),
        warnings: [this.formatNote, ...(!activeContext ? ['No verified Shelley model window; continuation uses the budgeted archive.'] : []),
          ...(omittedCopies ? ['Repeated compaction copies were excluded from the public archive.'] : [])] });
      return { ...session, ...relation(meta, fork), ...(activeContext ? { activeContext } : {}) };
    } finally { db.close(); }
  }
}
