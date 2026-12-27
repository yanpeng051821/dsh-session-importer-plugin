import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { cleanTitleText, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, type CanonicalContextMessage, type DiscoveredSession, type ExternalSessionRef,
  type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { home } from './file-adapter.ts';
import { fromCwd, localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { expandHome, isDirectory, resolveExistingRoots } from './utils.ts';

const id = 'codewhale';
const note = 'Codewhale (formerly DeepSeek TUI) saved session snapshots; only the documented active branch is imported.';
const sessionName = /^([A-Za-z0-9_-]{1,256})\.json$/;
const reserved = new Set(['latest.json', 'offline_queue.json', 'session_boot_owners.json']);
const maxBytes = 64 * 1024 * 1024;
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const nonempty = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const filenameId = (path: string) => !reserved.has(basename(path)) ? sessionName.exec(basename(path))?.[1] : undefined;
export const isCodewhaleSessionPath = (path: string) => filenameId(path) !== undefined;
const stamp = (info: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;

type HistoricalMessage = { message: unknown; timestamp?: unknown; summary?: string };
function activeMessages(data: RecordData): HistoricalMessage[] {
  if (data.journal == null) {
    if (data.leaf_id != null) fail('invalid', 'Codewhale session has a leaf but no journal');
    return data.messages.map((message: unknown) => ({ message, timestamp: object(message) ? message.timestamp : undefined }));
  }
  const journal = data.journal;
  if (!object(journal) || (journal.schema_version ?? 1) !== 1 || !Array.isArray(journal.entries) ||
    (data.leaf_id != null && data.leaf_id !== journal.leaf_id)) fail('invalid', 'Unsupported or inconsistent Codewhale journal');
  const entries = new Map<string, RecordData>();
  for (const entry of journal.entries) {
    if (!object(entry) || !nonempty(entry.id) || entries.has(entry.id) ||
      (entry.parent_id != null && !nonempty(entry.parent_id))) fail('invalid', 'Invalid or duplicate Codewhale journal entry');
    entries.set(entry.id, entry);
  }
  // Validate inactive paths too; a corrupt journal must not silently become its flat mirror.
  const checked = new Set();
  for (const id of entries.keys()) {
    const chain = new Set<string>();
    let cursor: string | undefined = id;
    while (cursor != null && !checked.has(cursor)) {
      if (chain.has(cursor)) fail('invalid', 'Cyclic Codewhale journal');
      const entry = entries.get(cursor);
      if (!entry) fail('invalid', 'Codewhale journal parent is missing');
      chain.add(cursor);
      cursor = entry.parent_id;
    }
    for (const item of chain) checked.add(item);
  }
  if (!nonempty(journal.leaf_id)) {
    if (!entries.size && data.messages.length === 0 && journal.leaf_id == null) return [];
    fail('invalid', 'Codewhale journal has no verified active leaf');
  }
  const rows: HistoricalMessage[] = [];
  for (let cursor: string | undefined = journal.leaf_id; cursor != null;) {
    const entry = entries.get(cursor);
    if (!entry) fail('invalid', 'Codewhale journal leaf not found');
    const timestamp = entry.created_at;
    if (entry.kind === 'message') rows.push({ message: entry.message, timestamp });
    else if (['user', 'assistant'].includes(entry.kind) && typeof entry.text === 'string') {
      rows.push({ message: { role: entry.kind, content: entry.text }, timestamp });
    } else if (['branch_summary', 'compaction'].includes(entry.kind) && nonempty(entry.summary)) {
      rows.push({ message: { role: 'system' }, summary: entry.summary, timestamp });
    } else if (entry.kind === 'system') rows.push({ message: { role: 'system' }, timestamp });
    else fail('invalid', 'Unsupported Codewhale active journal entry');
    cursor = entry.parent_id;
  }
  return rows.reverse();
}

const checkpointMarker = '<!-- codewhale.compaction-checkpoint.v1 -->';
const resultTypes = new Set(['tool_result', 'tool_search_tool_result', 'code_execution_tool_result',
  'web_search_tool_result', 'web_fetch_tool_result']);
const publicBlock = (v: unknown): v is RecordData => object(v) && v.visible !== false && v.hidden !== true;
const textBlock = (v: unknown): v is RecordData => publicBlock(v) && v.type === 'text' && typeof v.text === 'string' &&
  !v.thought && !v.thought_signature && !v.signature;
const plainBlock = (v: unknown): v is RecordData => textBlock(v) && v.cache_control == null;
const isMeta = (v: unknown) => plainBlock(v) && /^<turn_meta>[\s\S]*?<\/turn_meta>$/.test(v.text.trim());

function userMetadata(blocks: unknown[]) {
  if (blocks.length < 2) return -1;
  if (isMeta(blocks.at(-1))) return blocks.length - 1;
  return isMeta(blocks[0]) && textBlock(blocks.at(-1)) ? 0 : -1;
}

function cleanSummary(value: string) {
  const boundary = /\n\n(?:Sub-agent handles from condensed turns \(|User-pinned anchors \(verbatim\):|Host instruction for the next turn:)/;
  return portableText(value.split(boundary, 1)[0]?.trim()).trim();
}

function stampedSummary(blocks: unknown[]): string | undefined {
  const [body, marker] = blocks;
  if (blocks.length !== 2 || !plainBlock(body) || !plainBlock(marker) || marker.text !== checkpointMarker) return;
  if (!/^(?:Codewhale handoff note|Another language model started to solve this problem)/.test(body.text)) return;
  // The native builder writes a host header paragraph, then the model's summary.
  const start = body.text.indexOf('\n\n');
  return start < 0 ? '' : cleanSummary(body.text.slice(start + 2));
}

function resultText(value: unknown): string | undefined {
  if (typeof value === 'string') return portableText(value);
  if (Array.isArray(value) && value.every(textBlock)) return portableText(value.map(b => b.text).join('\n'));
  if (object(value)) {
    const text = [value.output, value.text, value.content].find(v => typeof v === 'string');
    if (typeof text === 'string') return portableText(text);
  }
}

function toolId(block: RecordData, providerId: unknown) {
  // A recorded host execution ID is authoritative, even if provider IDs were reused.
  if (block.execution_id != null) return nonempty(block.execution_id) ? `cw-exec-${sha(block.execution_id)}` : undefined;
  return nonempty(providerId) ? `cw-tool-${sha(providerId)}` : undefined;
}

function project(history: HistoricalMessage[], legacyCarrier: unknown) {
  const records: RecordData[] = [], active: CanonicalContextMessage[] = [], seen = new Set<string>(), results = new Set<string>();
  let firstUser: string | undefined, users = 0, droppedThinkingCount = 0, droppedSystemInjections = 0, omitted = 0, verified = true;
  const checkpointCount = history.filter(row => object(row.message) && row.message.role === 'user' &&
    Array.isArray(row.message.content) && stampedSummary(row.message.content) !== undefined);
  const stamped = checkpointCount.length > 0;
  if (checkpointCount.length > 1) verified = false;
  const carrier = typeof legacyCarrier === 'string'
    ? /<!-- compaction-summary:begin -->([\s\S]*?)<!-- compaction-summary:end -->/.exec(legacyCarrier)?.[1] : undefined;
  if (typeof legacyCarrier === 'string' && (legacyCarrier.includes('<!-- compaction-summary:begin -->') ||
    /Conversation Summary \(Auto-Generated\)|Another language model started to solve this problem/.test(legacyCarrier))) verified = false;
  if (!stamped && carrier && cleanSummary(carrier)) records.push({ type: 'compaction', summary: cleanSummary(carrier), sourceBoundary: true });
  for (const row of history) {
    const { message, timestamp } = row;
    if (!object(message)) { verified = false; continue; }
    if (row.summary) {
      const summary = cleanSummary(row.summary);
      if (summary) {
        records.push({ type: 'compaction', summary, timestamp, sourceBoundary: true });
        active.push({ role: 'user', text: `[Imported Codewhale context summary]\n\n${summary}` });
      } else verified = false;
      continue;
    }
    if (['system', 'developer', 'latest_reminder'].includes(message.role)) { droppedSystemInjections++; continue; }
    if (!['user', 'assistant', 'assistant_interrupted'].includes(message.role)) { verified = false; continue; }
    const blocks: unknown[] = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content;
    if (!Array.isArray(blocks)) { verified = false; continue; }
    const metaIndex = message.role === 'user' ? userMetadata(blocks) : -1;
    const meta = blocks[metaIndex] as RecordData | undefined;
    if (meta && (/^\s*Input provenance: .+ \(non-authoritative\)\s*$/m.test(meta.text) ||
      (/^\s*Input provenance: /m.test(meta.text) && /^\s*Input authority: non_authoritative\s*$/m.test(meta.text)))) {
      droppedSystemInjections++;
      continue;
    }
    const toolResults = message.role === 'user' && blocks.some(b => object(b) && resultTypes.has(b.type));
    const text = portableText(blocks.flatMap((b, i) => i !== metaIndex && textBlock(b) ? [b.text] : []).join('\n'));
    if (message.role === 'user' && !toolResults) {
      const checkpoint = stampedSummary(blocks);
      const legacyHeading = /^(?:## .{0,6})?Conversation Summary \(Auto-Generated\)/m;
      const legacy = !stamped && (/^(?:Another language model started to solve this problem|(?:## .{0,6})?Conversation Summary \(Auto-Generated\))/.test(text.trimStart()) ||
        text.startsWith('## Pinned Facts (User Anchors)') && legacyHeading.test(text));
      if (checkpoint !== undefined || legacy) {
        const legacyText = text.slice(legacyHeading.exec(text)?.index ?? 0);
        const summary = checkpoint ?? cleanSummary(legacyText.slice(legacyText.indexOf('\n') < 0 ? legacyText.length : legacyText.indexOf('\n') + 1));
        if (summary) records.push({ type: 'compaction', summary, timestamp, sourceBoundary: true });
        if (checkpoint) active.push({ role: 'user', text: `[Imported Codewhale context summary]\n\n${checkpoint}` });
        else verified = false;
        continue;
      }
    }
    const calls = [];
    for (const block of blocks) {
      if (textBlock(block)) continue;
      if (!publicBlock(block)) { verified = false; continue; }
      if (['thinking', 'redacted_thinking'].includes(block.type)) { droppedThinkingCount++; omitted++; continue; }
      if (['image_url', 'file'].includes(block.type)) { omitted++; continue; }
      if (message.role === 'assistant' && ['tool_use', 'server_tool_use'].includes(block.type)) {
        const callId = toolId(block, block.id), name = block.name ?? block.tool_name, args = block.input ?? block.parameters;
        if (!callId || seen.has(callId) || !nonempty(name) || !object(args)) { verified = false; continue; }
        seen.add(callId);
        calls.push({ callId, name, argumentsJson: JSON.stringify(args) });
      } else if (toolResults && resultTypes.has(block.type)) {
        const callId = toolId(block, block.tool_use_id ?? block.toolUseID ?? block.id);
        const body = resultText(block.content ?? block.result ?? block.output);
        if (!callId || !seen.has(callId) || results.has(callId) || body === undefined) { verified = false; continue; }
        results.add(callId);
        active.push({ role: 'tool', callId, text: body, isError: block.is_error === true });
        records.push({ role: 'tool', toolCallId: callId, content: body, isError: block.is_error === true, timestamp });
      } else verified = false;
    }
    if (message.role === 'user') {
      if (!toolResults && text.trim()) {
        users++;
        firstUser ??= titleCandidateFromUserText(text);
        records.push({ role: 'user', content: text, timestamp });
        active.push({ role: 'user', text });
      }
    } else if (text.trim() || calls.length) {
      const body = message.role === 'assistant_interrupted' ? `[Interrupted Codewhale output]\n${text}` : text;
      records.push({ role: 'assistant', content: body, timestamp, toolCalls: calls.map(c =>
        ({ type: 'toolCall', id: c.callId, name: c.name, arguments: c.argumentsJson })) });
      active.push({ role: 'assistant', text: body, calls });
    }
  }
  return { records, firstUser, users, droppedThinkingCount, droppedSystemInjections,
    activeContext: verified ? portableSnapshot(active, omitted, 'native-resume') : undefined };
}

async function snapshot(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) fail('invalid', 'Codewhale source must be a regular file');
    if (before.size > maxBytes) fail('too-large', 'Codewhale JSON session exceeds 64 MiB');
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) fail('conflict', 'Codewhale session changed while reading');
      offset += bytesRead;
    }
    const after = await lstat(path, { bigint: true }).catch(() => undefined);
    if (!after?.isFile() || stamp(before) !== stamp(after) || stamp(before) !== stamp(await handle.stat({ bigint: true }))) {
      fail('conflict', 'Codewhale session changed while reading');
    }
    let data: unknown;
    try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { fail('invalid', 'Codewhale session is not valid UTF-8 JSON'); }
    if (!object(data) || ![1, 2].includes(data.schema_version ?? 1) || !object(data.metadata) ||
      !nonempty(data.metadata.id) || !/^[A-Za-z0-9_-]{1,256}$/.test(data.metadata.id) ||
      !Array.isArray(data.messages)) fail('invalid', 'Unsupported Codewhale session schema');
    const meta = data.metadata;
    if (meta.parent_session_id === meta.id) fail('invalid', 'Codewhale session cannot be its own parent');
    const body = project(activeMessages(data), data.system_prompt);
    const cwd = nonempty(meta.workspace) && !meta.workspace.includes('\0') && isAbsolute(meta.workspace) ? meta.workspace : undefined;
    const title = truncateTitle(cleanTitleText(typeof meta.title === 'string' ? meta.title : '')) || body.firstUser || meta.id;
    const parentSessionId = nonempty(meta.parent_session_id) ? meta.parent_session_id : undefined;
    const relation = parentSessionId ? 'fork' as const : undefined;
    const createdAt = normalizeTimestamp(meta.created_at, Number(before.birthtimeMs));
    return { ...body, title, cwd, parentSessionId, relation, createdAt, updatedAt: normalizeTimestamp(meta.updated_at, Number(before.mtimeMs)),
      legacyFilename: data.journal == null && (data.schema_version ?? 1) === 1 && /^session_\d+$/.test(filenameId(path) ?? ''),
      archived: meta.archived === true, sessionId: String(meta.id), sizeBytes: bytes.length, sourceHash: sha(bytes) };
  } finally { await handle.close(); }
}

export class CodewhaleAdapter implements ProviderAdapter {
  readonly id = id;
  readonly displayName = 'Codewhale (DeepSeek TUI)';
  readonly vendor = 'Codewhale';
  readonly storageKind = 'json' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const configured = expandHome(process.env.CODEWHALE_HOME?.trim() ?? '');
    const defaults = configured ? isAbsolute(configured) ? [join(configured, 'sessions')] : [] :
      [home('.codewhale/sessions'), home('.deepseek/sessions')];
    const roots = await resolveExistingRoots([...defaults, ...overrides], true);
    return { agentId: id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind,
      detected: roots.length > 0, roots };
  }

  async discoverLocal(roots: string[]) {
    const files = new Map<string, boolean>();
    for (const root of await resolveExistingRoots(roots, true)) {
      if (!await isDirectory(root)) {
        if (isCodewhaleSessionPath(root)) files.set(root, true);
        continue;
      }
      const [nested] = await resolveExistingRoots([join(root, 'sessions')]);
      const directory = nested ?? root;
      for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
        const path = join(directory, entry.name);
        if (entry.isFile() && isCodewhaleSessionPath(path) && !files.has(path)) files.set(path, false);
      }
    }
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    const revisions = new Set<string>();
    for (const [path, explicit] of files) try {
      const s = await snapshot(path);
      if (!explicit && filenameId(path) !== s.sessionId && !s.legacyFilename) fail('conflict', 'Codewhale filename does not match its session ID');
      const revision = `${s.sessionId}:${s.sourceHash}`;
      if (!explicit && revisions.has(revision)) continue;
      revisions.add(revision);
      const root = dirname(path);
      sessions.push({ ...fromCwd({ agentId: id, sessionId: s.sessionId, sourcePath: path, sourceProfile: root,
        workspacePath: s.cwd, title: s.title, createdAt: s.createdAt, updatedAt: s.updatedAt, sizeBytes: s.sizeBytes,
        bodyAvailable: s.users > 0, estimatedTurns: s.users, parentSessionId: s.parentSessionId, relation: s.relation },
      localProject(id, 'fallback', root, null, basename(root))), archived: s.archived });
    } catch { warning ??= 'A Codewhale session snapshot could not be read safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, path = p.path ?? '', prior = groups.get(p.id);
      groups.set(p.id, { agentId: id, id: p.id, path, displayName: p.displayName, sourceRoot: s.sourceProfile!,
        sourceRoots: roots, existsOnDisk: !!path && (prior?.existsOnDisk ?? await isDirectory(path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(s.updatedAt, prior?.lastActiveAt ?? 0) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal([...(workspace.sourceRoots ?? [workspace.sourceRoot])])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    if (ref.agentId !== id || !isAbsolute(ref.sourcePath) || !isCodewhaleSessionPath(ref.sourcePath) ||
      (ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(ref.sourcePath))) fail('invalid', 'Invalid Codewhale session reference');
    const s = await snapshot(ref.sourcePath);
    if (s.sessionId !== ref.sessionId) fail('conflict', 'Codewhale session identity changed');
    if (!s.users) fail('invalid', 'Codewhale session has no readable user turns');
    const warnings = [note];
    if (!s.activeContext) warnings.push('Codewhale native continuation could not be verified; the observed archive is subject to the continuation budget.');
    const session = await sessionFromRecords({ agent: id, id: s.sessionId, path: ref.sourcePath, cwd: s.cwd, title: s.title,
      created: s.createdAt, updated: s.updatedAt, rows: s.records, warnings, sourceHash: s.sourceHash });
    return { ...session, activeContext: s.activeContext, droppedThinkingCount: s.droppedThinkingCount,
      droppedSystemInjections: s.droppedSystemInjections, parentSessionId: s.parentSessionId, relation: s.relation };
  }
}
