import { createHash } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { deriveTitle, extractChangedFiles, normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, ImporterError, type CanonicalSession, type CanonicalStep, type CanonicalTurn,
  type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import type { RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const agent = 'poolside';
const note = 'Poolside observed trajectory history. DSH continuation uses the archive, not a verified native model window.';
const filename = /^trajectory-([A-Za-z0-9_-]{1,180})\.ndjson$/;
const sourceId = (path: string) => filename.exec(basename(path))?.[1];
export const isPoolsideTrajectory = (path: string) => sourceId(path) !== undefined;
const record = (value: unknown): value is RecordData => !!value && typeof value === 'object' && !Array.isArray(value);
const token = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && !value.includes('\0');
const directory = (value: unknown) => token(value) && isAbsolute(value) ? normalize(value) : undefined;
const stat = (path: string) => lstat(path, { bigint: true }).catch(error => {
  if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  return undefined;
});
type SourceInfo = NonNullable<Awaited<ReturnType<typeof stat>>>;
const revision = (s?: SourceInfo) => s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

async function* sources(roots: readonly string[]) {
  const seen = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    const info = await stat(root);
    const folder = basename(root) === 'trajectories' ? root : join(root, 'trajectories');
    const paths = info?.isFile() ? [root] : (await stat(folder))?.isDirectory()
      ? (await readdir(folder, { withFileTypes: true })).filter(e => e.isFile()).map(e => join(folder, e.name)) : [];
    for (const path of paths) {
      if (seen.has(path) || !isPoolsideTrajectory(path) || !(await stat(path))?.isFile() || await realpath(path) !== path) continue;
      seen.add(path);
      yield path;
    }
  }
}

function projection() {
  const turns: CanonicalTurn[] = [], changedFiles = new Set<string>(), usedIds = new Set<string>();
  const pending = new Map<string, { step: CanonicalStep; index: number }>();
  let turn: CanonicalTurn | undefined, assistant = false, batch: CanonicalStep | undefined;
  let thinking = 0, omitted = 0, bytes = 0;
  function charge(text: string) {
    bytes += Buffer.byteLength(text);
    if (bytes > 64 * 1024 * 1024) fail('too-large', 'Poolside public history exceeds 64 MiB');
    return text;
  }
  function add(row: RecordData, timestamp: number, userText?: string) {
    switch (row.type) {
      case 'session.input': {
        pending.clear();
        assistant = false;
        batch = undefined;
        turn = userText ? { index: turns.length, userText: charge(userText), timestamp, steps: [] } : undefined;
        if (turn) turns.push(turn);
        else omitted++;
        break;
      }
      case 'assistant_message.start':
        assistant = !!turn;
        batch = undefined;
        break;
      case 'assistant_message.end': {
        const data: unknown = row.assistant_message_end;
        if (!record(data) || typeof data.assistant_message !== 'string') fail('invalid', 'Invalid Poolside assistant message');
        const text = portableText(data.assistant_message).trim();
        if (assistant && text) turn!.steps.push({ assistantText: charge(text), toolCalls: [], droppedThinkingCount: 0 });
        assistant = false;
        batch = undefined;
        break;
      }
      case 'thought.end':
        thinking++;
        break;
      case 'tool_call.parsed': {
        const call: unknown = row.tool_call_parsed;
        if (!record(call) || !token(call.id) || !token(call.name) || call.args != null && !record(call.args)) {
          fail('invalid', 'Invalid Poolside tool call');
        }
        if (!assistant) { omitted++; break; }
        if (usedIds.has(call.id)) fail('invalid', 'Duplicate Poolside tool call ID');
        usedIds.add(call.id);
        const argumentsJson = charge(JSON.stringify(call.args ?? {}));
        if (!batch) {
          batch = { assistantText: '', toolCalls: [], droppedThinkingCount: 0 };
          turn!.steps.push(batch);
        }
        pending.set(call.id, { step: batch, index: batch.toolCalls.length });
        batch.toolCalls.push({ callId: call.id, name: call.name, argumentsJson });
        for (const path of extractChangedFiles(call.name, argumentsJson)) changedFiles.add(path);
        break;
      }
      case 'tool_call.result': {
        const result: unknown = row.tool_call_result;
        if (!record(result) || !token(result.id)) fail('invalid', 'Invalid Poolside tool result');
        const match = pending.get(result.id);
        const call = match?.step.toolCalls[match.index];
        if (!match || !call || token(result.tool_name) && result.tool_name !== call.name || typeof result.observation !== 'string') {
          omitted++;
          break;
        }
        match.step.toolCalls[match.index] = { ...call, resultText: charge(portableText(result.observation)),
          isError: result.is_error === true || token(result.execution_error_kind) };
        pending.delete(result.id);
        // A newly issued call after a result belongs to a later tool batch.
        batch = undefined;
        break;
      }
      case 'session.exit':
      case 'session.error':
        pending.clear();
        turn = undefined;
        assistant = false;
        batch = undefined;
        break;
      default:
        omitted++;
    }
  }
  return { add, result: () => ({ turns, changedFiles: [...changedFiles], droppedThinkingCount: thinking, droppedSystemInjections: omitted }) };
}

function input(row: RecordData) {
  const data: unknown = row.session_input;
  if (!record(data) || typeof data.prompt !== 'string') fail('invalid', 'Invalid Poolside user input');
  return portableText(data.prompt).trim();
}

async function read(path: string, catalog = false) {
  const info = await stat(path);
  if (!info?.isFile() || await realpath(path) !== path) fail('invalid', 'Poolside source must be a regular, non-linked file');
  const hash = createHash('sha256').update('poolside-trajectory-v1\0'), counts = { malformedLines: 0 };
  const mtime = Number(info.mtimeNs / 1_000_000n);
  const history = catalog ? undefined : projection();
  let rows = 0, created = mtime, updated = 0, hasBody = false, cwd: string | undefined, title: string | undefined;
  for await (const row of rolloutJsonRows(path, hash, counts, 'Poolside', true)) {
    if (++rows > 500_000) fail('too-large', 'Poolside trajectory exceeds the record limit');
    if (!token(row.type)) fail('invalid', 'Invalid Poolside trajectory event');
    const timestamp = normalizeTimestamp(row.timestamp, created);
    updated = Math.max(updated, timestamp);
    if (rows === 1) {
      const data: unknown = row.session_start;
      if (row.type !== 'session.start' || !record(data)) fail('invalid', 'Missing Poolside session start');
      created = timestamp;
      cwd = Array.isArray(data.working_directories) ? directory(data.working_directories[0]) : undefined;
    } else if (row.type === 'session.start') {
      fail('invalid', 'Multiple Poolside session starts in one trajectory');
    } else {
      const userText = row.type === 'session.input' ? input(row) : undefined;
      if (userText) {
        hasBody = true;
        title ??= titleCandidateFromUserText(userText);
      }
      history?.add(row, timestamp, userText);
    }
    if (catalog && (title || rows >= 128)) break;
  }
  if (counts.malformedLines) fail('invalid', 'Malformed Poolside trajectory; preview again after the source settles');
  if (!rows) fail('invalid', 'Missing Poolside session start');
  if (revision(info) !== revision(await stat(path)) || await realpath(path) !== path) {
    fail('conflict', 'Poolside trajectory changed; preview again');
  }
  return { created, updated: catalog ? Math.max(mtime, updated) : updated, cwd, title, size: Number(info.size),
    bodyAvailable: hasBody || catalog && rows >= 128, hash: hash.digest('hex'), history: history?.result() };
}

export class PoolsideAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'Poolside';
  readonly vendor = 'Poolside';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const candidates = await resolveExistingRoots([process.env.POOLSIDE_DIR ?? '', join(homedir(), 'Library/Application Support/poolside'),
      join(homedir(), '.local/state/poolside'), join(homedir(), 'AppData/Roaming/poolside'), ...overrides], true);
    const roots = [];
    for (const root of candidates) for await (const _ of sources([root])) { roots.push(root); break; }
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    try {
      for await (const path of sources(roots)) try {
        const data = await read(path, true), profile = dirname(path), id = sourceId(path)!;
        const project = data.cwd ? localProject(agent, 'cwd', JSON.stringify([profile, data.cwd]), data.cwd) :
          localProject(agent, 'fallback', profile, null, basename(profile) || this.displayName);
        sessions.push({ agentId: agent, sourcePath: path, sourceProfile: profile, sessionId: id, workspacePath: data.cwd,
          title: data.title ?? id, createdAt: data.created, updatedAt: data.updated, sizeBytes: data.size,
          bodyAvailable: data.bodyAvailable, archived: false, project, projectSource: project.projectSource });
      } catch { warning = 'Some Poolside trajectories could not be inspected safely.'; }
    } catch { warning = 'Some Poolside directories could not be inspected safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const item of (await this.discoverLocal(roots)).sessions) {
      const project = item.project!, previous = groups.get(project.id);
      groups.set(project.id, { agentId: agent, id: project.id, path: project.path ?? '', displayName: project.displayName,
        sourceRoot: item.sourceProfile!, sourceRoots: roots, existsOnDisk: !!project.path && (previous?.existsOnDisk ?? await isDirectory(project.path)),
        sessionCount: (previous?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(previous?.lastActiveAt ?? 0, item.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef): Promise<CanonicalSession> {
    const path = ref.sourcePath, id = sourceId(path);
    if (ref.agentId !== agent || !isAbsolute(path) || normalize(path) !== path || !id || ref.sessionId !== id ||
        ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(path)) {
      fail('invalid', 'Invalid Poolside session reference');
    }
    try {
      const data = await read(path);
      if (ref.workspacePath !== undefined && ref.workspacePath !== data.cwd) fail('conflict', 'Poolside workspace changed; preview again');
      if (!data.history?.turns.length) fail('missing', 'No readable Poolside user turns');
      return { ...data.history, sourceAgent: agent, sourcePath: path, sourceSessionId: id, sourceHash: data.hash,
        title: data.title ?? deriveTitle(data.history.turns, id), originalCwd: data.cwd, createdAt: data.created, updatedAt: data.updated,
        compactions: [], warnings: [note] };
    } catch (error) {
      if (error instanceof ImporterError) throw error;
      fail('invalid', 'Poolside trajectory could not be read safely');
    }
  }
}
