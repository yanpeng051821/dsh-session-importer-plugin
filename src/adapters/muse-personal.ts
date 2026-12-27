import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, ImporterError, type CanonicalCompaction, type CanonicalToolCall, type CanonicalTurn, type DiscoveredSession,
  type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { portableText } from './portable-context.ts';
import { resolveExistingRoots } from './utils.ts';

const agent = 'muse-personal', displayName = 'Muse Personal';
const note = 'Muse Personal transcript archive. Context snapshots do not establish a portable native window.';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const token = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && !v.includes('\0');
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const stamp = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const entryDirs = async (path: string) => (await readdir(path, { withFileTypes: true }).catch(() => [])).filter(entry => entry.isDirectory());

function agentOf(path: string) {
  const name = basename(path);
  return name.startsWith('agent-') && uuid.test(name.slice(6)) ? name.slice(6) : undefined;
}
function source(path: string) {
  const sessions = dirname(path), dir = dirname(sessions), agentId = agentOf(dir), sessionId = basename(path, '.jsonl');
  if (basename(sessions) !== 'sessions' || !agentId || !path.endsWith('.jsonl') || !uuid.test(sessionId)) return;
  return { agentId, sessionId, profile: dirname(dir) };
}
export const isMusePersonalTranscript = (path: string) => !!source(path);

async function files(roots: readonly string[]) {
  const found = new Set<string>();
  const add = async (dir: string) => {
    if (!(await lstat(dir).catch(() => undefined))?.isDirectory()) return;
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, entry.name);
      if (entry.isFile() && isMusePersonalTranscript(path)) found.add(path);
    }
  };
  for (const root of await resolveExistingRoots(roots, true)) {
    if ((await lstat(root)).isFile()) {
      if (source(root)) found.add(root);
    } else if (basename(root) === 'sessions' && agentOf(dirname(root))) await add(root);
    else if (agentOf(root)) await add(join(root, 'sessions'));
    else {
      for (const container of [root, join(root, 'agents')]) {
        if (!(await lstat(container).catch(() => undefined))?.isDirectory()) continue;
        for (const entry of await entryDirs(container)) if (agentOf(entry.name)) await add(join(container, entry.name, 'sessions'));
      }
    }
  }
  return [...found];
}

// Compare creation instants at the precision recorded by the index, not only milliseconds.
function utc(value: unknown) {
  const match = typeof value === 'string' ? /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(value) : null;
  if (!match) return;
  const time = Date.parse(match[1]! + match[3]!);
  if (!Number.isFinite(time)) return;
  const fraction = (match[2] ?? '').padEnd(9, '0');
  return { key: `${time}:${fraction}`, ms: time + Number(fraction.slice(0, 3)) };
}

async function indexActivity(path: string, member: NonNullable<ReturnType<typeof source>>, createdKey: string) {
  const index = join(dirname(path), 'sessions.json');
  let handle;
  try { handle = await open(index, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw error; }
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.size > 16n * 1024n * 1024n) fail('invalid', 'Unsupported Muse Personal index');
    const bytes = Buffer.alloc(Number(info.size));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== bytes.length || stamp(info) !== stamp(await lstat(index, { bigint: true }))) fail('conflict', 'Muse Personal index changed while reading');
    const data: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!object(data) || data.version !== 1 || !Array.isArray(data.sessions)) return 0;
    let updated = 0;
    for (const row of data.sessions) if (object(row) && row.session_id === member.sessionId && row.agent_id === member.agentId &&
      utc(row.created_at)?.key === createdKey) updated = Math.max(updated, utc(row.updated_at)?.ms ?? 0);
    return updated;
  } finally { await handle.close(); }
}

const subagentBanner = /^\[Subagent Context\] You are running as a subagent \(depth \d+\/\d+\); your completed results are delivered to your parent agent automatically, so do not busy-poll for status\.$/;
const isInteractive = (source: string) => source === 'runtime' || source === 'runtime.onboarding' || source === 'runtime.voice_audio';
function classify(first: { source: string; text: string }, sessionId: string) {
  const { source, text } = first;
  const [line, ...rest] = text.split(/\r?\n/);
  if (source === 'runtime' && subagentBanner.test(line ?? '')) {
    while (rest[0] === '') rest.shift();
    const parents = new Set<string>();
    while (rest[0]?.startsWith('- ')) {
      const field = rest.shift()!, match = /^- Requester agent id: ([a-f0-9-]+)\.$/i.exec(field);
      if (match?.[1] && uuid.test(match[1])) parents.add(match[1]);
    }
    const parent = parents.size === 1 && !parents.has(sessionId) ? [...parents][0] : undefined;
    const task = portableText(rest.join('\n')).trim();
    return { type: 'subagent' as const, parent, prompt: task && `[Delegated task] ${task}` };
  }
  if (!isInteractive(source) || line === 'Carry out this assignment end to end, then report the result.' || line === '## Task and updates') {
    return { type: 'background' as const, prompt: '' };
  }
  return { type: 'chat' as const, prompt: text };
}

type Entry = { seq: number; time: number; source: string; kind: 'user' | 'assistant' | 'call' | 'result' | 'checkpoint'; text: string;
  id?: string; name?: string; isError?: boolean };
function project(item: Record<string, unknown>, seq: number, time: number, source: string): Entry | undefined {
  if (item.type === 'message' || item.type === 'message_parts' || item.type === 'commentary_text') {
    const kind = item.type === 'commentary_text' ? 'assistant' : item.role;
    if (kind !== 'user' && kind !== 'assistant') return;
    const parts = Array.isArray(item.parts) ? item.parts.filter(p => object(p) && p.type === 'text').map(p => portableText(p.text)) : [];
    const text = (item.type === 'message_parts' ? parts.join('\n') : portableText(item.text)).trim();
    if (text || kind === 'user') return { kind, text, seq, time, source };
  } else if (item.type === 'function_call' && token(item.call_id) && token(item.name) && typeof item.arguments === 'string') {
    let args: unknown;
    try { args = JSON.parse(item.arguments); } catch { return; }
    if (object(args)) return { kind: 'call', text: item.arguments, seq, time, source, id: item.call_id, name: item.name };
  } else if (item.type === 'function_call_output' && token(item.call_id) && typeof item.output === 'string') {
    return { kind: 'result', text: portableText(item.output), seq, time, source, id: item.call_id, isError: item.success === false };
  }
}

async function readLog(path: string, member: NonNullable<ReturnType<typeof source>>, catalog: boolean) {
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || await realpath(path) !== path) fail('invalid', 'Muse Personal requires a regular local transcript');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const byte = Buffer.alloc(1);
    if (!before.size || (await handle.read(byte, 0, 1, Number(before.size - 1n))).bytesRead !== 1 || byte[0] !== 10) {
      fail('invalid', 'Muse Personal has an unfinished transcript write');
    }
  } finally { await handle.close(); }
  const hash = createHash('sha256'), counts = { malformedLines: 0 };
  const entries: Entry[] = [], seen = new Map<number, string>();
  let created: ReturnType<typeof utc>, updated = 0, highWater = -1, bytes = 0;
  let first: Entry | undefined;
  const add = (entry: Entry | undefined) => {
    if (!entry) return;
    if (entry.kind === 'user' && (!first || entry.seq < first.seq)) first = entry;
    if (catalog) return;
    bytes += Buffer.byteLength(JSON.stringify(entry)) + 128;
    if (bytes > 64 * 1024 * 1024) fail('too-large', 'Muse Personal public projection exceeds 64 MiB');
    entries.push(entry);
  };
  for await (const row of rolloutJsonRows(path, hash, counts, displayName, true)) {
    if (counts.malformedLines) fail('invalid', 'Malformed Muse Personal transcript');
    if (!created) {
      created = utc(row.created_at);
      if (row.type !== 'session_header' || row.version !== 1 || row.session_id !== member.sessionId ||
        row.agent_id !== member.agentId || !created) fail('conflict', 'Invalid Muse Personal transcript identity or version');
      updated = created.ms;
      continue;
    }
    if (row.type === 'session_header') fail('conflict', 'Muse Personal transcript identity changed');
    if (row.type === 'compaction_checkpoint') {
      if (typeof row.created_at !== 'number' || !Number.isSafeInteger(row.created_at) ||
          row.created_at < 0 || row.created_at > 8_640_000_000_000) fail('invalid', 'Malformed Muse Personal checkpoint time');
      const time = row.created_at * 1000, text = portableText(row.summary).trim();
      updated = Math.max(updated, time);
      if (text) add({ seq: highWater, time, kind: 'checkpoint', text, source: '' });
      continue;
    }
    if (row.type !== 'item') continue;
    const time = utc(row.created_at), seq = row.seq;
    if (!time || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0 || !token(row.source) || !object(row.item)) {
      fail('invalid', 'Malformed Muse Personal item');
    }
    const signature = digest(JSON.stringify(row)), known = seen.get(seq);
    if (known && signature !== known) fail('conflict', 'Muse Personal has conflicting sequence records');
    if (known) continue;
    if (seen.size >= 250_000) fail('too-large', 'Muse Personal item count exceeds its read limit');
    seen.set(seq, signature);
    highWater = Math.max(highWater, seq);
    updated = Math.max(updated, time.ms);
    add(project(row.item, seq, time.ms, row.source));
  }
  if (counts.malformedLines || !created) fail('invalid', 'Malformed Muse Personal transcript');
  let index = 0, indexWarning = false;
  try { index = await indexActivity(path, member, created.key); }
  catch (error) {
    if (error instanceof ImporterError && error.code === 'conflict') throw error;
    indexWarning = true;
  }
  if (stamp(before) !== stamp(await lstat(path, { bigint: true }))) fail('conflict', 'Muse Personal transcript changed while reading');
  return { first, entries, createdAt: created.ms, updatedAt: Math.max(updated, index), size: Number(before.size), indexWarning,
    hash: digest(JSON.stringify([hash.digest('hex'), index])) };
}

type MutableTurn = Omit<CanonicalTurn, 'steps'> & { steps: Array<{ assistantText: string; toolCalls: CanonicalToolCall[]; droppedThinkingCount: number }> };
function archive(entries: Entry[], first: Entry, prompt: string) {
  const turns: MutableTurn[] = [], compactions: CanonicalCompaction[] = [];
  const pending = new Map<string, CanonicalToolCall[]>();
  for (const e of entries.sort((a, b) => a.seq - b.seq)) {
    if (e.kind === 'checkpoint') {
      compactions.push({ kind: 'source-boundary', beforeTurnIndex: turns.length, timestamp: e.time, summaryText: e.text });
    } else if (e.kind === 'user') {
      const text = e === first ? prompt : isInteractive(e.source) ? e.text : '';
      if (!text) continue;
      turns.push({ index: turns.length, timestamp: e.time, userText: text, steps: [] });
      pending.clear();
    } else {
      const turn = turns.at(-1);
      if (!turn) continue;
      if (e.kind === 'assistant') turn.steps.push({ assistantText: e.text, toolCalls: [], droppedThinkingCount: 0 });
      else if (e.kind === 'call') {
        const call = { callId: `muse-personal-${e.seq}`, name: e.name!, argumentsJson: e.text };
        turn.steps.push({ assistantText: '', toolCalls: [call], droppedThinkingCount: 0 });
        pending.set(e.id!, [...pending.get(e.id!) ?? [], call]);
      } else if (e.kind === 'result') {
        const candidates = pending.get(e.id!);
        if (candidates?.length !== 1) continue;
        Object.assign(candidates[0]!, { resultText: e.text, isError: e.isError });
        pending.delete(e.id!);
      }
    }
  }
  return { turns, compactions };
}

export class MusePersonalAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = displayName;
  readonly vendor = 'Meta';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const roots = [];
    for (const root of await resolveExistingRoots([process.env.MUSE_PERSONAL_AGENTS_DIR ?? '', ...overrides], true)) {
      if ((await this.discoverLocal([root])).sessions.length) roots.push(root);
    }
    return { agentId: agent, displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of await files(roots)) try {
      const member = source(path)!, saved = await readLog(path, member, true);
      const run = saved.first ? classify(saved.first, member.sessionId) : undefined;
      const parent = run?.type === 'subagent' ? run.parent : undefined;
      const project = localProject(agent, 'fallback', member.profile, null, displayName);
      if (saved.indexWarning) warning ??= 'A Muse Personal index could not be inspected safely.';
      sessions.push({ agentId: agent, sessionId: member.sessionId, sourcePath: path, sourceProfile: member.profile, project,
        projectSource: project.projectSource, title: run?.type === 'background' ? 'Muse Personal background task' :
          titleCandidateFromUserText(run?.prompt) ?? member.sessionId,
        createdAt: saved.createdAt, updatedAt: saved.updatedAt, sizeBytes: saved.size, archived: false, bodyAvailable: !!run?.prompt,
        ...(run?.type === 'subagent' ? { relation: 'subagent' as const, parentSessionId: parent } : {}) });
    } catch { warning ??= 'A Muse Personal transcript could not be inspected safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, old = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.id, displayName, sourceRoot: s.sourceProfile!, sourceRoots: roots,
        existsOnDisk: false, sessionCount: (old?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(old?.lastActiveAt ?? 0, s.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath, member = source(path);
    if (ref.agentId !== agent || !isAbsolute(path) || normalize(path) !== path || !member || ref.sessionId !== member.sessionId ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== member.profile || ref.workspacePath !== undefined) {
      fail('invalid', 'Invalid Muse Personal session reference');
    }
    try {
      const saved = await readLog(path, member, false), run = saved.first ? classify(saved.first, member.sessionId) : undefined;
      if (!run?.prompt || !saved.first) fail('missing', 'Muse Personal run is not an importable conversation');
      const { turns, compactions } = archive(saved.entries, saved.first, run.prompt);
      return { sourceAgent: agent, sourceSessionId: member.sessionId, sourcePath: path, sourceHash: saved.hash,
        title: titleCandidateFromUserText(run.prompt) ?? member.sessionId, createdAt: saved.createdAt, updatedAt: saved.updatedAt,
        turns, compactions, changedFiles: [], droppedThinkingCount: 0, droppedSystemInjections: 0,
        warnings: saved.indexWarning ? [note, 'The optional Muse Personal index was ignored.'] : [note],
        ...(run.type === 'subagent' ? { parentSessionId: run.parent, relation: 'subagent' as const } : {}) };
    } catch (error) {
      if (error instanceof ImporterError) throw error;
      fail('invalid', 'Muse Personal transcript could not be read safely');
    }
  }
}
