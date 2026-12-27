import { createHash } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { extractChangedFiles, normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, ImporterError, type CanonicalCompaction, type CanonicalContextMessage, type CanonicalSession,
  type CanonicalStep, type CanonicalTurn, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace,
  type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import type { RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const agent = 'prime-agent', MiB = 1024 * 1024;
const note = 'Prime Agent active-branch archive and verified public continuation; runtime state is not imported.';
const key = (s: unknown): s is string => typeof s === 'string' && !!s.trim() && s.length <= 256 &&
  !/[\\/: \x00-\x1f]/.test(s) && s !== '.' && s !== '..';
const object = (x: unknown): x is RecordData => !!x && typeof x === 'object' && !Array.isArray(x);
const workingPath = (s: unknown) => typeof s === 'string' && !s.includes('\0') && isAbsolute(s) ? normalize(s) : undefined;
export const isPrimeAgentTranscript = (p: string) => p.endsWith('.jsonl') && key(basename(p, '.jsonl'));
const stat = (p: string) => lstat(p, { bigint: true }).catch(error => {
  if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  return undefined;
});
type Info = NonNullable<Awaited<ReturnType<typeof stat>>>;
const stamp = (s?: Info) => s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

async function* sources(roots: readonly string[]) {
  const seen = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    const info = await stat(root), nested = join(root, 'sessions');
    const folder = info?.isDirectory() && (await stat(nested))?.isDirectory() ? nested : root;
    const paths = info?.isFile() ? [root] : (await readdir(folder, { withFileTypes: true }))
      .filter(e => e.isFile()).map(e => join(folder, e.name));
    for (const path of paths) if (!seen.has(path) && isPrimeAgentTranscript(path) &&
        (await stat(path))?.isFile() && await realpath(path) === path) {
      seen.add(path);
      yield path;
    }
  }
}

function readHeader(row: Record<string, unknown>) {
  if (row.type !== 'session' || !key(row.id) || ![undefined, 1, 2, 3].includes(row.version as number | undefined)) {
    fail('invalid', 'Unsupported Prime Agent session header');
  }
  return { id: row.id, legacy: row.version === undefined || row.version === 1, cwd: workingPath(row.cwd),
    timestamp: row.timestamp, subagent: typeof row.rlmDepth === 'number' && row.rlmDepth > 0,
    parentFile: typeof row.parentSession === 'string' ? row.parentSession.split(/[\\/]/).at(-1) : undefined };
}

async function lineage(path: string, head: ReturnType<typeof readHeader>) {
  if (!head.parentFile || !isPrimeAgentTranscript(head.parentFile) || head.parentFile === basename(path)) return {};
  const sibling = join(dirname(path), head.parentFile);
  try {
    if (!(await stat(sibling))?.isFile() || await realpath(sibling) !== sibling) return {};
    const counts = { malformedLines: 0 };
    for await (const raw of rolloutJsonRows(sibling, createHash('sha256'), counts, 'Prime Agent', true)) {
      const parent = readHeader(raw);
      if (!counts.malformedLines && parent.id !== head.id) {
        return { parentSessionId: parent.id, relation: head.subagent ? 'subagent' as const : 'fork' as const };
      }
      break;
    }
  } catch { /* A parent can be relocated or no longer available. */ }
  return {};
}

const auxiliary = new Set(['tool_started', 'tool_progress', 'thinking_level_change', 'service_tier_change', 'model_change',
  'custom', 'custom_message', 'child_usage_attributed', 'label', 'session_info', 'session_state', 'git_state']);
type Entry = {
  id: string; parent: string | null; type: string; timestamp: number;
  message?: CanonicalContextMessage; toolName?: string; summary?: string; kept?: string;
  thinking?: number; omitted?: number; uncertain?: boolean;
};

function text(content: unknown) {
  return portableText(typeof content === 'string' ? content : Array.isArray(content)
    ? content.filter(b => object(b) && b.type === 'text' && b.hidden !== true && b.visible !== false) : '').trim();
}

function publicEntry(row: RecordData, entry: Entry) {
  if (entry.type === 'compaction' || entry.type === 'branch_summary') {
    entry.summary = text(row.summary);
    if (key(row.firstKeptEntryId)) entry.kept = row.firstKeptEntryId;
    if (row.fromHook === true) entry.uncertain = true;
    return;
  }
  if (entry.type !== 'message') {
    entry.uncertain = !auxiliary.has(entry.type);
    if (entry.type === 'custom_message') entry.omitted = 1;
    return;
  }
  const m: unknown = row.message;
  if (!object(m)) fail('invalid', 'Invalid Prime Agent message');
  const value = text(m.content);
  if (m.role === 'user' && m.synthetic !== true && m.excludeFromContext !== true) {
    entry.message = { role: 'user', text: value };
  } else if (m.role === 'assistant') {
    const calls = [];
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (!object(b)) { entry.uncertain = true; continue; }
      if (['thinking', 'redacted_thinking', 'reasoning'].includes(b.type)) entry.thinking = (entry.thinking ?? 0) + 1;
      else if (b.type === 'toolCall' && b.hidden !== true && b.visible !== false) {
        if (!key(b.id) || typeof b.name !== 'string' || !b.name.trim() || !object(b.arguments)) {
          fail('invalid', 'Invalid Prime Agent tool call');
        }
        calls.push({ callId: b.id, name: b.name, argumentsJson: JSON.stringify(b.arguments) });
      } else if (!['text', 'image'].includes(b.type)) entry.uncertain = true;
    }
    if (value || calls.length) entry.message = { role: 'assistant', text: value, calls };
    if (['aborted', 'error'].includes(m.stopReason) && entry.message) entry.uncertain = true;
  } else if (m.role === 'toolResult') {
    if (!key(m.toolCallId)) fail('invalid', 'Invalid Prime Agent tool result');
    entry.message = { role: 'tool', callId: m.toolCallId, text: value, isError: m.isError === true };
    if (typeof m.toolName === 'string') entry.toolName = m.toolName;
  } else {
    entry.omitted = 1;
    entry.uncertain = !['system', 'developer', 'custom', 'hookMessage', 'user', 'bashExecution'].includes(m.role);
  }
}

async function read(path: string, catalog = false) {
  const info = await stat(path);
  if (!info?.isFile() || await realpath(path) !== path) fail('invalid', 'Prime Agent source must be a regular, non-linked file');
  const updatedAt = Number(info.mtimeNs / 1_000_000n);
  const hash = createHash('sha256').update('prime-agent-session-v1\0'), counts = { malformedLines: 0 };
  const nodes = new Map<string, Entry>();
  let head: ReturnType<typeof readHeader> | undefined, tip: Entry | undefined, title: string | undefined, bytes = 0;
  for await (const raw of rolloutJsonRows(path, hash, counts, 'Prime Agent', true)) {
    const row: RecordData = raw;
    if (!head) {
      if (counts.malformedLines) fail('invalid', 'Malformed Prime Agent session header');
      head = readHeader(raw);
      continue;
    }
    if (nodes.size >= 500_000) fail('too-large', 'Prime Agent transcript exceeds the record limit');
    if (typeof row.type !== 'string' || row.type === 'session' ||
        !head.legacy && (!key(row.id) || row.parentId != null && !key(row.parentId))) fail('invalid', 'Invalid Prime Agent event identity');
    const entry: Entry = { id: head.legacy ? `legacy-${nodes.size + 1}` : row.id,
      parent: head.legacy ? tip?.id ?? null : row.parentId ?? null, type: row.type,
      timestamp: normalizeTimestamp(row.timestamp ?? row.message?.timestamp, updatedAt) };
    if (nodes.has(entry.id) || entry.id === head.id && !head.legacy) fail('invalid', 'Duplicate Prime Agent entry ID');
    if (row.type === 'session_info') title = titleCandidateFromUserText(row.name);
    publicEntry(row, entry);
    if (catalog) {
      if (entry.message?.role === 'user') {
        entry.message = { role: 'user', text: entry.message.text ? titleCandidateFromUserText(entry.message.text) ?? ' ' : '' };
      } else delete entry.message;
      delete entry.summary;
    }
    bytes += Buffer.byteLength(JSON.stringify(entry));
    if (bytes > 64 * MiB) fail('too-large', 'Prime Agent projected history exceeds 64 MiB');
    nodes.set(entry.id, entry);
    tip = entry;
  }
  if (!head) fail('invalid', 'Missing Prime Agent session header');
  if (stamp(info) !== stamp(await stat(path)) || await realpath(path) !== path) fail('conflict', 'Prime Agent transcript changed; preview again');
  const branch: Entry[] = [], visited = new Set<string>();
  const leaf = tip?.id;
  while (tip) {
    if (visited.has(tip.id)) fail('invalid', 'Cyclic Prime Agent parent chain');
    visited.add(tip.id);
    branch.push(tip);
    if (tip.parent === null || tip.parent === head.id) break;
    tip = nodes.get(tip.parent);
    if (!tip) fail('invalid', 'Missing Prime Agent parent record');
  }
  return { head, branch: branch.reverse(), leaf, updatedAt, createdAt: normalizeTimestamp(head.timestamp, updatedAt),
    title, size: Number(info.size), sourceHash: hash.digest('hex'), malformed: counts.malformedLines };
}

function archive(branch: readonly Entry[]) {
  const turns: CanonicalTurn[] = [], compactions: CanonicalCompaction[] = [], changedFiles = new Set<string>();
  const pending = new Map<string, { step: CanonicalStep; index: number }>(), seen = new Set<string>();
  let turn: CanonicalTurn | undefined, droppedThinkingCount = 0, droppedSystemInjections = 0;
  for (const entry of branch) {
    droppedThinkingCount += entry.thinking ?? 0;
    droppedSystemInjections += entry.omitted ?? 0;
    if (entry.summary) compactions.push({ kind: 'source-boundary', timestamp: entry.timestamp,
      summaryText: entry.summary, beforeTurnIndex: turns.length });
    const m = entry.message;
    if (m?.role === 'user') {
      pending.clear();
      turn = m.text ? { index: turns.length, timestamp: entry.timestamp, userText: m.text, steps: [] } : undefined;
      if (turn) turns.push(turn);
    } else if (m?.role === 'assistant' && turn) {
      const step: CanonicalStep = { assistantText: m.text, toolCalls: [...(m.calls ?? [])], droppedThinkingCount: 0 };
      for (const [index, call] of step.toolCalls.entries()) {
        if (seen.has(call.callId)) fail('invalid', 'Duplicate Prime Agent tool call ID');
        seen.add(call.callId);
        pending.set(call.callId, { step, index });
        for (const path of extractChangedFiles(call.name, call.argumentsJson)) changedFiles.add(path);
      }
      turn.steps.push(step);
    } else if (m?.role === 'tool') {
      const pair = pending.get(m.callId), call = pair?.step.toolCalls[pair.index];
      if (!pair || !call || entry.toolName && entry.toolName !== call.name) { droppedSystemInjections++; continue; }
      pair.step.toolCalls[pair.index] = { ...call, resultText: m.text, isError: m.isError };
      pending.delete(m.callId);
    }
  }
  return { turns, compactions, changedFiles: [...changedFiles], droppedThinkingCount, droppedSystemInjections };
}

function continuation(data: Awaited<ReturnType<typeof read>>) {
  if (data.malformed || data.head.legacy) return;
  const { branch } = data;
  let marker = branch.length - 1;
  while (marker >= 0 && branch[marker]?.type !== 'compaction') marker--;
  const compact = branch[marker];
  if (!compact?.summary || compact.uncertain) return;
  const first = branch.findIndex(row => row.id === compact.kept);
  if (first < 0 || first >= marker) return;
  const messages: CanonicalContextMessage[] = [{ role: 'user', text: `[Imported Prime Agent summary]\n\n${compact.summary}` }];
  const tools = new Map<string, string>();
  const retained = [...branch.slice(first, marker), ...branch.slice(marker + 1)];
  for (const row of retained) {
    if (row.uncertain) return;
    if (row.type === 'branch_summary' && row.summary) messages.push({ role: 'user', text: `[Source branch summary]\n${row.summary}` });
    const m = row.message;
    if (!m || m.role === 'user' && !m.text) continue;
    if (m.role === 'assistant') for (const call of m.calls ?? []) tools.set(call.callId, call.name);
    if (m.role === 'tool' && row.toolName && tools.get(m.callId) !== row.toolName) return;
    messages.push(m);
  }
  return portableSnapshot(messages, 0, 'native-resume');
}

async function describe(path: string, data: Awaited<ReturnType<typeof read>>): Promise<DiscoveredSession> {
  const { head, leaf } = data, profile = dirname(path);
  const prompts = data.branch.filter(item => item.message?.role === 'user' && item.message.text);
  const project = localProject(agent, head.cwd ? 'cwd' : 'fallback', JSON.stringify([profile, head.cwd ?? null]),
    head.cwd ?? null, head.cwd ? undefined : basename(profile));
  return { agentId: agent, sourcePath: path, sourceProfile: profile, sessionId: head.id, workspacePath: head.cwd,
    sourceSetId: createHash('sha256').update(JSON.stringify([path, head.id, leaf])).digest('hex'),
    title: data.title ?? prompts.map(item => titleCandidateFromUserText(item.message?.text)).find(Boolean) ?? head.id,
    createdAt: data.createdAt, updatedAt: data.updatedAt, sizeBytes: data.size,
    bodyAvailable: !!prompts.length, archived: false, project, projectSource: project.projectSource, ...await lineage(path, head) };
}

export class PrimeAgentAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'Prime Agent';
  readonly vendor = 'Prime Intellect';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const roots = [];
    const candidates = await resolveExistingRoots([process.env.PRIME_AGENT_SESSION_DIR ?? '',
      process.env.PRIME_AGENT_CODING_AGENT_DIR ?? '', join(homedir(), '.prime/agent/sessions'), ...overrides], true);
    for (const root of candidates) for await (const _ of sources([root])) { roots.push(root); break; }
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }
  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    try {
      for await (const path of sources(roots)) try { sessions.push(await describe(path, await read(path, true))); }
      catch { warning = 'Some Prime Agent transcripts could not be inspected safely.'; }
    } catch { warning = 'Some Prime Agent directories could not be inspected safely.'; }
    return { sessions, warning };
  }
  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, prior = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.path ?? '', displayName: p.displayName, sourceRoot: s.sourceProfile!,
        sourceRoots: roots, existsOnDisk: !!p.path && (prior?.existsOnDisk ?? await isDirectory(p.path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, s.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }
  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions.filter(s => s.project?.id === workspace.id)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }
  async readSession(ref: ExternalSessionRef): Promise<CanonicalSession> {
    const path = ref.sourcePath;
    if (ref.agentId !== agent || !key(ref.sessionId) || !isAbsolute(path) || normalize(path) !== path || !isPrimeAgentTranscript(path) ||
        ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(path)) fail('invalid', 'Invalid Prime Agent session reference');
    try {
      const data = await read(path), selected = await describe(path, data);
      if (ref.sessionId !== selected.sessionId) fail('conflict', 'Prime Agent session identity changed');
      if (ref.workspacePath !== undefined && ref.workspacePath !== selected.workspacePath ||
          ref.sourceSetId !== undefined && ref.sourceSetId !== selected.sourceSetId) fail('conflict', 'Prime Agent selection changed; refresh the local index');
      const history = archive(data.branch);
      if (!history.turns.length) fail('missing', 'No readable public user turns in the Prime Agent transcript');
      return { ...history, sourceAgent: agent, sourcePath: path, sourceSessionId: selected.sessionId,
        sourceHash: createHash('sha256').update(JSON.stringify([data.sourceHash, selected.parentSessionId])).digest('hex'),
        originalCwd: selected.workspacePath, title: selected.title, createdAt: selected.createdAt, updatedAt: selected.updatedAt,
        parentSessionId: selected.parentSessionId, relation: selected.relation, activeContext: continuation(data),
        warnings: [note, ...(data.malformed ? ['Skipped malformed source lines; native continuation was not verified.'] : [])] };
    } catch (error) {
      if (error instanceof ImporterError) throw error;
      fail('invalid', 'Prime Agent transcript could not be read safely');
    }
  }
}
