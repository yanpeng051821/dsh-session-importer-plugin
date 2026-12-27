import { createHash, type Hash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { cleanTitleText, truncateTitle } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { fromCwd, localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const eventsFile = 'events.jsonl';
const maxBytes = 128 * 1024 * 1024, maxLine = 8 * 1024 * 1024, maxIndex = 16 * 1024 * 1024;
const id = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,199}$/i.test(value);
const text = (value: unknown): string => typeof value === 'string' ? portableText(value).trim() : '';
const ms = (value: unknown): number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);

async function stamp(path: string) {
  const s = await lstat(path, { bigint: true }).catch(error => {
    if (error?.code === 'ENOENT') return;
    throw error;
  });
  if (!s) return;
  if (!s.isFile()) fail('invalid', 'Junie requires a regular file');
  return { key: `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`, size: Number(s.size), time: Number(s.mtimeMs) };
}

async function scan(path: string, source: NonNullable<Awaited<ReturnType<typeof stamp>>>,
  limit: number, consume: (row: RecordData) => void, hash?: Hash) {
  if (source.size > limit) fail('too-large', 'Junie snapshot exceeds the read limit');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const parse = (line: Buffer) => {
    if (line.length > maxLine) fail('too-large', 'Junie record exceeds 8 MiB');
    let row: unknown;
    try {
      const raw = decoder.decode(line);
      if (!raw.trim()) return;
      row = JSON.parse(raw);
    } catch { fail('invalid', 'Malformed Junie JSONL record'); }
    if (!object(row)) fail('invalid', 'Malformed Junie JSONL record');
    consume(row);
  };
  try {
    const s = await handle.stat({ bigint: true });
    if (!s.isFile() || `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}` !== source.key) {
      fail('conflict', 'Junie source changed; preview again');
    }
    let read = 0, carry = Buffer.alloc(0);
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      read += chunk.length;
      if (read > source.size) fail('conflict', 'Junie source changed; preview again');
      hash?.update(chunk);
      const bytes = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      let start = 0;
      for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, start)) {
        parse(bytes.subarray(start, end));
        start = end + 1;
      }
      carry = Buffer.from(bytes.subarray(start));
      if (carry.length > maxLine) fail('too-large', 'Junie record exceeds 8 MiB');
    }
    if (read !== source.size || (await stamp(path))?.key !== source.key) fail('conflict', 'Junie source changed; preview again');
    if (carry.length) parse(carry);
  } finally { await handle.close(); }
}

async function readIndex(path: string, source: Awaited<ReturnType<typeof stamp>>) {
  const result = new Map<string, { cwd?: string; title: string; created: number; updated: number }>();
  if (source) await scan(path, source, maxIndex, row => {
    if (!id(row.sessionId)) fail('invalid', 'Invalid Junie session index record');
    const cwd = typeof row.projectDir === 'string' && !row.projectDir.includes('\0') && isAbsolute(row.projectDir) ? row.projectDir : undefined;
    result.set(row.sessionId, { cwd, title: text(row.taskName), created: ms(row.createdAt), updated: ms(row.updatedAt) });
  });
  return result;
}

type Version = NonNullable<Awaited<ReturnType<typeof stamp>>>;
async function transcript(path: string, source: Version, hash?: Hash) {
  type Entry = { role: 'user' | 'assistant'; content: string; timestamp: number; active: boolean; owner?: Entry };
  const entries: Entry[] = [], requests = new Map<string, Entry>(), answers = new Map<Entry, Map<string, Entry>>();
  let owner: Entry | undefined, title: string | undefined, created = 0, updated = 0, recognized = false;
  await scan(path, source, maxBytes, event => {
    const timestamp = ms(event.timestampMs);
    if (timestamp) { created ||= timestamp; updated = Math.max(updated, timestamp); }
    if (['UserPromptEvent', 'UserResponseEvent', 'UserAsyncResponseEvent'].includes(event.kind)) {
      recognized = true;
      const request = event.kind === 'UserPromptEvent' && typeof event.requestId === 'string' ? event.requestId : '';
      const content = event.kind === 'UserAsyncResponseEvent' ?
        (Array.isArray(event.entries) ? event.entries.map(entry => text(entry?.answer)).filter(Boolean).join('\n\n') : '') :
        text(event.kind === 'UserPromptEvent' && Object.hasOwn(event, 'presentablePrompt') ? event.presentablePrompt : event.prompt);
      const active = !!content && event.delivery !== 'Failed';
      const existing = request ? requests.get(request) : undefined;
      owner = existing ?? { role: 'user', content, active, timestamp };
      if (existing) Object.assign(existing, { content, active, timestamp });
      else {
        entries.push(owner);
        if (request) requests.set(request, owner);
      }
    } else if (['UserMessagesCommittedToHistory', 'UserMessagesDroppedFromHistory', 'UserMessagesFailedInHistory'].includes(event.kind)) {
      if (!Array.isArray(event.userMessageIds)) fail('invalid', 'Malformed Junie history mutation');
      for (const key of event.userMessageIds) {
        const entry = requests.get(key);
        if (entry) entry.active = event.kind === 'UserMessagesCommittedToHistory' && !!entry.content;
      }
    } else if (event.kind === 'SessionTitleSetEvent') { recognized = true; title = text(event.name); }
    else if (event.kind === 'SessionA2uxEvent') {
      const step = event.event?.agentEvent;
      if (step?.kind !== 'ResultBlockUpdatedEvent' || event.event.state !== 'COMPLETED' || typeof step.result !== 'string') return;
      const target = typeof event.requestId === 'string' ? requests.get(event.requestId) : owner;
      if (!target) return;
      const key = typeof step.stepId === 'string' && step.stepId ? JSON.stringify([event.taskId, step.stepId]) : '';
      const content = text(step.result.replace(/^\s*<!-- ANSWER -->/, ''));
      const active = !!content && step.cancelled !== true;
      let steps = answers.get(target);
      if (!steps) answers.set(target, steps = new Map());
      const existing = key ? steps.get(key) : undefined;
      if (existing) Object.assign(existing, { content, timestamp, active });
      else {
        const entry: Entry = { role: 'assistant', content, active, timestamp, owner: target };
        entries.push(entry);
        if (key) steps.set(key, entry);
      }
    }
  }, hash);
  // Result events can arrive after a later prompt; keep explicitly attached answers with their own turn.
  const byOwner = new Map<Entry, Entry[]>();
  for (const entry of entries) if (entry.role === 'assistant' && entry.active && entry.owner?.active) {
    const list = byOwner.get(entry.owner) ?? [];
    list.push(entry);
    byOwner.set(entry.owner, list);
  }
  const rows = entries.filter(entry => entry.role === 'user' && entry.active).flatMap(entry =>
    [entry, ...(byOwner.get(entry) ?? [])].map(({ role, content, timestamp }) => ({ role, content, timestamp: timestamp || undefined })));
  return { rows, title, created, updated, recognized };
}

async function stores(roots: readonly string[]) {
  const unique = new Map<string, Set<string>>();
  for (const path of await resolveExistingRoots(roots.flatMap(root => [root, join(root, 'sessions')]))) {
    const parent = (await stamp(join(path, eventsFile))) ? dirname(path) : path;
    if (unique.has(parent)) continue;
    const sessions = new Set<string>();
    unique.set(parent, sessions);
    for (const entry of await readdir(parent, { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory() && id(entry.name) && (await lstat(join(parent, entry.name, eventsFile)).catch(() => undefined))?.isFile()) {
        sessions.add(entry.name);
      }
    }
  }
  return unique;
}

export class JunieAdapter implements ProviderAdapter {
  readonly id = 'junie';
  readonly displayName = 'Junie CLI';
  readonly vendor = 'JetBrains';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'Junie CLI display events, not the active model context. IDE stores are not covered.';

  async detect(overrides: string[] = []) {
    const roots = await resolveExistingRoots([...overrides, join(homedir(), '.junie', 'sessions')]);
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const [root, files] of await stores(roots)) try {
      const indexPath = join(root, 'index.jsonl'), version = await stamp(indexPath);
      const index = await readIndex(indexPath, version);
      for (const sessionId of new Set([...files, ...index.keys()])) try {
        const dir = join(root, sessionId);
        const path = join(dir, eventsFile), indexed = index.get(sessionId);
        const source = (await lstat(dir).catch(() => undefined))?.isDirectory() ? await stamp(path) : undefined;
        const parsed = source ? await transcript(path, source) : undefined;
        if (!indexed && !parsed?.recognized) continue;
        const base = source?.time ?? 0, cwd = indexed?.cwd;
        const title = truncateTitle(cleanTitleText((parsed?.title ?? indexed?.title) || parsed?.rows[0]?.content)) || sessionId;
        sessions.push(fromCwd({ agentId: this.id, sessionId, sourcePath: path, sourceProfile: root, workspacePath: cwd, title,
          createdAt: indexed?.created || parsed?.created || base, updatedAt: Math.max(indexed?.updated ?? 0, parsed?.updated ?? 0) || base,
          sizeBytes: source?.size ?? 0, bodyAvailable: !!parsed?.rows.length },
        localProject(this.id, 'fallback', root, null, basename(root))));
      } catch { warning = 'A Junie session could not be read consistently.'; }
    } catch { warning = 'A Junie session index could not be read consistently.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const entry of (await this.discoverLocal(roots)).sessions) {
      const project = entry.project!, path = project.path, prior = groups.get(project.id);
      groups.set(project.id, { agentId: this.id, id: project.id, path: path ?? project.id, displayName: project.displayName,
        sourceRoot: entry.sourceProfile!, sourceRoots: roots, existsOnDisk: !!path && (prior?.existsOnDisk ?? await isDirectory(path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, entry.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions.filter(s => s.project?.id === workspace.id);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath, dir = dirname(path), root = dirname(dir);
    if (basename(path) !== eventsFile || !id(ref.sessionId) || basename(dir) !== ref.sessionId ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== root || !(await lstat(dir).catch(() => undefined))?.isDirectory()) {
      fail('invalid', 'Invalid Junie session reference');
    }
    const source = await stamp(path), indexPath = join(root, 'index.jsonl'), indexSource = await stamp(indexPath);
    if (!source) fail('missing', 'Junie has no local event log for this session');
    const meta = (await readIndex(indexPath, indexSource)).get(ref.sessionId);
    if (ref.workspacePath !== undefined && ref.workspacePath !== meta?.cwd) fail('conflict', 'Junie project changed; refresh and preview again');
    const hash = createHash('sha256');
    const parsed = await transcript(path, source, hash);
    if ((await stamp(indexPath))?.key !== indexSource?.key || (await stamp(path))?.key !== source.key) {
      fail('conflict', 'Junie source changed; preview again');
    }
    if (!parsed.rows.length) fail('missing', 'Junie has no readable user messages');
    return sessionFromRecords({ agent: this.id, id: ref.sessionId, path, cwd: meta?.cwd,
      title: truncateTitle(cleanTitleText((parsed.title ?? meta?.title) || parsed.rows[0]?.content)),
      created: meta?.created || parsed.created || source.time, updated: Math.max(meta?.updated ?? 0, parsed.updated) || source.time,
      rows: parsed.rows, warnings: [this.formatNote], sourceHash: hash.update('\0').update(JSON.stringify(meta ?? null)).digest('hex') });
  }
}
