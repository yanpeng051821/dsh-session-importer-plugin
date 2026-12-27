import { isAbsolute, join } from 'node:path';
import { fail, type CanonicalCompaction, type CanonicalContextMessage, type CanonicalToolCall,
  type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { computeContentHash, safeJsonStringify } from '../ir/normalize.ts';
import { home } from './file-adapter.ts';
import { fromCwd, localProject } from './local-project.ts';
import { sessionFromRecords } from './message-records.ts';
import { projectOpenCodeTranscript } from './opencode-export.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { canonicalFromMessages, columns, openReadOnly, parseValue } from './sqlite-utils.ts';
import { isDirectory, resolveExistingRoots, walkFiles } from './utils.ts';

type Stored = { type: string; time: number; data: ReturnType<typeof parseValue> };
type Public = { role: string; text: string; time: number; tools?: CanonicalToolCall[] };
const databaseName = /^kilo(?:-[A-Za-z0-9_-]+)?\.db$/;
const dataRoot = () => join(process.env.XDG_DATA_HOME || home('.local/share'), 'kilo');

type Db = ReturnType<typeof openReadOnly>;
const maxRow = 32 * 1024 * 1024;
const maxSession = 128 * 1024 * 1024;
const payload = `length(CAST(data AS BLOB)) AS bytes,
  CASE WHEN length(CAST(data AS BLOB))<=${maxRow} THEN data END AS data`;

function historySchema(db: Db) {
  const has = (known: Set<string>, keys: string[]) => keys.every(key => known.has(key));
  const sessionFields = ['id','directory','title','time_created','time_updated','project_id','parent_id','time_archived','revert'];
  const release = columns(db, 'session'), beta = columns(db, 'session_v2');
  const supported = (['session', 'session_v2'] as const).filter(table => has(table === 'session' ? release : beta, sessionFields));
  const projectionColumns = columns(db, 'session_message');
  const projection = has(projectionColumns, ['id','session_id','type','data','time_created']);
  if (!supported.length || projectionColumns.size && !projection) fail('invalid', 'Unsupported Kilo SQLite history format');
  const owners = projection
    ? db.prepare("PRAGMA foreign_key_list('session_message')").all().filter(row => row.from === 'session_id') : [];
  const owner = owners[0];
  const table = !owners.length && !beta.size && supported[0] === 'session' ? 'session' :
    owners.length === 1 && owner?.to === 'id' ? supported.find(table => table === owner.table) : undefined;
  if (!table) fail('invalid', 'Ambiguous Kilo session table for stored messages');
  const legacy = table === 'session' && has(columns(db, 'message'), ['id','session_id','time_created','data']) &&
    has(columns(db, 'part'), ['id','message_id','session_id','data']);
  if (!projection && !legacy) fail('invalid', 'Unsupported Kilo SQLite history format');
  return { table, projection, seq: projectionColumns.has('seq'), legacy };
}

function decodePayload() {
  let total = 0;
  return (row: { bytes?: unknown; data?: unknown }) => {
    if (Number(row.bytes) > maxRow || (total += Number(row.bytes)) > maxSession) fail('too-large', 'Kilo history exceeds its read limit');
    let data: unknown;
    try { data = parseValue(row.data); } catch { fail('invalid', 'Malformed Kilo session message'); }
    if (!object(data)) fail('invalid', 'Malformed Kilo session message');
    return data;
  };
}

async function readLegacy(db: Db, ref: ExternalSessionRef, session: Record<string, unknown>) {
  const decode = decodePayload();
  const parts = db.prepare(`SELECT id,session_id,${payload} FROM part WHERE message_id=? ORDER BY id`);
  const id = ref.sessionId;
  const messages = [];
  for (const row of db.prepare(`SELECT id,time_created,${payload} FROM message WHERE session_id=?
    ORDER BY time_created,id`).iterate(id)) {
    if (typeof row.id !== 'string') fail('invalid', 'Invalid Kilo legacy message identity');
    const info = decode(row);
    if (info.id !== undefined && info.id !== row.id || info.sessionID !== undefined && info.sessionID !== id) {
      fail('invalid', 'Invalid Kilo legacy message identity');
    }
    messages.push({ info: { ...info, id: row.id, sessionID: id, time: { created: row.time_created } },
      parts: Array.from(parts.iterate(row.id), part => {
        const data = decode(part);
        if (part.session_id !== id || data.id !== undefined && data.id !== part.id ||
            data.sessionID !== undefined && data.sessionID !== id || data.messageID !== undefined && data.messageID !== row.id) {
          fail('invalid', 'Invalid Kilo legacy part ownership');
        }
        return { ...data, id: part.id, sessionID: id, messageID: row.id };
      }) });
  }
  const transcript = projectOpenCodeTranscript({ info: {
    id, projectID: session.project_id, directory: session.directory, title: session.title ?? '', version: 'kilo-sqlite-legacy',
    parentID: session.parent_id, time: { created: session.time_created, updated: session.time_updated },
  }, messages });
  if (!transcript.hasPrompt) fail('missing', 'Kilo session has no readable legacy public user messages');
  return { ...await sessionFromRecords({ agent: ref.agentId, id, path: ref.sourcePath, cwd: transcript.location,
    title: transcript.title, created: transcript.created, updated: transcript.updated, rows: transcript.rows,
    sourceHash: computeContentHash(JSON.stringify([transcript.info, transcript.rows])),
    warnings: ['Kilo legacy message/part archive; the original continuation window is not verified.'] }),
    ...(session.parent_id ? { parentSessionId: String(session.parent_id), relation: 'child' as const } : {}) };
}

function summaryOf(row: Stored) {
  const { recent, summary, kilo_summary: original } = row.data;
  if (typeof recent !== 'string') return '';
  // The compatibility summary can embed `recent`, including reasoning and system text.
  return portableText(typeof original === 'string' ? original : recent === '' ? summary : '');
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function assistant(row: Stored) {
  const texts: string[] = [], tools: CanonicalToolCall[] = [];
  let complete = Array.isArray(row.data.content), omitted = 0, dropped = 0;
  for (const block of Array.isArray(row.data.content) ? row.data.content : []) {
    if (block?.type === 'text' && typeof block.text === 'string') { texts.push(portableText(block.text)); continue; }
    if (block?.type === 'reasoning') { dropped++; continue; }
    if (block?.type !== 'tool' || typeof block.id !== 'string' || typeof block.name !== 'string') { complete = false; continue; }
    const state = block.state;
    if (!object(state)) { complete = false; continue; }
    const settled = state.status === 'completed' || state.status === 'error';
    if (!settled || !object(state.input) || !Array.isArray(state.content)) complete = false;
    const output = Array.isArray(state.content) ? state.content : [];
    if (output.some(item => !item || !['text', 'file', 'media'].includes(item.type) || item.type === 'text' && typeof item.text !== 'string')) complete = false;
    omitted += output.filter(item => item?.type === 'file' || item?.type === 'media').length;
    const detail = state.status === 'error' && object(state.error) ? portableText(state.error.message) : '';
    const text = portableText(output) || detail;
    if (block.provider?.executed === true || block.time?.pruned != null ||
      Object.keys(object(state.structured) ? state.structured : {}).length) complete = false;
    tools.push({ callId: block.id, name: block.name, argumentsJson: safeJsonStringify(state.input ?? {}),
      resultText: settled ? text : undefined, isError: state.status === 'error' });
  }
  return { role: 'assistant', time: row.time, text: texts.filter(Boolean).join('\n'), tools, complete, omitted, dropped };
}

function publicContext(rows: Stored[]) {
  let start = rows.length - 1;
  while (start >= 0 && rows[start]!.type !== 'compaction') start--;
  const messages: CanonicalContextMessage[] = [];
  let omitted = 0;
  for (const row of rows.slice(Math.max(0, start))) {
    switch (row.type) {
      case 'compaction': {
        const summary = summaryOf(row);
        if (!summary.trim() || !['auto', 'manual'].includes(row.data.reason)) return;
        if (row.data.recent) omitted++;
        messages.push({ role: 'user', text: `[Imported Kilo conversation summary]\n\n${summary}` });
        break;
      }
      case 'user': {
        if (typeof row.data.text !== 'string') return;
        const text = portableText(row.data.text);
        omitted += Array.isArray(row.data.files) ? row.data.files.length : 0;
        if (text.trim()) messages.push({ role: 'user', text });
        break;
      }
      case 'assistant': {
        const result = assistant(row);
        if (!result.complete || row.data.error) return;
        omitted += result.omitted;
        if (result.text || result.tools.length) {
          const calls = result.tools.map(({ callId, name, argumentsJson }) => ({ callId, name, argumentsJson }));
          messages.push({ role: 'assistant', text: result.text, calls });
          for (const tool of result.tools) messages.push({ role: 'tool', callId: tool.callId, text: tool.resultText!, isError: tool.isError === true });
        }
        break;
      }
      case 'system':
      case 'synthetic': if (row.data.text) omitted++; break;
      case 'agent-switched':
      case 'model-switched': break;
      default: return;
    }
  }
  return portableSnapshot(messages, omitted, 'native-resume');
}

export class KiloCliAdapter implements ProviderAdapter {
  readonly id = 'kilo-cli';
  readonly displayName = 'Kilo CLI';
  readonly vendor = 'Kilo';
  readonly storageKind = 'sqlite' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'Kilo SQLite history. History layout is selected per session; private checkpoint details are omitted.';

  async detect(overrides: string[] = []) {
    const root = dataRoot(), override = process.env.KILO_DB;
    const custom = override && override !== ':memory:' ? isAbsolute(override) ? override : join(root, override) : '';
    const roots = await resolveExistingRoots([custom, root, ...overrides], true);
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [], warnings: string[] = [];
    const paths = new Set((await Promise.all(roots.map(async path =>
      await isDirectory(path) ? walkFiles(path, name => databaseName.test(name), 1) : [path]))).flat());
    for (const path of paths) {
      try {
        const db = openReadOnly(path);
        try {
          const { table, projection, seq, legacy } = historySchema(db);
          const projects = new Map<string, ReturnType<typeof localProject>>();
          const pCols = columns(db, 'project');
          if (['id','worktree'].every(key => pCols.has(key))) for (const row of db.prepare(
            `SELECT id,worktree${pCols.has('name') ? ',name' : ''} FROM project`).all()) {
            if (typeof row.id === 'string' && row.id !== 'global') projects.set(row.id,
              localProject(this.id, 'native', JSON.stringify([path, row.id]), typeof row.worktree === 'string' ? row.worktree : null,
                typeof row.name === 'string' && row.name ? row.name : typeof row.worktree === 'string' && row.worktree ? undefined : row.id));
          }
          const projectionRows = `m.session_id=s.id ${seq ? 'AND m.seq IS NOT NULL' : ''}`;
          const projected = projection ? `EXISTS (SELECT 1 FROM session_message m WHERE ${projectionRows})` : '0';
          const projectedPrompt = projection ? `EXISTS (
            SELECT 1 FROM session_message m WHERE ${projectionRows} AND m.type='user' AND
              CASE WHEN json_valid(m.data) THEN json_type(m.data,'$.text')='text' AND trim(json_extract(m.data,'$.text'))<>''
              ELSE 0 END)` : '0';
          const legacyPrompt = legacy ? `EXISTS (SELECT 1 FROM message m JOIN part p ON p.message_id=m.id AND p.session_id=m.session_id
            WHERE m.session_id=s.id AND CASE WHEN json_valid(m.data) AND json_valid(p.data) THEN
              json_extract(m.data,'$.role')='user' AND json_extract(p.data,'$.type')='text'
              AND json_type(p.data,'$.text')='text' AND trim(json_extract(p.data,'$.text'))<>''
              AND NOT coalesce(json_extract(p.data,'$.ignored'),0) AND NOT coalesce(json_extract(p.data,'$.synthetic'),0)
              ELSE 0 END)` : '0';
          const mixed = !seq && legacy ? 'AND NOT EXISTS (SELECT 1 FROM message m WHERE m.session_id=s.id)' : '';
          const rows = db.prepare(`SELECT s.id,s.directory,s.title,s.time_created,s.time_updated,s.project_id,s.parent_id,s.time_archived,
            CASE WHEN ${projected} THEN ${projectedPrompt} ${mixed} ELSE ${legacyPrompt} END AS readable
            FROM ${table} s`).all();
          for (const row of rows) {
            const key = typeof row.project_id === 'string' && row.project_id !== 'global' ? row.project_id : undefined;
            const project = key ? projects.get(key) ?? localProject(this.id,'native',JSON.stringify([path,key]),null,key) : undefined;
            const record = fromCwd({ agentId: this.id, sessionId: String(row.id), sourcePath: path,
              sourceProfile: path,
              workspacePath: String(row.directory), title: String(row.title || row.id),
              createdAt: Number(row.time_created), updatedAt: Number(row.time_updated), sizeBytes: 0,
              ...(row.parent_id ? { parentSessionId: String(row.parent_id), relation: 'child' as const } : {}),
            });
            sessions.push({ ...record, ...(project ? { project, projectSource: 'native' } : {}),
              bodyAvailable: row.readable === 1, archived: row.time_archived != null });
          }
        } finally { db.close(); }
      } catch { warnings.push('Kilo database could not be read without modifying the source.'); }
    }
    return { sessions, warning: warnings.length ? [...new Set(warnings)].join(' ') : undefined };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, { source: DiscoveredSession; count: number; updated: number }>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const id = JSON.stringify([s.sourcePath, s.project?.id]);
      const group = groups.get(id) ?? { source: s, count: 0, updated: 0 };
      group.count++;
      group.updated = Math.max(group.updated, s.updatedAt);
      groups.set(id, group);
    }
    return Promise.all([...groups.entries()].sort((a, b) => b[1].updated - a[1].updated).map(async ([id, { source, count, updated }]) => {
      const path = source.project?.path ?? source.workspacePath ?? '';
      return { agentId: this.id, id, path, displayName: source.project?.displayName ?? 'Unassigned',
        sourceRoot: source.sourcePath, existsOnDisk: !!path && await isDirectory(path), sessionCount: count, lastActiveAt: updated };
    }));
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal([workspace.sourceRoot])).sessions
      .filter(s => JSON.stringify([s.sourcePath, s.project?.id]) === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const db = openReadOnly(ref.sourcePath);
    try {
      const { table, projection, seq, legacy } = historySchema(db);
      const session = db.prepare(`SELECT id,directory,title,time_created,time_updated,project_id,parent_id,revert FROM ${table} WHERE id=?`).get(ref.sessionId);
      if (!session) fail('missing', 'Kilo session not found');
      if (ref.agentId !== this.id || ref.sourceProfile !== undefined && ref.sourceProfile !== ref.sourcePath ||
          ref.workspacePath !== undefined && ref.workspacePath !== session.directory) fail('conflict', 'Kilo source identity changed; preview again');
      // Both released paths write the same revert field, but disagree on keeping the anchor.
      if (session.revert != null) fail('invalid', 'Kilo pending revert has an ambiguous boundary; finish or undo the revert in Kilo before importing');
      const where = `session_id=? ${seq ? 'AND seq IS NOT NULL' : ''}`;
      const hasProjection = projection && db.prepare(`SELECT 1 FROM session_message WHERE ${where} LIMIT 1`).get(ref.sessionId);
      if (!hasProjection && legacy) return await readLegacy(db, ref, session);
      if (!hasProjection) fail('missing', 'Kilo session has no readable public user messages');
      if (!seq && legacy && db.prepare('SELECT 1 FROM message WHERE session_id=? LIMIT 1').get(ref.sessionId)) {
        fail('invalid', 'Kilo history has both old projections and legacy messages; their relative order is not verified');
      }
      let previous: number | undefined;
      const ids = new Set<string>(), decode = decodePayload();
      const rows: Stored[] = [];
      for (const row of db.prepare(`SELECT id,type,${seq ? 'seq,' : ''}time_created,${payload} FROM session_message
        WHERE ${where} ORDER BY ${seq ? 'seq' : 'time_created,id'}`).iterate(ref.sessionId)) {
        const order = seq ? row.seq : row.time_created;
        if (typeof row.id !== 'string' || !row.id || ids.has(row.id) || typeof order !== 'number' || !Number.isSafeInteger(order) ||
            previous !== undefined && (seq ? previous >= order : previous > order)) {
          fail('invalid', 'Ambiguous Kilo message order');
        }
        ids.add(row.id);
        previous = order;
        rows.push({ type: String(row.type), time: Number(row.time_created), data: decode(row) });
      }
      const messages: Public[] = [], compactions: CanonicalCompaction[] = [];
      let users = 0, dropped = 0;
      for (const row of rows) {
        if (row.type === 'user') {
          const text = portableText(row.data.text);
          if (text.trim()) { messages.push({ role: 'user', time: row.time, text }); users++; }
        } else if (row.type === 'assistant') {
          const result = assistant(row);
          if (users) messages.push(result);
          dropped += result.dropped;
        } else if (row.type === 'compaction') {
          const summary = summaryOf(row);
          if (summary.trim()) compactions.push({ kind: 'source-boundary', beforeTurnIndex: users, timestamp: row.time, summaryText: summary });
        }
      }
      if (!users) fail('missing', `Kilo session has no readable ${seq ? 'sequenced ' : ''}public user messages`);
      const archive = canonicalFromMessages({ agent: this.id, id: ref.sessionId, path: ref.sourcePath,
        cwd: String(session.directory), title: String(session.title ?? ''), created: Number(session.time_created),
        updated: Number(session.time_updated), messages, dropped, warnings: [this.formatNote] });
      const activeContext = publicContext(rows);
      return { ...archive, compactions, ...(activeContext ? { activeContext } : {}),
        sourceHash: computeContentHash(JSON.stringify([archive.sourceHash, compactions, activeContext])),
        ...(session.parent_id ? { parentSessionId: String(session.parent_id), relation: 'child' as const } : {}) };
    } finally { db.close(); }
  }
}
