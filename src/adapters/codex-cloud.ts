import { createHash } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { cleanTitleText, truncateTitle } from '../ir/normalize.ts';
import { fail, ImporterError, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { resolveExistingRoots } from './utils.ts';

const agent = 'codex-cloud', name = 'Codex Cloud (offline)';
const note = 'Read-only AgentsView mirror import. Cloud tool types and attachments are only partially supported; no native active context is recorded.';
const mirrorName = /^([a-zA-Z0-9_-]{1,200})\.jsonl(?:\.zstd)?$/;
const account = /^[0-9a-f]{32}$/;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown) => typeof v === 'string' && !v.includes('\0') ? v : '';
const time = (v: unknown, multiplier: number) => {
  const ms = typeof v === 'number' ? Math.round(v * multiplier) : 0;
  return Number.isSafeInteger(ms) && ms > 0 ? ms : 0;
};
const threadId = (path: string) => mirrorName.exec(basename(path))?.[1];
export const isCodexCloudMirror = (path: string) => threadId(path) !== undefined;
const stamp = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

async function *mirrors(roots: readonly string[]) {
  const seen = new Set<string>();
  const entries = (path: string) => readdir(path, { withFileTypes: true }).catch(() => []);
  for (const root of await resolveExistingRoots(roots, true)) {
    if ((await lstat(root)).isFile()) {
      if (isCodexCloudMirror(root) && !seen.has(root)) { seen.add(root); yield root; }
      continue;
    }
    const folders = new Set([root]);
    for (const container of [root, join(root, agent), join(root, 'sources', agent)]) {
      if (await realpath(container).catch(() => undefined) !== container) continue;
      for (const entry of await entries(container)) {
        if (entry.isDirectory() && account.test(entry.name)) folders.add(join(container, entry.name));
      }
    }
    for (const folder of folders) for (const entry of await entries(folder)) {
      const path = join(folder, entry.name);
      if (entry.isFile() && isCodexCloudMirror(path) && !seen.has(path)) { seen.add(path); yield path; }
    }
  }
}

type CloudItem = { item: Record<string, unknown>; started: number; completed: number };
type CloudTurn = { started: number; items: Map<string, CloudItem> };
async function load(path: string) {
  const id = threadId(path);
  if (!id || !isAbsolute(path) || normalize(path) !== path || await realpath(path) !== path) fail('invalid', 'Invalid Codex Cloud mirror path');
  const before = await lstat(path, { bigint: true });
  if (!before.isFile()) fail('invalid', 'Codex Cloud mirror must be a regular file');
  const hash = createHash('sha256'), counts = { malformedLines: 0 }, turns = new Map<string, CloudTurn>();
  let listing: Record<string, unknown> | undefined, resume: Record<string, unknown> | undefined;
  let bytes = 0, lines = 0;
  const turnFor = (id: string) => {
    const turn = turns.get(id) ?? { started: 0, items: new Map<string, CloudItem>() };
    turns.set(id, turn);
    return turn;
  };
  for await (const row of rolloutJsonRows(path, hash, counts, name, true)) {
    if (!object(row.data) || !text(row.kind) || !text(row.fetched_at) || counts.malformedLines) fail('invalid', 'Malformed Codex Cloud mirror record');
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes > 64 * 1024 * 1024 || ++lines > 250_000) fail('too-large', 'Codex Cloud mirror exceeds its decode limit');
    const { data } = row;
    if (row.kind === 'thread' || row.kind === 'thread_resume') {
      if (data.id !== id) fail('conflict', 'Codex Cloud mirror thread identity differs from its filename');
      if (row.kind === 'thread') listing = data;
      else resume = data;
    } else if (row.kind === 'turn') {
      const id = text(data.id);
      if (!id) fail('invalid', 'Missing Codex Cloud turn identity');
      const turn = turnFor(id);
      turn.started = time(data.startedAt, 1000) || turn.started;
    } else if (row.kind === 'item') {
      const { item } = data, turnId = text(data.turnId);
      if (!turnId || !object(item) || !text(item.id) || !text(item.type)) fail('invalid', 'Malformed Codex Cloud item identity');
      const turn = turnFor(turnId), id = text(item.id), previous = turn.items.get(id);
      if (previous && previous.item.type !== item.type) fail('conflict', 'Codex Cloud item identity changed type');
      turn.items.set(id, { item, started: time(data.startedAtMs, 1) || previous?.started || 0,
        completed: time(data.completedAtMs, 1) || previous?.completed || 0 });
    }
  }
  if (counts.malformedLines || (!listing && !resume)) fail('invalid', 'Malformed Codex Cloud mirror or missing thread metadata');
  const after = await lstat(path, { bigint: true }).catch(() => undefined);
  if (!after || stamp(before) !== stamp(after) || await realpath(path) !== path) fail('conflict', 'Codex Cloud mirror changed while reading');
  return { id, listing, resume, turns, hash: hash.digest('hex'), sizeBytes: Number(before.size) };
}

function project(path: string, source: Awaited<ReturnType<typeof load>>) {
  const { id, listing, resume, turns, sizeBytes } = source;
  const profile = dirname(path), rows: RecordData[] = [];
  const environment = Array.isArray(listing?.environments)
    ? listing.environments.find(entry => object(entry) && (text(entry.environmentId) || text(entry.cwd))) : undefined;
  const cloudCwd = text(environment?.cwd) || text(listing?.cwd);
  const environmentId = text(environment?.environmentId);
  const group = localProject(agent, environmentId || cloudCwd ? 'native' : 'fallback',
    JSON.stringify([profile, environmentId, cloudCwd]), null, (cloudCwd && basename(cloudCwd)) || environmentId || name);
  let firstTime = 0, lastTime = 0, firstPrompt = '', omitted = 0, reasoning = 0, calls = 0;
  for (const turn of [...turns.values()].sort((a, b) => (a.started || Infinity) - (b.started || Infinity))) {
    let ownPrompt = false;
    for (const { item, started, completed } of turn.items.values()) {
      const timestamp = started || turn.started || undefined;
      if (timestamp) firstTime = firstTime ? Math.min(firstTime, timestamp) : timestamp;
      lastTime = Math.max(lastTime, completed, timestamp ?? 0);
      if (item.type === 'userMessage') {
        const parts = Array.isArray(item.content) ? item.content : [];
        const content = portableText(parts.filter(p => object(p) && p.type === 'text'));
        if (!content.trim() || parts.some(p => !object(p) || p.type !== 'text')) omitted++;
        ownPrompt = !!content.trim();
        if (ownPrompt) {
          firstPrompt ||= content;
          rows.push({ role: 'user', content, timestamp });
        }
      } else if (item.type === 'contextCompaction') {
        rows.push({ type: 'compaction', summary: '', sourceBoundary: true, timestamp });
      } else if (item.type === 'reasoning') {
        reasoning++;
      } else if (!ownPrompt) {
        omitted++;
      } else if (item.type === 'agentMessage' || item.type === 'plan') {
        const content = portableText(item.text);
        if (content.trim()) rows.push({ role: 'assistant', content, timestamp });
        else omitted++;
      } else if (item.type === 'commandExecution' && typeof item.command === 'string') {
        const callId = `cloud-call-${++calls}`, command = item.command, cwd = text(item.cwd);
        rows.push({ role: 'assistant', tool_calls: [{ type: 'function', id: callId,
          function: { name: 'shell_command', arguments: { command, ...(cwd ? { cwd } : {}) } } }], timestamp });
        if (typeof item.aggregatedOutput === 'string') rows.push({ role: 'tool', toolCallId: callId,
          content: item.aggregatedOutput, isError: ['failed', 'declined', 'interrupted'].includes(text(item.status)) ||
            (typeof item.exitCode === 'number' && item.exitCode !== 0), timestamp: completed || timestamp });
      } else {
        omitted++;
      }
    }
  }
  const title = truncateTitle(cleanTitleText(text(listing?.name) || text(resume?.name) || firstPrompt)) || id;
  const createdAt = time(listing?.createdAt, 1000) || firstTime;
  const updatedAt = Math.max(createdAt, lastTime, time(listing?.updatedAt, 1000));
  const fork = text(listing?.forkedFromId ?? resume?.forkedFromId), parent = text(listing?.parentThreadId ?? resume?.parentThreadId);
  const session: DiscoveredSession = { agentId: agent, sessionId: id, sourcePath: path, sourceProfile: profile,
    project: group, projectSource: group.projectSource, title, createdAt, updatedAt, sizeBytes, archived: false, bodyAvailable: !!firstPrompt,
    ...(fork ? { parentSessionId: fork, relation: 'fork' } : parent ? { parentSessionId: parent, relation: 'child' } : {}) };
  return { session, rows, omitted, reasoning };
}

export class CodexCloudAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = name;
  readonly vendor = 'OpenAI';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const roots: string[] = [];
    for (const root of await resolveExistingRoots([process.env.CODEX_CLOUD_MIRROR_DIR ?? '', ...overrides], true)) {
      for await (const _ of mirrors([root])) { roots.push(root); break; }
    }
    return { agentId: agent, displayName: name, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for await (const path of mirrors(roots)) try {
      sessions.push(project(path, await load(path)).session);
    } catch { warning ??= 'A Codex Cloud mirror could not be inspected safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, previous = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.id, displayName: p.displayName, sourceRoot: s.sourceProfile!,
        sourceRoots: roots, existsOnDisk: false, sessionCount: (previous?.sessionCount ?? 0) + 1,
        lastActiveAt: Math.max(previous?.lastActiveAt ?? 0, s.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath;
    if (ref.agentId !== agent || threadId(path) !== ref.sessionId ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(path)) fail('conflict', 'Codex Cloud mirror reference identity changed');
    try {
      const loaded = await load(path), { rows, session, omitted, reasoning } = project(path, loaded);
      if (!session.bodyAvailable) fail('missing', 'Codex Cloud mirror has no readable user messages');
      const source = await sessionFromRecords({ agent, id: session.sessionId, path, title: session.title,
        created: session.createdAt, updated: session.updatedAt, rows, sourceHash: loaded.hash,
        warnings: [note, ...(omitted ? [`${omitted} non-portable or unpaired Codex Cloud records were omitted.`] : [])] });
      return { ...source, droppedThinkingCount: reasoning,
        ...(session.parentSessionId ? { parentSessionId: session.parentSessionId, relation: session.relation } : {}) };
    } catch (error) {
      if (error instanceof ImporterError) throw error;
      fail('invalid', 'Could not decode Codex Cloud mirror');
    }
  }
}
