import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { cleanTitleText, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, type CanonicalContextMessage, type DiscoveredSession, type ExternalSessionRef,
  type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { home } from './file-adapter.ts';
import { fromCwd, localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { isDirectory, resolveExistingRoots, walkFiles } from './utils.ts';

const id = 'oh-my-pi';
const note = 'Oh My Pi local journals. The observed branch and verified portable continuation are separate.';
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const nonempty = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && !v.includes('\0');
const cwdOf = (v: unknown) => nonempty(v) && isAbsolute(v) ? v : undefined;
const titleOf = (v: unknown) => typeof v === 'string' ? truncateTitle(cleanTitleText(v)) : '';
export const isOhMyPiSessionPath = (path: string) => /\.jsonl(?:\.gz)?$/.test(path);
const stamp = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const statFile = (path: string) => lstat(path, { bigint: true }).catch(() => undefined);
const entriesOf = (path: string) => readdir(path, { withFileTypes: true }).catch(() => []);

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

async function roots() {
  const config = home('.omp'), bases = [join(config, 'agent')];
  const xdg = cwdOf(process.env.XDG_DATA_HOME) && process.platform !== 'win32' ? join(process.env.XDG_DATA_HOME!, 'omp') : undefined;
  if (xdg) bases.push(xdg);
  const profileRoots = [{ base: config, flatten: false }, ...(xdg ? [{ base: xdg, flatten: true }] : [])];
  for (const { base, flatten } of profileRoots) {
    for (const entry of await entriesOf(join(base, 'profiles'))) {
      if (entry.isDirectory()) bases.push(join(base, 'profiles', entry.name, ...(flatten ? [] : ['agent'])));
    }
  }
  const trusted = await resolveExistingRoots(bases.flatMap(base => [join(base, 'sessions'), join(base, 'archive', 'sessions')]));
  const agent = process.env.PI_CODING_AGENT_DIR?.trim(), configDir = process.env.PI_CONFIG_DIR?.trim();
  const hinted = await resolveExistingRoots([
    process.env.PI_CODING_AGENT_SESSION_DIR?.trim() ?? '',
    ...(agent ? [join(agent, 'sessions'), join(agent, 'archive', 'sessions')] : []),
    ...(configDir ? [home(join(configDir, 'agent', 'sessions'))] : []),
  ]);
  return { trusted, hinted };
}

function slot(row: RecordData) {
  return row.type === 'title' && row.v === 1 && typeof row.title === 'string' && typeof row.updatedAt === 'string' &&
    typeof row.pad === 'string' && (row.source === undefined || ['auto', 'user'].includes(row.source));
}

function header(row: RecordData) {
  return row.type === 'session' && nonempty(row.id) && [undefined, 1, 2, 3].includes(row.version);
}

async function parentHeader(path: string) {
  if (!(await statFile(path))?.isFile()) return;
  try {
    let first = true;
    for await (const row of rolloutJsonRows(path, createHash('sha256'), { malformedLines: 0 }, 'Oh My Pi', true)) {
      if (first && slot(row)) { first = false; continue; }
      return header(row) ? row.id as string : undefined;
    }
  } catch { /* Lineage is optional when the parent is unavailable. */ }
}

async function describeLineage(path: string, meta: RecordData) {
  const parentRef = meta.continuationOf ?? meta.parentSession;
  const stem = dirname(path);
  const structural = await parentHeader(`${stem}.jsonl`) ?? await parentHeader(`${stem}.jsonl.gz`);
  const raw = nonempty(parentRef) && !/[\\/]/.test(parentRef) && !isOhMyPiSessionPath(parentRef) ? parentRef : undefined;
  // Do not follow arbitrary paths from a journal. Resolve only a matching sibling or its structural parent.
  const base = typeof parentRef === 'string' ? parentRef.split(/[\\/]/).at(-1) : undefined;
  const sibling = base && isOhMyPiSessionPath(base) ? await parentHeader(join(dirname(path), base)) : undefined;
  const parent = structural ?? raw ?? sibling;
  return { parentSessionId: parent && parent !== meta.id ? parent : undefined,
    relation: structural && structural !== meta.id ? 'subagent' as const : nonempty(meta.continuationOf) ? 'child' as const :
      nonempty(meta.parentSession) || nonempty(meta.branchedFrom) ? 'fork' as const : undefined };
}

type IndexRow = { type: string; id: string; parentId: string | null; leaf?: string | null; index: number;
  kept?: unknown; keptIndex?: unknown; opaque?: boolean; prompt?: string };
function activeBranch(entries: IndexRow[], linear: boolean) {
  if (linear) return entries;
  const byId = new Map(entries.map(row => [row.id, row]));
  if (entries.some(row => !nonempty(row.id) || row.parentId !== null && !nonempty(row.parentId) ||
    row.leaf !== undefined && row.leaf !== null && !nonempty(row.leaf)) || byId.size !== entries.length) {
    fail('invalid', 'Invalid Oh My Pi journal entry identity');
  }
  const last = entries.at(-1);
  let leaf = last?.leaf === undefined ? last?.id : last.leaf;
  if (leaf && !byId.has(leaf)) {
    leaf = null;
    for (let i = entries.length - 1; i >= 0; i--) {
      const candidate = entries[i]!;
      if (candidate.leaf === undefined || candidate.leaf === candidate.id) { leaf = candidate.id; break; }
    }
  }
  const path: IndexRow[] = [];
  while (leaf) {
    const row = byId.get(leaf);
    if (!row || path.length && row.index >= path.at(-1)!.index) fail('invalid', 'Broken Oh My Pi active parent chain');
    path.push(row);
    leaf = row.parentId;
  }
  return path.reverse();
}

function messageOf(row: RecordData): RecordData | undefined {
  const message = row.type === 'message' ? row.message : row.type === 'custom_message' ? { ...row, role: 'custom' } : undefined;
  if (!object(message)) return;
  if (message.role === 'custom' && message.customType === 'skill-prompt' && message.attribution === 'user' &&
    !message.excludeFromContext && object(message.details)) {
    const { __queueChipText, prompt, name, args } = message.details;
    const text = [__queueChipText, prompt, nonempty(name) ? `/skill:${name}${nonempty(args) ? ` ${args}` : ''}` : args].find(nonempty);
    if (text) return { role: 'user', content: text };
  }
  return message;
}

function userMessage(m: RecordData) {
  return m.role === 'user' && m.synthetic !== true && m.attribution !== 'agent' && m.excludeFromContext !== true;
}

function textOf(content: unknown) {
  return portableText(Array.isArray(content) ? content.filter(b => object(b) && b.type === 'text' &&
    b.hidden !== true && b.visible !== false) : content);
}

function opaqueCompaction(row: RecordData) {
  return row.method !== undefined && !['soft', 'handoff'].includes(row.method) || row.fromExtension === true ||
    row.providerReplayThroughEntryId !== undefined || (object(row.details) && row.details.kind === 'experimental-context-rollover') ||
    (object(row.preserveData) && Object.keys(row.preserveData).length > 0);
}

function contextPlan(path: IndexRow[], linear: boolean, malformed: number) {
  if (malformed) return;
  let boundary = path.length - 1;
  while (boundary >= 0 && !['compaction', 'reset_boundary'].includes(path[boundary]!.type)) boundary--;
  const marker = path[boundary];
  if (!marker || marker.type === 'reset_boundary') {
    return { kept: path.slice(boundary + 1), reset: marker?.type === 'reset_boundary' };
  }
  if (marker.opaque) return;
  const k = linear && Number.isSafeInteger(marker.keptIndex) ? Number(marker.keptIndex) - 1 :
    path.findIndex(r => r.id === marker.kept);
  if (k < 0 || k >= boundary || path.slice(k, boundary).some(r => r.type === 'reset_boundary')) return;
  return { kept: [...path.slice(k, boundary), ...path.slice(boundary + 1)], summary: marker.index, reset: false };
}

async function scan(path: string) {
  const info = await statFile(path);
  if (!info?.isFile()) fail('invalid', 'Oh My Pi source must be a regular file');
  const hash = createHash('sha256'), counts = { malformedLines: 0 }, entries: IndexRow[] = [];
  let meta: RecordData | undefined, titleSlot: RecordData | undefined, titleAudit: string | undefined;
  let marker = false;
  for await (const decoded of rolloutJsonRows(path, hash, counts, 'Oh My Pi', true)) {
    const row: RecordData = decoded;
    if (!meta) {
      if (!titleSlot && slot(row)) { titleSlot = row; continue; }
      if (!header(row)) fail('invalid', 'Unsupported Oh My Pi session header');
      meta = row;
      continue;
    }
    if (typeof row.type !== 'string' || row.type === 'session' || row.type === 'title') fail('invalid', 'Invalid Oh My Pi journal entry');
    if (row.type === 'title_change' && typeof row.title === 'string') titleAudit = row.title;
    marker ||= ['title_change', 'reset_boundary'].includes(String(row.type)) || row.activeLeafId !== undefined;
    const m = messageOf(row);
    const text = m && userMessage(m) ? textOf(m.content) : '';
    entries.push({ type: row.type, id: row.id, parentId: row.parentId, leaf: row.activeLeafId, index: entries.length,
      ...(text.trim() ? { prompt: titleCandidateFromUserText(text) ?? '' } : {}),
      ...(row.type === 'compaction' ? { kept: row.firstKeptEntryId, keptIndex: row.firstKeptEntryIndex, opaque: opaqueCompaction(row) } : {}) });
  }
  if (!meta) fail('invalid', 'Oh My Pi session header missing');
  const after = await statFile(path);
  if (!after || stamp(info) !== stamp(after)) fail('conflict', 'Oh My Pi transcript changed while reading; preview again');
  const linear = (meta.version ?? 1) === 1 || entries.every(r => !nonempty(r.id));
  const active = activeBranch(entries, linear), users = active.filter(row => row.prompt !== undefined).length;
  const title = titleOf(titleSlot ? titleSlot.title : titleAudit ?? meta.title) || active.find(row => row.prompt)?.prompt || meta.id;
  return { meta, info, title, marker: !!titleSlot || marker, users, sourceHash: hash.digest('hex'),
    path: active, linear, malformed: counts.malformedLines };
}

const metadataTypes = new Set(['model_usage', 'thinking_level_change', 'model_change', 'service_tier_change', 'sampling_change',
  'custom', 'label', 'title_change', 'session_info', 'ttsr_injection', 'credential_pin', 'session_init', 'mode_change', 'reset_boundary', 'session_exit']);
async function project(path: string, saved: Awaited<ReturnType<typeof scan>>) {
  const active = new Set(saved.path.map(row => row.index)), plan = contextPlan(saved.path, saved.linear, saved.malformed);
  const selected = new Set(plan?.kept.map(row => row.index)), hash = createHash('sha256');
  const records: RecordData[] = [], messages: CanonicalContextMessage[] = [];
  const discardedCalls = new Set<string>();
  let seenHeader = false, index = -1, verified = !!plan, summary = '', omitted = 0, droppedThinkingCount = 0, users = 0;
  for await (const row of rolloutJsonRows(path, hash, { malformedLines: 0 }, 'Oh My Pi', true)) {
    if (!seenHeader) { if (row.type === 'session') seenHeader = true; continue; }
    index++;
    if (!active.has(index)) continue;
    const use = selected.has(index), timestamp = row.timestamp;
    if (row.type === 'compaction' || row.type === 'branch_summary') {
      const text = typeof row.summary === 'string' && !(row.type === 'compaction' && opaqueCompaction(row)) ? portableText(row.summary).trim() : '';
      if (text) records.push({ type: 'compaction', summary: text, timestamp, sourceBoundary: true });
      if (plan?.summary === index) { summary = text; verified &&= !!text; }
      if (use && row.type === 'branch_summary' && text) messages.push({ role: 'user', text: `[Imported Oh My Pi branch summary]\n\n${text}` });
      continue;
    }
    const msg = messageOf(row);
    if (!msg) {
      if (use && !metadataTypes.has(String(row.type))) verified = false;
      continue;
    }
    const text = textOf(msg.content);
    if (userMessage(msg)) {
      if (text.trim()) {
        users++;
        records.push({ role: 'user', content: text, timestamp });
        if (use) messages.push({ role: 'user', text });
      } else if (use) omitted++;
    } else if (msg.role === 'assistant') {
      const calls = [];
      const blocks: unknown[] = Array.isArray(msg.content) ? msg.content : [];
      for (const b of blocks) {
        if (!object(b)) { if (use) verified = false; continue; }
        if (['thinking', 'redactedThinking', 'redacted_thinking'].includes(b.type)) { droppedThinkingCount++; if (use) omitted++; }
        else if (b.type === 'toolCall' && nonempty(b.id) && nonempty(b.name) && object(b.arguments) &&
          b.hidden !== true && b.visible !== false) calls.push({ callId: b.id, name: b.name, argumentsJson: JSON.stringify(b.arguments) });
        else if (b.type === 'image') { if (use) omitted++; }
        else if (b.type !== 'text' && use) verified = false;
      }
      if (text || calls.length) {
        records.push({ role: 'assistant', content: text, timestamp, toolCalls: calls.map(c =>
          ({ type: 'toolCall', id: c.callId, name: c.name, arguments: c.argumentsJson })) });
        if (use && !msg.retryRecovery && !['aborted', 'error'].includes(msg.stopReason)) messages.push({ role: 'assistant', text, calls });
        else if (use) for (const call of calls) discardedCalls.add(call.callId);
      }
    } else if (msg.role === 'toolResult' && nonempty(msg.toolCallId)) {
      const result = { role: 'tool' as const, callId: msg.toolCallId, text, isError: msg.isError === true };
      records.push({ role: 'tool', toolCallId: result.callId, content: text, isError: result.isError, timestamp });
      if (use && !discardedCalls.has(result.callId)) messages.push(result);
    } else if (use) {
      omitted++;
      if (!['user', 'custom', 'hookMessage', 'developer', 'system', 'bashExecution', 'pythonExecution', 'fileMention'].includes(msg.role)) {
        verified = false;
      }
    }
  }
  const after = await statFile(path);
  if (!after || stamp(saved.info) !== stamp(after) || hash.digest('hex') !== saved.sourceHash) {
    fail('conflict', 'Oh My Pi transcript changed while constructing history; preview again');
  }
  if (summary) messages.unshift({ role: 'user', text: `[Imported Oh My Pi context summary]\n\n${summary}` });
  if (verified && !messages.length && plan?.reset) {
    messages.push({ role: 'user', text: '[Oh My Pi cleared its continuation context. Earlier dialogue is archived only.]' });
  }
  return { records, users, droppedThinkingCount, activeContext: verified ? portableSnapshot(messages, omitted, 'native-resume') : undefined };
}

export class OhMyPiAdapter implements ProviderAdapter {
  readonly id = id;
  readonly displayName = 'Oh My Pi';
  readonly vendor = 'Oh My Pi';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const { trusted, hinted } = await roots();
    const found = await resolveExistingRoots([...trusted, ...hinted, ...overrides], true);
    return { agentId: id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!found.length, roots: found };
  }

  async discoverLocal(input: string[]) {
    const { trusted, hinted } = await roots(), files = new Set<string>();
    const explicit = new Set<string>();
    for (const root of await resolveExistingRoots(input, true)) {
      if (isOhMyPiSessionPath(root) && (await statFile(root))?.isFile()) { files.add(root); explicit.add(root); continue; }
      const nested = await resolveExistingRoots([join(root, 'sessions'), join(root, 'agent', 'sessions'), join(root, 'archive', 'sessions'), join(root, 'agent', 'archive', 'sessions')]);
      for (const dir of nested.length ? nested : [root]) for (const path of await walkFiles(dir, isOhMyPiSessionPath, 8)) {
        if (!relative(dir, path).split(sep).some(part => part.startsWith('.'))) files.add(path);
      }
    }
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of files) try {
      const saved = await scan(path);
      if (!saved.marker && !explicit.has(path) && hinted.some(r => inside(r, path)) && !trusted.some(r => inside(r, path))) {
        warning ??= 'Shared Pi storage requires an Oh My Pi marker or an explicitly selected journal.';
        continue;
      }
      const scope = dirname(path), mtime = Number(saved.info.mtimeMs);
      sessions.push({ ...fromCwd({ agentId: id, sessionId: saved.meta.id, sourcePath: path, sourceProfile: scope,
        workspacePath: cwdOf(saved.meta.cwd), title: saved.title, createdAt: normalizeTimestamp(saved.meta.timestamp, mtime),
        updatedAt: mtime, sizeBytes: Number(saved.info.size), bodyAvailable: saved.users > 0, estimatedTurns: saved.users,
        ...await describeLineage(path, saved.meta) }, localProject(id, 'fallback', scope, null, basename(scope))),
        archived: path.endsWith('.gz') });
    } catch { warning ??= 'An Oh My Pi journal could not be read safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, path = p.path ?? '', prior = groups.get(p.id);
      groups.set(p.id, { agentId: id, id: p.id, path, displayName: p.displayName, sourceRoot: s.sourceProfile!,
        sourceRoots: roots, existsOnDisk: !!path && (prior?.existsOnDisk ?? await isDirectory(path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(s.updatedAt, prior?.lastActiveAt ?? 0) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal([...(workspace.sourceRoots ?? [workspace.sourceRoot])])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath;
    if (ref.agentId !== id || !isAbsolute(path) || !isOhMyPiSessionPath(path) ||
      (ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(path))) fail('invalid', 'Invalid Oh My Pi session reference');
    const saved = await scan(path);
    if (saved.meta.id !== ref.sessionId) fail('conflict', 'Oh My Pi transcript identity changed');
    const body = await project(path, saved);
    if (!body.users) fail('invalid', 'No readable user turns on the active Oh My Pi branch');
    const warnings = [note];
    if (saved.malformed) warnings.push(`${saved.malformed} malformed Oh My Pi journal lines were skipped.`);
    if (!body.activeContext) warnings.push('Oh My Pi native continuation could not be verified; the observed archive is subject to the continuation budget.');
    const updated = Number(saved.info.mtimeMs);
    const session = await sessionFromRecords({ agent: id, id: ref.sessionId, path, cwd: cwdOf(saved.meta.cwd), title: saved.title,
      created: normalizeTimestamp(saved.meta.timestamp, updated), updated, rows: body.records, warnings, sourceHash: saved.sourceHash });
    return { ...session, activeContext: body.activeContext, droppedThinkingCount: body.droppedThinkingCount,
      ...await describeLineage(path, saved.meta) };
  }
}
