import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { isAuggieLegacyFile, readAuggieLegacy } from './auggie-legacy.ts';
import { cleanTitleText, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, type CanonicalContextMessage, type DiscoveredSession, type ExternalSessionRef,
  type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { home } from './file-adapter.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { expandHome, isDirectory, readHeadLines, resolveExistingRoots, walkFiles } from './utils.ts';

const agent = 'auggie', name = 'Auggie CLI', store = 'sessions-v2';
const note = 'Auggie v2/v3 JSONL. Only the saved branch and its portable continuation are imported.';
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const key = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 512 && !v.includes('\0');
const stamp = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const journalFile = (path: string) => path.endsWith('.jsonl');
export const isAuggieSessionFile = (path: string) => journalFile(path) || isAuggieLegacyFile(path);
const isHeader = (row: unknown): row is RecordData => object(row) && row.type === 'session' &&
  (row.version === 2 || row.version === 3) && key(row.id) && typeof row.timestamp === 'string' &&
  Number.isFinite(Date.parse(row.timestamp));

function nativeStore(path: string) {
  const dir = dirname(dirname(path));
  return basename(dir) === store ? dir : undefined;
}

async function *sources(roots: readonly string[]) {
  const seen = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    const info = await lstat(root);
    const modern = join(root, store), legacy = join(root, 'sessions');
    const files = info.isFile() ? [root] : [
      ...await walkFiles(await isDirectory(modern) ? modern : root, journalFile, 1),
      ...await walkFiles(await isDirectory(legacy) ? legacy : root, isAuggieLegacyFile, 0),
    ];
    for (const path of files) if (isAuggieSessionFile(path) && !seen.has(path)) {
      seen.add(path);
      yield path;
    }
  }
}

async function load(path: string) {
  if (!isAbsolute(path) || normalize(path) !== path || !journalFile(path) || await realpath(path) !== path) {
    fail('invalid', 'Invalid Auggie session path');
  }
  const before = await lstat(path, { bigint: true });
  if (!before.isFile()) fail('invalid', 'Auggie session must be a regular file');
  const hash = createHash('sha256'), counts = { malformedLines: 0 }, entries = new Map<string, RecordData>();
  let header: RecordData | undefined, leaf: string | undefined, title: string | undefined, retainedBytes = 0, lines = 0;
  for await (const row of rolloutJsonRows(path, hash, counts, name, true)) {
    if (counts.malformedLines) fail('invalid', 'Malformed Auggie session journal');
    if (++lines > 250_000) fail('too-large', 'Auggie session exceeds its record limit');
    if (!header) {
      if (!isHeader(row) || nativeStore(path) && basename(path, '.jsonl') !== row.id) fail('invalid', 'Invalid Auggie session header or identity');
      header = row;
      continue;
    }
    if (row.type === 'queue_state') continue;
    if (!key(row.type) || row.type === 'session' || !key(row.id) || entries.has(row.id) ||
      row.parentId !== null && (!key(row.parentId) || !entries.has(row.parentId))) fail('invalid', 'Invalid Auggie entry identity or parent chain');
    const entry: RecordData = { type: row.type, id: row.id, parentId: row.parentId, timestamp: row.timestamp };
    if (row.type === 'message') {
      const m = row.message;
      if (!object(m)) fail('invalid', 'Invalid Auggie message');
      const parts = Array.isArray(m.content) ? m.content : [];
      const blocks = parts.filter(b => object(b) && b.type === 'text').map(b => ({ type: 'text', text: portableText(b.text) }));
      const calls = parts.filter(b => object(b) && b.type === 'toolCall').map(b => ({ id: b.id, name: b.name, arguments: b.arguments }));
      entry.message = { role: m.role, text: typeof m.content === 'string' ? portableText(m.content) : portableText(blocks),
        calls, toolCallId: m.toolCallId, isError: m.isError === true, unsafe: typeof m.content !== 'string' && !Array.isArray(m.content) || m.stopReason === 'error' ||
          m.stopReason === 'aborted' || parts.some(b => !object(b) || !['text', 'image', 'thinking', 'toolCall'].includes(b.type)),
        reasoning: parts.filter(b => object(b) && b.type === 'thinking').length,
        images: parts.filter(b => object(b) && b.type === 'image').length,
      };
    } else if (row.type === 'session_info') {
      title = typeof row.name === 'string' ? truncateTitle(cleanTitleText(row.name)) || undefined : undefined;
    } else if (row.type === 'compaction' || row.type === 'branch_summary') {
      entry.summary = portableText(row.summary);
      entry.firstKeptEntryId = row.firstKeptEntryId;
      entry.protectedHeadEntryId = row.protectedHeadEntryId;
    }
    retainedBytes += Buffer.byteLength(JSON.stringify(entry)) + 64;
    if (retainedBytes > 64 * 1024 * 1024) fail('too-large', 'Auggie portable projection exceeds 64 MiB');
    entries.set(row.id, entry);
    leaf = row.id;
  }
  if (!header || counts.malformedLines) fail('invalid', 'Incomplete or malformed Auggie journal');
  const after = await lstat(path, { bigint: true }).catch(() => undefined);
  if (!after || stamp(before) !== stamp(after) || await realpath(path) !== path) fail('conflict', 'Auggie session changed while reading');
  const branch: RecordData[] = [];
  for (let row = leaf ? entries.get(leaf) : undefined; row; row = entries.get(row.parentId)) branch.push(row);
  return { header, branch: branch.reverse(), title, size: Number(before.size), modified: Number(before.mtimeMs), hash: hash.digest('hex') };
}

const metadata = new Set(['model_change', 'thinking_level_change', 'session_info', 'label', 'custom']);
function project(branch: RecordData[], context = false) {
  const rows: RecordData[] = [], messages: CanonicalContextMessage[] = [];
  let prompt: string | undefined, human = false, ambiguous = false, omitted = 0, reasoning = 0, turns = 0;
  const pending = new Map<string, string>();
  for (const [i, row] of branch.entries()) {
    const timestamp = row.timestamp;
    if (row.type === 'compaction' || row.type === 'branch_summary') {
      if (row.summary.trim()) {
        if (context) messages.push({ role: 'user', text: `[Imported Auggie checkpoint. Historical background, not a new request.]\n\n${row.summary}` });
        else rows.push({ type: 'compaction', summary: row.summary, timestamp, sourceBoundary: true });
      }
      continue;
    }
    if (row.type !== 'message') {
      if (!metadata.has(row.type)) { ambiguous = true; omitted++; }
      continue;
    }
    const m = row.message;
    reasoning += m.reasoning;
    omitted += m.images;
    if (m.unsafe) ambiguous = true;
    if (m.role === 'user') {
      pending.clear();
      human = !!m.text.trim();
      if (!human) { ambiguous = true; continue; }
      prompt ??= m.text; turns++;
      rows.push({ role: 'user', content: m.text, timestamp });
      messages.push({ role: 'user', text: m.text });
    } else if (m.role === 'assistant' && (human || context)) {
      pending.clear();
      const calls = [];
      for (const [n, call] of (m.calls as RecordData[]).entries()) {
        if (!key(call.id) || !key(call.name) || !object(call.arguments) || pending.has(call.id)) { ambiguous = true; continue; }
        const callId = `auggie-${i}-${n}`;
        pending.set(call.id, callId);
        calls.push({ callId, name: call.name, argumentsJson: JSON.stringify(call.arguments) });
      }
      if (!m.text.trim() && !calls.length) continue;
      messages.push({ role: 'assistant', text: m.text, calls });
      rows.push({ role: 'assistant', content: m.text, timestamp,
        tool_calls: calls.map(c => ({ type: 'function', id: c.callId, function: { name: c.name, arguments: c.argumentsJson } })) });
    } else if (m.role === 'toolResult' && (human || context)) {
      const callId = pending.get(m.toolCallId);
      if (!callId || (!m.text && m.images)) { ambiguous = true; continue; }
      pending.delete(m.toolCallId);
      messages.push({ role: 'tool', callId, text: m.text, isError: m.isError });
      rows.push({ role: 'tool', toolCallId: callId, content: m.text, isError: m.isError, timestamp });
    } else { ambiguous = true; omitted++; }
  }
  return { rows, messages, prompt, turns, ambiguous, omitted, reasoning };
}

function continuation(branch: RecordData[]) {
  let at = branch.length - 1;
  while (at >= 0 && branch[at]?.type !== 'compaction') at--;
  const marker = branch[at];
  let projection = branch;
  if (marker) {
    const kept = branch.findIndex(row => row.id === marker.firstKeptEntryId);
    const head = marker.protectedHeadEntryId == null ? -1 : branch.findIndex(row => row.id === marker.protectedHeadEntryId);
    if (!marker.summary.trim() || kept < 0 || kept >= at || branch[kept]?.type === 'compaction' || head >= kept ||
      marker.protectedHeadEntryId != null && head < 0) return;
    projection = [...branch.slice(0, head + 1), marker, ...branch.slice(kept, at), ...branch.slice(at + 1)]
      .filter(row => row === marker || row.type !== 'compaction');
  }
  const p = project(projection, true);
  return p.ambiguous ? undefined : portableSnapshot(p.messages, p.omitted, 'native-resume');
}

function describe(path: string, data: Awaited<ReturnType<typeof load>>, body: ReturnType<typeof project>): DiscoveredSession {
  const { header } = data, sourceProfile = nativeStore(path) ?? dirname(path);
  const cwd = key(header.cwd) && isAbsolute(header.cwd) ? header.cwd : undefined;
  const project = localProject(agent, cwd ? 'cwd' : 'fallback', JSON.stringify([sourceProfile, cwd ?? dirname(path)]),
    cwd ?? null, cwd ? undefined : basename(dirname(path)));
  const createdAt = normalizeTimestamp(header.timestamp, 0);
  return { agentId: agent, sessionId: header.id, sourcePath: path, sourceProfile, project, projectSource: project.projectSource,
    workspacePath: cwd, title: data.title ?? titleCandidateFromUserText(body.prompt) ?? header.id, createdAt,
    updatedAt: Math.max(createdAt, Math.floor(data.modified)), sizeBytes: data.size, archived: false,
    bodyAvailable: !!body.prompt, estimatedTurns: body.turns, ...(key(header.parentSession) ? { relation: 'fork' as const } : {}) };
}

export class AuggieAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = name;
  readonly vendor = 'Augment Code';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = `${note} Legacy JSON snapshots are archive-only.`;

  async detect(overrides: string[] = []) {
    const legacy = expandHome(process.env.AUGMENT_CACHE_DIR || home('.augment'));
    const native = expandHome(process.env.AUGGIE_CODING_AGENT_DIR || legacy);
    const roots: string[] = [];
    for (const root of await resolveExistingRoots([join(native, store), join(legacy, 'sessions'), ...overrides], true)) {
      for await (const path of sources([root])) try {
        if (isAuggieLegacyFile(path)) {
          await readAuggieLegacy(path, false);
          roots.push(root);
          break;
        }
        if (await realpath(path) !== path) continue;
        const [header] = await readHeadLines(path, 1, 32 * 1024);
        if (isHeader(JSON.parse(header ?? 'null'))) { roots.push(root); break; }
      } catch { /* No valid Auggie header in this candidate. */ }
    }
    return { agentId: agent, displayName: name, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for await (const path of sources(roots)) try {
      if (isAuggieLegacyFile(path)) { sessions.push((await readAuggieLegacy(path, false)).summary); continue; }
      const data = await load(path);
      sessions.push(describe(path, data, project(data.branch)));
    } catch { warning ??= 'An Auggie session file could not be verified.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, prior = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.path ?? p.id, displayName: p.displayName, sourceRoot: s.sourceProfile!,
        sourceRoots: roots, existsOnDisk: prior?.existsOnDisk ?? (!!p.path && await isDirectory(p.path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, s.updatedAt) });
    }
    return [...groups.values()];
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    if (ref.agentId !== agent) fail('invalid', 'Invalid Auggie session reference');
    if (isAuggieLegacyFile(ref.sourcePath)) {
      const { summary, canonical } = await readAuggieLegacy(ref.sourcePath, true);
      if (ref.sessionId !== summary.sessionId || ref.sourceProfile !== undefined && ref.sourceProfile !== summary.sourceProfile ||
        ref.workspacePath !== undefined && ref.workspacePath !== summary.workspacePath) {
        fail('conflict', 'Legacy Auggie identity or workspace changed');
      }
      return canonical();
    }
    const data = await load(ref.sourcePath), body = project(data.branch), s = describe(ref.sourcePath, data, body);
    if (ref.sessionId !== s.sessionId || ref.sourceProfile !== undefined && ref.sourceProfile !== s.sourceProfile ||
      ref.workspacePath !== undefined && ref.workspacePath !== s.workspacePath) fail('conflict', 'Auggie identity or workspace changed');
    if (!body.prompt) fail('missing', 'Auggie session has no readable user messages');
    const result = await sessionFromRecords({ agent, path: s.sourcePath, id: s.sessionId, title: s.title, cwd: s.workspacePath,
      created: s.createdAt, updated: s.updatedAt, rows: body.rows, sourceHash: data.hash, warnings: [note] });
    return { ...result, relation: s.relation, droppedThinkingCount: body.reasoning, activeContext: continuation(data.branch) };
  }
}
