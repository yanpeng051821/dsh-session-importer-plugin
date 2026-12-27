import { createHash } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize, win32 } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { cleanTitleText, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { home } from './file-adapter.ts';
import { iflowArchiveRecords, iflowDiskContext } from './iflow-context.ts';
import { localProject } from './local-project.ts';
import { recordText, sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const agent = 'iflow-cli';
const note = 'iFlow project JSONL with active-chain or verified streaming history. Sidechains and runtime injections are omitted.';
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const idOf = (v: unknown) => typeof v === 'string' && /^[a-z0-9][a-z0-9_-]{0,199}$/i.test(v) ? v : undefined;
export const isIFlowJournal = (p: string) => p.endsWith('.jsonl') && !!idOf(basename(p, '.jsonl'));
const info = (p: string) => lstat(p, { bigint: true }).catch(error => {
  if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  return undefined;
});
const stamp = (s: Awaited<ReturnType<typeof info>>) => s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

async function paths(roots: readonly string[]) {
  const found = new Set<string>();
  const list = (p: string) => readdir(p, { withFileTypes: true }).catch(() => []);
  for (const root of await resolveExistingRoots(roots, true)) {
    if ((await info(root))?.isFile()) {
      if (isIFlowJournal(root)) found.add(root);
      continue;
    }
    if (basename(dirname(root)) === 'projects') {
      for (const e of await list(root)) if (e.isFile() && isIFlowJournal(e.name)) found.add(join(root, e.name));
      continue;
    }
    const projects = basename(root) === 'projects' ? root : join(root, 'projects');
    if (!(await info(projects))?.isDirectory()) continue;
    for (const e of await list(projects)) if (e.isDirectory()) {
      const dir = join(projects, e.name);
      for (const entry of await list(dir)) if (entry.isFile() && isIFlowJournal(entry.name)) found.add(join(dir, entry.name));
    }
  }
  return found;
}

function toolOutput(value: unknown, id: string) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.flatMap(part =>
    object(part) && part.type === 'text' && typeof part.text === 'string' && !part.thought &&
      !Object.hasOwn(part, 'signature') && !Object.hasOwn(part, 'thoughtSignature') ? [part.text] : []).join('\n');
  if (!object(value)) return '';
  if (value.callId !== undefined && value.callId !== id) fail('conflict', 'iFlow tool result identity differs from its envelope');
  const parts = Array.isArray(value.responseParts) ? value.responseParts : [value.responseParts];
  return parts.flatMap(part => {
    const response = part?.functionResponse?.response;
    return object(response) ? [response.output, response.error].filter((text): text is string => typeof text === 'string') : [];
  }).join('\n');
}

function cleanContent(content: unknown, role: string) {
  if (typeof content === 'string') return portableText(content);
  if (!Array.isArray(content)) fail('invalid', 'Unsupported iFlow message content');
  return content.map((b): RecordData => {
    if (!object(b)) fail('invalid', 'Invalid iFlow content block');
    if (['thinking', 'redacted_thinking', 'reasoning', 'thought'].includes(b.type) ||
      b.thought === true || Object.hasOwn(b, 'signature') || Object.hasOwn(b, 'thoughtSignature')) return { type: 'thinking' };
    if (b.type === 'text' && typeof b.text === 'string') return { type: 'text', text: portableText(b.text) };
    if (role === 'assistant' && b.type === 'tool_use') {
      if (typeof b.id !== 'string' || !b.id || typeof b.name !== 'string' || !b.name || !object(b.input)) fail('invalid', 'Invalid iFlow tool call');
      return { type: 'tool_use', id: b.id, name: b.name, input: b.input };
    }
    if (role === 'user' && b.type === 'tool_result') {
      if (typeof b.tool_use_id !== 'string' || !b.tool_use_id) fail('invalid', 'Invalid iFlow tool result');
      return { type: 'tool_result', tool_use_id: b.tool_use_id, is_error: b.is_error === true,
        content: toolOutput(b.content, b.tool_use_id) };
    }
    return { type: 'unsupported' };
  });
}

async function inspect(path: string) {
  const before = await info(path);
  if (!before?.isFile() || await realpath(path) !== path) fail('invalid', 'iFlow requires a regular, non-linked journal');
  if (before.size > 1024n * 1024n * 1024n) fail('too-large', 'iFlow journal exceeds its scan limit');
  const rows: RecordData[] = [];
  const hash = createHash('sha256'), counts = { malformedLines: 0, unterminatedMalformedLine: false };
  const seen = new Set<string>();
  let nativeId: string | undefined, title = '', cwd: string | undefined, created = 0, updated = 0;
  let count = 0, bytes = 0, sidechain = false;
  for await (const row of rolloutJsonRows(path, hash, counts, 'iFlow', true)) {
    if (counts.malformedLines) fail('invalid', 'Malformed iFlow record before the end');
    if (++count > 250_000) fail('too-large', 'iFlow journal exceeds its record limit');
    if (row.isSidechain === true) { sidechain = true; continue; }
    const header = row.type === 'session' || row.type === 'session_start';
    if (!header && row.type !== 'user' && row.type !== 'assistant') continue;
    const storedId = row.sessionId ?? (header ? row.id : undefined);
    if (storedId !== undefined) {
      const id = idOf(storedId);
      if (!id || nativeId !== undefined && id !== nativeId) fail('conflict', 'Mixed iFlow session identities');
      nativeId = id;
    }
    const time = normalizeTimestamp(row.timestamp, 0);
    if (time) { created = created ? Math.min(created, time) : time; updated = Math.max(updated, time); }
    if (!title && typeof row.title === 'string' && (header || row.type === 'user' && !row.isMeta)) title = truncateTitle(cleanTitleText(row.title));
    if (header || row.type === 'user' && !row.isMeta && !row.isCompactSummary) {
      const value = row.cwd;
      if (!cwd && typeof value === 'string' && !value.includes('\0') &&
        (isAbsolute(value) || /^[a-z]:[\\/]/i.test(value))) cwd = value;
    }
    if (header) continue;
    const role = row.type;
    if (role !== 'user' && role !== 'assistant') continue;
    if (row.isMeta === true && (!idOf(row.uuid) || !object(row.message))) continue;
    const { parentUuid, message } = row, uuid = idOf(row.uuid);
    if (!uuid || seen.has(uuid) || parentUuid != null && !idOf(parentUuid) ||
      !object(message) || message.role !== role) fail('invalid', 'Invalid iFlow message identity');
    seen.add(uuid);
    const clean = { type: role, uuid, parentUuid, version: row.version, sessionId: storedId,
      timestamp: row.timestamp, isMeta: row.isMeta === true, isCompactSummary: row.isCompactSummary === true,
      ...(Object.hasOwn(row, 'toolUseResult') ? { toolUseResult: true } : {}),
      message: { role, content: row.isMeta === true ? '' : cleanContent(message.content, role) } };
    bytes += Buffer.byteLength(JSON.stringify(clean));
    if (bytes > 64 * 1024 * 1024) fail('too-large', 'iFlow public history exceeds its projection limit');
    rows.push(clean);
  }
  if (counts.malformedLines && (counts.malformedLines !== 1 || !counts.unterminatedMalformedLine || !count)) fail('invalid', 'Malformed iFlow journal');
  if (stamp(await info(path)) !== stamp(before)) fail('conflict', 'iFlow journal changed; preview again');
  const fileId = basename(path, '.jsonl');
  const nativeLayout = basename(dirname(dirname(path))) === 'projects';
  if (nativeId && nativeLayout && nativeId !== fileId) {
    fail('conflict', 'iFlow journal identity does not match the project filename');
  }
  if (!nativeId && (!nativeLayout || !rows.length)) fail('invalid', 'Unrecognized iFlow journal');
  const archive = iflowArchiveRecords(rows);
  const calls = new Set<string>();
  for (const row of archive) if (row.type === 'assistant' && Array.isArray(row.message?.content)) {
    for (const block of row.message.content) if (block.type === 'tool_use') {
      if (calls.has(block.id)) fail('invalid', 'Duplicate iFlow tool call ID');
      calls.add(block.id);
    }
  }
  const prompts = archive.filter(row => row.type === 'user' && recordText(row.message).trim());
  const id = nativeId ?? fileId, profile = dirname(path), local = cwd && isAbsolute(cwd) ? normalize(cwd) : undefined;
  const project = localProject(agent, local ? 'cwd' : 'fallback', JSON.stringify([profile, cwd ?? null]), local ?? null,
    cwd && !local ? win32.basename(cwd) : local ? undefined : basename(profile));
  const summary: DiscoveredSession = { agentId: agent, sessionId: id, sourcePath: path, sourceProfile: profile,
    workspacePath: local, project, projectSource: project.projectSource, title: title || titleCandidateFromUserText(prompts[0] && recordText(prompts[0].message)) || id,
    createdAt: created || Math.floor(Number(before.birthtimeMs)), updatedAt: updated || Math.floor(Number(before.mtimeMs)),
    sizeBytes: Number(before.size), archived: false, bodyAvailable: prompts.length > 0, estimatedTurns: prompts.length };
  return { summary, archive, rows, sidechain, sourceHash: hash.digest('hex'), partial: counts.malformedLines > 0 };
}

export class IFlowCliAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'iFlow CLI';
  readonly vendor = 'iFlow';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const roots = await resolveExistingRoots([process.env.IFLOW_HOME ?? '', home('.iflow'), home('.iflow-aone'), ...overrides], true);
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of await paths(roots)) try { sessions.push((await inspect(path)).summary); }
    catch { warning ??= 'An iFlow journal could not be verified.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, prev = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, displayName: p.displayName, path: p.path ?? p.id, sourceRoot: s.sourceProfile!,
        sourceRoots: roots, existsOnDisk: prev?.existsOnDisk ?? (!!p.path && await isDirectory(p.path)),
        sessionCount: (prev?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prev?.lastActiveAt ?? 0, s.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath;
    if (ref.agentId !== agent || !isAbsolute(path) || normalize(path) !== path || !isIFlowJournal(path) ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(path)) fail('invalid', 'Invalid iFlow source reference');
    const { summary: s, archive, rows, sidechain, sourceHash, partial } = await inspect(path);
    if (ref.sessionId !== s.sessionId || ref.workspacePath !== undefined && ref.workspacePath !== s.workspacePath) {
      fail('conflict', 'iFlow session identity changed');
    }
    if (!s.bodyAvailable) fail('missing', 'iFlow session has no readable public prompts');
    const warnings = [note];
    if (partial) warnings.push('iFlow has an unfinished final record; only the observed prefix is available.');
    const source = await sessionFromRecords({ agent, id: s.sessionId, path, cwd: s.workspacePath, title: s.title,
      created: s.createdAt, updated: s.updatedAt, rows: archive, sourceHash, warnings });
    const activeContext = partial || sidechain ? undefined : iflowDiskContext(rows);
    return { ...source, ...(activeContext ? { activeContext } : {}) };
  }
}
