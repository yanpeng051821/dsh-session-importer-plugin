import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { deriveTitle, extractChangedFiles, isCodexSystemInjection, normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, ImporterError, type CanonicalSession, type CanonicalStep, type CanonicalToolCall, type CanonicalTurn, type DiscoveredSession,
  type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import type { RecordData } from './message-records.ts';
import { isDirectory, readHeadLines, resolveExistingRoots } from './utils.ts';

const agent = 'cortex';
const MiB = 1024 * 1024;
const note = 'Cortex Code observed disk history. The native model context and original history completeness are not known.';
const object = (value: unknown): value is RecordData => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && !value.includes('\0');
const pathOf = (value: unknown) => text(value) && isAbsolute(value) ? normalize(value) : undefined;
export const isCortexSessionFile = (path: string) => /^[A-Za-z0-9_-]{1,180}\.json$/.test(basename(path));
const sidecar = (path: string) => path.slice(0, -5) + '.history.jsonl';
const stat = (path: string) => lstat(path, { bigint: true }).catch(error => {
  if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  return undefined;
});
type Info = NonNullable<Awaited<ReturnType<typeof stat>>>;
const revision = (s?: Info) => s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const mtime = (s: Info) => Number(s.mtimeNs / 1_000_000n);

async function checked(path: string) {
  const info = await stat(path);
  if (info && (!info.isFile() || await realpath(path) !== path)) fail('invalid', 'Cortex source must be a regular, non-linked file');
  return info;
}

async function parent(path: string) {
  const info = await checked(path);
  if (!info) fail('missing', 'Cortex session metadata is missing');
  if (info.size > 64n * BigInt(MiB)) fail('too-large', 'Cortex session JSON exceeds 64 MiB');
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let raw: Buffer;
  try {
    if (revision(info) !== revision(await fd.stat({ bigint: true }))) fail('conflict', 'Cortex source changed; preview again');
    raw = Buffer.alloc(Number(info.size));
    for (let i = 0; i < raw.length;) {
      const { bytesRead } = await fd.read(raw, i, raw.length - i, i);
      if (!bytesRead) fail('conflict', 'Cortex source changed; preview again');
      i += bytesRead;
    }
    if (revision(info) !== revision(await fd.stat({ bigint: true }))) fail('conflict', 'Cortex source changed; preview again');
  } finally { await fd.close(); }
  let body: unknown;
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); }
  catch { fail('invalid', 'Malformed Cortex session JSON'); }
  const id = basename(path, '.json');
  if (!object(body) || body.session_id !== id) fail('conflict', 'Cortex session body and filename identities disagree');
  if (body.history != null && !Array.isArray(body.history)) fail('invalid', 'Invalid Cortex embedded history');
  if (body.history_length != null && (!Number.isSafeInteger(body.history_length) || body.history_length < 0)) {
    fail('invalid', 'Invalid Cortex history length');
  }
  const updated = normalizeTimestamp(body.last_updated, mtime(info));
  return { raw, info, id, embedded: (body.history ?? []) as unknown[], expected: body.history_length as number | undefined,
    cwd: pathOf(body.working_directory), git: pathOf(body.git_root), updated,
    created: normalizeTimestamp(body.created_at, updated),
    title: text(body.title) && !body.title.startsWith('Chat for session:') ? titleCandidateFromUserText(body.title) : undefined };
}

const internal = (block: RecordData) => block.internalOnly === true ||
  typeof block.text === 'string' && (block.text.includes('<system-reminder>') || isCodexSystemInjection(block.text));
const publicBlock = (block: unknown): block is RecordData =>
  object(block) && block.type === 'text' && text(block.text) && !internal(block);
const plainText = (blocks: unknown, user = false) => Array.isArray(blocks) ? blocks.filter(publicBlock)
  .filter(block => !user || block.is_user_prompt !== false).map(block => String(block.text).trim()).join('\n') : '';

function projectHistory(created: number) {
  const turns: CanonicalTurn[] = [];
  const pending = new Map<string, { call: CanonicalToolCall; step: CanonicalStep; index: number }>();
  const ids = new Set<string>();
  const changed = new Set<string>();
  let count = 0, bytes = 0, thinking = 0, injections = 0;
  const charge = (value: string) => {
    bytes += Buffer.byteLength(value);
    if (bytes > 64 * MiB) fail('too-large', 'Cortex public history exceeds 64 MiB');
    return value;
  };
  function add(row: unknown) {
    if (++count > 500_000) fail('too-large', 'Cortex session exceeds the record limit');
    if (!object(row) || !text(row.role) || !Array.isArray(row.content)) fail('invalid', 'Invalid Cortex conversation record');
    if (row.role === 'system' || row.role === 'developer') { injections++; return; }
    if (!['user', 'assistant', 'tool'].includes(row.role)) fail('invalid', 'Unknown Cortex history role');
    for (const b of row.content) {
      if (!object(b)) fail('invalid', 'Invalid Cortex content block');
      if (internal(b)) injections++;
      else if (['thinking', 'redacted_thinking', 'reasoning'].includes(b.type)) thinking++;
    }
    if (row.internalOnly === true) { injections++; return; }
    if (row.role === 'user' || row.role === 'tool') {
      for (const b of row.content) {
        if (internal(b) || b.type !== 'tool_result' || !object(b.tool_result)) continue;
        const r = b.tool_result, slot = pending.get(r.tool_use_id);
        if (!slot || text(r.name) && r.name !== slot.call.name || !Array.isArray(r.content)) continue;
        slot.step.toolCalls[slot.index] = { ...slot.call, resultText: charge(plainText(r.content)),
          isError: r.is_error === true || ['error', 'failure', 'failed'].includes(r.status) };
        pending.delete(slot.call.callId);
      }
      if (row.role === 'user') {
        const userText = plainText(row.content, true);
        if (userText) {
          pending.clear();
          turns.push({ index: turns.length, userText: charge(userText), timestamp: normalizeTimestamp(row.user_sent_time, created), steps: [] });
        }
      }
      return;
    }
    const turn = turns.at(-1);
    if (!turn) return;
    pending.clear();
    const step: CanonicalStep = { assistantText: charge(plainText(row.content)), toolCalls: [], droppedThinkingCount: 0 };
    for (const b of row.content) {
      if (internal(b) || b.type !== 'tool_use' || !object(b.tool_use)) continue;
      const t = b.tool_use, id = t.tool_use_id;
      if (!text(id) || ids.has(id) || !text(t.name) || !object(t.input)) continue;
      const call: CanonicalToolCall = { callId: id, name: t.name, argumentsJson: charge(JSON.stringify(t.input)) };
      ids.add(id);
      pending.set(id, { call, step, index: step.toolCalls.length });
      step.toolCalls.push(call);
      for (const file of extractChangedFiles(call.name, call.argumentsJson)) changed.add(file);
    }
    if (step.assistantText || step.toolCalls.length) turn.steps.push(step);
  }
  return { add, result: () => ({ turns, count, thinking, injections, changedFiles: [...changed] }) };
}

async function candidates(roots: readonly string[]) {
  const result = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    const s = await stat(root);
    if (s?.isFile() && isCortexSessionFile(root)) result.add(root);
    if (s?.isDirectory()) for (const item of await readdir(root, { withFileTypes: true })) {
      if (item.isFile() && isCortexSessionFile(item.name)) result.add(join(root, item.name));
    }
  }
  return result;
}

export class CortexAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'Cortex Code';
  readonly vendor = 'Snowflake';
  readonly storageKind = 'json' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const roots = (await resolveExistingRoots([process.env.CORTEX_DIR ?? '', join(homedir(), '.snowflake/cortex/conversations'), ...overrides], true));
    const valid: string[] = [];
    for (const root of roots) if ((await stat(root))?.isDirectory() || isCortexSessionFile(root)) valid.push(root);
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!valid.length, roots: valid };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of await candidates(roots)) try {
      const s = await parent(path), profile = dirname(path);
      const split = s.embedded.length ? undefined : await checked(sidecar(path));
      const sample = s.embedded.length ? s.embedded : split ? (await readHeadLines(sidecar(path), 100, 256 * 1024)).flatMap(line => {
        try { return [JSON.parse(line) as unknown]; } catch { return []; }
      }) : [];
      const first = sample.find(row => object(row) && row.role === 'user' && !row.internalOnly && plainText(row.content, true));
      const title = s.title ?? (object(first) ? titleCandidateFromUserText(plainText(first.content, true)) : undefined) ?? s.id;
      if (revision(s.info) !== revision(await checked(path)) ||
          !s.embedded.length && revision(split) !== revision(await checked(sidecar(path)))) fail('conflict', 'Cortex source changed; preview again');
      const work = s.git ?? s.cwd;
      const project = work ? localProject(agent, s.git ? 'native' : 'cwd', JSON.stringify([profile, work]), work) :
        localProject(agent, 'fallback', profile, null, 'Cortex Code');
      sessions.push({ agentId: agent, sourcePath: path, sourceProfile: profile, sessionId: s.id, workspacePath: s.cwd,
        project, projectSource: project.projectSource, title, createdAt: s.created, updatedAt: s.updated,
        sizeBytes: Number(s.info.size) + Number(split?.size ?? 0), bodyAvailable: !!first || (split?.size ?? 0n) > 256n * 1024n, archived: false });
    } catch { warning = 'Some Cortex Code session files could not be inspected safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const row of (await this.discoverLocal(roots)).sessions) {
      const project = row.project!, prior = groups.get(project.id);
      groups.set(project.id, { agentId: agent, id: project.id, path: project.path ?? '', displayName: project.displayName, sourceRoot: row.sourceProfile!,
        sourceRoots: roots, existsOnDisk: !!project.path && (prior?.existsOnDisk ?? await isDirectory(project.path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, row.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(row => row.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef): Promise<CanonicalSession> {
    const path = ref.sourcePath;
    if (ref.agentId !== agent || !isAbsolute(path) || normalize(path) !== path || !isCortexSessionFile(path) ||
        ref.sessionId !== basename(path, '.json') || ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(path)) {
      fail('invalid', 'Invalid Cortex Code session reference');
    }
    try {
      const s = await parent(path), history = projectHistory(s.created);
      if (ref.workspacePath !== undefined && ref.workspacePath !== s.cwd) fail('conflict', 'Cortex working directory changed; preview again');
      const hash = createHash('sha256').update('cortex-v1\0').update(s.raw);
      if (s.embedded.length) for (const row of s.embedded) history.add(row);
      else {
        const doc = sidecar(path), before = await checked(doc);
        if (!before) fail('missing', 'Cortex session has no local history');
        const counts = { malformedLines: 0 };
        hash.update('\0split\0');
        for await (const row of rolloutJsonRows(doc, hash, counts, 'Cortex', true)) history.add(row);
        if (revision(before) !== revision(await checked(doc))) fail('conflict', 'Cortex history changed; preview again');
        if (counts.malformedLines) fail('invalid', 'Malformed Cortex split history; preview again after the source settles');
      }
      if (revision(s.info) !== revision(await checked(path))) fail('conflict', 'Cortex source changed; preview again');
      const result = history.result();
      if (s.expected !== undefined && s.expected !== result.count) fail('conflict', 'Cortex history count differs from saved metadata; preview again');
      if (!result.turns.length) fail('missing', 'No readable public user turns in the Cortex session');
      return { sourceAgent: agent, sourceSessionId: s.id, sourcePath: path, sourceHash: hash.digest('hex'), originalCwd: s.cwd,
        title: s.title ?? deriveTitle(result.turns, s.id), createdAt: s.created, updatedAt: s.updated, turns: result.turns,
        compactions: [], changedFiles: result.changedFiles, droppedThinkingCount: result.thinking,
        droppedSystemInjections: result.injections, warnings: [note] };
    } catch (error) {
      if (error instanceof ImporterError) throw error;
      fail('invalid', 'Cortex session could not be read safely');
    }
  }
}
