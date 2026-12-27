import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, ImporterError, type CanonicalSession, type DiscoveredSession, type ExternalSessionRef,
  type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { isDirectory, readHeadLines, resolveExistingRoots } from './utils.ts';

const agent = 'posit-assistant', manifest = 'conversation.json', journal = 'lm-messages.jsonl', MiB = 1024 * 1024;
const note = 'Posit Assistant V3 selected conversation history. The native model context is not verified.';
const key = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,180}$/.test(v);
const item = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const number = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const name = (v: unknown) => typeof v === 'string' && !!v.trim() && !v.includes('\0');
const info = (p: string) => lstat(p, { bigint: true }).catch(error => {
  if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  return undefined;
});
type Info = NonNullable<Awaited<ReturnType<typeof info>>>;
const stamp = (s?: Info) => s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const mtime = (s: Info) => Number(s.mtimeNs / 1_000_000n);

function locate(path: string) {
  if (!isAbsolute(path) || normalize(path) !== path || path.includes('\0') || basename(path) !== manifest) return;
  const folder = dirname(path), id = basename(folder);
  if (!key(id)) return;
  let current = folder, parent: string | undefined, depth = 0;
  while (basename(dirname(current)) === 'subagents') {
    current = dirname(dirname(current));
    if (++depth > 16 || !key(basename(current))) return;
    parent ??= basename(current);
  }
  const workspace = dirname(current), profile = dirname(workspace);
  if (!key(basename(workspace))) return;
  return { id, folder, workspace, profile, parent, root: basename(current) };
}
export const isPositAssistantManifest = (path: string) => !!locate(path);

async function* directories(path: string) {
  if (!(await info(path))?.isDirectory() || await realpath(path) !== path) return;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isDirectory() && key(entry.name)) yield join(path, entry.name);
  }
}
async function* conversations(dir: string, depth = 0): AsyncGenerator<string> {
  if (depth > 16) return;
  const path = join(dir, manifest);
  if ((await info(path))?.isFile() && isPositAssistantManifest(path)) yield path;
  for await (const sub of directories(join(dir, 'subagents'))) yield* conversations(sub, depth + 1);
}
async function* sources(roots: readonly string[]) {
  const seen = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    const candidates = async function* () {
      if ((await info(root))?.isFile()) { if (isPositAssistantManifest(root)) yield root; return; }
      if ((await info(join(root, manifest)))?.isFile()) { yield* conversations(root); return; }
      for await (const dir of directories(root)) {
        if ((await info(join(dir, manifest)))?.isFile()) yield* conversations(dir);
        else for await (const conv of directories(dir)) yield* conversations(conv);
      }
    };
    for await (const path of candidates()) if (!seen.has(path)) { seen.add(path); yield path; }
  }
}

class Revision {
  private readonly states = new Map<string, string | undefined>();
  readonly hash = createHash('sha256').update('posit-assistant-v1\0');

  async check(path: string) {
    const s = await info(path);
    if (s && (!s.isFile() || await realpath(path) !== path)) fail('invalid', 'Posit Assistant source must be a regular, non-linked file');
    this.states.set(path, stamp(s));
    return s;
  }

  async json(path: string, max: number, required = false) {
    const s = await this.check(path);
    if (!s) {
      if (required) fail('missing', 'Posit Assistant conversation manifest is missing');
      return;
    }
    if (s.size > BigInt(max)) fail('too-large', 'Posit Assistant metadata exceeds its read limit');
    const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const bytes = Buffer.alloc(Number(s.size));
    try {
      if (stamp(s) !== stamp(await fd.stat({ bigint: true }))) fail('conflict', 'Posit Assistant source changed; preview again');
      for (let offset = 0; offset < bytes.length;) {
        const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) fail('conflict', 'Posit Assistant source changed; preview again');
        offset += bytesRead;
      }
      if (stamp(s) !== stamp(await fd.stat({ bigint: true }))) fail('conflict', 'Posit Assistant source changed; preview again');
    } finally { await fd.close(); }
    this.hash.update(`\0${basename(path)}:${bytes.length}\0`).update(bytes);
    let data: unknown;
    try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { fail('invalid', 'Malformed Posit Assistant metadata'); }
    if (!item(data)) fail('invalid', 'Unsupported Posit Assistant metadata');
    return { data, s };
  }

  async verify() {
    for (const [path, expected] of this.states) {
      const s = await info(path);
      if (stamp(s) !== expected || s && await realpath(path) !== path) fail('conflict', 'Posit Assistant source changed; preview again');
    }
    return this.hash.digest('hex');
  }
}

type Location = NonNullable<ReturnType<typeof locate>>;
async function metadata(rev: Revision, path: string, loc: Location) {
  const tree = (await rev.json(path, 32 * MiB, true))!, { data } = tree;
  if (data.schemaVersion !== '3' || !item(data.root) || !Array.isArray(data.messages)) fail('invalid', 'Unsupported Posit Assistant conversation schema');
  if (data.root.id !== loc.id) fail('conflict', 'Posit Assistant conversation identity differs from its directory');
  if (loc.parent && (data.root.metadata?.kind !== 'subagent' || data.root.metadata?.parentTreeId !== loc.parent) ||
      !loc.parent && data.root.metadata?.kind === 'subagent') fail('conflict', 'Posit Assistant subagent parent disagrees with the source path');
  const ws = await rev.json(join(loc.workspace, 'workspace.json'), MiB);
  const cwd = typeof ws?.data.path === 'string' && !ws.data.path.includes('\0') && isAbsolute(ws.data.path) ? ws.data.path : undefined;
  const catalog = loc.parent || titleCandidateFromUserText(data.root.title) ? undefined :
    (await rev.json(join(loc.workspace, 'index.json'), 4 * MiB))?.data;
  const matching = (catalog?.schemaVersion === '1' && Array.isArray(catalog.conversations) ? catalog.conversations : [])
    .filter((entry: unknown) => item(entry) && entry.id === loc.id);
  if (matching.length > 1) fail('conflict', 'Duplicate Posit Assistant index identity');
  const title = titleCandidateFromUserText(data.root.title) ?? titleCandidateFromUserText(matching[0]?.title);
  const updated = mtime(tree.s);
  return { data, cwd, title, fallbackTitle: titleCandidateFromUserText(data.root.summary ?? data.root.metadata?.task),
    created: normalizeTimestamp(data.root.timestamp, updated), updated, size: Number(tree.s.size) };
}

function selected(data: RecordData, created: number) {
  const ids = new Set<string>(), active = new Map<string, RecordData>(), children = new Map<string, string>();
  if (data.messages.length > 250_000) fail('too-large', 'Posit Assistant conversation tree exceeds the node limit');
  for (const node of data.messages) {
    if (!item(node) || !key(node.id) || node.id === data.root.id || ids.has(node.id) ||
        typeof node.isActive !== 'boolean') fail('invalid', 'Invalid Posit Assistant conversation node');
    ids.add(node.id);
    if (!node.isActive) continue;
    if (!key(node.parentId) || children.has(node.parentId) || !Array.isArray(node.lmMessageIds)) {
      fail('invalid', 'Posit Assistant active history is not a single verified branch');
    }
    active.set(node.id, node);
    children.set(node.parentId, node.id);
  }
  const order = new Map<number, number>();
  let visited = 0;
  for (let id = children.get(data.root.id); id; id = children.get(id)) {
    if (++visited > active.size) fail('invalid', 'Cyclic Posit Assistant active branch');
    const node = active.get(id)!;
    for (const n of node.lmMessageIds) {
      if (!number(n) || order.has(n)) fail('invalid', 'Ambiguous Posit Assistant LM message reference');
      if (order.size >= 500_000) fail('too-large', 'Posit Assistant transcript exceeds the reference limit');
      order.set(n, normalizeTimestamp(node.timestamp, created));
    }
  }
  if (visited !== active.size) fail('invalid', 'Disconnected Posit Assistant active history');
  return order;
}

function record(msg: RecordData, fallback: number) {
  const role = msg.role, content = msg.content;
  if (role === 'system' || role === 'developer' || msg.internalOnly === true) return { role: 'system' };
  if (!['user', 'assistant', 'tool'].includes(role) || typeof content !== 'string' && !Array.isArray(content)) {
    fail('invalid', 'Unsupported Posit Assistant LM message');
  }
  const timestamp = normalizeTimestamp(msg.providerOptions?.providerMetadata?.positai?.timestamp, fallback);
  const parts = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  const blocks: RecordData[] = [];
  for (const part of parts) {
    if (!item(part) || part.internalOnly === true || part.thought === true) continue;
    if (part.type === 'text' && typeof part.text === 'string') {
      const text = portableText(part.text.replace(/<(MESSAGESUMMARY|CONVERSATIONSUMMARY)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, '')).trim();
      if (text && !/^<(?:system-reminder|system)\b/i.test(text) && role !== 'tool') blocks.push({ type: 'text', text });
    } else if (role === 'assistant' && ['reasoning', 'thinking'].includes(part.type)) blocks.push({ type: 'thinking' });
    else if (role === 'assistant' && part.type === 'tool-call' && name(part.toolCallId) && name(part.toolName) && item(part.input)) {
      blocks.push({ type: 'tool_use', id: part.toolCallId, name: part.toolName, input: part.input });
    } else if (role === 'tool' && part.type === 'tool-result' && name(part.toolCallId)) {
      const out = part.output;
      if (item(out) && ['text', 'error-text', 'json', 'error-json'].includes(out.type)) {
        const text = typeof out.value === 'string' ? out.value :
          ['json', 'error-json'].includes(out.type) && out.value !== undefined ? JSON.stringify(out.value) : '';
        blocks.push({ type: 'tool_result', tool_use_id: part.toolCallId, name: part.toolName,
          content: portableText(text), is_error: out.type.startsWith('error-') });
      }
    }
  }
  return { role, timestamp, content: blocks };
}

async function firstTitle(path: string, order: Map<number, number>) {
  const prompts = new Map<number, string>();
  for (const line of await readHeadLines(path, 64, 128 * 1024)) try {
    const row: unknown = JSON.parse(line);
    if (!item(row) || !number(row.id) || !order.has(row.id) || row.message?.role !== 'user') continue;
    if (!item(row.message)) continue;
    const projected = record(row.message, order.get(row.id)!);
    const title = titleCandidateFromUserText(portableText(projected.content));
    if (title) prompts.set(row.id, title);
  } catch { /* The full read validates referenced records before import. */ }
  for (const id of order.keys()) if (prompts.has(id)) return prompts.get(id);
}

async function transcript(rev: Revision, path: string, order: Map<number, number>) {
  const counts = { malformedLines: 0 }, records = new Map<number, RecordData>();
  rev.hash.update('\0lm\0');
  let count = 0, bytes = 0;
  for await (const row of rolloutJsonRows(path, rev.hash, counts, 'Posit Assistant', true)) {
    if (++count > 1_000_000) fail('too-large', 'Posit Assistant transcript exceeds the record limit');
    if (!number(row.id)) fail('invalid', 'Invalid Posit Assistant transcript record');
    if (!order.has(row.id)) continue;
    if (records.has(row.id) || !item(row.message)) fail('invalid', 'Invalid or duplicate Posit Assistant transcript reference');
    const data = record(row.message, order.get(row.id)!);
    bytes += Buffer.byteLength(JSON.stringify(data));
    if (bytes > 64 * MiB) fail('too-large', 'Posit Assistant public history exceeds 64 MiB');
    records.set(row.id, data);
  }
  if (counts.malformedLines || records.size !== order.size) fail('conflict', 'Posit Assistant transcript is malformed or incomplete for the selected branch');
  const out: RecordData[] = [], seenCalls = new Set<string>(), pending = new Map<string, string>();
  let users = 0;
  for (const id of order.keys()) {
    const row = records.get(id)!;
    if (row.role === 'system') { out.push(row); continue; }
    if (row.role === 'user') {
      if (!row.content.some((b: RecordData) => b.type === 'text')) continue;
      users++;
      pending.clear();
    } else if (!users) continue;
    else if (row.role === 'assistant') {
      pending.clear();
      for (const block of row.content) if (block.type === 'tool_use') {
        if (seenCalls.has(block.id)) fail('invalid', 'Duplicate Posit Assistant tool call ID');
        seenCalls.add(block.id);
        pending.set(block.id, block.name);
      }
    } else if (row.role === 'tool') {
      row.content = row.content.filter((block: RecordData) => {
        if (!pending.has(block.tool_use_id) || name(block.name) && pending.get(block.tool_use_id) !== block.name) return false;
        pending.delete(block.tool_use_id);
        return true;
      });
      if (!row.content.length) continue;
    }
    out.push(row);
  }
  return { rows: out, users };
}

export class PositAssistantAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'Posit Assistant';
  readonly vendor = 'Posit';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const candidates = await resolveExistingRoots([process.env.POSIT_ASSISTANT_DIR ?? '', join(homedir(), '.posit/assistant/workspaces'), ...overrides], true);
    const roots = [];
    for (const root of candidates) for await (const _ of sources([root])) { roots.push(root); break; }
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    try {
      for await (const path of sources(roots)) try {
        const loc = locate(path)!, rev = new Revision(), s = await metadata(rev, path, loc);
        const order = selected(s.data, s.created);
        const lm = join(loc.folder, journal), body = await rev.check(lm);
        const title = s.title ?? s.fallbackTitle ?? (body?.size ? await firstTitle(lm, order) : undefined) ?? loc.id;
        await rev.verify();
        const project = localProject(agent, 'native', loc.workspace, s.cwd ?? null, s.cwd ? undefined : basename(loc.workspace));
        sessions.push({ agentId: agent, sourcePath: path, sourceProfile: loc.profile, sessionId: loc.id, workspacePath: s.cwd,
          title, createdAt: s.created, updatedAt: Math.max(s.updated, body ? mtime(body) : 0),
          sizeBytes: s.size + Number(body?.size ?? 0), bodyAvailable: !!body?.size && order.size > 0, archived: false,
          project, projectSource: project.projectSource, parentSessionId: loc.parent, rootSessionId: loc.parent ? loc.root : undefined,
          relation: loc.parent ? 'subagent' : undefined });
      } catch { warning = 'Some Posit Assistant conversations could not be inspected safely.'; }
    } catch { warning = 'Some Posit Assistant directories could not be inspected safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const row of (await this.discoverLocal(roots)).sessions) {
      const p = row.project!, old = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.path ?? '', displayName: p.displayName, sourceRoot: row.sourceProfile!,
        sourceRoots: roots, existsOnDisk: !!p.path && (old?.existsOnDisk ?? await isDirectory(p.path)),
        sessionCount: (old?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(old?.lastActiveAt ?? 0, row.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(row => row.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef): Promise<CanonicalSession> {
    const path = ref.sourcePath, loc = locate(path);
    if (!loc || ref.agentId !== agent || ref.sessionId !== loc.id ||
        ref.sourceProfile !== undefined && ref.sourceProfile !== loc.profile) fail('invalid', 'Invalid Posit Assistant session reference');
    try {
      const rev = new Revision(), s = await metadata(rev, path, loc);
      if (ref.workspacePath !== undefined && ref.workspacePath !== s.cwd) fail('conflict', 'Posit Assistant workspace changed; preview again');
      const lm = join(loc.folder, journal), body = await rev.check(lm);
      if (!body) fail('missing', 'Posit Assistant has no local LM transcript');
      const { rows, users } = await transcript(rev, lm, selected(s.data, s.created));
      const sourceHash = await rev.verify();
      if (!users) fail('missing', 'Posit Assistant has no readable public user turns');
      const canonical = await sessionFromRecords({ agent, path, id: loc.id, title: s.title ?? s.fallbackTitle,
        cwd: s.cwd, created: s.created, updated: Math.max(s.updated, mtime(body)), rows, sourceHash, warnings: [note] });
      return { ...canonical, parentSessionId: loc.parent, rootSessionId: loc.parent ? loc.root : undefined,
        relation: loc.parent ? 'subagent' : undefined };
    } catch (error) {
      if (error instanceof ImporterError) throw error;
      fail('invalid', 'Posit Assistant conversation could not be read safely');
    }
  }
}
