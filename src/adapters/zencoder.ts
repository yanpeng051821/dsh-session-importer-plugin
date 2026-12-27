import { createHash } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { deriveTitle, extractChangedFiles, normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, ImporterError, type CanonicalSession, type CanonicalStep, type CanonicalToolCall,
  type CanonicalTurn, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import type { RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const agent = 'zencoder', suffix = '.jsonl', MiB = 1024 * 1024;
const note = 'Zencoder observed disk history. Continuation is budgeted from the archive, not a native model window.';
const key = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,180}$/.test(v);
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const label = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && !v.includes('\0');
const pathOf = (v: unknown) => label(v) && isAbsolute(v) ? normalize(v) : undefined;
const fileId = (path: string) => basename(path, suffix);
export const isZencoderSession = (path: string) => path.endsWith(suffix) && key(fileId(path));
const stat = (p: string) => lstat(p, { bigint: true }).catch(error => {
  if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  return undefined;
});
type Info = NonNullable<Awaited<ReturnType<typeof stat>>>;
const revision = (s?: Info) => s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const mtime = (s: Info) => Number(s.mtimeNs / 1_000_000n);

async function* sources(roots: readonly string[]) {
  const seen = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    const info = await stat(root);
    const paths = info?.isFile() ? [root] : info?.isDirectory()
      ? (await readdir(root, { withFileTypes: true })).filter(e => e.isFile()).map(e => join(root, e.name)) : [];
    for (const p of paths) {
      if (seen.has(p) || !isZencoderSession(p) || !(await stat(p))?.isFile() || await realpath(p) !== p) continue;
      seen.add(p);
      yield p;
    }
  }
}

function header(row: RecordData, fallback: number) {
  if (!key(row.id) || row.role !== undefined) fail('invalid', 'Missing Zencoder session header');
  const id = row.id;
  if (row.version != null && row.version !== '1' && row.version !== 1) fail('invalid', 'Unsupported Zencoder session version');
  const parent = ['directContinuation', 'summarizedContinuation', 'summarizationRequest'].includes(row.creationReason)
    && key(row.parentId) && row.parentId !== id ? row.parentId : undefined;
  const updated = normalizeTimestamp(row.updatedAt, fallback);
  return { id, parent, cwd: pathOf(row.workingDirectory ?? row.cwd), created: normalizeTimestamp(row.createdAt, updated), updated,
    title: titleCandidateFromUserText(row.title) };
}

const privateBlock = (b: RecordData) => b.internalOnly === true || b.thought === true || b.thoughtSignature != null ||
  typeof b.tag === 'string' && b.tag !== '' && b.tag !== 'user-input';
const body = (content: unknown, tool = false) => Array.isArray(content) ? content.flatMap(b => {
  if (!object(b) || privateBlock(b) || tool && b.tag || !label(b.text) ||
      !(b.type === 'text' || tool && ['text-file-chunk', 'shell-result'].includes(b.type))) return [];
  const value = portableText(b.text);
  return value.trimStart().startsWith('<system-reminder>') ? [] : [value.trim()];
}).filter(Boolean).join('\n') : '';

function project(created: number) {
  const turns: CanonicalTurn[] = [], changedFiles = new Set<string>(), ids = new Set<string>();
  const pending = new Map<string, { step: CanonicalStep; index: number; call: CanonicalToolCall }>();
  let omitted = 0, thinking = 0, bytes = 0;
  const charge = (value: string) => {
    bytes += Buffer.byteLength(value);
    if (bytes > 64 * MiB) fail('too-large', 'Zencoder public history exceeds 64 MiB');
    return value;
  };
  function add(row: RecordData) {
    if (row.role === 'finish') { pending.clear(); return; }
    if (!['user', 'assistant', 'tool'].includes(row.role) || row.internalOnly === true) { omitted++; return; }
    if (!Array.isArray(row.content)) fail('invalid', 'Invalid Zencoder message content');
    for (const b of row.content) {
      if (!object(b)) fail('invalid', 'Invalid Zencoder message block');
      if (['reasoning', 'thinking', 'redacted_thinking'].includes(b.type)) thinking++;
      else if (privateBlock(b) || b.type === 'skill') omitted++;
    }
    if (row.role === 'user') {
      const text = body(row.content);
      if (text) {
        pending.clear();
        turns.push({ index: turns.length, timestamp: normalizeTimestamp(row.createdAt, created), userText: charge(text), steps: [] });
      }
    } else if (row.role === 'assistant') {
      if (!turns.length) return;
      const step: CanonicalStep = { assistantText: charge(body(row.content)), toolCalls: [], droppedThinkingCount: 0 };
      for (const block of row.content) {
        if (privateBlock(block) || block.type !== 'tool-call' || !label(block.toolCallId) ||
            !label(block.toolName) || !object(block.input)) continue;
        if (ids.has(block.toolCallId)) fail('invalid', 'Duplicate Zencoder tool call ID');
        const call = { callId: block.toolCallId, name: block.toolName, argumentsJson: charge(JSON.stringify(block.input)) };
        pending.set(call.callId, { step, index: step.toolCalls.length, call });
        ids.add(call.callId);
        step.toolCalls.push(call);
        for (const file of extractChangedFiles(call.name, call.argumentsJson)) changedFiles.add(file);
      }
      if (step.assistantText || step.toolCalls.length) turns.at(-1)!.steps.push(step);
    } else {
      for (const block of row.content) {
        if (privateBlock(block) || block.type !== 'tool-result') continue;
        const match = pending.get(block.toolCallId);
        if (!match || label(block.toolName) && block.toolName !== match.call.name || !Array.isArray(block.content)) continue;
        match.step.toolCalls[match.index] = { ...match.call, resultText: charge(body(block.content, true)), isError: block.isError === true };
        pending.delete(match.call.callId);
      }
    }
  }
  return { add, result: () => ({ turns, changedFiles: [...changedFiles], droppedThinkingCount: thinking, droppedSystemInjections: omitted }) };
}

async function read(path: string, catalog = false) {
  const info = await stat(path);
  if (!info?.isFile() || await realpath(path) !== path) fail('invalid', 'Zencoder source must be a regular, non-linked file');
  const hash = createHash('sha256').update('zencoder-v1\0'), counts = { malformedLines: 0 };
  let data: ReturnType<typeof header> | undefined, history: ReturnType<typeof project> | undefined;
  let first: string | undefined, cwd: string | undefined, records = 0, updated = 0;
  for await (const row of rolloutJsonRows(path, hash, counts, 'Zencoder', true)) {
    if (++records > 500_000) fail('too-large', 'Zencoder session exceeds the record limit');
    if (!data) {
      if (counts.malformedLines) fail('invalid', 'Malformed Zencoder session header');
      data = header(row, mtime(info));
      cwd = data.cwd;
      updated = data.updated;
      if (!catalog) history = project(data.created);
      continue;
    }
    if (!label(row.role)) fail('invalid', 'Invalid Zencoder message role');
    updated = Math.max(updated, normalizeTimestamp(row.createdAt, updated));
    if (row.role === 'system' && typeof row.content === 'string' && !cwd) {
      cwd = pathOf(/^Working directory:[ \t]+([^\r\n]+)/m.exec(row.content)?.[1]?.trim());
    }
    if (row.role === 'user' && row.internalOnly !== true && !first) first = body(row.content) || undefined;
    history?.add(row);
    if (catalog && (first && cwd || records >= 64)) break;
  }
  if (!data) fail('invalid', 'Missing Zencoder session header');
  if (counts.malformedLines) fail('invalid', 'Malformed Zencoder transcript; preview again after the source settles');
  if (revision(info) !== revision(await stat(path)) || await realpath(path) !== path) fail('conflict', 'Zencoder source changed; preview again');
  return { ...data, first, cwd, updated, size: Number(info.size), hasUnreadRecords: catalog && records >= 64,
    hash: hash.digest('hex'), history: history?.result() };
}

export class ZencoderAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'Zencoder';
  readonly vendor = 'Zencoder';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const candidates = await resolveExistingRoots([process.env.ZENCODER_DIR ?? '', join(homedir(), '.zencoder/sessions'), ...overrides], true);
    const roots = [];
    for (const root of candidates) for await (const _ of sources([root])) { roots.push(root); break; }
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    try {
      for await (const path of sources(roots)) try {
        const data = await read(path, true), profile = dirname(path);
        const project = data.cwd ? localProject(agent, 'cwd', JSON.stringify([profile, data.cwd]), data.cwd) :
          localProject(agent, 'fallback', profile, null, basename(profile) || 'Zencoder');
        sessions.push({ agentId: agent, sourcePath: path, sourceProfile: profile, sessionId: data.id, workspacePath: data.cwd,
          title: data.title ?? titleCandidateFromUserText(data.first) ?? data.id, createdAt: data.created, updatedAt: data.updated,
          sizeBytes: data.size, bodyAvailable: !!data.first || data.hasUnreadRecords, archived: false, project, projectSource: project.projectSource,
          parentSessionId: data.parent, relation: data.parent ? 'child' : undefined });
      } catch { warning = 'Some Zencoder transcripts could not be inspected safely.'; }
    } catch { warning = 'Some Zencoder directories could not be inspected safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const item of (await this.discoverLocal(roots)).sessions) {
      const p = item.project!, prior = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.path ?? '', displayName: p.displayName, sourceRoot: item.sourceProfile!,
        sourceRoots: roots, existsOnDisk: !!p.path && (prior?.existsOnDisk ?? await isDirectory(p.path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, item.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef): Promise<CanonicalSession> {
    const path = ref.sourcePath;
    if (ref.agentId !== agent || !isAbsolute(path) || normalize(path) !== path || !isZencoderSession(path) ||
        !key(ref.sessionId) || ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(path)) {
      fail('invalid', 'Invalid Zencoder session reference');
    }
    try {
      const data = await read(path);
      if (ref.sessionId !== data.id) fail('conflict', 'Zencoder selected session and transcript header identities disagree');
      if (ref.workspacePath !== undefined && ref.workspacePath !== data.cwd) fail('conflict', 'Zencoder workspace changed; preview again');
      if (!data.history?.turns.length) fail('missing', 'No readable public user turns in the Zencoder transcript');
      return { ...data.history, sourceAgent: agent, sourcePath: path, sourceSessionId: data.id, sourceHash: data.hash,
        title: data.title ?? deriveTitle(data.history.turns, data.id), originalCwd: data.cwd, createdAt: data.created, updatedAt: data.updated,
        compactions: [], warnings: [note], parentSessionId: data.parent, relation: data.parent ? 'child' : undefined };
    } catch (error) {
      if (error instanceof ImporterError) throw error;
      fail('invalid', 'Zencoder transcript could not be read safely');
    }
  }
}
