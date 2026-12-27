import { createHash } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize, sep } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { cleanTitleText, computeContentHash, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { home } from './file-adapter.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { piActiveContext, piPublicContent } from './pi-context.ts';
import { portableText } from './portable-context.ts';
import { expandHome, isDirectory, resolveExistingRoots } from './utils.ts';

const agent = 'pi', name = 'Pi Agent';
const note = 'Pi public active-branch history. Private runtime state and unselected branches are not imported.';
const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200 && !/[\x00-\x1f]/.test(v);
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const cwdOf = (v: unknown) => typeof v === 'string' && isAbsolute(v) && !v.includes('\0') ? v : undefined;
const titleOf = (v: unknown) => typeof v === 'string' ? truncateTitle(cleanTitleText(v)) : '';
export const isPiHistoryFile = (path: string) => path.endsWith('.jsonl');
const stat = (path: string) => lstat(path, { bigint: true }).catch(error => {
  if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  return undefined;
});
const stamp = (s: Awaited<ReturnType<typeof stat>>) => s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const hash = () => createHash('sha256');

function defaultRoots() {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim();
  const sessions = process.env.PI_CODING_AGENT_SESSION_DIR?.trim();
  return [sessions || join(expandHome(configured || home('.pi/agent')), 'sessions'),
    process.env.PI_AGENT_HOME ?? ''];
}

function isPiHeader(row: RecordData) {
  return row.type === 'session' && text(row.id) && [undefined, 1, 2, 3].includes(row.version);
}

const hasForeignLayout = (path: string) => path.split(sep).some(s =>
  ['.stepcode', '.step-harness', '.omp', '.senpi', '.tau', '.omo', '.openclaw'].includes(s));
function hasForeignRecord(row: RecordData) {
  return row.type === 'session' && (row.agent === 'stepcode' || row.provider === 'stepcode') ||
    row.type === 'custom' && row.customType === 'step-live-context' ||
    row.type === 'compaction' && object(row.details) && Object.hasOwn(row.details, 'liveContext') ||
    ['title_change', 'ttsr_injection', 'credential_pin', 'reset_boundary'].includes(row.type);
}

async function pathsFor(roots: readonly string[]) {
  const paths = new Set<string>();
  async function visit(dir: string, depth: number) {
    if (depth > 10) return;
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, e.name);
      if (hasForeignLayout(path)) continue;
      if (e.isFile() && isPiHistoryFile(path)) paths.add(path);
      else if (e.isDirectory() && e.name !== 'subagent-artifacts') await visit(path, depth + 1);
    }
  }
  for (const root of await resolveExistingRoots(roots, true)) {
    if (hasForeignLayout(root)) continue;
    if (isPiHistoryFile(root) && (await stat(root))?.isFile()) { paths.add(root); continue; }
    const deeper = await resolveExistingRoots([join(root, 'sessions'), join(root, 'agent', 'sessions')]);
    for (const dir of deeper.length ? deeper : [root]) await visit(dir, 0);
  }
  return paths;
}

type Entry = { id: string; parent: string | null; ordinal: number; userTitle?: string; user?: boolean };
async function scan(path: string) {
  const before = await stat(path);
  if (!before?.isFile() || await realpath(path) !== path) fail('invalid', 'Pi history must be a regular, non-linked file');
  if (before.size > 1024n * 1024n * 1024n) fail('too-large', 'Pi history exceeds its scan limit');
  const digest = hash(), counts = { malformedLines: 0, unterminatedMalformedLine: false };
  const byId = new Map<string, Entry>();
  let header: RecordData | undefined, last: Entry | undefined, nativeTitle: string | undefined, ordinal = 0;
  for await (const row of rolloutJsonRows(path, digest, counts, 'Pi', true)) {
    if (counts.malformedLines) fail('invalid', 'Pi history contains a malformed record before the end');
    if (hasForeignRecord(row)) fail('invalid', 'Transcript uses another Agent format');
    if (!header) {
      if (!isPiHeader(row)) fail('invalid', 'Unrecognized Pi session header');
      header = { id: row.id, version: row.version ?? 1, cwd: row.cwd, timestamp: row.timestamp, title: row.title,
        parentSession: row.parentSession };
      continue;
    }
    if (++ordinal > 300_000) fail('too-large', 'Pi history exceeds its branch index limit');
    if (row.type === 'session' || !text(row.type)) fail('invalid', 'Unexpected Pi session entry');
    // V1 had no tree; its compaction indexes count the header as entry zero.
    if (header.version === 1 && (row.id !== undefined || row.parentId !== undefined || row.type === 'context_edit')) {
      fail('invalid', 'Pi history mixes linear and tree formats');
    }
    const id = header.version === 1 ? String(ordinal) : row.id;
    const parent = header.version === 1 ? last?.id ?? null : row.parentId;
    if (!text(id) || byId.has(id) || (parent !== null && (!text(parent) || !byId.has(parent)))) {
      fail('invalid', 'Pi branch has a duplicate entry or a missing or forward parent');
    }
    if (row.type === 'session_info') nativeTitle = titleOf(row.name);
    const entry: Entry = { id, parent, ordinal };
    if (row.type === 'message' && object(row.message) && row.message.role === 'user') {
      const prompt = portableText(piPublicContent(row.message.content, 'user'));
      if (prompt.trim()) { entry.user = true; entry.userTitle = titleCandidateFromUserText(prompt); }
    }
    byId.set(id, entry);
    last = entry;
  }
  if (!header) fail('invalid', 'Missing Pi session header');
  if (counts.malformedLines && (counts.malformedLines !== 1 || !counts.unterminatedMalformedLine)) fail('invalid', 'Malformed Pi history');
  if (stamp(await stat(path)) !== stamp(before)) fail('conflict', 'Pi history changed; preview again');
  const branch: Entry[] = [];
  for (let entry = last; entry; entry = entry.parent === null ? undefined : byId.get(entry.parent)) branch.push(entry);
  branch.reverse();
  return { header, branch, before, nativeTitle, sourceHash: digest.digest('hex'), partial: counts.malformedLines > 0 };
}

type Scan = Awaited<ReturnType<typeof scan>>;
function internalRole(role: unknown) {
  return role === 'system' || role === 'developer' || role === 'custom' || role === 'hookMessage';
}

async function body(path: string, source: Scan) {
  const selected = new Map(source.branch.map(e => [e.ordinal, e]));
  let ordinal = -1, bytes = 0, droppedThinkingCount = 0, droppedSystemInjections = 0;
  const rows: RecordData[] = [], archive: RecordData[] = [];
  const digest = hash(), counts = { malformedLines: 0 };
  for await (const row of rolloutJsonRows(path, digest, counts, 'Pi', true)) {
    const pos = ++ordinal, entry = selected.get(pos);
    if (!entry) continue;
    const clean: RecordData = { type: row.type, id: entry.id };
    if (row.type === 'message') {
      if (!object(row.message)) fail('invalid', 'Pi active message is malformed');
      const m = row.message, role = m.role;
      if (internalRole(role)) {
        droppedSystemInjections++;
        clean.message = { role, content: [] };
      } else if (['user', 'assistant', 'toolResult'].includes(role)) {
        const blocks = piPublicContent(m.content ?? [], role);
        if (blocks === undefined) fail('invalid', 'Pi active message body is malformed');
        const content = portableText(blocks);
        if (Array.isArray(blocks)) droppedThinkingCount += blocks.filter(b => b.type === 'thinking').length;
        const message = { role, content: blocks, ...(role === 'toolResult' ? { toolCallId: m.toolCallId, isError: m.isError === true } : {}) };
        clean.message = message;
        const timestamp = m.timestamp ?? row.timestamp;
        if (role === 'assistant') {
          const toolCalls = Array.isArray(blocks) ? blocks.filter(b => b.type === 'toolCall') : [];
          if (content.trim() || toolCalls.length) archive.push({ role, content, timestamp, toolCalls });
        } else if (role === 'toolResult' && text(m.toolCallId)) {
          archive.push({ role, content, timestamp, toolCallId: m.toolCallId, isError: m.isError === true });
        } else if (role === 'user' && content.trim()) archive.push({ role, content, timestamp });
      } else clean.message = { role, content: [] };
    } else if (row.type === 'compaction' || row.type === 'branch_summary') {
      clean.summary = typeof row.summary === 'string' ? portableText(row.summary) : undefined;
      clean.firstKeptEntryId = source.header.version === 1
        ? Number.isSafeInteger(row.firstKeptEntryIndex) ? String(row.firstKeptEntryIndex) : undefined : row.firstKeptEntryId;
      if (clean.summary?.trim()) archive.push({ type: 'compaction', sourceBoundary: true, timestamp: row.timestamp, summary: clean.summary });
    } else if (row.type === 'context_edit') {
      clean.targetId = row.targetId;
      if (row.replacement === null) clean.replacement = null;
      else if (object(row.replacement) && Object.hasOwn(row.replacement, 'content')) {
        clean.replacement = { content: piPublicContent(row.replacement.content, 'assistant') };
      }
    } else if (row.type === 'custom_message') droppedSystemInjections++;
    rows.push(clean);
    bytes += Buffer.byteLength(JSON.stringify(clean));
    if (bytes > 64 * 1024 * 1024) fail('too-large', 'Pi active history exceeds its projection limit');
  }
  if (digest.digest('hex') !== source.sourceHash || stamp(await stat(path)) !== stamp(source.before)) {
    fail('conflict', 'Pi history changed between passes; preview again');
  }
  return { archive, activeContext: source.partial ? undefined : piActiveContext(rows), droppedThinkingCount, droppedSystemInjections };
}

function parentPaths(path: string, source: Scan) {
  const parent = source.header.parentSession;
  const explicit = typeof parent === 'string' && isAbsolute(parent) && !parent.includes('\0') && isPiHistoryFile(parent)
    ? normalize(parent) : undefined;
  const dir = dirname(path), stem = dirname(dirname(dir));
  const runLayout = basename(path) === 'session.jsonl' && /^run-\d+$/.test(basename(dir));
  // No arbitrary paths from exported headers: only sibling forks or known child layout.
  if (runLayout) {
    const choices = [`${stem}.jsonl`, join(stem, 'session.jsonl')].filter(p => p !== path);
    return { candidates: explicit ? choices.filter(p => p === explicit) : choices, relation: 'subagent' as const };
  }
  if (explicit) return { candidates: explicit !== path && dirname(explicit) === dir ? [explicit] : [], relation: 'fork' as const };
  return { candidates: [], relation: undefined };
}

async function lineage(path: string, source: Scan) {
  const { candidates, relation } = parentPaths(path, source);
  const matches: { id: string; path: string }[] = [];
  for (const candidate of candidates) try {
    const before = await stat(candidate);
    if (!before?.isFile() || await realpath(candidate) !== candidate) continue;
    const counts = { malformedLines: 0 };
    for await (const row of rolloutJsonRows(candidate, hash(), counts, 'Pi parent', true)) {
      if (!counts.malformedLines && isPiHeader(row) && text(row.id) && !hasForeignRecord(row) && row.id !== source.header.id &&
        stamp(await stat(candidate)) === stamp(before)) matches.push({ id: row.id, path: candidate });
      break;
    }
  } catch { /* Unavailable relatives do not hide the selected session. */ }
  const linked = matches.length === 1 ? matches[0] : undefined;
  return { relation: relation === 'fork' || linked ? relation : undefined, parentSessionId: linked?.id,
    projectDir: linked && relation === 'subagent' ? dirname(linked.path) : dirname(path) };
}

async function describe(path: string, source: Scan): Promise<DiscoveredSession> {
  const { header } = source;
  const cwd = cwdOf(header.cwd), profile = dirname(path);
  const { projectDir, ...relation } = await lineage(path, source);
  const project = localProject(agent, cwd ? 'cwd' : 'fallback', JSON.stringify([projectDir, cwd ?? null]), cwd ?? null,
    cwd ? undefined : basename(projectDir));
  const turns = source.branch.filter(entry => entry.user).length;
  return { agentId: agent, sessionId: header.id, sourcePath: path, sourceProfile: profile, workspacePath: cwd, project,
    projectSource: project.projectSource, title: (source.nativeTitle ?? titleOf(header.title)) ||
      source.branch.find(entry => entry.userTitle)?.userTitle || header.id,
    createdAt: normalizeTimestamp(header.timestamp, Math.floor(Number(source.before.birthtimeMs))),
    updatedAt: Math.floor(Number(source.before.mtimeMs)), sizeBytes: Number(source.before.size),
    bodyAvailable: turns > 0, estimatedTurns: turns, archived: false, ...relation };
}

export class PiAgentAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = name;
  readonly vendor = 'Pi';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const roots = (await resolveExistingRoots([...defaultRoots(), ...overrides], true)).filter(root => !hasForeignLayout(root));
    return { agentId: agent, displayName: name, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of await pathsFor(roots)) try { sessions.push(await describe(path, await scan(path))); }
    catch { warning ??= 'A candidate Pi transcript could not be read safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, prev = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, displayName: p.displayName, path: p.path ?? p.id, sourceRoot: s.sourceProfile!,
        sourceRoots: roots, existsOnDisk: prev?.existsOnDisk ?? (!!p.path && await isDirectory(p.path)),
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
    if (ref.agentId !== agent || !isAbsolute(path) || normalize(path) !== path || !isPiHistoryFile(path) || hasForeignLayout(path) ||
      (ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(path))) fail('invalid', 'Invalid Pi session reference');
    const scanned = await scan(path);
    const s = await describe(path, scanned);
    if (s.sessionId !== ref.sessionId || (ref.workspacePath !== undefined && ref.workspacePath !== s.workspacePath)) {
      fail('conflict', 'Pi session identity changed; preview again');
    }
    if (!s.bodyAvailable) fail('missing', 'Pi session has no readable public user messages');
    const b = await body(path, scanned);
    const warnings = [note];
    if (scanned.partial) warnings.push('Pi history has a malformed unfinished tail; only the observed prefix is available.');
    const sourceHash = computeContentHash(JSON.stringify([scanned.sourceHash, s.relation, s.parentSessionId]));
    const canonical = await sessionFromRecords({ agent, id: s.sessionId, path, cwd: s.workspacePath, title: s.title,
      created: s.createdAt, updated: s.updatedAt, sourceHash, warnings, rows: b.archive });
    return { ...canonical, activeContext: b.activeContext, droppedThinkingCount: b.droppedThinkingCount,
      droppedSystemInjections: b.droppedSystemInjections, ...(s.relation ? { relation: s.relation } : {}),
      ...(s.parentSessionId ? { parentSessionId: s.parentSessionId } : {}) };
  }
}
