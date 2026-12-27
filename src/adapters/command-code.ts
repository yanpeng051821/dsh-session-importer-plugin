import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { cleanTitleText, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, type CanonicalContextMessage, type DiscoveredSession, type ExternalSessionRef,
  type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { home } from './file-adapter.ts';
import { fromCwd, localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { isDirectory, resolveExistingRoots, walkFiles } from './utils.ts';

const id = 'commandcode';
const note = 'Command Code local conversation logs. The archive and portable continuation are reconstructed separately.';
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const string = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && !v.includes('\0');
const identifier = (v: unknown): v is string => string(v) && /^[\w-][\w.-]{0,255}$/.test(v);
const cwdOf = (v: unknown) => string(v) && isAbsolute(v) ? v : undefined;
const filenameId = (path: string) => /^([\w-][\w.-]{0,255})\.jsonl$/.exec(basename(path))?.[1];
export const isCommandCodeSessionPath = (path: string) => !!filenameId(path) && !/\.(?:checkpoints|prompts)\.jsonl$/.test(path);
const statFile = (path: string) => lstat(path, { bigint: true }).catch(error => {
  if (error?.code === 'ENOENT') return undefined;
  throw error;
});
type Info = NonNullable<Awaited<ReturnType<typeof statFile>>>;
const stamp = (s: Info | undefined) => s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

async function readMeta(path: string) {
  const metaPath = path.slice(0, -6) + '.meta.json', before = await statFile(metaPath);
  if (!before) return { path: metaPath, data: {} as RecordData, hash: null, stamp: undefined, size: 0, updated: 0 };
  if (!before.isFile() || before.size > 1024n * 1024n) fail('invalid', 'Invalid Command Code metadata file');
  const fd = await open(metaPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (stamp(await fd.stat({ bigint: true })) !== stamp(before)) fail('conflict', 'Command Code metadata changed');
    const bytes = Buffer.alloc(Number(before.size));
    for (let position = 0; position < bytes.length;) {
      const { bytesRead } = await fd.read(bytes, position, bytes.length - position, position);
      if (!bytesRead) fail('conflict', 'Command Code metadata changed');
      position += bytesRead;
    }
    if (stamp(await fd.stat({ bigint: true })) !== stamp(before) || stamp(await statFile(metaPath)) !== stamp(before)) {
      fail('conflict', 'Command Code metadata changed');
    }
    let data: unknown;
    try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { fail('invalid', 'Invalid Command Code metadata JSON'); }
    if (!object(data)) fail('invalid', 'Invalid Command Code metadata object');
    return { path: metaPath, data, stamp: stamp(before), hash: createHash('sha256').update(bytes).digest('hex'),
      size: bytes.length, updated: Number(before.mtimeMs) };
  } finally { await fd.close(); }
}

const metadataTypes = new Set(['model_change', 'effort_change', 'custom', 'custom_message', 'label', 'session_info']);
const toolResults = new Set(['tool_result', 'tool-result']);
const toolCalls = new Set(['tool_use', 'tool-call']);
const omittedBlocks = new Set(['image', 'document', 'file']);
const reasoning = new Set(['thinking', 'reasoning', 'redacted_thinking']);
const publicBlock = (v: unknown): v is RecordData => object(v) && v.hidden !== true && v.visible !== false;
const text = (v: unknown) => portableText(Array.isArray(v) ? v.filter(b => publicBlock(b) && b.type === 'text') : v);

function messageOf(row: RecordData, v3: boolean) {
  const m = v3 ? row.type === 'message' && row.message : row;
  return object(m) && typeof m.role === 'string' ? m : undefined;
}

function isPrivate(m: RecordData, v3: boolean) {
  const flags = v3 ? m.meta : m.metadata;
  return flags?.isMeta === true || flags?.isAutomated === true || flags?.isSummary === true ||
    typeof flags?.source === 'string' && flags.source.startsWith('mod:') ||
    ['system', 'developer'].includes(m.role);
}

function summaryText(row: RecordData) {
  if (row.fromMod === true || typeof row.summary !== 'string') return '';
  const end = row.summary.indexOf('\n\n---\nPreserved skill content (kept verbatim, not summarized):\n\n');
  return portableText(end < 0 ? row.summary : row.summary.slice(0, end)).trim();
}

async function forkParent(path: string, reference: unknown) {
  if (!string(reference)) return;
  const name = reference.split(/[\\/]/).at(-1)!;
  if (!isCommandCodeSessionPath(name)) return;
  // Stored path references may be stale after a move. Only inspect a local sibling,
  // and use its own header rather than treating the filename as a verified ID.
  const sibling = join(dirname(path), name);
  if (sibling === path || !(await statFile(sibling))?.isFile()) return;
  try {
    for await (const row of rolloutJsonRows(sibling, createHash('sha256'), { malformedLines: 0 }, 'Command Code', true)) {
      return row.type === 'session' && row.version === 3 && identifier(row.id) ? row.id : undefined;
    }
  } catch { /* The fork remains identifiable without its parent file. */ }
}

type Entry = { index: number; id: unknown; parent: unknown; type: unknown; anchor?: unknown; prompt?: string };
function activePath(entries: Entry[], v3: boolean) {
  if (!v3 || entries.every(e => e.id === undefined && e.parent === undefined)) return { entries, verified: !v3 };
  const ids = new Map<string, Entry>();
  for (const e of entries) {
    if (!string(e.id) || ids.has(e.id) || (e.parent !== null && !string(e.parent))) fail('invalid', 'Invalid Command Code entry identity');
    ids.set(e.id, e);
  }
  const path: Entry[] = [];
  let e = entries.at(-1);
  while (e) {
    path.push(e);
    if (e.parent === null) break;
    const parent = ids.get(e.parent as string);
    if (!parent || parent.index >= e.index) fail('invalid', 'Broken Command Code active parent chain');
    e = parent;
  }
  return { entries: path.reverse(), verified: true };
}

async function scan(path: string) {
  const info = await statFile(path);
  if (!info?.isFile()) fail('invalid', 'Command Code transcript must be a regular file');
  const side = await readMeta(path), hash = createHash('sha256'), counts = { malformedLines: 0 };
  const entries: Entry[] = [];
  let native: RecordData | undefined, title: string | undefined, cwd: string | undefined, derivedProject: string | undefined;
  let sid: string | undefined, first = true, firstTime: unknown, metaSeen = false;
  for await (const raw of rolloutJsonRows(path, hash, counts, 'Command Code', true)) {
    const row: RecordData = raw;
    if (first) {
      first = false;
      firstTime = row.timestamp;
      if (row.type === 'session') {
        if (row.version !== 3 || row.id !== undefined && !identifier(row.id)) fail('invalid', 'Unsupported Command Code header');
        native = row; sid = row.id ?? filenameId(path); cwd = cwdOf(row.cwd);
        continue;
      }
    }
    if (row.type === 'session') fail('invalid', 'Mixed Command Code session headers');
    if (!native) {
      if (row.metadata?.version !== undefined && ![1, 2].includes(row.metadata.version)) fail('invalid', 'Unsupported Command Code legacy format');
      if (row.sessionId !== undefined) {
        if (!identifier(row.sessionId)) fail('invalid', 'Invalid Command Code session ID');
        if (sid && sid !== row.sessionId) fail('conflict', 'Command Code transcript contains multiple session IDs');
        sid = row.sessionId;
      }
      metaSeen ||= row.metadata?.version === 1 || row.metadata?.version === 2 || row.sessionId !== undefined;
      cwd ??= cwdOf(row.metadata?.cwd) ?? cwdOf(row.metadata?.context?.cwd) ?? cwdOf(row.cwd);
      derivedProject ??= cwdOf(row.metadata?.projectPath);
    } else if (row.sessionId !== undefined && row.sessionId !== sid) {
      fail('conflict', 'Command Code transcript contains multiple session IDs');
    }
    if (row.type === 'session_info') title = typeof row.name === 'string' ? row.name : '';
    const m = messageOf(row, !!native);
    const user = m?.role === 'user' && !isPrivate(m, !!native) ? text(m.content) : '';
    entries.push({ index: entries.length, id: row.id, parent: row.parentId, type: row.type,
      ...(row.type === 'compaction' ? { anchor: row.firstKeptEntryId } : {}),
      ...(user.trim() ? { prompt: titleCandidateFromUserText(user) ?? '' } : {}) });
  }
  if (first || !native && !metaSeen && !side.hash) fail('invalid', 'No Command Code session identity or format marker');
  sid ??= filenameId(path);
  if (!sid) fail('invalid', 'Missing Command Code identity');
  if (side.data.id !== undefined && side.data.id !== sid || side.data.sessionId !== undefined && side.data.sessionId !== sid) {
    fail('conflict', 'Command Code metadata belongs to a different session');
  }
  if (stamp(info) !== stamp(await statFile(path)) || side.stamp !== stamp(await statFile(side.path))) {
    fail('conflict', 'Command Code source changed while reading');
  }
  const active = activePath(entries, !!native);
  const storedTitle = title || (typeof side.data.title === 'string' ? side.data.title : '');
  const parent = side.data.parentSessionId ?? await forkParent(path, native?.parentSession);
  const parentSessionId = identifier(parent) && parent !== sid ? parent : undefined;
  const relation = parentSessionId || string(native?.parentSession) ? 'fork' as const : undefined;
  const sourceHash = hash.digest('hex');
  return { ...active, info, side, sourceHash, sid, v3: !!native, malformed: counts.malformedLines,
    title: truncateTitle(cleanTitleText(storedTitle)) || active.entries.find(e => e.prompt)?.prompt || sid,
    users: active.entries.filter(e => e.prompt !== undefined).length,
    cwd: cwd ?? cwdOf(side.data.cwd), project: cwdOf(side.data.projectPath) ?? derivedProject,
    parentSessionId, relation, created: native?.timestamp ?? side.data.createdAt ?? firstTime };
}

function continuation(entries: Entry[]) {
  let boundary = entries.length - 1;
  while (boundary >= 0 && entries[boundary]!.type !== 'compaction') boundary--;
  if (boundary < 0) return { kept: entries };
  const checkpoint = entries[boundary]!;
  const start = string(checkpoint.anchor) ? entries.findIndex(e => e.id === checkpoint.anchor) : -1;
  return start >= 0 && start < boundary ? {
    kept: [...entries.slice(start, boundary), ...entries.slice(boundary + 1)], checkpoint: checkpoint.index,
  } : undefined;
}

function resultText(block: RecordData) {
  const value: unknown = block.output ?? block.content;
  if (typeof value === 'string') return portableText(value);
  if (Array.isArray(value) && value.every(b => publicBlock(b) && ['text', ...omittedBlocks].includes(b.type))) return text(value);
  if (object(value) && ['text', 'error-text'].includes(value.type) && typeof value.value === 'string') return portableText(value.value);
  if (value === undefined) {
    const raw = [block.text, block.error, block.value].find(v => typeof v === 'string');
    if (typeof raw === 'string') return portableText(raw);
  }
}

async function project(path: string, s: Awaited<ReturnType<typeof scan>>) {
  const selected = new Set(s.entries.map(e => e.index)), plan = s.verified && !s.malformed ? continuation(s.entries) : undefined;
  const retained = new Set(plan?.kept.map(e => e.index)), hash = createHash('sha256');
  const rows: RecordData[] = [], messages: CanonicalContextMessage[] = [];
  const knownCalls = new Set<string>(), recordedResults = new Set<string>();
  let index = -1, skipHeader = s.v3, verified = !!plan, summary = '', omitted = 0, droppedThinkingCount = 0, droppedSystemInjections = 0;
  for await (const raw of rolloutJsonRows(path, hash, { malformedLines: 0 }, 'Command Code', true)) {
    if (skipHeader) { skipHeader = false; continue; }
    const row: RecordData = raw, ordinal = ++index;
    if (!selected.has(ordinal)) continue;
    const use = retained.has(ordinal), timestamp = row.timestamp;
    if (row.type === 'compaction' || row.type === 'branch_summary') {
      const evidence = summaryText(row);
      if (evidence) rows.push({ type: 'compaction', summary: evidence, timestamp, sourceBoundary: true });
      if (ordinal === plan?.checkpoint) { summary = evidence; verified &&= !!evidence; }
      else if (use) {
        if (evidence) messages.push({ role: 'user', text: `[Imported Command Code ${row.type === 'branch_summary' ? 'branch' : 'context'} summary]\n\n${evidence}` });
        else verified = false;
      }
      continue;
    }
    const m = messageOf(row, s.v3);
    if (!m) {
      if (row.type === 'custom_message') droppedSystemInjections++;
      if (use && !metadataTypes.has(row.type)) verified = false;
      continue;
    }
    if (isPrivate(m, s.v3)) {
      droppedSystemInjections++;
      if (use && (s.v3 ? m.meta : m.metadata)?.isSummary === true) verified = false;
      continue;
    }
    if (!['user', 'assistant', 'tool'].includes(m.role) || typeof m.content !== 'string' && !Array.isArray(m.content)) {
      if (use) verified = false;
      continue;
    }
    const calls = [];
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (!publicBlock(b)) { if (use) { omitted++; if (!object(b)) verified = false; } continue; }
      if (b.type === 'text') continue;
      if (reasoning.has(b.type)) { droppedThinkingCount++; if (use) omitted++; continue; }
      if (omittedBlocks.has(b.type)) { if (use) omitted++; continue; }
      if (m.role === 'assistant' && toolCalls.has(b.type)) {
        const callId = b.toolCallId ?? b.id, name = b.toolName ?? b.name, input = b.input ?? {};
        if (!string(callId) || !string(name) || !object(input) || knownCalls.has(callId)) { if (use) verified = false; continue; }
        knownCalls.add(callId);
        calls.push({ callId, name, argumentsJson: JSON.stringify(input) });
      } else if (['user', 'tool'].includes(m.role) && toolResults.has(b.type)) {
        const callId = b.toolCallId ?? b.tool_use_id;
        const body = resultText(b);
        if (!string(callId) || !knownCalls.has(callId) || recordedResults.has(callId) || body === undefined) {
          if (use) verified = false;
          continue;
        }
        recordedResults.add(callId);
        const isError = b.is_error === true || b.isError === true || b.output?.type === 'error-text';
        rows.push({ role: 'tool', toolCallId: callId, content: body, isError, timestamp });
        if (use) messages.push({ role: 'tool', callId, text: body, isError });
      } else if (use) verified = false;
    }
    const body = text(m.content);
    if (m.role === 'user' && body.trim()) {
      rows.push({ role: 'user', content: body, timestamp });
      if (use) messages.push({ role: 'user', text: body });
    } else if (m.role === 'assistant' && (body.trim() || calls.length)) {
      rows.push({ role: 'assistant', content: body, toolCalls: calls.map(c => ({ type: 'toolCall', id: c.callId,
        name: c.name, arguments: c.argumentsJson })), timestamp });
      if (use) messages.push({ role: 'assistant', text: body, calls });
    }
  }
  if (stamp(s.info) !== stamp(await statFile(path)) || hash.digest('hex') !== s.sourceHash ||
    s.side.stamp !== stamp(await statFile(s.side.path))) fail('conflict', 'Command Code revision changed; preview again');
  if (summary) messages.unshift({ role: 'user', text: `[Imported Command Code context summary]\n\n${summary}` });
  return { rows, droppedThinkingCount, droppedSystemInjections, activeContext: verified ? portableSnapshot(messages, omitted, 'native-resume') : undefined };
}

export class CommandCodeAdapter implements ProviderAdapter {
  readonly id = id;
  readonly displayName = 'Command Code';
  readonly vendor = 'Command Code';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const roots = await resolveExistingRoots([home('.commandcode/projects'), process.env.COMMANDCODE_PROJECTS_DIR ?? '', ...overrides], true);
    return { agentId: id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: string[]) {
    const paths = new Set<string>();
    for (const root of await resolveExistingRoots(roots, true)) {
      if ((await statFile(root))?.isFile()) { if (isCommandCodeSessionPath(root)) paths.add(root); continue; }
      const [projects] = await resolveExistingRoots([join(root, 'projects')]);
      for (const file of await walkFiles(projects ?? root, isCommandCodeSessionPath, 2)) paths.add(file);
    }
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of paths) try {
      const s = await scan(path), scope = dirname(path);
      const item = fromCwd({ agentId: id, sessionId: s.sid, sourcePath: path, sourceProfile: scope, workspacePath: s.cwd,
        title: s.title, createdAt: normalizeTimestamp(s.created, Number(s.info.birthtimeMs)), updatedAt: Math.max(Number(s.info.mtimeMs), s.side.updated),
        bodyAvailable: s.users > 0, estimatedTurns: s.users, sizeBytes: Number(s.info.size) + s.side.size,
        parentSessionId: s.parentSessionId, relation: s.relation }, localProject(id, 'fallback', scope, null, basename(scope)));
      const project = s.project ? localProject(id, 'native', s.project, s.project) : item.project;
      sessions.push({ ...item, project, projectSource: project?.projectSource ?? 'unassigned' });
    } catch { warning ??= 'A Command Code transcript or its metadata could not be read safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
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
    const path = ref.sourcePath;
    if (ref.agentId !== id || !isAbsolute(path) || !isCommandCodeSessionPath(path) ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(path)) fail('invalid', 'Invalid Command Code session reference');
    const s = await scan(path);
    if (s.sid !== ref.sessionId) fail('conflict', 'Command Code session identity changed');
    if (!s.users) fail('invalid', 'No readable public Command Code dialogue');
    const body = await project(path, s), warnings = [note];
    if (s.malformed) warnings.push(`${s.malformed} malformed Command Code journal lines were skipped.`);
    if (!body.activeContext) warnings.push('Command Code continuation could not be verified; the observed archive is subject to the continuation budget.');
    const sourceHash = s.side.hash || s.parentSessionId
      ? createHash('sha256').update(JSON.stringify([s.sourceHash, s.side.hash, s.parentSessionId])).digest('hex') : s.sourceHash;
    const session = await sessionFromRecords({ agent: id, path, id: s.sid, title: s.title, cwd: s.cwd,
      created: normalizeTimestamp(s.created, Number(s.info.birthtimeMs)), updated: Math.max(Number(s.info.mtimeMs), s.side.updated),
      rows: body.rows, warnings, sourceHash });
    return { ...session, activeContext: body.activeContext, droppedThinkingCount: body.droppedThinkingCount,
      droppedSystemInjections: body.droppedSystemInjections, parentSessionId: s.parentSessionId, relation: s.relation };
  }
}
