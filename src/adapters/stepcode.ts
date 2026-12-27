import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { cleanTitleText, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { home, optionalJson } from './file-adapter.ts';
import { fromCwd, localProject } from './local-project.ts';
import { activeBranch, sessionFromRecords, type RecordData } from './message-records.ts';
import { liveContextType, object, planStepContext, restoreStepContext, stepCalls, stepContextMessage, stepSummary,
  stepText } from './stepcode-context.ts';
import { expandHome, isDirectory, resolveExistingRoots, walkFiles } from './utils.ts';

const id = 'stepcode';
const note = 'Step Code public active-branch archive and verified portable disk context; host instructions and runtime state are omitted.';
const sessionId = (value: unknown) => typeof value === 'string' && /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/i.test(value) ? value : undefined;
const cwdOf = (value: unknown) => typeof value === 'string' && !value.includes('\0') && isAbsolute(value) ? value : undefined;
const titleOf = (value: unknown) => typeof value === 'string' ? truncateTitle(cleanTitleText(value)) : '';
const isPiPath = (path: string) => path.split(sep).includes('.pi');
export const isStepCodeSessionPath = (path: string) => path.endsWith('.jsonl') && !isPiPath(path);
const stamp = (s: Awaited<ReturnType<typeof fileInfo>>) => s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const fileInfo = (path: string) => lstat(path, { bigint: true }).catch(error => {
  if (error?.code === 'ENOENT') return;
  throw error;
});

function nested(root: string, path: string) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

async function defaults() {
  const namespace = process.env.STEPCODE_CONFIG_DIR?.trim() || '.stepcode';
  const agentDir = process.env.STEP_CODING_AGENT_DIR?.trim() || home(join(namespace, 'agent'));
  const configured = (await optionalJson(join(expandHome(agentDir), 'settings.json'))).sessionDir;
  const trusted = await resolveExistingRoots([home('.stepcode/agent/sessions'), home('.step-harness/agent/sessions')]);
  const shared = await resolveExistingRoots([join(agentDir, 'sessions'), process.env.STEP_CODING_AGENT_SESSION_DIR?.trim() ?? '',
    cwdOf(typeof configured === 'string' ? expandHome(configured) : configured) ?? '']);
  return { trusted, shared };
}

async function pathsFor(roots: readonly string[]) {
  const paths = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    if (isPiPath(root)) continue;
    if (isStepCodeSessionPath(root) && (await fileInfo(root))?.isFile()) { paths.add(root); continue; }
    const nativeRoots = await resolveExistingRoots([join(root, 'sessions'), join(root, 'agent', 'sessions')]);
    for (const dir of nativeRoots.length ? nativeRoots : [root]) {
      for (const path of await walkFiles(dir, name => name.endsWith('.jsonl'), 2)) if (isStepCodeSessionPath(path)) paths.add(path);
    }
  }
  return paths;
}

type Source = Awaited<ReturnType<typeof scan>>;
async function scan(path: string, withHistory: boolean) {
  const info = await fileInfo(path);
  if (!info?.isFile()) fail('invalid', 'Step Code source must be a regular file');
  const hash = createHash('sha256'), counts = { malformedLines: 0 };
  const entries: RecordData[] = [];
  let header: RecordData | undefined, nativeTitle = '', firstUser: string | undefined, userCount = 0;
  let stepMarker = false, ordinal = 0;
  for await (const row of rolloutJsonRows(path, hash, counts, 'Step Code', true)) {
    if (!header) {
      if (row.type !== 'session' || !sessionId(row.id) || ![undefined, 1, 2, 3].includes(row.version as undefined | number)) {
        fail('invalid', 'Unrecognized Step Code session header');
      }
      header = row;
      continue;
    }
    if (row.type === 'session') fail('invalid', 'Multiple Step Code session headers in one transcript');
    if (row.type === 'session_info') nativeTitle = titleOf(row.name);
    const liveContext = row.type === 'custom' && row.customType === liveContextType ||
      row.type === 'compaction' && object(row.details) && Object.hasOwn(row.details, 'liveContext');
    stepMarker ||= liveContext;
    if (row.type === 'message' && object(row.message) && row.message.role === 'user') {
      const text = stepText(row.message);
      if (text.trim()) { userCount++; firstUser ??= titleCandidateFromUserText(text); }
    }
    if (withHistory) entries.push({ type: row.type, id: row.id, parentId: row.parentId, ordinal,
      ...(row.type === 'message' ? { wellFormedMessage: object(row.message) } : {}),
      ...(row.type === 'compaction' ? { firstKeptEntryId: row.firstKeptEntryId, firstKeptEntryIndex: row.firstKeptEntryIndex } : {}),
      ...(liveContext ? { liveContext, reset: row.type === 'custom' && object(row.data) && row.data.version === 1 &&
        row.data.reset === true } : {}) });
    ordinal++;
  }
  if (!header) fail('invalid', 'Missing Step Code session header');
  if (stamp(info) !== stamp(await fileInfo(path))) fail('conflict', 'Step Code transcript changed while reading; preview again');
  return { header, entries, nativeTitle, firstUser, userCount, stepMarker, info, ...counts, sourceHash: hash.digest('hex') };
}

function lineage(header: RecordData) {
  const child = header.origin === 'subagent' || /^(?:subagent|workflow)-/.test(header.id);
  const recorded = sessionId(header.parentSessionId);
  if (recorded === header.id) fail('invalid', 'Step Code session cannot be its own parent');
  return { parentSessionId: recorded, relation: child ? 'subagent' as const :
    recorded || typeof header.parentSession === 'string' || typeof header.branchedFrom === 'string' ? 'fork' as const : undefined };
}

function timestamps(saved: Source) {
  return { createdAt: normalizeTimestamp(saved.header.timestamp, Number(saved.info.birthtimeMs)),
    updatedAt: Number(saved.info.mtimeMs) };
}

function activePath(saved: Source) {
  if ((saved.header.version ?? 1) === 1) return saved.entries;
  if (saved.entries.some(row => !sessionId(row.id) || row.parentId !== null && !sessionId(row.parentId))) {
    fail('invalid', 'Step Code branch entry is missing a valid ID or parent');
  }
  const path = activeBranch(saved.entries, 'id', 'parentId');
  if (path.some((entry, i) => i > 0 && entry.parentId !== path[i - 1]!.id)) {
    fail('invalid', 'Step Code active branch has an out-of-order parent');
  }
  return path;
}

async function readActive(path: string, saved: Source, entries: RecordData[]) {
  const rows: RecordData[] = [], active = new Set(entries.map(entry => entry.ordinal));
  const version: number = saved.header.version ?? 1;
  const plan = saved.malformedLines ? undefined : planStepContext(entries, version);
  const wanted = new Set(plan?.ordinals), raw = new Map<number, RecordData>();
  const hash = createHash('sha256'), counts = { malformedLines: 0 };
  let ordinal = -1, droppedThinkingCount = 0, droppedSystemInjections = 0;
  let overlay: { saved: unknown; compacted: boolean } | undefined;
  for await (const entry of rolloutJsonRows(path, hash, counts, 'Step Code', true)) {
    const i = ordinal++;
    if (!active.has(i)) continue;
    if (wanted.has(i)) {
      const message = stepContextMessage(entry, version);
      if (message) raw.set(i, message);
    }
    if (plan?.overlay?.ordinal === i) {
      const compacted = plan.overlay.compacted;
      overlay = { saved: compacted ? (object(entry.details) ? entry.details.liveContext : undefined) : entry.data, compacted };
    }
    if (entry.type === 'compaction' && typeof entry.summary === 'string') {
      const summary = stepSummary(entry.summary);
      if (summary) rows.push({ type: 'compaction', timestamp: entry.timestamp, summary, sourceBoundary: true });
      continue;
    }
    if (entry.type === 'custom_message') droppedSystemInjections++;
    if (entry.type !== 'message' || !object(entry.message)) continue;
    const message = entry.message, role = message.role;
    if (['system', 'developer', 'custom', 'hookMessage'].includes(role)) { droppedSystemInjections++; continue; }
    if (!['user', 'assistant', 'toolResult'].includes(role)) continue;
    const content = stepText(message), timestamp = entry.timestamp ?? message.timestamp;
    if (Array.isArray(message.content)) droppedThinkingCount += message.content.filter(b => b?.type === 'thinking').length;
    if (role === 'assistant') {
      const toolCalls = stepCalls(message).flatMap(call => typeof call.id === 'string' && call.id &&
        typeof call.name === 'string' && call.name && object(call.arguments) ?
        [{ type: 'toolCall', id: call.id, name: call.name, arguments: call.arguments }] : []);
      if (content || toolCalls.length) rows.push({ role, content, timestamp, toolCalls });
    } else if (role === 'toolResult' && typeof message.toolCallId === 'string') {
      rows.push({ role, content, timestamp, toolCallId: message.toolCallId, isError: message.isError === true });
    } else if (role === 'user' && content) rows.push({ role, content, timestamp });
  }
  if (hash.digest('hex') !== saved.sourceHash || stamp(saved.info) !== stamp(await fileInfo(path))) {
    fail('conflict', 'Step Code transcript changed while reconstructing its active branch; preview again');
  }
  const activeContext = plan ? restoreStepContext(plan.ordinals.flatMap(i => raw.get(i) ?? []), overlay) : undefined;
  return { rows, droppedThinkingCount, droppedSystemInjections, activeContext };
}

export class StepCodeAdapter implements ProviderAdapter {
  readonly id = id;
  readonly displayName = 'Step Code';
  readonly vendor = 'StepFun';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const { trusted, shared } = await defaults();
    const roots = (await resolveExistingRoots([...trusted, ...shared, ...overrides], true)).filter(path => !isPiPath(path));
    return { agentId: id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind,
      detected: roots.length > 0, roots };
  }

  async discoverLocal(roots: string[]) {
    const { trusted, shared } = await defaults();
    const explicit = new Set(await resolveExistingRoots(roots, true));
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of await pathsFor(roots)) try {
      const saved = await scan(path, false);
      // Pi honors the same env variables. A shared root alone cannot identify the product.
      if (!explicit.has(path) && !trusted.some(root => nested(root, path)) &&
        shared.some(root => nested(root, path)) && !saved.stepMarker) {
        warning ??= 'A shared Pi/Step Code root contains transcripts without a Step Code marker. Add an individual file to select it explicitly.';
        continue;
      }
      const cwd = cwdOf(saved.header.cwd), sid = sessionId(saved.header.id)!;
      const source = dirname(path);
      sessions.push(fromCwd({ agentId: id, sessionId: sid, sourcePath: path, workspacePath: cwd, sourceProfile: source,
        title: saved.nativeTitle || saved.firstUser || sid, ...timestamps(saved), sizeBytes: Number(saved.info.size),
        bodyAvailable: saved.userCount > 0, ...lineage(saved.header) }, localProject(id, 'fallback', source, null, basename(source))));
    } catch { warning ??= 'A candidate Step Code transcript could not be read safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const project = s.project!, prior = groups.get(project.id), path = project.path ?? '';
      groups.set(project.id, { agentId: id, id: project.id, path, displayName: project.displayName, sourceRoot: s.sourceProfile!,
        sourceRoots: roots, existsOnDisk: !!path && (prior?.existsOnDisk ?? await isDirectory(path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, s.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal([...(workspace.sourceRoots ?? [workspace.sourceRoot])])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath;
    if (ref.agentId !== id || !isAbsolute(path) || !isStepCodeSessionPath(path) ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(path)) fail('invalid', 'Invalid Step Code session reference');
    const saved = await scan(path, true);
    if (saved.header.id !== ref.sessionId) fail('conflict', 'Step Code transcript identity changed');
    const { rows, droppedSystemInjections, droppedThinkingCount, activeContext } = await readActive(path, saved, activePath(saved));
    const { createdAt, updatedAt } = timestamps(saved);
    const warnings = [note];
    if (saved.malformedLines) warnings.push(`${saved.malformedLines} malformed Step Code JSONL lines were skipped.`);
    if (!activeContext) warnings.push('Step Code portable continuation could not be verified; the observed archive is subject to the continuation budget.');
    const session = await sessionFromRecords({ agent: id, id: ref.sessionId, path, cwd: cwdOf(saved.header.cwd),
      created: createdAt, updated: updatedAt, title: saved.nativeTitle || saved.firstUser, rows, warnings, sourceHash: saved.sourceHash });
    return { ...session, activeContext, droppedSystemInjections, droppedThinkingCount, ...lineage(saved.header) };
  }
}
