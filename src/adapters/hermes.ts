import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { cleanTitleText, computeContentHash, normalizeTimestamp, truncateTitle } from '../ir/normalize.ts';
import { fail, type CanonicalContextMessage, type CanonicalToolCall, type DiscoveredSession,
  type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { home } from './file-adapter.ts';
import { fromCwd, localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { expandHome, isDirectory, resolveExistingRoots } from './utils.ts';

const databaseName = 'state.db';
export const isHermesDatabase = (path: string) => basename(path) === databaseName;
const isExport = (path: string) => /\.jsonl?$/i.test(path);
export const isHermesSourceFile = (path: string) => isHermesDatabase(path) || isExport(path);
const maxBytes = 128 * 1024 * 1024;
const maxSegments = 100;
const object = (value: unknown): value is RecordData => !!value && typeof value === 'object' && !Array.isArray(value);
const string = (value: unknown) => typeof value === 'string' && value.trim() ? value : undefined;
const optionalJson = (value: unknown) => {
  if (value == null) return {};
  if (typeof value !== 'string') return;
  try {
    const parsed: unknown = JSON.parse(value);
    if (object(parsed)) return parsed;
  } catch { /* Invalid metadata cannot establish lineage or visibility. */ }
};
const endMarker = '--- END OF CONTEXT SUMMARY \u2014 respond to the message below, not the summary above ---';
const mergedMarker = '[END OF PRIOR CONTEXT \u2014 COMPACTION SUMMARY BELOW]';
const replayHeader = '[STILL IN PROGRESS \u2014 this is the active request, restated after the compaction boundary because it was not finished yet. Continue it; do not start over.]';
const legacyPrefix = '[CONTEXT SUMMARY]:';
const currentPrefix = '[CONTEXT COMPACTION \u2014 REFERENCE ONLY]';
const currentPrefixEnd = 'described here \u2014 avoid repeating it:';
const continuationPrompt = /^Continue from the compressed conversation context above\. This marker exists because (?:no human user turn was available|the compacted transcript contained no preserved user turn)\.$/;
const reviewHarness = /^(?:Review the conversation above and update the skill library|Review the conversation above and consider saving to memory)/;

type Db = ReturnType<typeof openReadOnly>;
type Session = RecordData & { id: string };
type Group = { rows: Session[]; ambiguous: boolean; key: string };
type Message = ReturnType<typeof decodeMessage>;
type Call = Omit<CanonicalToolCall, 'resultText' | 'isError'>;

function projection(cols: Set<string>, fields: string[], defaults: Record<string, string> = {}) {
  return fields.map(field => cols.has(field) ? field : `${defaults[field] ?? 'NULL'} AS ${field}`).join(',');
}

function schema(db: Db) {
  const s = columns(db, 'sessions'), m = columns(db, 'messages');
  if (!['id', 'source', 'parent_session_id', 'started_at', 'end_reason'].every(col => s.has(col)) ||
    !['id', 'session_id', 'role', 'content', 'timestamp'].every(col => m.has(col))) {
    fail('invalid', 'Unsupported Hermes state database');
  }
  const sessions = projection(s, ['id', 'source', 'created_source', 'parent_session_id', 'started_at', 'ended_at', 'end_reason',
    'model_config', 'title', 'cwd', 'archived', 'hidden', 'profile_name', 'last_activity_at']);
  const bodies = projection(m, ['id', 'session_id', 'role', 'timestamp', 'active', 'compacted', '_compressed_summary',
    'message_uid', 'absorbed_message_uids', 'display_kind', 'display_metadata', 'tool_call_id', 'tool_calls'],
  { active: '1', compacted: '0', _compressed_summary: '0' });
  const bytes = ['content', 'display_metadata', 'tool_calls', 'absorbed_message_uids'].filter(col => m.has(col))
    .map(col => `COALESCE(length(CAST(${col} AS BLOB)),0)`).join('+');
  return { sessions, bodies: `${bodies},CAST(content AS BLOB) AS content`, bytes, visibility: m.has('active') };
}

function lineage(rows: Session[]) {
  const byId = new Map(rows.map(row => [row.id, row]));
  const children = new Map<string, Session[]>();
  const fork = (row: Session, key: string) => !!row.parent_session_id && optionalJson(row.model_config)?.[key] === row.parent_session_id;
  for (const row of rows) {
    const parent = byId.get(row.parent_session_id);
    if (!parent || parent.end_reason !== 'compression' || !optionalJson(row.model_config) ||
      row.hidden === 1 || row.source === 'tool' || row.source !== parent.source ||
      (row.profile_name ?? '') !== (parent.profile_name ?? '') ||
      (row.created_source ?? '') !== (parent.created_source ?? '') ||
      ['_branched_from', '_delegate_from', '_reset_from'].some(key => fork(row, key))) continue;
    const targets = children.get(parent.id) ?? [];
    targets.push(row);
    children.set(parent.id, targets);
  }
  const previous = new Map<string, Session>();
  for (const [id, targets] of children) if (targets.length === 1) previous.set(targets[0]!.id, byId.get(id)!);
  const groups = new Map<string, Group>();
  for (const row of rows) {
    if (previous.has(row.id)) continue;
    const chain = [row];
    const seen = new Set([row.id]);
    let ambiguous = false;
    while (chain.length <= maxSegments) {
      const next = children.get(chain.at(-1)!.id);
      if (!next?.length) break;
      if (next.length !== 1 || seen.has(next[0]!.id) || chain.length === maxSegments) { ambiguous = true; break; }
      chain.push(next[0]!);
      seen.add(next[0]!.id);
    }
    groups.set(row.id, { rows: chain, ambiguous,
      key: computeContentHash(JSON.stringify([chain.map(segment => segment.id), ambiguous])) });
  }
  return { groups, fork };
}

function sessionRows(db: Db, fields: string) {
  return db.prepare(`SELECT ${fields} FROM sessions`).all()
    .filter((row): row is Session => typeof row.id === 'string' && !!row.id);
}

function decodeMessage(row: RecordData) {
  if (![0, 1].includes(row.active) || ![0, 1].includes(row.compacted) || ![0, 1].includes(row._compressed_summary) ||
    !Number.isSafeInteger(row.id) || row.id < 1) fail('invalid', 'Malformed Hermes transcript state');
  const meta = optionalJson(row.display_metadata);
  let content: unknown = row.content;
  let uncertain = !meta;
  if (content instanceof Uint8Array) {
    try { content = new TextDecoder('utf-8', { fatal: true }).decode(content); }
    catch { content = null; uncertain = true; }
  }
  if (typeof content === 'string' && content.startsWith('\0json:')) {
    try { content = JSON.parse(content.slice(6)); } catch { content = null; uncertain = true; }
  }
  const text = Array.isArray(content) ? content.flatMap(part =>
    object(part) && ['text', 'input_text', 'output_text'].includes(part.type) && typeof part.text === 'string' ? [part.text] : []).join('\n') :
    typeof content === 'string' ? content : '';
  if (Array.isArray(content) && content.some(part => !object(part) || !['text', 'input_text', 'output_text'].includes(part.type) ||
    typeof part.text !== 'string')) uncertain = true;
  const publicText = meta ? portableText(text) : '';
  const summary = row._compressed_summary === 1;
  const hidden = !meta || !!meta.model_only || (row.display_kind != null && row.display_kind !== 'steer');
  const restated = !!meta?.compaction_inflight_task_restatement;
  let absorbed: string[] = [];
  if (row.absorbed_message_uids != null) {
    try {
      const ids: unknown = JSON.parse(row.absorbed_message_uids);
      if (Array.isArray(ids) && ids.every(id => !!string(id))) absorbed = ids;
      else uncertain = true;
    } catch { uncertain = true; }
  }
  return { id: row.id as number, sessionId: row.session_id as string, role: row.role as string, time: normalizeTimestamp(row.timestamp, 0),
    text: publicText, active: row.active === 1, removed: row.active === 0 && row.compacted === 0,
    uid: string(row.message_uid), absorbed, summary, hidden, restated, uncertain,
    allowSummary: !!meta && (row.display_kind == null || row.display_kind === 'hidden'),
    callId: string(row.tool_call_id), calls: row.tool_calls };
}

function splitSummary(row: Message) {
  if (row.role !== 'user' || !row.allowSummary || row.uncertain || row.text.includes(mergedMarker)) return;
  const boundary = row.text.lastIndexOf(endMarker);
  if (boundary < 0) return;
  let summary = row.text.slice(0, boundary).trim();
  if (summary.startsWith(legacyPrefix)) summary = summary.slice(legacyPrefix.length).trim();
  else if (summary.startsWith(currentPrefix)) {
    const end = summary.indexOf(currentPrefixEnd);
    if (end < 0) return;
    summary = summary.slice(end + currentPrefixEnd.length).trim();
  } else return;
  if (!summary) return;
  const remainder = row.text.slice(boundary + endMarker.length).trim();
  return { summary, remainder: remainder.startsWith(replayHeader) ? remainder.slice(replayHeader.length).trim() : remainder,
    restated: remainder.startsWith(replayHeader) };
}

function selectArchive(rows: Message[]) {
  const copies = new Map<string, { first: Message; last: Message }>();
  const kept: Message[] = [];
  for (const row of rows) {
    if (row.summary) { if (!row.removed) kept.push(row); continue; }
    if (!row.uid) { if (!row.removed) kept.push(row); continue; }
    const prior = copies.get(row.uid);
    copies.set(row.uid, { first: prior?.first ?? row, last: row });
  }
  for (const { first, last } of copies.values()) {
    if (!last.removed) kept.push(first.removed || first.hidden ? { ...last, id: first.id } : first);
  }
  return kept.sort((a, b) => a.id - b.id);
}

function project(rows: Message[], context: boolean) {
  const history: RecordData[] = [], messages: CanonicalContextMessage[] = [];
  let portable = true, omitted = 0;
  let wasReview = false, skipReply = false;
  const owner = new Map<string, string>();
  const archiveUids = new Set(context ? [] : rows.flatMap(row => row.uid && !row.summary && !row.hidden ? [row.uid] : []));
  for (const row of rows) {
    let text = row.text;
    if ((row.role === 'user' || row.role === 'system') && reviewHarness.test(text.trimStart())) {
      skipReply = !wasReview;
      wasReview = true;
      omitted++;
      continue;
    }
    wasReview = false;
    if (skipReply) {
      skipReply = false;
      if (row.role === 'assistant') { omitted++; continue; }
    }
    if (row.uncertain) { portable = false; omitted++; }
    if (row.summary) {
      const parsed = splitSummary(row);
      if (!parsed) { portable = false; continue; }
      history.push({ type: 'compaction', summary: parsed.summary, sourceBoundary: true, timestamp: row.time });
      messages.push({ role: 'user', text: `[Imported Hermes conversation summary]\n\n${parsed.summary}` });
      if (!parsed.remainder || (!context && (parsed.restated || row.restated ||
        !!row.uid && archiveUids.has(row.uid) || row.absorbed.some(uid => archiveUids.has(uid))))) continue;
      text = parsed.remainder;
    } else if (row.hidden || row.restated || continuationPrompt.test(text.trim()) || row.role === 'system' || row.role === 'session_meta') {
      if (row.restated && context) portable = false;
      omitted++; continue;
    }
    if (row.role === 'user') {
      owner.clear();
      if (!text.trim()) continue;
      history.push({ role: 'user', content: text, timestamp: row.time });
      messages.push({ role: 'user', text });
    } else if (row.role === 'assistant') {
      let raw: unknown = [];
      if (row.calls != null) {
        try { raw = JSON.parse(row.calls); } catch { raw = null; }
      }
      const calls: Call[] = [];
      if (!Array.isArray(raw)) portable = false;
      else for (const call of raw) {
        const id = object(call) && string(call.id);
        const fn = object(call) ? call.function : undefined;
        if (!id || call.type !== 'function' || !object(fn) || !string(fn.name) ||
          typeof fn.arguments !== 'string' || owner.has(id) || !optionalJson(fn.arguments)) { portable = false; continue; }
        const callId = `hermes-${row.id}-${calls.length}`;
        owner.set(id, callId);
        calls.push({ callId, name: fn.name, argumentsJson: fn.arguments });
      }
      if (calls.length && /^\[[\w.-]+\]$/.test(text.trim())) text = '';
      if (!text.trim() && !calls.length) continue;
      history.push({ role: 'assistant', content: text, timestamp: row.time, toolCalls: calls.map(call =>
        ({ id: call.callId, type: 'function', function: { name: call.name, arguments: call.argumentsJson } })) });
      messages.push({ role: 'assistant', text, calls });
    } else if (row.role === 'tool') {
      const callId = row.callId ? owner.get(row.callId) : undefined;
      if (!callId) { portable = false; continue; }
      owner.delete(row.callId!);
      history.push({ role: 'tool', toolCallId: callId, content: text, timestamp: row.time });
      messages.push({ role: 'tool', callId, text, isError: false });
    } else portable = false;
  }
  return { history, messages, portable, omitted };
}

function metadata(path: string, group: Group, index: ReturnType<typeof lineage>, readable: boolean): DiscoveredSession {
  const first = group.rows[0]!, last = group.rows.at(-1)!;
  const cwd = string(last.cwd) ?? string(first.cwd);
  const title = string(last.title) ?? string(first.title);
  const parent = string(first.parent_session_id);
  const relation = index.fork(first, '_branched_from') ? 'fork' : index.fork(first, '_delegate_from') || first.source === 'subagent' ||
    first.created_source === 'subagent' ? 'subagent' : 'child';
  const info = fromCwd({ agentId: 'hermes', sessionId: first.id, sourcePath: path,
    sourceProfile: dirname(path), sourceSetId: group.key, segmentCount: group.rows.length,
    workspacePath: cwd, createdAt: normalizeTimestamp(first.started_at, 0),
    updatedAt: normalizeTimestamp(last.last_activity_at ?? last.ended_at ?? last.started_at, 0),
    title: (title && truncateTitle(cleanTitleText(title))) || first.id, sizeBytes: 0, bodyAvailable: readable,
    ...(parent ? { parentSessionId: parent, relation } : {}),
  }, localProject('hermes', 'fallback', dirname(path), null, basename(dirname(path))));
  return { ...info, archived: last.archived === 1 };
}

const exportLimit = 32 * 1024 * 1024;
const exportId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,200}$/.test(value);
const revision = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

function validateExportSession(raw: RecordData) {
  if (!exportId(raw.id) || !string(raw.source) || !normalizeTimestamp(raw.started_at, 0) ||
      !Array.isArray(raw.messages) || raw.segments !== undefined || raw.lineage_session_ids !== undefined ||
      raw.parent_session_id != null && (!exportId(raw.parent_session_id) || raw.parent_session_id === raw.id)) {
    fail('invalid', 'Unsupported Hermes session export');
  }
}

function exportRecord(raw: RecordData) {
  if (raw.hidden === 1 || raw.hidden === true || raw.source === 'tool') return;
  if (raw.messages.length > 250_000) fail('too-large', 'Hermes export has too many transcript records');
  let previous = 0;
  const rows = raw.messages.map((m: unknown) => {
    if (!object(m) || !Number.isSafeInteger(m.id) || m.id <= previous || m.session_id !== raw.id ||
        !string(m.role) || ![0, 1].includes(m.active) || ![0, 1].includes(m.compacted) || m.active + m.compacted > 1 ||
        m._compressed_summary != null && ![0, 1, true, false].includes(m._compressed_summary)) {
      fail('invalid', 'Hermes export has invalid message order, state, or ownership');
    }
    previous = m.id;
    return decodeMessage({
      ...m, _compressed_summary: m._compressed_summary ? 1 : 0,
      display_metadata: object(m.display_metadata) ? JSON.stringify(m.display_metadata) : m.display_metadata,
      tool_calls: Array.isArray(m.tool_calls) ? JSON.stringify(m.tool_calls) : m.tool_calls,
    });
  });
  const archive = project(selectArchive(rows), false).history;
  return { archive };
}

async function scanExport(path: string, selected?: string) {
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || await realpath(path) !== path) fail('invalid', 'Hermes export requires a regular, non-linked file');
  const seen = new Set<string>();
  let match: ReturnType<typeof exportRecord>;
  const sessions: DiscoveredSession[] = [];
  const inspect = (row: RecordData) => {
    validateExportSession(row);
    if (!exportId(row.id) || seen.has(row.id)) fail('invalid', 'Missing or duplicate Hermes export session identity');
    seen.add(row.id);
    if (seen.size > 25_000) fail('too-large', 'Hermes export contains too many sessions');
    if (selected !== undefined && row.id !== selected) return;
    const item = exportRecord(row);
    if (!item) return;
    const session = row as Session, index = lineage([session]);
    const parent = string(session.parent_session_id);
    const normalized = metadata(path, { rows: [session], key: '', ambiguous: false }, index,
      item.archive.some(r => r.role === 'user'));
    if (selected !== undefined) match = item;
    const group = localProject('hermes', 'fallback', JSON.stringify([path, session.profile_name ?? null, session.cwd ?? null]), null,
      isAbsolute(String(session.cwd ?? '')) ? basename(session.cwd) || 'Hermes exports' : 'Hermes exports');
    sessions.push({ ...normalized, sourceProfile: path, sourceSetId: undefined, workspacePath: undefined, sizeBytes: 0,
      project: group, projectSource: group.projectSource, archived: session.archived === true || session.archived === 1,
      ...(parent && session._branched_from === parent ? { relation: 'fork' as const } : {}) });
  };
  const hash = createHash('sha256');
  if (/\.jsonl$/i.test(path)) {
    const counts = { malformedLines: 0 };
    for await (const row of rolloutJsonRows(path, hash, counts, 'Hermes export', true)) inspect(row);
    if (counts.malformedLines) fail('invalid', 'Malformed Hermes JSONL export; no partial history was imported');
  } else {
    if (before.size > BigInt(exportLimit)) fail('too-large', 'Hermes JSON snapshot exceeds 32 MiB');
    const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (revision(before) !== revision(await fd.stat({ bigint: true }))) fail('conflict', 'Hermes export changed while reading');
      const data = Buffer.alloc(Number(before.size));
      for (let offset = 0; offset < data.length;) {
        const { bytesRead } = await fd.read(data, offset, data.length - offset, offset);
        if (!bytesRead) fail('conflict', 'Hermes export changed while reading');
        offset += bytesRead;
      }
      hash.update(data);
      let row: unknown;
      try { row = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)); }
      catch { fail('invalid', 'Malformed Hermes JSON snapshot'); }
      if (!object(row)) fail('invalid', 'Unsupported Hermes session export');
      inspect(row);
    } finally { await fd.close(); }
  }
  const after = await lstat(path, { bigint: true }).catch(() => undefined);
  if (!after || revision(before) !== revision(after) || await realpath(path) !== path) {
    fail('conflict', 'Hermes export changed while reading; preview again');
  }
  return { sessions, match, hash: hash.digest('hex') };
}

async function sourceFiles(roots: readonly string[]) {
  const paths: string[] = [];
  for (const input of roots) {
    const root = expandHome(input);
    if (isHermesSourceFile(root) && (await lstat(root).catch(() => undefined))?.isFile()) { paths.push(root); continue; }
    paths.push(join(root, databaseName));
    for (const entry of await readdir(join(root, 'profiles'), { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) paths.push(join(root, 'profiles', entry.name, databaseName));
    }
  }
  return (await Promise.all((await resolveExistingRoots(paths, true)).map(async path =>
    (await stat(path).catch(() => undefined))?.isFile() ? path : undefined))).filter((path): path is string => !!path);
}

export class HermesAdapter implements ProviderAdapter {
  readonly id = 'hermes';
  readonly displayName = 'Hermes Agent';
  readonly vendor = 'Nous Research';
  readonly storageKind = 'sqlite' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'Hermes profile SQLite. Archive follows unambiguous compression lineage; only the tip can supply a portable continuation.';

  async detect(overrides: string[] = []) {
    const suffix = process.env.HERMES_DATA_DIR_SUFFIX ?? '';
    const defaultRoot = process.platform === 'win32'
      ? join(process.env.LOCALAPPDATA || home('AppData/Local'), `hermes${suffix}`) : home(`.hermes${suffix}`);
    const configured = process.env.HERMES_HOME?.trim();
    const configRoot = configured ? expandHome(configured) : undefined;
    const profileParent = configRoot && basename(dirname(configRoot)) === 'profiles' ? dirname(dirname(configRoot)) : undefined;
    const roots = await sourceFiles([defaultRoot, ...(configRoot ? [configRoot] : []), ...(profileParent ? [profileParent] : []), ...overrides]);
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind,
      detected: roots.length > 0, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of await sourceFiles(roots)) {
      if (isExport(path)) {
        try { sessions.push(...(await scanExport(path)).sessions); }
        catch { warning ??= 'A Hermes export could not be read safely.'; }
        continue;
      }
      try {
        const db = openReadOnly(path);
        try {
          const layout = schema(db), index = lineage(sessionRows(db, layout.sessions));
          const body = db.prepare(`SELECT 1 FROM (SELECT ${layout.bodies} FROM messages
            WHERE session_id=?1 AND role='user') WHERE (active=1 OR compacted=1)
            AND ((_compressed_summary=0 AND (display_kind IS NULL OR display_kind='steer'))
              OR (_compressed_summary=1 AND (display_kind IS NULL OR display_kind='hidden')
                AND instr(content, CAST(?2 AS BLOB)) > 0
                AND length(trim(CAST(substr(content, instr(content, CAST(?2 AS BLOB)) + length(CAST(?2 AS BLOB))) AS TEXT),
                  char(10)||char(13)||char(9)||' ')) > 0))
            AND length(CAST(content AS BLOB))>0
            AND CASE WHEN display_metadata IS NULL THEN 1 WHEN json_valid(display_metadata) THEN
              json_type(display_metadata)='object' AND NOT COALESCE(json_extract(display_metadata,'$.model_only'),0)
              ELSE 0 END LIMIT 1`);
          for (const group of index.groups.values()) {
            if (group.rows[0]!.hidden === 1 || group.rows[0]!.source === 'tool') continue;
            sessions.push(metadata(path, group, index, group.rows.some(row => !!body.get(row.id, endMarker))));
          }
        } finally { db.close(); }
      } catch { warning = 'A Hermes database did not contain a readable session schema.'; }
    }
    return { sessions, warning };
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
      .filter(item => (item.project?.id ?? 'unassigned') === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath;
    if (ref.agentId !== this.id) fail('invalid', 'Invalid Hermes session reference');
    if (isExport(path)) {
      if (ref.sourceProfile !== undefined && ref.sourceProfile !== path || ref.workspacePath !== undefined) {
        fail('conflict', 'Hermes export source identity changed');
      }
      const { sessions, match, hash } = await scanExport(path, ref.sessionId);
      const info = sessions[0];
      if (!info || !match || !info.bodyAvailable) fail('missing', 'Hermes export has no readable public prompts for the selected session');
      const archive = await sessionFromRecords({ agent: this.id, id: ref.sessionId, path,
        title: info.title, created: info.createdAt, updated: info.updatedAt, rows: match.archive, sourceHash: hash,
        warnings: ['Hermes offline export: continuation uses the saved public archive.'] });
      return { ...archive, ...(info.parentSessionId ? { parentSessionId: info.parentSessionId, relation: info.relation } : {}) };
    }
    if (!isHermesDatabase(path)) fail('invalid', 'Hermes requires its native state.db');
    if (ref.sourceProfile && ref.sourceProfile !== dirname(path)) fail('conflict', 'Hermes profile changed');
    const db = openReadOnly(path);
    try {
      const layout = schema(db), index = lineage(sessionRows(db, layout.sessions));
      const group = index.groups.get(ref.sessionId);
      if (!group || group.rows[0]!.hidden === 1 || group.rows[0]!.source === 'tool') fail('missing', 'Hermes session is not in this public catalog');
      if (ref.sourceSetId && group.key !== ref.sourceSetId) fail('conflict', 'Hermes compression lineage changed; refresh and preview again');
      const ids = group.rows.map(row => row.id), bindings = ids.map(() => '?').join(',');
      const where = `FROM messages WHERE session_id IN (${bindings})`;
      const bounds = db.prepare(`SELECT COUNT(*) AS n,SUM(${layout.bytes}) AS bytes ${where}`).get(...ids);
      if (Number(bounds?.n) > 1_000_000 || Number(bounds?.bytes) > maxBytes) fail('too-large', 'Hermes session exceeds the read limit');
      const rows = Array.from(db.prepare(`SELECT ${layout.bodies} ${where} ORDER BY id`).iterate(...ids), decodeMessage);
      const archive = project(selectArchive(rows), false);
      if (!archive.history.some(row => row.role === 'user')) fail('missing', 'Hermes session has no readable public prompts');
      const tip = group.rows.at(-1)!;
      const active = layout.visibility && !group.ambiguous && tip.end_reason !== 'compression'
        ? project(rows.filter(row => row.sessionId === tip.id && row.active), true) : undefined;
      const activeContext = active?.portable ? portableSnapshot(active.messages, active.omitted, 'native-resume') : undefined;
      const info = metadata(path, group, index, true);
      const session = await sessionFromRecords({ agent: this.id, id: ref.sessionId, path, cwd: info.workspacePath,
        title: info.title, created: info.createdAt, updated: info.updatedAt, rows: archive.history,
        sourceHash: computeContentHash(JSON.stringify([group.key, archive.history, activeContext, info.title, info.workspacePath,
          info.createdAt, info.updatedAt, info.archived, info.parentSessionId, info.relation])),
        warnings: [...(group.ambiguous ? ['Ambiguous Hermes compression lineage; only the confirmed segments were read.'] : []),
          ...(!activeContext ? ['No verified Hermes model window; continuation uses the saved public archive.'] : [])] });
      return { ...session, ...(activeContext ? { activeContext } : {}),
        ...(info.parentSessionId ? { parentSessionId: info.parentSessionId, relation: info.relation } : {}) };
    } finally { db.close(); }
  }
}
