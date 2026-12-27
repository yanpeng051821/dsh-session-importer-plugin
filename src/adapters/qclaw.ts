import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, ImporterError, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { isDirectory, readHeadLines, resolveExistingRoots } from './utils.ts';

const agent = 'qclaw';
const note = 'QClaw public branch archive. The native model window is not verified.';
const filename = /^([a-z0-9_-]+)\.jsonl(?:\.(full\.bak|(?:deleted|reset)\.\d{4}-\d{2}-\d{2}T[0-9:.+-]+Z?))?$/i;
const record = (x: unknown): x is RecordData => !!x && typeof x === 'object' && !Array.isArray(x);
const id = (x: unknown): x is string => typeof x === 'string' && !!x.trim() && !x.includes('\0');
const revision = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

export const isQClawSessionPath = (path: string) => basename(dirname(path)) === 'sessions' && filename.test(basename(path));
const archiveOf = (path: string) => !!filename.exec(basename(path))?.[2];
const profileOf = (path: string) => dirname(dirname(path));
const gatewayDate = /^\[(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?(?: [A-Z]+(?:[+-]\d{1,2}(?::\d{2})?)?)?\](?:\s+|$)/i;
const inboundMetadata = /^(?:Conversation info|Sender|Forwarded message context|Location|Structured object) \(untrusted metadata\):[ \t]*\r?\n```json[ \t]*\r?\n[\s\S]*?^```[ \t]*(?:\r?\n|$)/gm;

function userText(raw: string) {
  // The exact gateway labels distinguish its JSON envelopes from a user's code fence.
  const text = raw.replace(inboundMetadata, '');
  return (text !== raw ? text.replace(/^(?:\s*System:[^\r\n]*(?:\r?\n|$))+/, '') : text)
    .trimStart().replace(gatewayDate, '');
}

function header(row: unknown) {
  if (!record(row) || row.type !== 'session' || row.version !== 3 || !id(row.id)) fail('invalid', 'Unsupported QClaw session header');
  return { sessionId: row.id, cwd: id(row.cwd) && isAbsolute(row.cwd) ? row.cwd : undefined,
    timestamp: row.timestamp, title: titleCandidateFromUserText(row.title) };
}

type IndexEntry = { title: string; updated: number };
async function readIndex(directory: string) {
  const index = new Map<string, IndexEntry>();
  const file = join(directory, 'sessions.json');
  let handle;
  try { handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return index;
    throw error;
  }
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.size > 32n * 1024n * 1024n) fail('invalid', 'Unsupported QClaw index file');
    const bytes = Buffer.alloc(Number(info.size));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const stamp = revision(info);
    if (bytesRead !== bytes.length || revision(await lstat(file, { bigint: true })) !== stamp) {
      fail('conflict', 'QClaw index changed while reading; preview again');
    }
    const entries: unknown = JSON.parse(bytes.toString('utf8'));
    if (!record(entries)) fail('invalid', 'Invalid QClaw index');
    for (const entry of Object.values(entries)) {
      if (!record(entry) || !id(entry.sessionId) || !id(entry.sessionFile) || !isAbsolute(entry.sessionFile) ||
        dirname(entry.sessionFile) !== directory || !isQClawSessionPath(entry.sessionFile) || archiveOf(entry.sessionFile) ||
        basename(entry.sessionFile) !== `${entry.sessionId}.jsonl`) continue;
      const title = titleCandidateFromUserText(entry.displayName) ?? titleCandidateFromUserText(entry.label) ?? titleCandidateFromUserText(entry.title) ?? '';
      const updated = normalizeTimestamp(entry.updatedAt, 0);
      const previous = index.get(entry.sessionId);
      if (!previous || updated > previous.updated || (updated === previous.updated && !previous.title && title)) {
        index.set(entry.sessionId, { title, updated });
      }
    }
    return index;
  } finally { await handle.close(); }
}

async function *sources(roots: readonly string[]) {
  const seen = new Set<string>();
  const entries = (dir: string) => readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const root of await resolveExistingRoots(roots, true)) {
    if (isQClawSessionPath(root)) {
      if (!seen.has(root)) { seen.add(root); yield root; }
      continue;
    }
    const dirs = [];
    if (basename(root) === 'sessions') dirs.push(root);
    else if (await isDirectory(join(root, 'sessions'))) dirs.push(join(root, 'sessions'));
    else {
      const container = await isDirectory(join(root, 'agents')) ? join(root, 'agents') : root;
      for (const profile of await entries(container)) if (profile.isDirectory()) dirs.push(join(container, profile.name, 'sessions'));
    }
    for (const directory of dirs) {
      if (!(await lstat(directory).catch(() => undefined))?.isDirectory()) continue;
      for (const entry of await entries(directory)) {
        const path = join(directory, entry.name);
        if (entry.isFile() && isQClawSessionPath(path) && !seen.has(path)) { seen.add(path); yield path; }
      }
    }
  }
}

function textOf(content: unknown, tool = false) {
  if (Array.isArray(content)) {
    return portableText(content.filter(b => record(b) && !b.thought && !b.thoughtSignature &&
      (b.type === 'text' || tool && b.type === 'toolResult') && typeof b.text === 'string')
      .map(b => ({ type: 'text', text: b.text })));
  }
  return portableText(content);
}

function projectMessage(row: RecordData): RecordData | undefined {
  const msg = row.message;
  if (row.type !== 'message' || !record(msg) || msg.excludeFromContext === true) return;
  const timestamp = msg.timestamp ?? row.timestamp;
  if (msg.role === 'user') {
    const content = userText(textOf(msg.content));
    if (content.trim()) return { role: 'user', content, timestamp };
  } else if (msg.role === 'assistant') {
    const content = textOf(msg.content);
    const calls = Array.isArray(msg.content) ? msg.content.flatMap(part => {
      if (!record(part) || !['toolCall', 'tool_use'].includes(part.type) || !id(part.id) || !id(part.name)) return [];
      const arguments_ = part.arguments ?? part.input;
      if (!record(arguments_)) return [];
      return [{ type: 'function', id: part.id, function: { name: part.name, arguments: arguments_ } }];
    }) : [];
    if (content.trim() || calls.length) return { role: 'assistant', content, timestamp, tool_calls: calls };
  } else if (msg.role === 'toolResult' && id(msg.toolCallId)) {
    return { role: 'tool', toolCallId: msg.toolCallId, toolName: msg.toolName, timestamp,
      content: textOf(msg.content, true), isError: msg.isError === true };
  }
}

type Node = { parent: string | null | undefined; message?: RecordData };
function branchOf(entries: Map<string, Node>, hasParents: boolean) {
  if (!hasParents) return [...entries.values()];
  // Every parent was checked against earlier records, so the last entry selects an acyclic path.
  let leaf: Node | undefined;
  for (const entry of entries.values()) leaf = entry;
  const path: Node[] = [];
  while (leaf) {
    path.push(leaf);
    leaf = leaf.parent === null ? undefined : entries.get(leaf.parent!);
  }
  return path.reverse();
}

function pairTools(branch: Node[]) {
  const rows: RecordData[] = [], pending = new Map<string, string>(), seen = new Set<string>();
  let sawUser = false;
  for (const { message: row } of branch) {
    if (!row) continue;
    if (row.role === 'user') sawUser = true;
    if (!sawUser) continue;
    for (const call of row.tool_calls ?? []) {
      if (seen.has(call.id)) fail('invalid', 'Duplicate QClaw tool call ID');
      seen.add(call.id); pending.set(call.id, call.function.name);
    }
    if (row.role === 'tool') {
      const name = pending.get(row.toolCallId);
      if (!name || id(row.toolName) && name !== row.toolName) continue;
      pending.delete(row.toolCallId);
    }
    rows.push(row);
  }
  if (!sawUser) fail('missing', 'No readable user turns in the QClaw journal');
  return rows;
}

async function readLog(path: string, expected: string) {
  const before = await lstat(path, { bigint: true });
  if (!before.isFile()) fail('invalid', 'QClaw requires a regular journal file');
  const hash = createHash('sha256'), counts = { malformedLines: 0 }, entries = new Map<string, Node>();
  let meta: ReturnType<typeof header> | undefined, hasParents = false, missingParents = false;
  let updated = Math.round(Number(before.mtimeMs)), projectedBytes = 0;
  for await (const row of rolloutJsonRows(path, hash, counts, 'QClaw', true)) {
    if (counts.malformedLines) fail('invalid', 'Malformed QClaw journal');
    if (!meta) {
      meta = header(row);
      if (meta.sessionId !== expected) fail('conflict', 'QClaw journal identity changed');
      continue;
    }
    if (row.type === 'session') fail('conflict', 'QClaw journal identity changed');
    if (row.supersedesEntryId !== undefined || ['reset', 'leaf', 'context_edit'].includes(String(row.type))) {
      fail('invalid', 'Unsupported QClaw history mutation');
    }
    const entryId = row.id, parent = row.parentId;
    if (!id(entryId) || entries.has(entryId) ||
        parent !== undefined && parent !== null && (!id(parent) || !entries.has(parent))) fail('invalid', 'Invalid QClaw parent chain');
    if (parent === undefined) missingParents = true;
    else hasParents = true;
    const message = projectMessage(row);
    projectedBytes += Buffer.byteLength(entryId) + (message ? Buffer.byteLength(JSON.stringify(message)) : 0) + 128;
    if (projectedBytes > 64 * 1024 * 1024) fail('too-large', 'QClaw public projection exceeds 64 MiB; no partial history was imported');
    entries.set(entryId, { parent: parent as Node['parent'], message });
    updated = Math.max(updated, normalizeTimestamp(row.timestamp, 0));
  }
  if (counts.malformedLines || !meta) fail('invalid', 'Malformed QClaw journal');
  if (hasParents && missingParents) fail('invalid', 'Mixed linked and unlinked QClaw parent chain');
  if (revision(await lstat(path, { bigint: true })) !== revision(before)) fail('conflict', 'QClaw journal changed while reading; preview again');
  return { rows: pairTools(branchOf(entries, hasParents)), hash, meta, updated,
    created: Math.round(Number(before.birthtimeMs)) };
}

export class QClawAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'QClaw';
  readonly vendor = 'Tencent';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const candidates = await resolveExistingRoots([process.env.QCLAW_DIR ?? '', join(homedir(), '.qclaw', 'agents'), ...overrides], true);
    const roots = [];
    for (const root of candidates) if ((await this.discoverLocal([root], true)).sessions.length) roots.push(root);
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[], first = false) {
    const sessions: DiscoveredSession[] = [], indexes = new Map<string, Promise<Awaited<ReturnType<typeof readIndex>> | undefined>>();
    let warning: string | undefined;
    for await (const path of sources(roots)) try {
      const info = await lstat(path);
      if (!info.isFile()) continue;
      const head = await readHeadLines(path), meta = header(JSON.parse(head[0] ?? 'null'));
      let prompt: string | undefined;
      for (const line of head.slice(1)) try {
        const message = projectMessage(JSON.parse(line));
        if (message?.role === 'user') { prompt = message.content; break; }
      } catch { /* The last line of the bounded peek may be incomplete. */ }
      const sourceProfile = profileOf(path), archived = archiveOf(path);
      const bodyAvailable = !!prompt || head.length === 40 || info.size > 128 * 1024;
      if (first && !prompt) continue;
      const projectSource = meta.cwd ? 'cwd' : 'fallback';
      const project = localProject(agent, projectSource, JSON.stringify([sourceProfile, meta.cwd ?? null]), meta.cwd ?? null,
        meta.cwd ? undefined : basename(sourceProfile));
      let indexed: IndexEntry | undefined;
      if (!archived) {
        const dir = dirname(path);
        if (!indexes.has(dir)) indexes.set(dir, readIndex(dir).catch(() => {
          warning ??= 'A QClaw index could not be inspected; using journal titles.';
          return undefined;
        }));
        if (basename(path) === `${meta.sessionId}.jsonl`) indexed = (await indexes.get(dir))?.get(meta.sessionId);
      }
      sessions.push({ agentId: agent, sessionId: meta.sessionId, sourcePath: path, sourceProfile, archived, bodyAvailable,
        project, projectSource, workspacePath: meta.cwd, title: indexed?.title || meta.title || titleCandidateFromUserText(prompt) || meta.sessionId,
        createdAt: normalizeTimestamp(meta.timestamp, Math.round(info.birthtimeMs)), updatedAt: Math.max(Math.round(info.mtimeMs), indexed?.updated ?? 0),
        sizeBytes: info.size });
      if (first) break;
    } catch { warning ??= 'A QClaw journal could not be inspected.'; }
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
    if (ref.agentId !== agent || !isAbsolute(path) || normalize(path) !== path || !isQClawSessionPath(path) ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== profileOf(path)) fail('invalid', 'Invalid QClaw session reference');
    try {
      const { rows, meta, hash, created, updated } = await readLog(path, ref.sessionId);
      if (ref.workspacePath !== undefined && ref.workspacePath !== meta.cwd) fail('conflict', 'QClaw workspace changed; preview again');
      let indexed: IndexEntry | undefined;
      const warnings = [note];
      if (basename(path) === `${ref.sessionId}.jsonl`) {
        try { indexed = (await readIndex(dirname(path))).get(ref.sessionId); }
        catch (error) {
          if (error instanceof ImporterError && error.code === 'conflict') throw error;
          warnings.push('The QClaw index could not be read safely; using the journal title.');
        }
      }
      hash.update('\0qclaw-selected-index\0').update(JSON.stringify(indexed ?? null));
      return await sessionFromRecords({ agent, id: ref.sessionId, path, cwd: meta.cwd, title: indexed?.title || meta.title,
        created: normalizeTimestamp(meta.timestamp, created), updated: Math.max(updated, indexed?.updated ?? 0), rows, warnings, sourceHash: hash.digest('hex') });
    } catch (error) {
      if (error instanceof ImporterError) throw error;
      fail('invalid', 'QClaw journal could not be read safely');
    }
  }
}
