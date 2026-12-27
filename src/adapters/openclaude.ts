import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { cleanTitleText, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, type CanonicalContextMessage, type CanonicalToolCall, type DiscoveredSession, type ExternalSessionRef,
  type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { fromCwd, localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { isDirectory, resolveExistingRoots, walkFiles } from './utils.ts';

const agent = 'openclaude';
const note = 'OpenClaude local JSONL. Resume uses a verified portable parent chain, not the entire transcript.';
const record = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && !v.includes('\0');
const titleOf = (v: unknown) => str(v) ? truncateTitle(cleanTitleText(v)) : '';
export const isOpenClaudeSessionPath = (path: string) => /\.jsonl$/.test(path) && !basename(path).startsWith('.') &&
  !['sessions-index.jsonl', 'history.jsonl'].includes(basename(path));
const transcriptTypes = ['user', 'assistant', 'system', 'attachment', 'progress'];
const barrierTypes = new Set(['content-replacement', 'marble-origami-commit', 'marble-origami-snapshot']);
const stamp = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

function scope(path: string) {
  const parts = dirname(path).split(sep), sub = parts.lastIndexOf('subagents');
  if (sub > 1 && /^agent-.+\.jsonl$/.test(basename(path))) {
    return { project: parts.slice(0, sub - 1).join(sep) || sep, childOf: parts[sub - 1] };
  }
  return { project: dirname(path), childOf: undefined };
}

type Block = { kind: 'text'; text: string } | { kind: 'call'; call: CanonicalToolCall } |
  { kind: 'result'; callId: string; text: string; isError: boolean };
type Entry = { type: string; id?: string; parent?: string | null; logical?: string; owner?: string; time: number;
  cwd?: string; blocks: Block[]; unsafe: boolean; summary?: string; boundary?: boolean; segment?: unknown; progress?: boolean };
function publicText(content: unknown): string {
  if (Array.isArray(content)) return content.filter(b => record(b) && b.type === 'text').map(b => publicText(b.text)).filter(Boolean).join('\n');
  if (typeof content !== 'string' ||
    /^\s*<(?:system-reminder|local-command-(?:stdout|stderr|caveat)|command-(?:name|args|message)|teammate-message|task-notification)\b/i.test(content)) return '';
  return portableText(content);
}

function compactText(value: unknown) {
  return publicText(value)
    .replace(/^This session is being continued from a previous conversation that ran out of context\. The summary below covers the earlier portion of the conversation\.\s*/u, '')
    .split(/\n\n(?:If you need specific details from before compaction \(like exact code snippets, error messages, or content you generated\), read the full transcript at:|Recent messages are preserved verbatim\.|Continue the conversation from where it left off without asking)/u)[0]?.trim() || '';
}

function project(row: RecordData, order: number, fallback: number): Entry {
  const type = row.type, content: unknown = row.message?.content, blocks: Block[] = [];
  let unsafe = false;
  const entry: Entry = { type, id: str(row.uuid) ? row.uuid : undefined,
    parent: row.parentUuid === null || str(row.parentUuid) ? row.parentUuid : undefined,
    logical: str(row.logicalParentUuid) ? row.logicalParentUuid : undefined,
    owner: str(row.sessionId) ? row.sessionId : undefined,
    time: normalizeTimestamp(row.timestamp, fallback + order),
    cwd: str(row.cwd) && isAbsolute(row.cwd) ? row.cwd : undefined, blocks, unsafe };
  if (type === 'progress') return { ...entry, progress: true };
  if (type === 'system' && row.subtype === 'compact_boundary') return { ...entry, boundary: true,
    unsafe: row.snipMetadata !== undefined, segment: row.compactMetadata?.preservedSegment };
  if (row.isCompactSummary === true && type === 'user') return { ...entry, summary: compactText(content), unsafe: row.isVirtual === true };
  if (['microcompact_boundary', 'compact-summary', 'compact_summary'].includes(row.subtype) || row.snipMetadata !== undefined) {
    return { ...entry, unsafe: true };
  }
  if (type !== 'user' && type !== 'assistant') return { ...entry, unsafe: type === 'attachment' };
  if (row.isMeta || row.isVirtual || row.isVisibleInTranscriptOnly || row.message?.model === '<synthetic>') return entry;
  if (row.message?.role !== undefined && row.message.role !== type) return { ...entry, unsafe: true };
  for (const b of typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []) {
    if (!record(b)) { unsafe = true; continue; }
    if (b.type === 'text') {
      const text = publicText(b.text);
      if (text.trim()) blocks.push({ kind: 'text', text });
    } else if (type === 'assistant' && b.type === 'tool_use' && str(b.id) && str(b.name) && record(b.input)) {
      blocks.push({ kind: 'call', call: { callId: b.id, name: b.name, argumentsJson: JSON.stringify(b.input) } });
    } else if (type === 'user' && b.type === 'tool_result' && str(b.tool_use_id)) {
      if (b.content != null && typeof b.content !== 'string' && !Array.isArray(b.content)) unsafe = true;
      if (Array.isArray(b.content) && b.content.some(item => !record(item) || !['text', 'image', 'document'].includes(item.type))) unsafe = true;
      blocks.push({ kind: 'result', callId: b.tool_use_id, text: publicText(b.content), isError: b.is_error === true });
    } else if (!['thinking', 'redacted_thinking', 'image', 'document'].includes(b.type)) unsafe = true;
  }
  return { ...entry, unsafe: unsafe || (typeof content !== 'string' && !Array.isArray(content)) };
}

function chainOf(nodes: Map<string, Entry>, leaf: Entry, parentOf: (entry: Entry) => string | null | undefined) {
  const seen = new Set<string>(), chain: Entry[] = [];
  let current: Entry | undefined = leaf;
  while (current) {
    if (!current.id || seen.has(current.id)) return;
    seen.add(current.id);
    chain.push(current);
    const parent = parentOf(current);
    if (parent === null) return chain.reverse();
    if (!parent || !nodes.has(parent)) return;
    current = nodes.get(parent);
  }
}

function paths(entries: Entry[]) {
  const graph = entries.some(e => e.parent !== undefined);
  if (!graph) return { archive: entries, active: undefined };
  const nodes = new Map<string, Entry>();
  for (const e of entries) {
    if (!e.id && (e.progress || e.type === 'attachment')) continue;
    if (!e.id || nodes.has(e.id)) fail('invalid', 'OpenClaude has missing or duplicate transcript identities');
    nodes.set(e.id, e);
  }
  const structuralParent = (e: Entry) => (e.boundary ? e.logical ?? e.parent : e.parent) ?? null;
  const parents = new Set([...nodes.values()].flatMap(e => structuralParent(e) ?? []));
  const leaves = new Map<string, Entry>();
  for (const node of nodes.values()) {
    if (parents.has(node.id!)) continue;
    let current: Entry | undefined = node;
    const seen = new Set<string>();
    while (current && !seen.has(current.id!)) {
      seen.add(current.id!);
      if (current.type === 'user' || current.type === 'assistant' || current.boundary) { leaves.set(current.id!, current); break; }
      const parent = structuralParent(current);
      current = parent ? nodes.get(parent) : undefined;
    }
  }
  const sorted = [...leaves.values()].sort((a, b) => b.time - a.time);
  const leaf = sorted[0];
  if (!leaf) fail('invalid', 'OpenClaude transcript has no resolvable leaf');
  const archive = chainOf(nodes, leaf, structuralParent);
  if (!archive) fail('invalid', 'OpenClaude active branch is missing its parent chain');
  let index = archive.length - 1;
  while (index >= 0 && !archive[index]!.boundary) index--;
  if (sorted.length > 1 || archive.some(e => e.parent === undefined) || archive.some(e => e.progress)) {
    return { archive, active: undefined };
  }
  if (index < 0) return { archive, active: archive };
  const boundary = archive[index]!, tail = archive.slice(index + 1), summary = tail[0];
  if (boundary.parent !== null || boundary.unsafe || !summary?.summary || summary.parent !== boundary.id) return { archive, active: undefined };
  if (boundary.segment === undefined) return { archive, active: tail };
  const seg = boundary.segment;
  if (!record(seg) || !str(seg.headUuid) || !str(seg.tailUuid) || seg.anchorUuid !== summary.id) return { archive, active: undefined };
  // Read the original parent chain for archive; splice a second projection for resume.
  const start = archive.findIndex(e => e.id === seg.headUuid), end = archive.findIndex(e => e.id === seg.tailUuid);
  if (start < 0 || end < start || end >= index || archive.slice(start, end + 1).some(e => e.summary !== undefined || e.boundary)) {
    return { archive, active: undefined };
  }
  return { archive, active: [summary, ...archive.slice(start, end + 1), ...tail.slice(1)] };
}

function render(entries: Entry[]) {
  const rows: RecordData[] = [], messages: CanonicalContextMessage[] = [];
  const seen = new Set<string>(), pending = new Set<string>();
  let prompts = 0, first = '', omitted = 0, verified = true;
  let assistant: { text: string[]; calls: CanonicalToolCall[]; time: number } | undefined;
  function flush() {
    if (!assistant) return;
    const { text, calls, time } = assistant, content = text.join('\n');
    if (content || calls.length) {
      rows.push({ role: 'assistant', content, timestamp: time, toolCalls: calls.map(c =>
        ({ type: 'toolCall', id: c.callId, name: c.name, arguments: c.argumentsJson })) });
      messages.push({ role: 'assistant', text: content, calls });
    }
    assistant = undefined;
  }
  for (const e of entries) {
    if (e.unsafe) { verified = false; omitted++; }
    if (e.summary) {
      flush();
      rows.push({ type: 'compaction', summary: e.summary, timestamp: e.time, sourceBoundary: true });
      messages.push({ role: 'user', text: `[Imported OpenClaude context summary]\n\n${e.summary}` });
    } else if (e.type === 'assistant' && e.blocks.length) {
      if (!prompts && !messages.length) { verified = false; continue; }
      if (!assistant && pending.size) { verified = false; pending.clear(); }
      assistant ??= { text: [], calls: [], time: e.time };
      for (const block of e.blocks) {
        if (block.kind === 'text') assistant.text.push(block.text);
        else if (block.kind === 'call') {
          if (seen.has(block.call.callId)) { verified = false; continue; }
          seen.add(block.call.callId);
          pending.add(block.call.callId);
          assistant.calls.push(block.call);
        }
      }
    } else if (e.type === 'user' && e.blocks.length) {
      flush();
      const text: string[] = [];
      for (const block of e.blocks) {
        if (block.kind === 'text') text.push(block.text);
        else if (block.kind === 'result') {
          if (!pending.delete(block.callId)) { verified = false; continue; }
          rows.push({ role: 'tool', content: block.text, toolCallId: block.callId, isError: block.isError, timestamp: e.time });
          messages.push({ role: 'tool', callId: block.callId, text: block.text, isError: block.isError });
        }
      }
      if (text.length) {
        if (pending.size) { verified = false; pending.clear(); }
        const body = text.join('\n');
        first ||= titleCandidateFromUserText(body) ?? '';
        prompts++;
        rows.push({ role: 'user', content: body, timestamp: e.time });
        messages.push({ role: 'user', text: body });
      }
    }
  }
  flush();
  return { rows, messages, prompts, first, omitted, verified: verified && !pending.size };
}

async function load(path: string) {
  const info = await lstat(path, { bigint: true });
  if (!info.isFile()) fail('invalid', 'OpenClaude transcript must be a regular file');
  const updated = Number(info.mtimeMs), id = basename(path, '.jsonl'), { childOf, project: projectDir } = scope(path);
  const hash = createHash('sha256'), counts = { malformedLines: 0 }, entries: Entry[] = [];
  let custom = '', ai = '', sessionName = '', lineage: RecordData | undefined, latestBarrier = -1, lastBoundary = -1;
  for await (const raw of rolloutJsonRows(path, hash, counts, 'OpenClaude', true)) {
    const row: RecordData = raw;
    const own = row.sessionId === id || row.sessionId === undefined || (childOf && row.sessionId === childOf);
    if (own && row.type === 'custom-title') custom = titleOf(row.customTitle);
    if (own && row.type === 'ai-title') ai = titleOf(row.aiTitle);
    if (own) sessionName ||= titleOf(row.sessionName);
    if (row.type === 'session-branch' && row.sessionId === id && str(row.parentSessionId) && str(row.rootSessionId) &&
      str(row.branchedFromSessionId) && row.parentSessionId !== id) lineage = row;
    if (own && barrierTypes.has(row.type)) latestBarrier = entries.length;
    if (!transcriptTypes.includes(row.type) || (!childOf && row.isSidechain === true)) continue;
    if (row.parentUuid !== undefined && row.parentUuid !== null && !str(row.parentUuid)) {
      fail('invalid', 'Invalid OpenClaude parent identity');
    }
    const entry = project(row, entries.length, updated);
    if (entry.boundary) lastBoundary = entries.length;
    entries.push(entry);
  }
  const current = await lstat(path, { bigint: true }).catch(() => undefined);
  if (!current || stamp(current) !== stamp(info)) fail('conflict', 'OpenClaude transcript changed while reading; preview again');
  if (!entries.length && !custom && !ai && !sessionName) fail('missing', 'No supported OpenClaude transcript records');
  const ownIds = new Set([id, ...(childOf ? [childOf] : [])]);
  const inherited = new Set([lineage?.parentSessionId, lineage?.rootSessionId, lineage?.branchedFromSessionId].filter(str));
  let ownSeen = false;
  for (const entry of entries) {
    if (!entry.owner) continue;
    if (ownIds.has(entry.owner)) ownSeen = true;
    else if (!inherited.has(entry.owner) || ownSeen) fail('invalid', 'OpenClaude transcript contains conflicting session identities');
  }
  const selected = paths(entries), archive = render(selected.archive);
  const candidate = selected.active && !counts.malformedLines && latestBarrier < Math.max(0, lastBoundary) && !childOf ?
    render(selected.active) : undefined;
  const activeContext = candidate?.verified ? portableSnapshot(candidate.messages, candidate.omitted, 'native-resume') : undefined;
  const parentSessionId = childOf ?? lineage?.parentSessionId;
  return { id, project: projectDir, cwd: selected.archive.find(e => e.cwd)?.cwd, title: custom || ai || sessionName || archive.first || id,
    created: selected.archive[0]?.time ?? updated, updated, size: Number(info.size), ...counts,
    hash: hash.digest('hex'), archive, activeContext, parentSessionId,
    rootSessionId: childOf ?? lineage?.rootSessionId, relation: childOf ? 'subagent' as const : lineage ? 'fork' as const : undefined };
}

async function files(roots: readonly string[]) {
  const paths = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    if ((await lstat(root)).isFile()) { if (isOpenClaudeSessionPath(root)) paths.add(root); continue; }
    const projectRoot = join(root, 'projects'), projects = await isDirectory(projectRoot) ? projectRoot : root;
    const entries = await readdir(projects, { withFileTypes: true });
    const dirs = basename(projects) === 'projects' ? entries.filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => join(projects, e.name)) :
      [projects, ...entries.filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => join(projects, e.name))];
    for (const dir of dirs) {
      const children = dir === projects ? entries : await readdir(dir, { withFileTypes: true });
      for (const item of children) {
        if (!item.isFile() || !isOpenClaudeSessionPath(item.name)) continue;
        paths.add(join(dir, item.name));
        const childRoot = join(dir, basename(item.name, '.jsonl'), 'subagents');
        for (const file of await walkFiles(childRoot, name => /^agent-.+\.jsonl$/.test(name), 3)) paths.add(file);
      }
    }
  }
  return [...paths];
}

export class OpenClaudeAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'OpenClaude';
  readonly vendor = 'OpenClaude';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const configured = process.env.OPENCLAUDE_CONFIG_DIR?.trim();
    const roots = await resolveExistingRoots([join(homedir(), '.openclaude', 'projects'),
      configured ? join(configured, 'projects') : '', ...overrides], true);
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of await files(roots)) try {
      const s = await load(path);
      const info = fromCwd({ agentId: agent, sessionId: s.id, sourcePath: path, sourceProfile: s.project,
        workspacePath: s.cwd, title: s.title, createdAt: s.created, updatedAt: s.updated, sizeBytes: s.size,
        bodyAvailable: s.archive.prompts > 0, estimatedTurns: s.archive.prompts, parentSessionId: s.parentSessionId,
        rootSessionId: s.rootSessionId, relation: s.relation });
      sessions.push({ ...info, project: localProject(agent, 'native', s.project, s.cwd ?? null,
        s.cwd ? basename(s.cwd) || s.cwd : basename(s.project)), projectSource: 'native' });
    } catch { warning = 'An OpenClaude transcript could not be read safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const row of (await this.discoverLocal(roots)).sessions) {
      const p = row.project!, prior = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.path ?? '', displayName: p.displayName,
        sourceRoot: row.sourceProfile!, sourceRoots: roots, existsOnDisk: !!p.path && (prior?.existsOnDisk ?? await isDirectory(p.path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(row.updatedAt, prior?.lastActiveAt ?? 0) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(session => session.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath;
    if (ref.agentId !== agent || !isAbsolute(path) || !isOpenClaudeSessionPath(path) || basename(path, '.jsonl') !== ref.sessionId ||
      (ref.sourceProfile !== undefined && ref.sourceProfile !== scope(path).project)) fail('invalid', 'Invalid OpenClaude source identity');
    const s = await load(path);
    if (ref.workspacePath !== undefined && ref.workspacePath !== s.cwd) fail('conflict', 'OpenClaude workspace changed; refresh the source list');
    if (!s.archive.prompts) fail('missing', 'No readable user turns in the OpenClaude transcript');
    const session = await sessionFromRecords({ agent, id: s.id, path, title: s.title, cwd: s.cwd, created: s.created, updated: s.updated,
      rows: s.archive.rows, sourceHash: s.hash, warnings: [note, ...(s.malformedLines ? [`${s.malformedLines} malformed rows were skipped.`] : []),
        ...(!s.activeContext ? ['No verified OpenClaude continuation; use the budgeted archive.'] : [])] });
    return { ...session, activeContext: s.activeContext, parentSessionId: s.parentSessionId, rootSessionId: s.rootSessionId, relation: s.relation };
  }
}
