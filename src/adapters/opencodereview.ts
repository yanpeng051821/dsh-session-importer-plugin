import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, ImporterError, type CanonicalStep, type CanonicalToolCall, type CanonicalTurn,
  type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { portableText } from './portable-context.ts';
import { isDirectory, readHeadLines, resolveExistingRoots, walkFiles } from './utils.ts';

const agent = 'opencodereview', displayName = 'Open Code Review';
const note = 'Open Code Review task archive. Generated task labels and recorded requirement background stand in for chat input.';
const validId = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(value);
const text = (value: unknown): string => typeof value === 'string' && !value.includes('\0') ? value : '';
const obj = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const stamp = (i: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${i.dev}:${i.ino}:${i.size}:${i.mtimeNs}:${i.ctimeNs}`;
export const isOpenCodeReviewFile = (path: string) => basename(path).endsWith('.jsonl') && validId(basename(path, '.jsonl'));

function profileOf(path: string) {
  const project = dirname(path), parent = dirname(project);
  return basename(parent) === 'sessions' ? parent : project;
}

function metadata(row: unknown, path: string) {
  if (!obj(row) || row.type !== 'session_start' || !validId(row.sessionId) || row.sessionId !== basename(path, '.jsonl')) {
    fail('conflict', 'Open Code Review journal identity does not match its filename');
  }
  const cwd = text(row.cwd), workspacePath = isAbsolute(cwd) ? cwd : undefined;
  const mode = text(row.reviewMode), commit = text(row.diffCommit), from = text(row.diffFrom), to = text(row.diffTo);
  const title = commit ? `Review commit ${commit}` : from || to ? `Review ${from}..${to}` :
    mode === 'full_scan' ? 'Full repository review' : mode ? `Open Code Review ${mode}` : displayName;
  return { id: row.sessionId, workspacePath, title: titleCandidateFromUserText(title) ?? displayName, mode,
    parent: validId(row.resumedFrom) && row.resumedFrom !== row.sessionId ? row.resumedFrom : undefined, timestamp: row.timestamp };
}

async function *sources(roots: readonly string[]) {
  const seen = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    const stat = await lstat(root), nested = join(root, 'sessions');
    const paths = stat.isFile() ? (isOpenCodeReviewFile(root) ? [root] : []) :
      await walkFiles((await lstat(nested).catch(() => undefined))?.isDirectory() ? nested : root, isOpenCodeReviewFile, 1);
    for (const path of paths) if (!seen.has(path)) { seen.add(path); yield path; }
  }
}

function jsonObject(value: unknown) {
  let parsed = value;
  try { if (typeof value === 'string') parsed = JSON.parse(value); } catch { return; }
  if (!obj(parsed)) return;
  return parsed;
}

function argsKey(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(argsKey).join(',') + ']';
  if (obj(value)) return '{' + Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${argsKey(value[key])}`).join(',') + '}';
  return JSON.stringify(value);
}

function requirementBackground(value: unknown) {
  if (!Array.isArray(value)) return '';
  for (const message of value) if (obj(message) && message.role === 'user' && typeof message.content === 'string') {
    // Only the documented main/scan template gives this section a user-provided origin.
    const body = message.content.replace(/\r\n/g, '\n').split('<user_task>\n### Requirement Background (Optional)\n');
    if (body.length !== 2) continue;
    const end = body[1]!.indexOf('\n### Review Checklist\n');
    if (end >= 0 && body[1]!.includes('</user_task>')) return portableText(body[1]!.slice(0, end)).trim();
  }
  return '';
}

type RunTurn = Omit<CanonicalTurn, 'steps'> & { steps: CanonicalStep[] };
type Task = { turn: RunTurn; pending: Map<string, CanonicalToolCall[]>; closed: boolean };

async function readRun(path: string, expected: string) {
  const before = await lstat(path, { bigint: true });
  if (!before.isFile()) fail('invalid', 'Open Code Review requires a regular journal');
  const counts = { malformedLines: 0 }, hash = createHash('sha256'), tasks = new Map<string, Task>();
  const turns: RunTurn[] = [];
  let meta: ReturnType<typeof metadata> | undefined, parent: string | undefined;
  let updatedAt = Math.round(Number(before.mtimeMs)), bytes = 0, droppedThinkingCount = 0, ended = false;
  const add = (value: unknown) => {
    bytes += Buffer.byteLength(JSON.stringify(value)) + 128;
    if (bytes > 64 * 1024 * 1024) fail('too-large', 'Open Code Review projection exceeds 64 MiB');
  };
  for await (const row of rolloutJsonRows(path, hash, counts, displayName, true)) {
    if (counts.malformedLines) fail('invalid', 'Malformed Open Code Review journal');
    const timestamp = normalizeTimestamp(row.timestamp, updatedAt);
    updatedAt = Math.max(updatedAt, timestamp);
    if (!meta) {
      meta = metadata(row, path);
      if (meta.id !== expected) fail('conflict', 'Open Code Review session identity changed');
      parent = meta.parent;
      continue;
    }
    if (row.type === 'session_start' || row.sessionId !== undefined && row.sessionId !== expected) {
      fail('conflict', 'Open Code Review journal contains a different session identity');
    }
    if (ended) fail('invalid', 'Unexpected records after Open Code Review session end');
    if (row.type === 'session_end') { ended = true; continue; }
    if (row.type === 'resume_lineage' && row.schema_version === 'ocr.resume-lineage/v1' &&
      row.run_id === expected && validId(row.parent_run_id) && row.parent_run_id !== expected) {
      if (parent && parent !== row.parent_run_id) fail('conflict', 'Conflicting Open Code Review parent run');
      parent = row.parent_run_id;
    }
    const file = text(row.filePath);
    if (!file.trim()) continue;
    const task = tasks.get(file);
    if (row.type === 'review_item_done' && task) {
      const findings = Array.isArray(row.comments) ? row.comments.flatMap(comment => {
        if (!obj(comment)) return [];
        const content = portableText(comment.content).trim();
        if (!content) return [];
        const start = comment.start_line, end = comment.end_line;
        const line = typeof start === 'number' && Number.isSafeInteger(start) && start > 0
          ? typeof end === 'number' && Number.isSafeInteger(end) && end > start ? `Lines ${start}-${end}: ` : `Line ${start}: ` : '';
        return [line + content];
      }) : [];
      if (findings.length) {
        const assistantText = '[Recorded review findings]\n\n' + findings.join('\n\n');
        add(assistantText);
        task.turn.steps.push({ assistantText, toolCalls: [], droppedThinkingCount: 0 });
      }
      task.closed = true;
      task.pending.clear();
      continue;
    }
    if (row.taskType !== 'main_task') continue;
    if (row.type === 'llm_request') {
      if (!Array.isArray(row.messages) || !row.messages.length || task && (!task.closed || row.request_no !== 1)) continue;
      const background = requirementBackground(row.messages);
      const userText = `[Open Code Review] Review ${file}` + (background ? `\n\nRequirement background:\n${background}` : '');
      add(userText);
      const turn = { index: turns.length, timestamp, userText, steps: [] };
      turns.push(turn);
      tasks.set(file, { turn, pending: new Map(), closed: false });
    } else if (row.type === 'llm_response' && task && !task.closed) {
      const assistantText = portableText(row.content);
      const calls: CanonicalToolCall[] = [];
      let completed = false;
      for (const call of Array.isArray(row.tool_calls) ? row.tool_calls : []) {
        if (!obj(call)) continue;
        const args = jsonObject(call.arguments), name = text(call.name), sourceId = text(call.id);
        if (name === 'task_done') { if (args && (args.state === undefined || args.state === 'DONE')) completed = true; continue; }
        if (!args || !name || !sourceId) continue;
        const entry = { callId: `ocr-${task.turn.index}-${task.turn.steps.length}-${calls.length}`, name, argumentsJson: JSON.stringify(args) };
        calls.push(entry);
        const match = JSON.stringify([name, argsKey(args)]);
        const pending = task.pending.get(match) ?? [];
        pending.push(entry);
        task.pending.set(match, pending);
      }
      const dropped = text(row.reasoning_content) ? 1 : 0;
      droppedThinkingCount += dropped;
      if (assistantText.trim() || calls.length) {
        const step = { assistantText, toolCalls: calls, droppedThinkingCount: dropped };
        add(step);
        task.turn.steps.push(step);
      }
      if (completed) task.closed = true;
    } else if (row.type === 'tool_call' && task) {
      const args = jsonObject(row.arguments);
      if (!args) continue;
      const match = JSON.stringify([row.tool_name, argsKey(args)]);
      const pending = task.pending.get(match);
      // Persisted execution records have no call ID. Ambiguous matches are not evidence.
      if (pending?.length !== 1) continue;
      const target = pending[0]!, result = portableText(row.result ?? row.error);
      add(result);
      task.pending.delete(match);
      Object.assign(target, { resultText: result, isError: row.ok === false || !!text(row.error) });
    }
  }
  if (counts.malformedLines || !meta) fail('invalid', 'Malformed Open Code Review journal');
  if (stamp(before) !== stamp(await lstat(path, { bigint: true }))) fail('conflict', 'Open Code Review journal changed while reading');
  if (!turns.length) fail('missing', 'Open Code Review journal has no readable review tasks');
  return { meta, turns, parent, createdAt: normalizeTimestamp(meta.timestamp, Math.round(Number(before.birthtimeMs))),
    updatedAt, sourceHash: hash.digest('hex'), droppedThinkingCount };
}

export class OpenCodeReviewAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = displayName;
  readonly vendor = 'Alibaba';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const candidates = await resolveExistingRoots([process.env.OPENCODEREVIEW_DIR ?? '', join(homedir(), '.opencodereview', 'sessions'), ...overrides], true);
    const roots = [];
    for (const root of candidates) if ((await this.discoverLocal([root], true)).sessions.length) roots.push(root);
    return { agentId: agent, displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[], first = false) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for await (const path of sources(roots)) try {
      const info = await lstat(path);
      if (!info.isFile()) continue;
      const head = await readHeadLines(path);
      const meta = metadata(JSON.parse(head[0] ?? 'null'), path), profile = profileOf(path);
      const project = localProject(agent, meta.workspacePath ? 'cwd' : 'fallback', JSON.stringify([profile, meta.workspacePath ?? dirname(path)]),
        meta.workspacePath ?? null, meta.workspacePath ? undefined : basename(dirname(path)));
      const observed = head.slice(1).some(line => {
        try {
          const row = JSON.parse(line);
          return row.type === 'llm_request' && row.taskType === 'main_task' && text(row.filePath).trim() &&
            Array.isArray(row.messages) && row.messages.length > 0;
        } catch { return false; }
      });
      sessions.push({ agentId: agent, sourcePath: path, sourceProfile: profile, sessionId: meta.id, title: meta.title, project,
        projectSource: project.projectSource, workspacePath: meta.workspacePath, createdAt: normalizeTimestamp(meta.timestamp, Math.round(info.birthtimeMs)),
        updatedAt: Math.round(info.mtimeMs), sizeBytes: info.size, bodyAvailable: observed || head.length === 40 || info.size > 128 * 1024,
        archived: false, ...(meta.parent ? { parentSessionId: meta.parent, relation: 'child' as const } : {}) });
      if (first) break;
    } catch { warning ??= 'An Open Code Review journal could not be inspected safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, old = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.path ?? p.id, displayName: p.displayName, sourceRoot: s.sourcePath,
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
    const path = ref.sourcePath;
    if (ref.agentId !== agent || !isAbsolute(path) || normalize(path) !== path || !isOpenCodeReviewFile(path) ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== profileOf(path)) fail('invalid', 'Invalid Open Code Review session reference');
    try {
      const saved = await readRun(path, ref.sessionId);
      if (ref.workspacePath !== undefined && ref.workspacePath !== saved.meta.workspacePath) fail('conflict', 'Open Code Review project changed');
      return { sourceAgent: agent, sourceSessionId: saved.meta.id, sourcePath: path, sourceHash: saved.sourceHash,
        title: saved.meta.title, originalCwd: saved.meta.workspacePath, createdAt: saved.createdAt, updatedAt: saved.updatedAt,
        turns: saved.turns, compactions: [], changedFiles: [], droppedThinkingCount: saved.droppedThinkingCount,
        droppedSystemInjections: 0, warnings: [note],
        ...(saved.parent ? { parentSessionId: saved.parent, relation: 'child' as const } : {}) };
    } catch (error) {
      if (error instanceof ImporterError) throw error;
      fail('invalid', 'Open Code Review journal could not be read safely');
    }
  }
}
