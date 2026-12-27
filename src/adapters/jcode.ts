import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { cleanTitleText, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, type CanonicalContextMessage, type DiscoveredSession, type ExternalSessionRef,
  type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { home } from './file-adapter.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { resolveExistingRoots } from './utils.ts';

const agent = 'jcode', name = 'Jcode';
const idPattern = /^session_(?:[a-z][a-z0-9-]*_\d+_[0-9a-f]{16}|\d+_\d+)$/;
const note = 'Jcode snapshot and append journal. Only visible history and verified portable continuation are imported.';
const isRecord = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const key = (v: unknown): v is string => typeof v === 'string' && v.length <= 512 && !!v.trim() && !v.includes('\0');
const cwdOf = (v: unknown) => typeof v === 'string' && v.length <= 4096 && !v.includes('\0') && isAbsolute(v) ? v : undefined;
const jsonName = (path: string) => basename(path).endsWith('.json') && idPattern.test(basename(path, '.json'));
export const isJcodeSnapshot = jsonName;
const stat = (p: string) => lstat(p, { bigint: true }).catch(error => {
  if (error?.code !== 'ENOENT') throw error;
  return undefined;
});
const stamp = (s: Awaited<ReturnType<typeof stat>>) => s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

async function readBytes(path: string, before: NonNullable<Awaited<ReturnType<typeof stat>>>, limit: number) {
  if (!before.isFile() || await realpath(path) !== path) fail('invalid', 'Jcode source must be a regular local file');
  if (before.size > limit) fail('too-large', 'Jcode source exceeds its decode limit');
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (stamp(before) !== stamp(await fd.stat({ bigint: true }))) fail('conflict', 'Jcode source changed while opening');
    const bytes = Buffer.alloc(Number(before.size));
    for (let pos = 0; pos < bytes.length;) {
      const { bytesRead } = await fd.read(bytes, pos, bytes.length - pos, pos);
      if (!bytesRead) fail('conflict', 'Jcode source changed while reading');
      pos += bytesRead;
    }
    if (stamp(before) !== stamp(await fd.stat({ bigint: true }))) fail('conflict', 'Jcode source changed while reading');
    return bytes;
  } finally { await fd.close(); }
}

function decode(bytes: Buffer) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { fail('invalid', 'Invalid UTF-8 in Jcode source'); }
}

function objectFrom(text: string) {
  let row: unknown;
  try { row = JSON.parse(text); }
  catch { fail('invalid', 'Invalid Jcode JSON or journal entry'); }
  if (!isRecord(row)) fail('invalid', 'Invalid Jcode source record');
  return row;
}

function time(value: unknown) {
  if (typeof value !== 'string') fail('invalid', 'Invalid Jcode source timestamp');
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)$/.exec(value);
  const seconds = match ? Date.parse(match[1]! + match[3]!) : NaN;
  if (!Number.isFinite(seconds) || seconds < 0) fail('invalid', 'Invalid Jcode source timestamp');
  return BigInt(seconds) * 1_000_000n + BigInt((match![2] ?? '').padEnd(9, '0'));
}

function storedMessages(value: unknown): RecordData[] {
  if (!Array.isArray(value) || value.length > 100_000 || value.some(row => !isRecord(row) ||
    !key(row.id) || !['user', 'assistant'].includes(row.role) || !Array.isArray(row.content))) {
    fail('invalid', 'Invalid Jcode stored message');
  }
  return value;
}

async function load(path: string) {
  if (!isAbsolute(path) || normalize(path) !== path || !jsonName(path)) fail('invalid', 'Invalid Jcode snapshot path');
  const id = basename(path, '.json'), journal = join(dirname(path), `${id}.journal.jsonl`);
  const [baseStat, journalStat] = await Promise.all([stat(path), stat(journal)]);
  if (!baseStat) fail('missing', 'Jcode snapshot is missing');
  const snapshot = await readBytes(path, baseStat, 48 * 1024 * 1024);
  const base = objectFrom(decode(snapshot));
  if (base.id !== id) fail('conflict', 'Jcode snapshot identity differs from its filename');
  const created = time(base.created_at), checkpointTime = time(base.updated_at);
  const messages: RecordData[] = [], seen = new Set<string>();
  const append = (rows: RecordData[]) => {
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id); messages.push(row);
      if (messages.length > 100_000) fail('too-large', 'Jcode session exceeds its message limit');
    }
  };
  append(storedMessages(base.messages));
  let metadata = base, compact = base.compaction, updated = checkpointTime, stalePrefix = true;
  const log = journalStat && await readBytes(journal, journalStat, 8 * 1024 * 1024);
  if (log?.length) {
    for (const line of decode(log).split('\n')) {
      if (!line.trim()) continue;
      const entry = objectFrom(line), meta = entry.meta;
      if (!isRecord(meta) || meta.id !== undefined && meta.id !== id ||
        meta.compaction_unchanged !== undefined && typeof meta.compaction_unchanged !== 'boolean') {
        fail('invalid', 'Invalid Jcode journal metadata');
      }
      const writtenAt = time(meta.updated_at);
      const rows = storedMessages(entry.append_messages === undefined ? [] : entry.append_messages);
      // A checkpoint may already contain the beginning of a still-present journal.
      if (stalePrefix && (rows.length ? rows.every(row => seen.has(row.id)) : writtenAt <= checkpointTime)) continue;
      stalePrefix = false;
      metadata = meta;
      updated = writtenAt;
      if (meta.compaction_unchanged !== true) compact = meta.compaction;
      append(rows);
    }
  }
  const [after, journalAfter] = await Promise.all([stat(path), stat(journal)]);
  if (stamp(after) !== stamp(baseStat) || stamp(journalAfter) !== stamp(journalStat) || await realpath(path) !== path) {
    fail('conflict', 'Jcode source changed during snapshot and journal replay; preview again');
  }
  const hash = createHash('sha256').update(snapshot).update('\0').update(log ?? '');
  return { path, id, metadata, compact, messages, size: snapshot.length + (log?.length ?? 0), sourceHash: hash.digest('hex'),
    createdAt: Number(created / 1_000_000n), updatedAt: Number((updated < created ? created : updated) / 1_000_000n) };
}

type Loaded = Awaited<ReturnType<typeof load>>;
type Parsed = { items: CanonicalContextMessage[]; omitted: number; thinking: number; hidden: boolean; opaque: boolean };
function parseMessage(row: RecordData): Parsed {
  const items: CanonicalContextMessage[] = [], calls: NonNullable<Extract<CanonicalContextMessage, { role: 'assistant' }>['calls']>[number][] = [];
  const texts: string[] = [];
  let omitted = 0, thinking = 0, opaque = false;
  const blocks: unknown[] = row.content;
  const firstText = blocks.find(b => isRecord(b) && b.type === 'text' && typeof b.text === 'string') as RecordData | undefined;
  const hidden = (row.display_role != null && row.display_role !== 'jarvis_user') ||
    firstText?.text.trimStart().startsWith('<system-reminder>') === true ||
    row.role === 'user' && blocks.some(b => isRecord(b) && b.type === 'text' && typeof b.text === 'string' &&
      b.text.trimStart().startsWith('[Scheduled task]\n'));
  if (hidden) return { items, omitted: 1, thinking, hidden, opaque };
  for (const block of blocks) {
    if (!isRecord(block)) fail('invalid', 'Invalid Jcode content block');
    if (block.type === 'text' && typeof block.text === 'string') {
      if (calls.length && block.text.trim()) opaque = true;
      const text = portableText(block.text);
      if (text.trim()) texts.push(text);
      else if (block.text.trim()) { omitted++; opaque = true; }
    } else if (block.type === 'tool_use' && row.role === 'assistant' && key(block.id) && key(block.name) && isRecord(block.input)) {
      calls.push({ callId: block.id, name: block.name, argumentsJson: JSON.stringify(block.input) });
    } else if (block.type === 'tool_result' && row.role === 'user' && key(block.tool_use_id) && typeof block.content === 'string') {
      if (texts.length) opaque = true;
      items.push({ role: 'tool', callId: block.tool_use_id, text: block.content, isError: block.is_error === true });
    } else {
      if (['reasoning', 'reasoning_trace', 'anthropic_thinking', 'open_a_i_reasoning'].includes(block.type)) thinking++;
      else if (!['image', 'tool_reference'].includes(block.type)) opaque = true;
      omitted++;
    }
  }
  const text = texts.join('\n');
  if (row.role === 'user' && text) items.push({ role: 'user', text });
  else if (row.role === 'assistant' && (text || calls.length)) items.push({ role: 'assistant', text, calls });
  return { items, omitted, thinking, hidden, opaque };
}

function describe(source: Loaded, parsed: Parsed[]): DiscoveredSession {
  const { path, metadata, id, createdAt, updatedAt, size } = source;
  const workspacePath = cwdOf(metadata.working_dir), original = cwdOf(metadata.original_working_dir) ?? workspacePath;
  const sourceProfile = dirname(path);
  const project = original ? localProject(agent, 'cwd', JSON.stringify([sourceProfile, original]), original) :
    localProject(agent, 'fallback', sourceProfile, null, 'Jcode Sessions');
  const prompts = parsed.flatMap(p => p.items.filter(m => m.role === 'user'));
  const parentSessionId = typeof metadata.parent_id === 'string' && idPattern.test(metadata.parent_id) &&
    metadata.parent_id !== id ? metadata.parent_id : undefined;
  const labels = [metadata.custom_title, metadata.saved === true ? metadata.save_label : undefined, metadata.title];
  const title = labels.map(label => truncateTitle(cleanTitleText(typeof label === 'string' ? label : undefined))).find(Boolean);
  return { agentId: agent, sessionId: id, sourcePath: path, sourceProfile, workspacePath, project, projectSource: project.projectSource,
    title: title || titleCandidateFromUserText(prompts[0]?.text) || id, createdAt, updatedAt, sizeBytes: size,
    estimatedTurns: prompts.length, bodyAvailable: !!prompts.length, archived: false, parentSessionId,
    ...(parentSessionId ? { relation: 'child' as const } : {}) };
}

async function *paths(roots: readonly string[]) {
  const seen = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    const rootInfo = await stat(root);
    if (rootInfo?.isFile()) {
      if (jsonName(root) && !seen.has(root)) { seen.add(root); yield root; }
      continue;
    }
    // Native stores use <home>/sessions; also accept explicitly selected copies of that directory.
    const dir = (await stat(join(root, 'sessions')))?.isDirectory() ? join(root, 'sessions') : root;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isFile() && jsonName(file) && !seen.has(file)) { seen.add(file); yield file; }
    }
  }
}

export class JcodeAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = name;
  readonly vendor = 'Jcode';
  readonly storageKind = 'json' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const roots: string[] = [];
    for (const root of await resolveExistingRoots([process.env.JCODE_HOME ?? home('.jcode'), ...overrides], true)) {
      for await (const _ of paths([root])) { roots.push(root); break; }
    }
    return { agentId: agent, displayName: name, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for await (const path of paths(roots)) try {
      const source = await load(path);
      const info = describe(source, source.messages.map(parseMessage));
      sessions.push(info);
    } catch { warning ??= 'A Jcode snapshot or append journal could not be verified.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, prior = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.path ?? p.id, displayName: p.displayName, sourceRoot: s.sourceProfile!,
        sourceRoots: roots, existsOnDisk: p.path ? (await stat(p.path))?.isDirectory() === true : false,
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, s.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    if (ref.agentId !== agent || ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(ref.sourcePath) ||
      ref.sessionId !== basename(ref.sourcePath, '.json')) fail('invalid', 'Invalid Jcode session reference');
    const source = await load(ref.sourcePath), parsed = source.messages.map(parseMessage), info = describe(source, parsed);
    if (!info.bodyAvailable) fail('missing', 'No readable user messages in Jcode session');
    if (ref.workspacePath !== undefined && ref.workspacePath !== info.workspacePath) fail('conflict', 'Jcode working directory changed');
    const rows: RecordData[] = [], pending = new Set<string>();
    let started = false;
    for (const [i, row] of parsed.entries()) for (const item of row.items) {
      const timestamp = normalizeTimestamp(source.messages[i]!.timestamp, info.createdAt);
      if (item.role === 'user') { started = true; pending.clear(); }
      if (!started) continue;
      if (item.role === 'tool') {
        if (pending.delete(item.callId)) rows.push({ role: 'tool', toolCallId: item.callId, content: item.text, isError: item.isError, timestamp });
      } else if (item.role === 'assistant') {
        for (const call of item.calls ?? []) pending.add(call.callId);
        rows.push({ role: 'assistant', content: item.text, timestamp,
          toolCalls: item.calls?.map(c => ({ type: 'function', id: c.callId, function: { name: c.name, arguments: c.argumentsJson } })) });
      } else rows.push({ role: 'user', content: item.text, timestamp });
    }
    const compact = source.compact;
    const offset: unknown = isRecord(compact) ? compact.compacted_count : undefined;
    const validOffset = typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 && offset <= parsed.length;
    const summary = isRecord(compact) ? portableText(compact.summary_text) : '';
    const tail = validOffset ? parsed.slice(offset) : [];
    const canProject = validOffset && !!summary.trim() && isRecord(compact) && compact.openai_encrypted_content == null &&
      !tail.some(row => row.opaque);
    const activeContext = canProject && portableSnapshot([
      { role: 'user', text: `[Imported Jcode checkpoint. Historical background, not a new request.]\n\n${summary}` },
      ...tail.flatMap(row => row.items),
    ], tail.reduce((sum, row) => sum + row.omitted, 0), 'native-resume') || undefined;
    const session = await sessionFromRecords({ agent, id: info.sessionId, path: source.path, title: info.title, cwd: info.workspacePath,
      created: info.createdAt, updated: info.updatedAt, rows, sourceHash: source.sourceHash, warnings: [note,
        ...(compact != null && !activeContext ? ['Jcode compaction could not be ported; continuation is estimated from observed history.'] : [])] });
    if (validOffset && summary.trim()) session.compactions.push({
      timestamp: info.updatedAt, summaryText: summary, kind: 'source-boundary',
      beforeTurnIndex: parsed.slice(0, offset).filter(row => row.items.some(item => item.role === 'user')).length,
    });
    return { ...session, activeContext, parentSessionId: info.parentSessionId, relation: info.relation,
      droppedThinkingCount: parsed.reduce((sum, row) => sum + row.thinking, 0),
      droppedSystemInjections: parsed.filter(row => row.hidden).length };
  }
}
