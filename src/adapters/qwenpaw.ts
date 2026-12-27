import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { cleanTitleText, computeContentHash, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, type CanonicalContextMessage, type DiscoveredSession, type ExternalSessionRef,
  type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { home } from './file-adapter.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { resolveExistingRoots } from './utils.ts';

const agent = 'qwenpaw', maxJson = 64 * 1024 * 1024, maxObject = 16 * 1024 * 1024;
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const key = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 1024 && !/[\x00-\x1f]/.test(v);
const component = (v: unknown): v is string => key(v) && !v.startsWith('.') && !/[\\/:*?"<>|~#%]/.test(v);
const storageId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,250}$/.test(v);
const digest = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const stat = (path: string) => lstat(path, { bigint: true }).catch(() => undefined);
const dirs = (path: string) => readdir(path, { withFileTypes: true }).catch(() => []);
const stamp = (s: Awaited<ReturnType<typeof stat>>) => s ? `${s.dev}:${s.ino}:${s.size}:${s.ctimeNs}:${s.mtimeNs}` : undefined;
const titleOf = (v: unknown) => typeof v === 'string' ? truncateTitle(cleanTitleText(v)) : '';
const codec = new TextDecoder('utf-8', { fatal: true });
const inactive = ['created', 'in_progress', 'running', 'pending'];
type Db = ReturnType<typeof openReadOnly>;
type Location = { path: string; workspace: string; kind: 'legacy' | 'db'; name: string };

function parse(text: string) {
  try { return JSON.parse(text) as unknown; }
  catch { fail('invalid', 'Invalid QwenPaw JSON record'); }
}

async function readFile(path: string, limit: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.size > limit) fail('too-large', 'QwenPaw JSON file has an unsupported type or size');
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) fail('conflict', 'QwenPaw JSON changed while reading');
      offset += bytesRead;
    }
    if (stamp(await stat(path)) !== stamp(before) || stamp(await file.stat({ bigint: true })) !== stamp(before)) {
      fail('conflict', 'QwenPaw JSON changed while reading');
    }
    const data = parse(codec.decode(bytes));
    if (!object(data)) fail('invalid', 'Unsupported QwenPaw JSON document');
    return { data, stamp: stamp(before), size: bytes.length, time: Math.floor(Number(before.mtimeMs)) };
  } finally { await file.close(); }
}

function location(path: string): Location | undefined {
  const dir = dirname(path), name = basename(path);
  if (basename(dir) === 'transcripts' && name.endsWith('.db') && storageId(name.slice(0, -3))) {
    return { path, workspace: dirname(dir), name: name.slice(0, -3), kind: 'db' };
  }
  if (!name.endsWith('.json') || !component(name.slice(0, -5))) return;
  if (basename(dir) === 'sessions') return { path, workspace: dirname(dir), name: name.slice(0, -5), kind: 'legacy' };
  if (basename(dirname(dir)) === 'sessions' && component(basename(dir))) {
    return { path, workspace: dirname(dirname(dir)), name: `${basename(dir)}:${name.slice(0, -5)}`, kind: 'legacy' };
  }
}

export const isQwenPawFile = (path: string) => !!location(path);

function legacyPaths(chat: RecordData) {
  if (!key(chat.session_id)) return [];
  const safe = (v: string) => v.replace(/[\\/:*?"<>|]/g, '--');
  const id = safe(chat.session_id), user = key(chat.user_id) ? safe(chat.user_id) : '';
  const name = user && user !== id ? `${user}_${id}` : id;
  const channel = key(chat.channel) ? safe(chat.channel) : '';
  return component(name) ? [name, ...(component(channel) ? [`${channel}:${name}`] : [])] : [];
}

async function registry(workspace: string) {
  const path = join(workspace, 'chats.json');
  if (!(await stat(path))?.isFile()) return { path, revision: undefined, chats: [] as RecordData[] };
  const file = await readFile(path, maxObject);
  if (file.data.version !== 1 || !Array.isArray(file.data.chats)) fail('invalid', 'Unsupported QwenPaw chat registry');
  return { path, revision: file.stamp, chats: file.data.chats.filter(object) as RecordData[] };
}

type Projection = { rows: RecordData[]; context: CanonicalContextMessage[]; valid: boolean; omitted: number };
function projection(messages: RecordData[], runtime = false): Projection {
  const rows: RecordData[] = [], context: CanonicalContextMessage[] = [];
  const pending = new Map<string, string>(), seen = new Set<string>();
  let valid = true, omitted = 0, started = false;
  const omit = () => { omitted++; };
  const addText = (role: 'user' | 'assistant', text: string, timestamp: unknown) => {
    if (!text.trim()) return;
    if (role === 'user') { started = true; if (pending.size) valid = false; pending.clear(); }
    if (!started) { valid = false; return; }
    context.push({ role, text });
    rows.push({ role, content: text, timestamp });
  };
  for (const msg of messages) {
    const role = msg.role, timestamp = msg.timestamp ?? msg.created_at;
    const tag = msg.metadata?.qwenpaw_tag ?? msg.metadata?.metadata?.qwenpaw_tag;
    if (msg.type === 'reasoning' || msg.hidden === true || (!runtime && role !== 'user' && inactive.includes(msg.status))) {
      omit(); continue;
    }
    if (tag && tag !== 'external_user_query') {
      if (runtime && !['auto_continue', 'loop_continuation', 'rubric_evaluation', 'scroll_memory'].includes(tag)) valid = false;
      omit();
      continue;
    }
    const original = role === 'user' && !runtime && msg.metadata?.qwenpaw_original_user_content;
    const content: unknown = Array.isArray(original) && original.length ? original : msg.content;
    const parts: unknown[] = typeof content === 'string' ? [{ type: 'text', text: content }] :
      Array.isArray(content) ? content : [];
    let chunks: string[] = [], calls: NonNullable<Extract<CanonicalContextMessage, { role: 'assistant' }>['calls']>[number][] = [];
    const flush = () => {
      if (calls.length) {
        if (!started) valid = false;
        else {
          const text = chunks.join('');
          context.push({ role: 'assistant', text, calls });
          rows.push({ role: 'assistant', content: text, timestamp, toolCalls: calls.map(call => ({
            type: 'function', id: call.callId, function: { name: call.name, arguments: call.argumentsJson },
          })) });
        }
      } else if (role === 'user' || role === 'assistant') addText(role, chunks.join(''), timestamp);
      chunks = []; calls = [];
    };
    for (const part of parts) {
      if (!object(part)) { valid = false; continue; }
      if (part.hidden === true || part.thought === true || part.thoughtSignature || part.delta === true ||
        ['reasoning', 'thinking', 'hint', 'image', 'audio', 'video', 'file', 'data'].includes(part.type) &&
        !(part.type === 'data' && ['plugin_call', 'plugin_call_output'].includes(msg.type))) { omit(); continue; }
      if (part.type === 'text') {
        if (typeof part.text !== 'string') valid = false;
        else if (role === 'user' || role === 'assistant') chunks.push(portableText(part.text));
        else omit();
        continue;
      }
      const call = part.type === 'tool_call' || part.type === 'tool_use' ? part :
        msg.type === 'plugin_call' && part.type === 'data' && object(part.data) ? part.data : undefined;
      if (call && role === 'assistant') {
        const id = call.id ?? call.call_id;
        let args: unknown = call.input ?? call.arguments ?? call.raw_input;
        if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = undefined; } }
        if (!key(id) || !key(call.name) || !object(args) || seen.has(id)) { valid = false; continue; }
        seen.add(id);
        pending.set(id, call.name);
        calls.push({ callId: id, name: call.name, argumentsJson: JSON.stringify(args) });
        continue;
      }
      const result = part.type === 'tool_result' ? part :
        msg.type === 'plugin_call_output' && part.type === 'data' && object(part.data) ? part.data : undefined;
      if (result && ['tool', 'system', 'user'].includes(role)) {
        if (chunks.length || calls.length) flush();
        const id = result.id ?? result.call_id;
        if (!key(id) || !started || !pending.has(id) || result.name != null && result.name !== pending.get(id) ||
          inactive.includes(result.state)) { valid = false; continue; }
        let output: unknown = result.output;
        if (msg.type === 'plugin_call_output' && typeof output === 'string' && /^\s*\[/.test(output)) {
          try { const decoded: unknown = JSON.parse(output); if (Array.isArray(decoded)) output = decoded; } catch { /* Plain text. */ }
        }
        const text = typeof output === 'string' ? portableText(output) : Array.isArray(output) ?
          output.flatMap(block => object(block) && block.type === 'text' && block.hidden !== true && !block.thought &&
            !block.thoughtSignature && typeof block.text === 'string' ? [portableText(block.text)] : []).join('\n') : undefined;
        if (text === undefined || Array.isArray(output) && !text && output.length) { valid = false; continue; }
        pending.delete(id);
        const isError = result.is_error === true || ['error', 'failed'].includes(result.state);
        context.push({ role: 'tool', callId: id, text, isError });
        rows.push({ role: 'tool', toolCallId: id, content: text, isError, timestamp });
        continue;
      }
      valid = false;
    }
    flush();
  }
  return { rows, context, valid: valid && pending.size === 0, omitted };
}

function sqlValid(db: Db) {
  return db.prepare('PRAGMA application_id').get()?.application_id === 0x51504345 &&
    db.prepare('PRAGMA user_version').get()?.user_version === 1;
}

function objectFromDb(db: Db, hash: unknown, expected: string) {
  if (!digest(hash)) fail('invalid', 'Invalid QwenPaw context object hash');
  const row = db.prepare(`SELECT codec,byte_length,CASE WHEN byte_length<=? AND length(payload)<=? THEN payload END AS payload
    FROM content_objects WHERE content_hash=?`).get(maxObject, maxObject, hash);
  if (!row || row.codec !== expected || !(row.payload instanceof Uint8Array) || row.byte_length !== row.payload.length ||
    createHash('sha256').update(`${expected}\0`).update(row.payload).digest('hex') !== hash) {
    fail('invalid', 'QwenPaw context object is missing or has a mismatched hash');
  }
  return { value: parse(codec.decode(row.payload)), bytes: row.payload.length };
}

function currentContext(db: Db, id: string) {
  const current = db.prepare(`SELECT r.kind,c.content_hash FROM current_context_revision p
    JOIN context_revisions r ON p.session_id=r.session_id AND p.revision_id=r.revision_id
    JOIN revision_components c ON p.session_id=c.session_id AND p.revision_id=c.revision_id
    WHERE p.session_id=? AND c.component_key='agent.state.context'`).get(id);
  if (!current || !['turn_commit', 'snapshot', 'usage_update', 'state_update', 'restore'].includes(String(current.kind))) return;
  const { value: ref } = objectFromDb(db, current.content_hash, 'context-ref-v1');
  if (!object(ref) || !Number.isSafeInteger(ref.length) || ref.length < 1 || ref.length > 100_000 || !digest(ref.head)) return;
  const messages: RecordData[] = [], select = db.prepare('SELECT parent_node_hash,item_hash,length FROM context_nodes WHERE node_hash=?');
  let head: unknown = ref.head, bytes = 0;
  for (let length = ref.length; length > 0; length--) {
    if (!digest(head)) return;
    const row = select.get(head);
    if (!row || row.length !== length || !digest(row.item_hash) ||
      (length === 1 ? row.parent_node_hash !== null : !digest(row.parent_node_hash))) return;
    const node = JSON.stringify({ item: row.item_hash, length, parent: row.parent_node_hash });
    if (computeContentHash(`context-node-v1\0${node}`) !== head) return;
    const item = objectFromDb(db, row.item_hash, 'context-item-v1');
    bytes += item.bytes;
    if (bytes > maxJson || !object(item.value) ||
      !Array.isArray(item.value.content) && typeof item.value.content !== 'string') return;
    messages.push(item.value);
    head = row.parent_node_hash;
  }
  const view = projection(messages.reverse(), true);
  return view.valid ? portableSnapshot(view.context, view.omitted, 'native-resume') : undefined;
}

function readTranscript(loc: Location, body: boolean) {
  const db = openReadOnly(loc.path);
  try {
    if (!sqlValid(db)) fail('invalid', 'Unsupported QwenPaw transcript database');
    const sessions = db.prepare('SELECT session_id,storage_id,user_id,channel FROM transcript_sessions LIMIT 2').all();
    const session = sessions[0];
    if (sessions.length !== 1 || session?.storage_id !== loc.name || !key(session.session_id)) {
      fail('conflict', 'QwenPaw transcript identity does not match its filename');
    }
    const { session_id: id, user_id: user, channel } = session;
    const args = [id];
    const visible = `FROM transcript_turns t JOIN transcript_messages m ON t.session_id=m.session_id AND t.turn_id=m.turn_id
      WHERE t.session_id=? AND m.superseded_at IS NULL AND (t.status!='running' OR m.role='user')
      AND NOT EXISTS(SELECT 1 FROM transcript_turns replacement JOIN event_log terminal ON terminal.turn_id=replacement.turn_id
        WHERE replacement.session_id=t.session_id AND replacement.replaces_turn_id=t.turn_id AND terminal.event_type='turn.completed')`;
    const eventSeq = db.prepare('SELECT coalesce(max(seq),0) AS seq FROM event_log').get()?.seq;
    const watermark = db.prepare("SELECT projector_version,last_event_seq FROM projection_watermarks WHERE projector_name='conversation'").get();
    if (eventSeq && (watermark?.projector_version !== 1 || watermark.last_event_seq !== eventSeq)) {
      fail('conflict', 'QwenPaw transcript projection is not current');
    }
    if (!body) {
      const meta = db.prepare(`SELECT min(t.created_at) AS created,max(coalesce(t.finished_at,t.created_at)) AS updated,
        count(DISTINCT CASE WHEN m.role='user' AND
          coalesce(json_extract(m.envelope_json,'$.metadata.qwenpaw_tag'),json_extract(m.envelope_json,'$.metadata.metadata.qwenpaw_tag'),
            'external_user_query')='external_user_query'
          AND EXISTS (SELECT 1 FROM transcript_blocks b WHERE b.session_id=m.session_id AND b.message_id=m.message_id
            AND b.kind='text' AND trim(coalesce(json_extract(b.payload_json,'$.text'),''))<>'')
          THEN t.turn_id END) AS prompts ${visible}`).get(...args);
      return { id, user, channel, created: meta?.created, updated: meta?.updated, hasBody: Number(meta?.prompts) > 0,
        rows: [] as RecordData[], activeContext: undefined };
    }
    const messages: RecordData[] = [];
    const blocks = db.prepare(`SELECT ordinal,kind,content_hash,byte_length,
      CASE WHEN byte_length<=? AND length(CAST(payload_json AS BLOB))<=? THEN payload_json END AS payload
      FROM transcript_blocks WHERE session_id=? AND message_id=? ORDER BY ordinal`);
    let created: unknown, updated: unknown;
    for (const row of db.prepare(`SELECT m.message_id,m.role,m.created_at,m.finished_at,
      CASE WHEN length(CAST(m.envelope_json AS BLOB))<=? THEN m.envelope_json END AS envelope ${visible}
      ORDER BY t.turn_seq,m.ordinal`).iterate(maxObject, ...args)) {
      if (typeof row.envelope !== 'string') fail('too-large', 'QwenPaw message envelope exceeds its read limit');
      const message = parse(row.envelope);
      if (!object(message) || message.id !== row.message_id || message.role !== row.role || message.content !== undefined) {
        fail('conflict', 'QwenPaw transcript envelope does not match its row');
      }
      created ??= row.created_at;
      updated = row.finished_at ?? row.created_at;
      if (message.type === 'reasoning') continue;
      const content: RecordData[] = [];
      for (const b of blocks.iterate(maxObject, maxObject, id, row.message_id ?? null)) {
        if (typeof b.payload !== 'string' || Buffer.byteLength(b.payload) !== b.byte_length ||
          b.content_hash !== computeContentHash(b.payload) || b.ordinal !== content.length) {
          fail('invalid', 'QwenPaw transcript block is oversized, incomplete, or changed');
        }
        const value = parse(b.payload);
        if (!object(value) || value.type !== b.kind) fail('invalid', 'Invalid QwenPaw transcript block');
        content.push(value);
      }
      messages.push({ ...message, content, timestamp: row.created_at });
    }
    const rows = projection(messages).rows;
    let activeContext: ReturnType<typeof currentContext>;
    if (!db.prepare("SELECT 1 FROM transcript_turns WHERE session_id=? AND status='running' LIMIT 1").get(id) &&
      columns(db, 'current_context_revision').has('revision_id')) {
      try { activeContext = currentContext(db, id); } catch { /* Corrupt context does not invalidate the public transcript. */ }
    }
    return { id, user, channel, created, updated, hasBody: rows.some(row => row.role === 'user'), rows, activeContext };
  } finally { db.close(); }
}

function legacyMessages(data: RecordData) {
  const state = data.agent?.state?.context, memory = data.agent?.memory?.content;
  if (Array.isArray(state) && state.every(object)) return state as RecordData[];
  if (!Array.isArray(memory) || memory.some(pair => !Array.isArray(pair) || !object(pair[0]))) {
    fail('invalid', 'Unsupported QwenPaw session memory');
  }
  return memory.map(pair => pair[0] as RecordData);
}

function legacyId(loc: Location) {
  return `legacy:${basename(loc.workspace)}:${loc.name}`;
}

async function listSources(roots: readonly string[]) {
  const items = new Map<string, Location>(), workspaces = new Set<string>();
  const add = (path: string) => { const loc = location(path); if (loc) { items.set(path, loc); workspaces.add(loc.workspace); } };
  for (const root of await resolveExistingRoots(roots, true)) {
    const info = await stat(root);
    if (info?.isFile()) { add(root); continue; }
    if (!info?.isDirectory()) continue;
    if (['sessions', 'transcripts'].includes(basename(root))) workspaces.add(dirname(root));
    workspaces.add(root);
    for (const base of [root, join(root, 'workspaces')]) {
      for (const entry of await dirs(base)) if (entry.isDirectory() && component(entry.name)) workspaces.add(join(base, entry.name));
    }
  }
  for (const workspace of workspaces) {
    const legacy = join(workspace, 'sessions'), transcripts = join(workspace, 'transcripts');
    if ((await stat(legacy))?.isDirectory()) for (const entry of await dirs(legacy)) {
      if (entry.isFile()) add(join(legacy, entry.name));
      if (entry.isDirectory() && component(entry.name)) for (const file of await dirs(join(legacy, entry.name))) {
        if (file.isFile()) add(join(legacy, entry.name, file.name));
      }
    }
    if ((await stat(transcripts))?.isDirectory()) for (const entry of await dirs(transcripts)) {
      if (entry.isFile()) add(join(transcripts, entry.name));
    }
  }
  return [...items.values()].sort((a, b) => Number(a.kind === 'legacy') - Number(b.kind === 'legacy') || a.path.localeCompare(b.path));
}

function chatFor(loc: Location, chats: RecordData[], db?: ReturnType<typeof readTranscript>) {
  const candidates = chats.filter(chat => db ? (chat.storage_id ?? chat.id) === loc.name :
    legacyPaths(chat).includes(loc.name));
  if (candidates.length > 1 || db && candidates.length && (candidates[0]!.session_id !== db.id ||
    candidates[0]!.channel !== undefined && candidates[0]!.channel !== db.channel ||
    candidates[0]!.user_id !== undefined && (candidates[0]!.user_id || db.id) !== (db.user || db.id))) {
    fail('conflict', 'QwenPaw chat registry identity is ambiguous or mismatched');
  }
  return candidates[0];
}

function metadata(loc: Location, chat: RecordData | undefined, rows: RecordData[], size: number, fallback: number,
  hasBody: boolean, db?: ReturnType<typeof readTranscript>): DiscoveredSession {
  const sessionId = db ? loc.name : legacyId(loc);
  const parents = key(chat?.parent_chat_id) ? { parentSessionId: chat.parent_chat_id, relation: 'fork' as const } :
    key(chat?.parent_session_id) ? { parentSessionId: chat.parent_session_id, relation: 'subagent' as const } : {};
  const first = rows.find(row => row.role === 'user');
  const project = localProject(agent, 'native', loc.workspace, loc.workspace, basename(loc.workspace));
  const createdAt = normalizeTimestamp(chat?.created_at ?? db?.created ?? rows[0]?.timestamp, fallback);
  return { agentId: agent, sessionId, sourcePath: loc.path, sourceProfile: loc.workspace,
    project, projectSource: project.projectSource, title: titleOf(chat?.name) || titleCandidateFromUserText(first?.content) || sessionId,
    createdAt, updatedAt: normalizeTimestamp(chat?.updated_at ?? db?.updated ?? rows.at(-1)?.timestamp, createdAt),
    sizeBytes: size, bodyAvailable: hasBody, archived: chat?.archived_at != null, ...parents };
}

export class QwenPawAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'QwenPaw';
  readonly vendor = 'AgentScope';
  readonly storageKind = 'sqlite' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'QwenPaw local transcript database and legacy session files. No runtime configuration or private memory is imported.';

  async detect(overrides: string[] = []) {
    const roots = await resolveExistingRoots([...overrides, process.env.QWENPAW_DIR ?? '',
      process.env.QWENPAW_WORKING_DIR ?? '', home('.qwenpaw'), home('.copaw')], true);
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, roots, detected: !!roots.length };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [], catalogs = new Map<string, Awaited<ReturnType<typeof registry>>>();
    const migrated = new Set<string>();
    let warning: string | undefined;
    for (const loc of await listSources(roots)) try {
      const info = await stat(loc.path);
      if (!info?.isFile()) continue;
      let catalog = catalogs.get(loc.workspace);
      if (!catalog) { catalog = await registry(loc.workspace); catalogs.set(loc.workspace, catalog); }
      const fallback = Math.floor(Number(info.mtimeMs));
      if (loc.kind === 'db') {
        const db = readTranscript(loc, false), chat = chatFor(loc, catalog.chats, db);
        if (chat) migrated.add(JSON.stringify([loc.workspace, chat.id]));
        sessions.push(metadata(loc, chat, db.rows, Number(info.size), fallback, db.hasBody, db));
      } else {
        const chat = chatFor(loc, catalog.chats);
        if (chat && migrated.has(JSON.stringify([loc.workspace, chat.id]))) continue;
        const saved = await readFile(loc.path, maxJson), body = projection(legacyMessages(saved.data));
        sessions.push(metadata(loc, chat, body.rows, saved.size, fallback, body.rows.some(row => row.role === 'user')));
      }
    } catch { warning = 'A QwenPaw transcript or its registry could not be read safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const item of (await this.discoverLocal(roots)).sessions) {
      const p = item.project!, prior = groups.get(p.id), path = p.path!;
      groups.set(p.id, { agentId: this.id, id: p.id, path, displayName: p.displayName, sourceRoot: path,
        sourceRoots: roots, existsOnDisk: true, sessionCount: (prior?.sessionCount ?? 0) + 1,
        lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, item.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(item => item.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const loc = location(ref.sourcePath);
    if (ref.agentId !== this.id || !loc || !isAbsolute(ref.sourcePath) ||
      ref.sessionId !== (loc.kind === 'db' ? loc.name : legacyId(loc)) ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== loc.workspace) fail('invalid', 'Invalid QwenPaw session reference');
    let base = loc.workspace;
    for (const seg of relative(loc.workspace, dirname(loc.path)).split(sep)) {
      if (!component(seg)) fail('invalid', 'Invalid QwenPaw session directory');
      base = join(base, seg);
      if (!(await stat(base))?.isDirectory()) fail('invalid', 'Invalid QwenPaw session directory');
    }
    const info = await stat(loc.path);
    if (!info?.isFile()) fail('missing', 'QwenPaw session file was not found');
    const catalog = await registry(loc.workspace);
    const db = loc.kind === 'db' ? readTranscript(loc, true) : undefined;
    const saved = db ? undefined : await readFile(loc.path, maxJson);
    const chat = chatFor(loc, catalog.chats, db);
    const rows = db?.rows ?? projection(legacyMessages(saved!.data)).rows;
    if (stamp(await stat(catalog.path)) !== catalog.revision || saved && stamp(await stat(loc.path)) !== saved.stamp) {
      fail('conflict', 'QwenPaw session or registry changed while reading');
    }
    if (!rows.some(row => row.role === 'user')) fail('missing', 'QwenPaw session has no readable public user messages');
    const meta = metadata(loc, chat, rows, Number(info.size), Math.floor(Number(info.mtimeMs)), true, db);
    const activeContext = db?.activeContext;
    const session = await sessionFromRecords({ agent, id: meta.sessionId, path: loc.path, title: meta.title, rows,
      created: meta.createdAt, updated: meta.updatedAt, sourceHash: computeContentHash(JSON.stringify([
        rows, activeContext, meta.title, meta.createdAt, meta.updatedAt, meta.parentSessionId, meta.relation,
      ])), warnings: [this.formatNote, ...(!activeContext ? ['No verified QwenPaw model window; continuation uses the saved public history.'] : []),
        ...(!db ? ['Legacy memory may already have removed earlier turns.'] : [])] });
    return { ...session, ...(activeContext ? { activeContext } : {}), parentSessionId: meta.parentSessionId, relation: meta.relation };
  }
}
