import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { computeContentHash, normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, type CanonicalContextMessage, type CanonicalToolCall, type DiscoveredSession,
  type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { home } from './file-adapter.ts';
import { fromCwd, localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const baseName = 'base_state.json';
const eventName = /^event-(\d{5,})-([a-z0-9_-]+)\.json$/i;
const uuid = /^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
const idOf = (v: unknown) => typeof v === 'string' && uuid.test(v) ? v.replace(/-/g, '').toLowerCase() : undefined;
const token = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && !v.includes('\0') && v.length <= 512;
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const cwdOf = (v: unknown) => token(v) && isAbsolute(v) ? v : undefined;
const stat = (path: string) => lstat(path, { bigint: true }).catch(error => {
  if (error?.code === 'ENOENT') return undefined;
  throw error;
});
const stamp = (s: Awaited<ReturnType<typeof stat>>): string | undefined =>
  s ? `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}` : undefined;
const decoder = new TextDecoder('utf-8', { fatal: true });

async function snapshot(path: string, limit: bigint) {
  const before = await stat(path);
  if (!before?.isFile()) fail('invalid', 'OpenHands source must be a regular file');
  if (before.size > limit) fail('too-large', 'OpenHands event or state exceeds its read limit');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (stamp(await file.stat({ bigint: true })) !== stamp(before)) fail('conflict', 'OpenHands source changed while reading');
    const bytes = Buffer.alloc(Number(before.size));
    for (let pos = 0; pos < bytes.length;) {
      const { bytesRead } = await file.read(bytes, pos, bytes.length - pos, pos);
      if (!bytesRead) fail('conflict', 'OpenHands source changed while reading');
      pos += bytesRead;
    }
    if (stamp(await file.stat({ bigint: true })) !== stamp(before) || stamp(await stat(path)) !== stamp(before)) {
      fail('conflict', 'OpenHands source changed while reading');
    }
    let value: unknown;
    try { value = JSON.parse(decoder.decode(bytes)); }
    catch { fail('invalid', 'Invalid OpenHands event or state JSON'); }
    if (!object(value)) fail('invalid', 'Unsupported OpenHands record');
    return { value, stamp: stamp(before), size: bytes.length, digest: createHash('sha256').update(bytes).digest('hex'),
      time: Number(before.mtimeNs / 1_000_000n) };
  } finally { await file.close(); }
}

async function eventFiles(dir: string) {
  if (!(await stat(dir))?.isDirectory()) fail('invalid', 'OpenHands requires a regular events directory');
  const files = (await readdir(dir, { withFileTypes: true })).flatMap(entry => {
    if (!entry.name.startsWith('event-') || !entry.name.endsWith('.json')) return [];
    const match = eventName.exec(entry.name);
    if (!entry.isFile() || !match) fail('invalid', 'Unsupported OpenHands event filename');
    return [{ name: entry.name, ordinal: Number(match[1]), suffix: match[2]! }];
  }).sort((a, b) => a.ordinal - b.ordinal);
  if (files.some((file, i) => file.ordinal !== i)) fail('invalid', 'OpenHands event sequence has a gap or duplicate');
  return files;
}

type Call = Omit<CanonicalToolCall, 'resultText' | 'isError'>;
type Item =
  | { kind: 'user' | 'assistant'; text: string; portable: boolean; omitted: number }
  | { kind: 'call'; text: string; call: Call; portable: boolean; omitted: number; response?: string; startsToolLoop: boolean }
  | { kind: 'result'; text: string; callId: string; actionId: string; name: string; error: boolean; portable: boolean; cwd?: string }
  | { kind: 'condense'; forget: string[]; summary?: string; offset?: number; valid: boolean }
  | { kind: 'system' | 'ignore' | 'opaque' };
type Event = { id: string; parent?: string; time: number; item: Item; artifact: boolean };

function publicText(value: unknown) {
  if (typeof value === 'string') return { text: portableText(value), portable: true, omitted: 0 };
  let portable = Array.isArray(value), omitted = 0;
  const chunks: string[] = [];
  for (const part of Array.isArray(value) ? value : []) {
    if (!object(part) || part.type !== 'text' || typeof part.text !== 'string' || part.thought === true ||
      part.hidden === true || part.thoughtSignature) { omitted++; portable = false; continue; }
    const text = portableText(part.text);
    if (!text && part.text) omitted++;
    chunks.push(text);
  }
  return { text: chunks.join(''), portable, omitted };
}

const artifactKinds = ['ConversationStateUpdateEvent', 'ConversationErrorEvent'];
function eventItem(ev: RecordData): Item {
  if (ev.kind === 'MessageEvent' && object(ev.llm_message)) {
    const msg = ev.llm_message;
    const kind = ev.source === 'user' && msg.role === 'user' ? 'user' :
      ev.source === 'agent' && msg.role === 'assistant' ? 'assistant' : undefined;
    if (!kind) return { kind: 'opaque' };
    const content = publicText(msg.content);
    return { kind, ...content, portable: content.portable && (!msg.tool_calls ||
      Array.isArray(msg.tool_calls) && !msg.tool_calls.length) && !msg.tool_call_id && !msg.name,
      omitted: content.omitted + (Array.isArray(ev.extended_content) ? ev.extended_content.length : 0) };
  }
  if (ev.kind === 'ActionEvent' && ev.source === 'agent' && object(ev.tool_call) &&
    token(ev.tool_call_id) && ev.tool_call.id === ev.tool_call_id && token(ev.tool_name) &&
    ev.tool_call.name === ev.tool_name && typeof ev.tool_call.arguments === 'string') {
    let args: unknown;
    try { args = JSON.parse(ev.tool_call.arguments); } catch { return { kind: 'opaque' }; }
    if (!object(args)) return { kind: 'opaque' };
    const thought = publicText(ev.thought ?? []);
    return { kind: 'call', ...thought, portable: thought.portable && object(ev.action),
      call: { callId: ev.tool_call_id, name: ev.tool_name, argumentsJson: ev.tool_call.arguments },
      response: token(ev.llm_response_id) ? ev.llm_response_id : undefined,
      startsToolLoop: Array.isArray(ev.thinking_blocks) && ev.thinking_blocks.length > 0 };
  }
  if (ev.kind === 'ObservationEvent' && ev.source === 'environment' && object(ev.observation) &&
    token(ev.tool_call_id) && token(ev.action_id) && token(ev.tool_name)) {
    const observation = ev.observation;
    const content = publicText(observation.content);
    return { kind: 'result', text: content.text, portable: content.portable &&
      (!Array.isArray(observation.content) || observation.content.length === 0 || !!content.text),
      callId: ev.tool_call_id, actionId: ev.action_id, name: ev.tool_name, error: observation.is_error === true,
      cwd: cwdOf(observation.metadata?.working_dir) };
  }
  if (ev.kind === 'Condensation' && ev.source === 'environment') {
    const forget: unknown = ev.forgotten_event_ids ?? [];
    const summary = typeof ev.summary === 'string' ? portableText(ev.summary) : undefined;
    const offset = ev.summary_offset;
    const valid = Array.isArray(forget) && forget.every(token) && new Set(forget).size === forget.length &&
      (ev.summary == null && offset == null || !!summary?.trim() && Number.isSafeInteger(offset) && offset >= 0);
    return { kind: 'condense', forget: Array.isArray(forget) ? forget.filter(token) : [], summary,
      offset: Number.isSafeInteger(offset) ? offset : undefined, valid };
  }
  if (ev.kind === 'SystemPromptEvent') return { kind: 'system' };
  if (artifactKinds.includes(ev.kind) || ['CondensationRequest', 'PauseEvent'].includes(ev.kind)) return { kind: 'ignore' };
  return { kind: 'opaque' };
}

function activeBranch(state: RecordData, events: Event[]) {
  const byId = new Map(events.map((event, index) => [event.id, index]));
  if (byId.size !== events.length) fail('invalid', 'OpenHands event identity is duplicated');
  if ((state.head_is_empty !== undefined && typeof state.head_is_empty !== 'boolean') ||
    (state.leaf_event_id != null && !token(state.leaf_event_id)) ||
    (state.head_is_empty === true && state.leaf_event_id != null)) fail('invalid', 'Invalid OpenHands active branch state');
  let leaf: string | undefined = state.leaf_event_id ?? undefined;
  if (state.head_is_empty === true) return [];
  for (let i = events.length - 1; leaf == null && i >= 0; i--) if (!events[i]!.artifact) leaf = events[i]!.id;
  const branch: Event[] = [];
  let last = events.length;
  while (leaf !== undefined) {
    const i = byId.get(leaf);
    if (i === undefined || i >= last) fail('invalid', 'OpenHands active branch has a missing, cyclic or forward parent');
    const ev = events[i]!;
    branch.push(ev);
    last = i;
    leaf = ev.parent === '__root__' ? undefined : ev.parent ?? events[i - 1]?.id;
  }
  return branch.reverse();
}

function matching(callEvent: Event | undefined, result: Extract<Item, { kind: 'result' }>) {
  return callEvent?.id === result.actionId && callEvent.item.kind === 'call' &&
    callEvent.item.call.name === result.name;
}

function archive(branch: Event[]) {
  const rows: RecordData[] = [], pending = new Map<string, Event>(), calls = new Set<string>();
  let started = false;
  for (const ev of branch) {
    const { item, time: timestamp } = ev;
    if (item.kind === 'user' && item.text.trim()) {
      started = true; pending.clear();
      rows.push({ role: 'user', content: item.text, timestamp });
    }
    if (!started) continue;
    if (item.kind === 'assistant' && item.text.trim()) rows.push({ role: 'assistant', content: item.text, timestamp });
    if (item.kind === 'call' && !calls.has(item.call.callId)) {
      const { callId: id, name, argumentsJson } = item.call;
      calls.add(id); pending.set(id, ev);
      rows.push({ role: 'assistant', content: item.text, timestamp,
        toolCalls: [{ type: 'function', id, function: { name, arguments: argumentsJson } }] });
    }
    if (item.kind === 'result' && matching(pending.get(item.callId), item) && (item.text || item.portable)) {
      pending.delete(item.callId);
      rows.push({ role: 'tool', toolCallId: item.callId, content: item.text, isError: item.error, timestamp });
    }
    if (item.kind === 'condense' && item.summary?.trim()) rows.push({ type: 'compaction',
      summary: item.summary, timestamp, sourceBoundary: true });
  }
  return rows;
}

function continuation(branch: Event[], state: RecordData) {
  if (state.leaf_event_id == null && !branch.some(ev => ev.item.kind === 'condense')) return;
  if (object(state.blocked_messages) && Object.keys(state.blocked_messages).length ||
    object(state.blocked_actions) && Object.keys(state.blocked_actions).length) return;
  let view: Event[] = [];
  const summaryIds = new Set(branch.map(ev => ev.id));
  for (const ev of branch) {
    const item = ev.item;
    if (item.kind === 'ignore') continue;
    if (item.kind !== 'condense') { view.push(ev); continue; }
    if (!item.valid) return;
    const available = new Set(view.map(ev => ev.id)), forgotten = new Set(item.forget);
    if (item.forget.some(id => !available.has(id))) return;
    view = view.filter(ev => !forgotten.has(ev.id));
    if (item.summary && item.offset !== undefined) {
      if (item.offset > view.length || summaryIds.has(`${ev.id}-summary`)) return;
      summaryIds.add(`${ev.id}-summary`);
      view.splice(item.offset, 0, { ...ev, id: `${ev.id}-summary`, item: {
        kind: 'user', text: `[Imported OpenHands conversation summary]\n\n${item.summary}`, portable: true, omitted: 0,
      } });
    }
  }
  const messages: CanonicalContextMessage[] = [], pending = new Map<string, Event>(), batches = new Set<string>();
  const retained = new Set(view.map(ev => ev.id));
  const groups = new Map<string, string[]>();
  let loop: string[] | undefined;
  for (const ev of branch) {
    if (ev.item.kind === 'call' && ev.item.startsToolLoop) {
      loop = [];
      groups.set(`loop:${ev.id}`, loop);
    } else if (ev.item.kind !== 'call' && ev.item.kind !== 'result') loop = undefined;
    loop?.push(ev.id);
    if (ev.item.kind === 'call' && ev.item.response) {
      const key = `batch:${ev.item.response}`, group = groups.get(key) ?? [];
      group.push(ev.id);
      groups.set(key, group);
    }
  }
  // Do not claim the view is portable when SDK property enforcement would drop
  // the remaining half of a condensed batch or thinking-anchored tool loop.
  for (const group of groups.values()) {
    const count = group.filter(id => retained.has(id)).length;
    if (count && count !== group.length) return;
  }
  let omitted = 0;
  for (let i = 0; i < view.length; i++) {
    const ev = view[i]!;
    const item = ev.item;
    if (item.kind === 'system') { omitted++; continue; }
    if (item.kind === 'user' || item.kind === 'assistant') {
      if (!item.portable || !item.text.trim()) return;
      omitted += item.omitted;
      messages.push({ role: item.kind, text: item.text });
    } else if (item.kind === 'call') {
      if (!item.portable || pending.size || item.response && batches.has(item.response)) return;
      if (item.response) batches.add(item.response);
      const calls = [item.call];
      omitted += item.omitted;
      pending.set(item.call.callId, ev);
      while (item.response) {
        const next = view[i + 1];
        if (next?.item.kind !== 'call' || next.item.response !== item.response) break;
        if (!next.item.portable || next.item.text || pending.has(next.item.call.callId)) return;
        i++;
        calls.push(next.item.call);
        pending.set(next.item.call.callId, next);
        omitted += next.item.omitted;
      }
      messages.push({ role: 'assistant', text: item.text, calls });
    } else if (item.kind === 'result') {
      if (!item.portable || !matching(pending.get(item.callId), item)) return;
      pending.delete(item.callId);
      messages.push({ role: 'tool', callId: item.callId, text: item.text, isError: item.error });
    } else return;
  }
  return portableSnapshot(messages, omitted, 'native-resume');
}

async function readConversation(dir: string) {
  const id = idOf(basename(dir));
  if (!id || !(await stat(dir))?.isDirectory()) fail('invalid', 'Invalid OpenHands conversation directory');
  const basePath = join(dir, baseName), eventsDir = join(dir, 'events');
  const base = await snapshot(basePath, 8n * 1024n * 1024n);
  if (idOf(base.value.id) !== id) fail('conflict', 'OpenHands conversation ID differs from its directory');
  const events: Event[] = [], revisions: { path: string; stamp?: string }[] = [], digests = [base.digest];
  const files = await eventFiles(eventsDir);
  let sizeBytes = base.size;
  for (const file of files) {
    const path = join(eventsDir, file.name);
    const saved = await snapshot(path, 32n * 1024n * 1024n), raw = saved.value;
    if (!token(raw.id) || raw.id === '__root__' || !token(raw.kind) ||
      (/^[\da-f-]{8,}$/i.test(file.suffix) && raw.id !== file.suffix) ||
      (raw.parent_id != null && !token(raw.parent_id))) fail('invalid', 'Invalid OpenHands event identity');
    const time = normalizeTimestamp(typeof raw.timestamp === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+$/.test(raw.timestamp) ?
      `${raw.timestamp}Z` : raw.timestamp, 0);
    events.push({ id: raw.id, parent: typeof raw.parent_id === 'string' ? raw.parent_id : undefined,
      time, item: eventItem(raw), artifact: artifactKinds.includes(raw.kind) });
    revisions.push({ path, stamp: saved.stamp });
    digests.push(file.name, saved.digest);
    sizeBytes += saved.size;
  }
  const after = await eventFiles(eventsDir);
  if (files.length !== after.length || files.some((file, i) => file.name !== after[i]?.name) ||
    stamp(await stat(basePath)) !== base.stamp) fail('conflict', 'OpenHands conversation changed while reading');
  for (const rev of revisions) if (stamp(await stat(rev.path)) !== rev.stamp) fail('conflict', 'OpenHands event changed while reading');
  const branch = activeBranch(base.value, events), workspace = base.value.workspace;
  const result = branch.find(ev => ev.item.kind === 'result' && ev.item.cwd)?.item;
  const resultCwd = result?.kind === 'result' ? result.cwd : undefined;
  const cwd = cwdOf(workspace?.working_dir ?? workspace?.cwd) ?? resultCwd;
  const rows = archive(branch);
  const title = titleCandidateFromUserText(rows.find(row => row.role === 'user')?.content) || base.value.id;
  const createdAt = events.find(ev => ev.time)?.time ?? base.time;
  const updatedAt = events.reduce((time, ev) => Math.max(time, ev.time), createdAt);
  return { id: base.value.id as string, rows, branch, title, cwd, createdAt, updatedAt, sizeBytes,
    state: base.value, sourceHash: computeContentHash(JSON.stringify(digests)) };
}

async function findConversations(roots: readonly string[]) {
  const sessions = new Set<string>();
  for (const root of roots) {
    const direct = basename(root) === baseName ? dirname(root) : root;
    if (idOf(basename(direct)) && (await stat(join(direct, baseName)))?.isFile()) { sessions.add(direct); continue; }
    for (const container of [root, join(root, 'conversations')]) {
      for (const child of await readdir(container, { withFileTypes: true }).catch(() => [])) {
        if (!child.isDirectory() || !idOf(child.name)) continue;
        const dir = join(container, child.name);
        if ((await stat(join(dir, baseName)))?.isFile()) sessions.add(dir);
      }
    }
  }
  return sessions;
}

export class OpenHandsAdapter implements ProviderAdapter {
  readonly id = 'openhands';
  readonly displayName = 'OpenHands CLI';
  readonly vendor = 'OpenHands';
  readonly storageKind = 'json' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'OpenHands CLI disk event tree. No agent settings, secrets, or execution state are restored.';

  async detect(overrides: string[] = []) {
    const defaultRoot = process.env.OPENHANDS_CONVERSATIONS_DIR || join(process.env.OPENHANDS_PERSISTENCE_DIR || home('.openhands'), 'conversations');
    const roots = await resolveExistingRoots([...overrides, defaultRoot], true);
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, roots, detected: !!roots.length };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const dir of await findConversations(await resolveExistingRoots(roots, true))) try {
      const saved = await readConversation(dir), estimatedTurns = saved.rows.filter(row => row.role === 'user').length;
      sessions.push(fromCwd({ agentId: this.id, sessionId: saved.id, sourcePath: join(dir, baseName), sourceProfile: dir,
        workspacePath: saved.cwd, title: saved.title, createdAt: saved.createdAt, updatedAt: saved.updatedAt,
        sizeBytes: saved.sizeBytes, estimatedTurns, bodyAvailable: estimatedTurns > 0 },
      localProject(this.id, 'fallback', dirname(dir), null, basename(dirname(dir)))));
    } catch { warning = 'An OpenHands conversation changed or has an unsupported event tree.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const item of (await this.discoverLocal(roots)).sessions) {
      const p = item.project!, prior = groups.get(p.id), path = p.path ?? '';
      groups.set(p.id, { agentId: this.id, id: p.id, path, displayName: p.displayName, sourceRoot: dirname(item.sourceProfile!),
        sourceRoots: roots, existsOnDisk: !!path && (prior?.existsOnDisk ?? await isDirectory(path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, item.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(item => item.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath, dir = dirname(path);
    if (ref.agentId !== this.id || !isAbsolute(path) || basename(path) !== baseName ||
      idOf(ref.sessionId) === undefined || idOf(ref.sessionId) !== idOf(basename(dir)) ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== dir) fail('invalid', 'Invalid OpenHands conversation reference');
    const saved = await readConversation(dir);
    if (ref.workspacePath !== undefined && ref.workspacePath !== saved.cwd) fail('conflict', 'OpenHands workspace changed; preview again');
    if (!saved.rows.some(row => row.role === 'user')) fail('missing', 'OpenHands active branch has no readable user messages');
    const activeContext = continuation(saved.branch, saved.state);
    const session = await sessionFromRecords({ agent: this.id, id: saved.id, path, cwd: saved.cwd, title: saved.title,
      rows: saved.rows, created: saved.createdAt, updated: saved.updatedAt, sourceHash: saved.sourceHash,
      warnings: [this.formatNote, ...(!activeContext ? ['No verified OpenHands model window; continuation uses the selected branch archive.'] : [])] });
    return { ...session, ...(activeContext ? { activeContext } : {}) };
  }
}
