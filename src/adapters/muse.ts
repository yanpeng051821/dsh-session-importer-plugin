import { createHash } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, sep } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, ImporterError, type CanonicalToolCall, type CanonicalTurn, type DiscoveredSession,
  type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { portableText } from './portable-context.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const agent = 'muse', displayName = 'Muse Code';
const note = 'Muse Code committed event archive. The native model window and original completeness are unverified.';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const token = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && !v.includes('\0');
const stamp = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

function source(path: string) {
  if (basename(path) !== 'session.jsonl') return;
  const dir = dirname(path), id = basename(dir), parent = dirname(dir);
  if (!uuid.test(id)) return;
  const main = basename(parent) === 'subagent' ? dirname(parent) : dir;
  const parts = main.split(sep), [year, month, day, implied] = parts.slice(-4);
  if (!/^\d{4}$/.test(year ?? '') || !/^(?:0[1-9]|1[0-2])$/.test(month ?? '') ||
      !/^(?:0[1-9]|[12]\d|3[01])$/.test(day ?? '') || !uuid.test(implied ?? '')) return;
  return { id, profile: parts.slice(0, -4).join(sep) || sep, parentPath: main !== dir ? join(main, 'session.jsonl') : undefined,
    parentId: main !== dir ? implied : undefined };
}

export const isMuseCodeLog = (path: string) => !!source(path);

async function files(roots: readonly string[]) {
  const found = new Set<string>();
  async function visit(dir: string, depth: number) {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, entry.name);
      if (entry.isFile() && source(path)) found.add(path);
      else if (depth && entry.isDirectory() && (/^(?:\d{2}|\d{4}|subagent)$/.test(entry.name) || uuid.test(entry.name))) {
        await visit(path, depth - 1);
      }
    }
  }
  for (const root of await resolveExistingRoots(roots, true)) {
    if ((await lstat(root)).isFile()) {
      if (source(root)) found.add(root);
      continue;
    }
    const sessions = join(root, 'sessions'), dir = (await lstat(sessions).catch(() => undefined))?.isDirectory() ? sessions : root;
    await visit(dir, 6);
  }
  return [...found];
}

function parse(text: string) { try { return JSON.parse(text) as unknown; } catch { return undefined; } }
function title(value: unknown) { return typeof value === 'string' ? titleCandidateFromUserText(value) : undefined; }
function ms(value: unknown) { return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? Math.floor(value / 1000) : 0; }

type Step = { assistantText: string; toolCalls: CanonicalToolCall[]; droppedThinkingCount: number };
type Turn = Omit<CanonicalTurn, 'steps'> & { steps: Step[] };
type Run = { turn: Turn; messages: Set<string>; batches: Map<string, Map<string, { call: CanonicalToolCall; index: number }>> };

async function readLog(path: string, id: string, catalog: boolean) {
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || await realpath(path) !== path) fail('invalid', 'Muse Code log must be a regular local file');
  const counts = { malformedLines: 0, unterminatedMalformedLine: false };
  const hash = createHash('sha256'), runs = new Map<string, Run>(), turns: Turn[] = [];
  let sequence = 0, seen = false, firstPrompt: string | undefined, renamed: string | undefined, cwd: string | undefined;
  let created = 0, updated = 0, bytes = 0, droppedThinkingCount = 0, truncated = false;
  const retain = (value: unknown) => {
    bytes += Buffer.byteLength(JSON.stringify(value)) + 128;
    if (bytes > 64 * 1024 * 1024) fail('too-large', 'Muse Code public projection exceeds 64 MiB');
  };
  const position = (stream: unknown, seq: unknown) => {
    if (!object(stream) || stream.kind !== 'session' || stream.id !== id) return false;
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= sequence) fail('invalid', 'Invalid Muse Code sequence');
    sequence = seq; seen = true;
    return true;
  };
  const consume = (row: Record<string, unknown>, permission = false) => {
    if (!position(row.stream, row.sequence)) return;
    if (row.schema_version !== 1) fail('invalid', 'Unsupported Muse Code event schema');
    const p = row.payload;
    if (permission || row.record_type !== 'event' || row.durability !== 'durable' || !object(p)) return;
    const time = ms(row.recorded_at);
    if (time && (!created || time < created)) created = time;
    updated = Math.max(updated, time);
    if (['runtime.session.metadata', 'runtime.session.route_facts', 'session.workspace_branch.observed'].includes(String(row.payload_type))) {
      const record = p.record;
      const candidate = object(record) ? record.workspace_root ?? record.cwd : p.workspace_root;
      if (!cwd && token(candidate) && isAbsolute(candidate)) cwd = candidate;
    } else if (row.payload_type === 'session.name.changed' && p.source === 'user' && (p.session_id === undefined || p.session_id === id)) {
      renamed = title(p.new_name) ?? renamed;
    } else if (row.payload_type === 'runtime.session' && p.kind === 'run' && token(p.run_id) && object(p.event)) {
      const e = p.event, kind = e.kind;
      const publicKinds = ['started', 'assistant_message_committed', 'assistant_tool_calls_committed', 'tool_result_batch_committed'];
      if (publicKinds.includes(String(kind)) && row.payload_schema_version !== 1) fail('invalid', 'Unsupported Muse Code conversation event schema');
      if (kind === 'started') {
        const prompt = portableText(e.prompt).trim();
        if (!prompt) return;
        firstPrompt ||= title(prompt) ?? id;
        if (catalog) return;
        if (runs.has(p.run_id)) fail('invalid', 'Duplicate Muse Code run start');
        retain([p.run_id, prompt]);
        const turn = { index: turns.length, timestamp: time || created, userText: prompt, steps: [] };
        turns.push(turn);
        runs.set(p.run_id, { turn, messages: new Set(), batches: new Map() });
        return;
      }
      if (catalog) return;
      const run = runs.get(p.run_id);
      if (!run) return;
      if (kind === 'reasoning_summary_committed') { droppedThinkingCount++; return; }
      if (kind === 'assistant_message_committed' && token(e.message_id) && !run.messages.has(e.message_id)) {
        const answer = portableText(e.text);
        if (answer.trim()) {
          retain([e.message_id, answer]); run.messages.add(e.message_id);
          run.turn.steps.push({ assistantText: answer, toolCalls: [], droppedThinkingCount: 0 });
        }
      } else if (kind === 'assistant_tool_calls_committed' && token(e.message_id) && !run.batches.has(e.message_id) && Array.isArray(e.tool_calls)) {
        const calls: CanonicalToolCall[] = [], batch = new Map<string, { call: CanonicalToolCall; index: number }>();
        for (const [index, call] of e.tool_calls.entries()) {
          if (!object(call) || !token(call.call_id) || !token(call.name) || batch.has(call.call_id)) continue;
          const args = typeof call.args === 'string' ? parse(call.args) : call.args;
          if (!object(args)) continue;
          const item = { callId: `muse-${run.turn.index}-${run.turn.steps.length}-${index}`, name: call.name, argumentsJson: JSON.stringify(args) };
          retain([call.call_id, item]); calls.push(item); batch.set(call.call_id, { call: item, index });
        }
        if (calls.length) {
          retain(e.message_id); run.batches.set(e.message_id, batch);
          run.turn.steps.push({ assistantText: '', toolCalls: calls, droppedThinkingCount: 0 });
        }
      } else if (kind === 'tool_result_batch_committed' && token(e.batch_id) && Array.isArray(e.results)) {
        const batch = run.batches.get(e.batch_id);
        for (const result of e.results) {
          if (!object(result) || !token(result.tool_call_id) || typeof result.text !== 'string') continue;
          const match = batch?.get(result.tool_call_id);
          if (!match || match.call.resultText !== undefined || result.tool_call_index !== undefined && result.tool_call_index !== match.index) continue;
          const resultText = portableText(result.text);
          retain(resultText);
          Object.assign(match.call, { resultText, isError: result.text.startsWith('tool failed: ') });
        }
      }
    }
  };
  for await (const row of rolloutJsonRows(path, hash, counts, displayName, true)) {
    if (counts.malformedLines) fail('invalid', 'Malformed Muse Code log');
    if (row.retained_marker === 'omitted_live_only' && object(row.position)) {
      position(row.stream, row.position.sequence);
    } else if (row.retained_frame === 'session_permission_transaction' && row.frame_schema_version === 1 && Array.isArray(row.children)) {
      // Permission transactions can occupy sequence positions; they cannot contribute dialogue.
      for (const child of row.children) {
        const inner = object(child) && typeof child.record_json === 'string' ? parse(child.record_json) : undefined;
        if (!object(inner)) fail('invalid', 'Malformed Muse Code permission transaction');
        consume(inner, true);
      }
    } else if (row.retained_frame !== undefined || row.retained_marker !== undefined) {
      fail('invalid', 'Unsupported Muse Code retained record');
    } else consume(row);
  }
  if (counts.malformedLines) {
    if (counts.malformedLines !== 1 || !counts.unterminatedMalformedLine) fail('invalid', 'Malformed Muse Code log');
    truncated = true;
  }
  if (stamp(before) !== stamp(await lstat(path, { bigint: true }))) fail('conflict', 'Muse Code log changed while reading');
  if (!seen || !catalog && !turns.length) fail('missing', 'Muse Code log has no own readable conversation');
  return { cwd, title: renamed ?? firstPrompt ?? id, turns, readable: !!firstPrompt, createdAt: created || Math.round(Number(before.birthtimeMs)),
    updatedAt: Math.max(updated, Math.round(Number(before.mtimeMs))), hash: hash.digest('hex'), truncated, droppedThinkingCount, size: Number(before.size) };
}

export class MuseCodeAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = displayName;
  readonly vendor = 'Meta';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const defaultRoot = join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'muse', 'sessions');
    const roots = [];
    for (const root of await resolveExistingRoots([process.env.MUSE_SESSIONS_DIR ?? '', defaultRoot, ...overrides], true)) {
      if ((await files([root])).length) roots.push(root);
    }
    return { agentId: agent, displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    const facts = new Map<string, ReturnType<typeof readLog>>();
    const inspect = (path: string, id: string) => {
      const entry = facts.get(path) ?? readLog(path, id, true);
      facts.set(path, entry);
      return entry;
    };
    let warning: string | undefined;
    for (const path of await files(roots)) try {
      const ref = source(path)!, saved = await inspect(path, ref.id);
      const parent = ref.parentPath && ref.parentId ? await inspect(ref.parentPath, ref.parentId).catch(() => undefined) : undefined;
      const cwd = saved.cwd ?? parent?.cwd;
      const project = localProject(agent, cwd ? 'cwd' : 'fallback', JSON.stringify([ref.profile, cwd ?? null]), cwd ?? null, cwd ? undefined : displayName);
      sessions.push({ agentId: agent, sessionId: ref.id, sourcePath: path, sourceProfile: ref.profile, workspacePath: cwd,
        title: saved.title, createdAt: saved.createdAt, updatedAt: saved.updatedAt, sizeBytes: saved.size, bodyAvailable: saved.readable,
        project, projectSource: project.projectSource, archived: false,
        ...(ref.parentId ? { parentSessionId: ref.parentId, relation: 'subagent' as const } : {}) });
    } catch { warning ??= 'A Muse Code log could not be inspected safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, old = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.path ?? p.id, displayName: p.displayName, sourceRoot: s.sourceProfile!,
        sourceRoots: roots, existsOnDisk: !!p.path && (old?.existsOnDisk ?? await isDirectory(p.path)),
        sessionCount: (old?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(old?.lastActiveAt ?? 0, s.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath, member = source(path);
    if (ref.agentId !== agent || !isAbsolute(path) || normalize(path) !== path || !member || member.id !== ref.sessionId ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== member.profile) fail('invalid', 'Invalid Muse Code session reference');
    try {
      const saved = await readLog(path, member.id, false);
      const parent = !saved.cwd && member.parentPath && member.parentId
        ? await readLog(member.parentPath, member.parentId, true).catch(() => undefined) : undefined;
      const cwd = saved.cwd ?? parent?.cwd;
      if (ref.workspacePath !== undefined && cwd !== ref.workspacePath) fail('conflict', 'Muse Code workspace changed');
      return { sourceAgent: agent, sourceSessionId: member.id, sourcePath: path,
        sourceHash: createHash('sha256').update(JSON.stringify([saved.hash, cwd, member.parentId])).digest('hex'),
        title: saved.title, originalCwd: cwd, createdAt: saved.createdAt, updatedAt: saved.updatedAt, turns: saved.turns,
        compactions: [], changedFiles: [], droppedThinkingCount: saved.droppedThinkingCount, droppedSystemInjections: 0,
        warnings: saved.truncated ? [note, 'An unterminated final record was omitted.'] : [note],
        ...(member.parentId ? { parentSessionId: member.parentId, relation: 'subagent' as const } : {}) };
    } catch (error) {
      if (error instanceof ImporterError) throw error;
      fail('invalid', 'Muse Code log could not be read safely');
    }
  }
}
