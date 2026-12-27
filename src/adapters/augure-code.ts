import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, ImporterError, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { isDirectory, readHeadLines, resolveExistingRoots, walkFiles } from './utils.ts';

const agent = 'augure-code';
const filename = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.jsonl$/i;
const note = 'Augure Code rollout archive. Its native model window is unverified; DSH uses a bounded excerpt.';
const maxProjectionBytes = 64 * 1024 * 1024;
const record = (value: unknown): value is RecordData => !!value && typeof value === 'object' && !Array.isArray(value);
const nonempty = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && !value.includes('\0');
const boundary = new Set(['task_started', 'task_complete', 'turn_started', 'turn_complete', 'turn_aborted']);

export const isAugureCodeRollout = (path: string) => filename.test(basename(path));

function profileOf(path: string) {
  for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) {
    if (basename(dir) === 'sessions') return dirname(dir);
  }
  return dirname(path);
}

function parseMetadata(row: RecordData | undefined, sessionId: string) {
  if (row?.type !== 'session_meta' || !record(row.payload) || row.payload.id !== sessionId) {
    fail('conflict', 'Augure Code rollout identity changed or does not match the filename');
  }
  const payload = row.payload;
  const workspacePath = nonempty(payload.cwd) && isAbsolute(payload.cwd) ? payload.cwd : undefined;
  return {
    workspacePath,
    title: titleCandidateFromUserText(payload.thread_name) ?? titleCandidateFromUserText(payload.title),
    created: payload.timestamp ?? row.timestamp,
  };
}

function publicText(content: unknown) {
  return portableText(Array.isArray(content) ? content.filter(block => record(block) && !block.thought && !block.thoughtSignature &&
    ['text', 'input_text', 'output_text'].includes(block.type) && typeof block.text === 'string') : content);
}

function publicMessage(row: RecordData) {
  const p = row.payload;
  if (!record(p)) return;
  const echo = row.type === 'event_msg';
  const role = echo ? (p.type === 'user_message' ? 'user' : p.type === 'agent_message' ? 'assistant' : undefined) :
    row.type === 'response_item' && p.type === 'message' ? p.role : undefined;
  if (role !== 'user' && role !== 'assistant') return;
  const content = publicText(echo ? p.message : p.content);
  if (content.trim()) return { role, content, timestamp: row.timestamp };
}

async function *sources(roots: readonly string[]) {
  const seen = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    const info = await lstat(root);
    const scoped = join(root, 'sessions');
    const directory = basename(root) !== 'sessions' && (await lstat(scoped).catch(() => undefined))?.isDirectory() ? scoped : root;
    const paths = info.isFile() ? (isAugureCodeRollout(root) ? [root] : []) : await walkFiles(directory, isAugureCodeRollout, 3);
    for (const path of paths) if (!seen.has(path)) { seen.add(path); yield path; }
  }
}

function revision(file: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) {
  return `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`;
}

async function readArchive(path: string, sessionId: string) {
  const before = await lstat(path, { bigint: true });
  if (!before.isFile()) fail('invalid', 'Augure Code requires a regular rollout file');
  const hash = createHash('sha256'), counts = { malformedLines: 0 };
  let metadata: ReturnType<typeof parseMetadata> | undefined;
  let updated = 0, sawPrompt = false, projectionBytes = 0;
  const rows: RecordData[] = [], scope: { row: RecordData; echoKey?: string }[] = [];
  const nativeMessages = new Map<string, number>();
  const seenCalls = new Set<string>(), pending = new Map<string, string>();
  const add = (row: RecordData, echoKey?: string) => {
    projectionBytes += Buffer.byteLength(JSON.stringify(row));
    if (projectionBytes > maxProjectionBytes) fail('too-large', 'Augure Code public projection exceeds 64 MiB; no partial history was imported');
    scope.push({ row, echoKey });
  };
  const flush = () => {
    for (const { row, echoKey } of scope) {
      const echoes = echoKey ? nativeMessages.get(echoKey) ?? 0 : 0;
      if (echoKey && echoes) { nativeMessages.set(echoKey, echoes - 1); continue; }
      if (row.role === 'user') sawPrompt = true;
      if (sawPrompt) rows.push(row);
    }
    scope.length = 0;
    nativeMessages.clear();
  };
  for await (const raw of rolloutJsonRows(path, hash, counts, 'Augure Code', true)) {
    if (counts.malformedLines) fail('invalid', 'Malformed Augure Code rollout');
    updated = Math.max(updated, normalizeTimestamp(raw.timestamp, 0));
    if (!metadata || raw.type === 'session_meta') {
      const incoming = parseMetadata(raw, sessionId);
      if (metadata) fail('invalid', 'Duplicate Augure Code session header');
      metadata = incoming;
      continue;
    }
    const p = raw.payload;
    if (!record(p)) fail('invalid', 'Malformed Augure Code rollout record');
    if (raw.type === 'history_mutation' || raw.type === 'event_msg' && p.type === 'thread_rolled_back') {
      fail('invalid', 'Augure Code has an unsupported history mutation');
    }
    if (raw.type === 'compacted' || raw.type === 'turn_context' || raw.type === 'event_msg' && boundary.has(p.type)) flush();
    const message = publicMessage(raw);
    if (message) {
      // Match mirrored event/response records within one turn, not across repeated prompts.
      const key = `${message.role}:${createHash('sha256').update(message.content.trim()).digest('hex')}`;
      if (raw.type === 'event_msg') add(message, key);
      else {
        nativeMessages.set(key, 1 + (nativeMessages.get(key) ?? 0));
        add(message);
      }
    } else if (raw.type === 'response_item' && nonempty(p.call_id)) {
      if (['function_call', 'custom_tool_call'].includes(p.type) && nonempty(p.name)) {
        const args = p.type === 'function_call' ? (typeof p.arguments === 'string' ? p.arguments : undefined) :
          (typeof p.input === 'string' ? JSON.stringify({ input: p.input }) : undefined);
        if (args === undefined) continue;
        if (seenCalls.has(p.call_id)) fail('invalid', 'Duplicate Augure Code tool call ID');
        seenCalls.add(p.call_id);
        pending.set(p.call_id, `${p.type}_output`);
        add({ role: 'assistant', timestamp: raw.timestamp,
          tool_calls: [{ type: 'function', id: p.call_id, function: { name: p.name, arguments: args } }] });
      } else if (pending.get(p.call_id) === p.type &&
        (typeof p.output === 'string' || Array.isArray(p.output) && publicText(p.output).trim())) {
        pending.delete(p.call_id);
        add({ role: 'tool', timestamp: raw.timestamp, toolCallId: p.call_id,
          content: publicText(p.output), isError: p.is_error === true });
      }
    }
  }
  if (counts.malformedLines || !metadata) fail('invalid', 'Malformed Augure Code rollout');
  if (revision(await lstat(path, { bigint: true })) !== revision(before)) fail('conflict', 'Augure Code rollout changed while reading; preview again');
  flush();
  if (!sawPrompt) fail('missing', 'Augure Code has no readable user messages');
  return { metadata, rows, created: Math.round(Number(before.birthtimeMs)),
    updated: Math.max(updated, Math.round(Number(before.mtimeMs))), hash: hash.digest('hex') };
}

export class AugureCodeAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'Augure Code';
  readonly vendor = 'Augure';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const candidates = await resolveExistingRoots([process.env.AUGURE_CODE_SESSIONS_DIR ?? '', join(homedir(), '.augure', 'sessions'), ...overrides], true);
    const roots = [];
    for (const root of candidates) if ((await this.discoverLocal([root], true)).sessions.length) roots.push(root);
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[], first = false) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for await (const path of sources(roots)) try {
      const sessionId = filename.exec(basename(path))![1]!, sourceProfile = profileOf(path);
      const info = await lstat(path);
      if (!info.isFile()) continue;
      const head = await readHeadLines(path);
      const meta = parseMetadata(JSON.parse(head[0] ?? 'null') as RecordData, sessionId);
      let prompt: string | undefined;
      for (const line of head.slice(1)) try {
        const m = publicMessage(JSON.parse(line));
        if (m?.role === 'user') { prompt = m.content; break; }
      } catch { /* Ignore an incomplete line at the end of the bounded peek. */ }
      const source = meta.workspacePath ? 'cwd' : 'fallback';
      const project = localProject(agent, source, JSON.stringify([sourceProfile, meta.workspacePath ?? null]), meta.workspacePath ?? null,
        meta.workspacePath ? undefined : basename(sourceProfile));
      const bodyAvailable = !!prompt || head.length === 40 || info.size > 128 * 1024;
      if (first && !prompt) continue;
      sessions.push({ agentId: agent, sourcePath: path, sourceProfile, sessionId, workspacePath: meta.workspacePath,
        project, projectSource: project.projectSource, title: meta.title ?? titleCandidateFromUserText(prompt) ?? sessionId,
        createdAt: normalizeTimestamp(meta.created, Math.round(info.birthtimeMs)), updatedAt: Math.round(info.mtimeMs),
        sizeBytes: info.size, archived: false, bodyAvailable });
      if (first) break;
    } catch { warning ??= 'An Augure Code rollout could not be inspected.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, prior = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.path ?? p.id, displayName: p.displayName, sourceRoot: s.sourceProfile!,
        sourceRoots: roots, existsOnDisk: !!p.path && (prior?.existsOnDisk ?? await isDirectory(p.path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, s.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions.filter(s => s.project?.id === workspace.id)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath;
    if (ref.agentId !== agent || !isAbsolute(path) || normalize(path) !== path || filename.exec(basename(path))?.[1] !== ref.sessionId ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== profileOf(path)) fail('invalid', 'Invalid Augure Code session reference');
    try {
      const { metadata, rows, created, updated, hash } = await readArchive(path, ref.sessionId);
      if (ref.workspacePath !== undefined && ref.workspacePath !== metadata.workspacePath) fail('conflict', 'Augure Code workspace changed; preview again');
      return await sessionFromRecords({ agent, id: ref.sessionId, path, cwd: metadata.workspacePath, title: metadata.title,
        created: normalizeTimestamp(metadata.created, created), updated, rows, warnings: [note], sourceHash: hash });
    } catch (error) {
      if (error instanceof ImporterError) throw error;
      fail('invalid', 'Augure Code rollout could not be read safely');
    }
  }
}
