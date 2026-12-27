import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import Assembler from 'stream-json/assembler.js';
import type { Token } from 'stream-json/parser.js';
import { fail, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { cleanTitleText, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { scanJsonArray } from './export-json-array.ts';
import { editorStorageRoots, home } from './file-adapter.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { isDirectory, resolveExistingRoots, walkFiles } from './utils.ts';

const agent = 'amp', name = 'Amp';
const note = 'Amp thread JSON archive; saved summary evidence does not establish a native continuation window.';
const threadName = /^T-[a-z0-9_-]{1,128}$/i;
export const isAmpJsonPath = (path: string) => /\.json$/i.test(path);
const threadFileId = (path: string) => basename(path).replace(/\.json$/i, '');
const nativeThreadPath = (path: string) => path.split(sep).slice(0, -1).some(part => /^threads3?$/.test(part)) && threadName.test(threadFileId(path));
const stat = (path: string) => lstat(path, { bigint: true }).catch(error => {
  if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  return undefined;
});
const stamp = (s: Awaited<ReturnType<typeof stat>>) => s && `${s.dev}:${s.ino}:${s.size}:${s.ctimeNs}:${s.mtimeNs}`;
const boundedFields = new Set(['id', 'v', 'created', 'createdAt', 'updated', 'updatedAt', 'title', 'env']);
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const titleOf = (v: unknown) => typeof v === 'string' ? truncateTitle(cleanTitleText(v)) : '';

/** Stream messages; assemble only bounded, opted-in envelope properties. */
async function *selectMessages(source: AsyncIterable<Token>, fields: RecordData) {
  let depth = 0, opened = false, pending: string | undefined, messages = false, inside = false;
  let assembler: Assembler | undefined, count = 0, chars = 0;
  const seen = new Set<string>();
  for await (const token of source) {
    const { name } = token;
    if (!opened) {
      if (name !== 'startObject') fail('invalid', 'Invalid Amp thread envelope');
      opened = true;
      depth++;
      continue;
    }
    if (!inside && !assembler && depth === 1 && name === 'keyValue') {
      pending = token.value === 'messages' || boundedFields.has(token.value) ? token.value : undefined;
      if (pending) {
        if (seen.has(pending)) fail('invalid', 'Duplicate Amp thread field');
        seen.add(pending);
      }
      continue;
    }
    if (pending === 'messages') {
      if (name !== 'startArray') fail('invalid', 'Amp thread messages must be an array');
      messages = inside = true;
      pending = undefined;
    } else if (pending && !assembler) {
      assembler = new Assembler();
      count = chars = 0;
    }
    if (assembler) {
      if (++count > 50_000 || 'value' in token && typeof token.value === 'string' && (chars += token.value.length) > 1024 * 1024) {
        fail('too-large', 'Amp thread metadata exceeds its projection limit');
      }
      assembler.consume(token);
      if (assembler.done) {
        fields[pending!] = assembler.current;
        assembler = undefined;
        pending = undefined;
      }
    }
    if (inside) yield token;
    if (name === 'startArray' || name === 'startObject') depth++;
    if (name === 'endArray' || name === 'endObject') depth--;
    if (inside && depth === 1) inside = false;
  }
  if (!messages) fail('invalid', 'Missing Amp thread messages');
}

function workspace(env: unknown) {
  const initial = object(env) && object(env.initial) ? env.initial : undefined;
  const cwd = (value: unknown) => typeof value === 'string' && isAbsolute(value) && !value.includes('\0') ? normalize(value) : undefined;
  const trees = (Array.isArray(initial?.trees) ? initial.trees : []).filter(object);
  const treeNames = [...new Set(trees.map(tree => titleOf(tree.displayName)).filter(Boolean))].sort();
  const roots = new Set<string>();
  let unmapped = false;
  for (const tree of trees) {
    const uri = tree.uri;
    const candidate = typeof uri === 'string' ? uri : object(uri) && (uri.scheme === undefined || uri.scheme === 'file') ? uri.fsPath ?? uri.path : undefined;
    let local: string | undefined;
    if (typeof candidate === 'string') try {
      local = cwd(candidate.startsWith('file:') ? fileURLToPath(candidate) : candidate);
    } catch { /* Invalid or remote URI is not a local project path. */ }
    if (local) roots.add(local);
    else if (titleOf(tree.displayName) || typeof candidate === 'string' && !candidate.startsWith('file:') || object(uri) && uri.scheme !== 'file') unmapped = true;
  }
  const path = cwd(initial?.cwd) ?? (!unmapped && roots.size === 1 ? [...roots][0] : undefined);
  return { cwd: path, treeNames, roots: [...roots].sort() };
}

const terminal = new Set(['done', 'error', 'cancelled', 'rejected-by-user']);
const isThinking = (block: RecordData) => ['thinking', 'redacted_thinking', 'reasoning', 'thought'].includes(block.type) ||
  block.thought === true || Object.hasOwn(block, 'thoughtSignature') || Object.hasOwn(block, 'signature');
const sentAt = (row: RecordData): unknown => (object(row.meta) ? row.meta.sentAt : undefined) ?? row.timestamp;

function archiveMessage(row: RecordData) {
  const timestamp = sentAt(row);
  const blocks = Array.isArray(row.content) ? row.content.filter(object) : [];
  if (row.role === 'info') return { rows: blocks.flatMap(block =>
    block.type === 'summary' && block.summary?.type === 'message' && typeof block.summary.summary === 'string' && block.summary.summary.trim()
      ? [{ type: 'compaction', summary: block.summary.summary, sourceBoundary: true, timestamp }] : []), dropped: 0, prompt: '' };
  if (row.role !== 'user' && row.role !== 'assistant') {
    return { rows: [], dropped: 0, prompt: '', internal: ['system', 'developer'].includes(row.role) };
  }
  let dropped = 0;
  const content: RecordData[] = [];
  const values = typeof row.content === 'string' ? [{ type: 'text', text: row.content }] : blocks;
  for (const block of values) {
    if (isThinking(block)) { dropped++; continue; }
    if (block.type === 'text' && typeof block.text === 'string') {
      const text = portableText(block.text);
      if (text.trim()) content.push({ type: 'text', text });
    } else if (row.role === 'assistant' && block.type === 'tool_use' && block.complete !== false &&
      typeof block.id === 'string' && block.id && typeof block.name === 'string' && block.name && object(block.input)) {
      content.push({ type: 'tool_use', id: block.id, name: block.name, input: block.input });
    } else if (row.role === 'user' && block.type === 'tool_result') {
      const id = block.toolUseID ?? block.tool_use_id ?? block.tool_useId;
      if (typeof id !== 'string' || !id) continue;
      const status = block.status ?? block.run?.status;
      if (status != null && !terminal.has(status)) continue;
      const candidates = [block.output, block.run?.result, block.content];
      if (status != null) candidates.push(block.run?.progress?.output, block.run?.progress);
      const value = candidates.find(v => typeof v === 'string' || Array.isArray(v));
      if (value === undefined && status == null && block.run?.result?.success !== false) continue;
      content.push({ type: 'tool_result', tool_use_id: id, content: portableText(value),
        is_error: block.is_error === true || block.isError === true || block.run?.result?.success === false ||
          (status != null && status !== 'done') });
    }
  }
  return { rows: content.length ? [{ role: row.role, content, timestamp }] : [],
    dropped, prompt: row.role === 'user' ? portableText(content) : '' };
}

async function readThread(path: string, keep = false) {
  const before = await stat(path);
  if (!before?.isFile() || !isAmpJsonPath(path)) fail('invalid', 'Amp requires a regular thread JSON file');
  if (before.size > 512n * 1024n * 1024n) fail('too-large', 'Amp thread exceeds its scan limit');
  const fields: RecordData = {}, rows: RecordData[] = [];
  let first: string | undefined, users = 0, count = 0, bytes = 0, last = 0, dropped = 0, internal = 0;
  const digest = keep ? createHash('sha256') : undefined;
  await scanJsonArray(path, row => {
    if (++count > 250_000) fail('too-large', 'Amp thread exceeds its message limit');
    const archive = archiveMessage(row);
    if (archive.prompt.trim()) { users++; first ||= titleCandidateFromUserText(archive.prompt); }
    last = Math.max(last, normalizeTimestamp(sentAt(row), 0));
    dropped += archive.dropped;
    internal += archive.internal ? 1 : 0;
    for (const record of archive.rows) {
      bytes += Buffer.byteLength(JSON.stringify(record));
      if (bytes > 64 * 1024 * 1024) fail('too-large', 'Amp public history exceeds its projection limit');
      if (keep) rows.push(record);
    }
  }, source => selectMessages(source, fields), true, digest ? chunk => { digest.update(chunk); } : undefined);
  if (stamp(await stat(path)) !== stamp(before)) fail('conflict', 'Amp thread changed while reading; preview again');
  if (![undefined, 0, 1].includes(fields.v)) fail('invalid', 'Unsupported Amp thread version');
  const native = nativeThreadPath(path) ? threadFileId(path) : undefined, id = fields.id ?? native;
  if (typeof id !== 'string' || !threadName.test(id)) fail('invalid', 'Amp export has no valid thread identity');
  if (native && native !== id) fail('conflict', 'Amp thread ID does not match its native filename');
  const project = workspace(fields.env);
  return { id, ...project, title: titleOf(fields.title) || first || id,
    created: normalizeTimestamp(fields.createdAt ?? fields.created, Math.floor(Number(before.birthtimeMs))),
    updated: normalizeTimestamp(fields.updatedAt ?? fields.updated, last || Math.floor(Number(before.mtimeMs))),
    sizeBytes: Number(before.size), rows, users, dropped, internal, sourceHash: digest?.digest('hex') };
}

function describe(path: string, thread: Awaited<ReturnType<typeof readThread>>): DiscoveredSession {
  const profile = dirname(path), cwd = thread.cwd;
  const project = localProject(agent, cwd ? 'cwd' : 'fallback', JSON.stringify([profile, cwd ?? [thread.roots, thread.treeNames]]),
    cwd ?? null, thread.treeNames.join(' + ') || (cwd ? undefined : 'Amp Threads'));
  return { agentId: agent, sessionId: thread.id, sourcePath: path, sourceProfile: profile, workspacePath: cwd, project,
    projectSource: project.projectSource, title: thread.title, createdAt: thread.created, updatedAt: thread.updated, archived: false,
    sizeBytes: thread.sizeBytes, bodyAvailable: thread.users > 0, estimatedTurns: thread.users };
}

export class AmpAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = name;
  readonly vendor = 'Sourcegraph';
  readonly storageKind = 'json' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const roots = await resolveExistingRoots([process.env.AMP_HOME ?? '', process.env.AMP_DATA_HOME ?? '',
      join(process.env.XDG_DATA_HOME || home('.local/share'), 'amp'), ...editorStorageRoots('sourcegraph.amp'), ...overrides], true);
    return { agentId: agent, displayName: name, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const paths = new Set<string>();
    for (const root of await resolveExistingRoots(roots, true)) {
      if (isAmpJsonPath(root) && (await stat(root))?.isFile()) paths.add(root);
      else for (const path of await walkFiles(root, (_, path) => isAmpJsonPath(path) && nativeThreadPath(path), 6)) paths.add(path);
    }
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of paths) try { sessions.push(describe(path, await readThread(path))); }
    catch { warning ??= 'An Amp thread could not be verified.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, prev = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, displayName: p.displayName, path: p.path ?? p.id,
        sourceRoot: s.sourceProfile!, sourceRoots: roots, existsOnDisk: prev?.existsOnDisk ?? (!!p.path && await isDirectory(p.path)),
        lastActiveAt: Math.max(s.updatedAt, prev?.lastActiveAt ?? 0), sessionCount: 1 + (prev?.sessionCount ?? 0) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath;
    if (ref.agentId !== agent || !isAbsolute(path) || normalize(path) !== path ||
      (ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(path))) fail('invalid', 'Invalid Amp thread reference');
    const thread = await readThread(path, true);
    if (ref.sessionId !== thread.id || (ref.workspacePath !== undefined && ref.workspacePath !== thread.cwd)) {
      fail('conflict', 'Selected Amp thread identity changed');
    }
    if (!thread.users) fail('missing', 'Amp thread has no readable user messages');
    const s = await sessionFromRecords({ ...thread, agent, path, warnings: [note] });
    return { ...s, droppedThinkingCount: thread.dropped, droppedSystemInjections: thread.internal };
  }
}
