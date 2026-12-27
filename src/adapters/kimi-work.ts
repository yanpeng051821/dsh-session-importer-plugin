import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, ImporterError, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { kimiLegacyWire } from './kimi-wire.ts';
import { checkKimiWorkMetadata, kimiWorkNativeJournal, kimiWorkText } from './kimi-work-wire.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const agent = 'kimi-work';
const wire = 'wire.jsonl';
const note = 'Kimi Work wire history is independent of the native model context. DSH applies its archive continuation budget.';
const defaultSuffix = 'kimi-desktop/daimon-share/daimon/runtime/kimi-code/home/sessions';
const key = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,180}$/.test(v);
const conversation = (v: string) => key(v) && v.startsWith('conv-') && v.length > 5;
const workingDir = (v: unknown): string | undefined =>
  typeof v === 'string' && !v.includes('\0') && isAbsolute(v) ? v : undefined;
const stat = (p: string) => lstat(p, { bigint: true }).catch(error => {
  if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  return undefined;
});
type Info = NonNullable<Awaited<ReturnType<typeof stat>>>;
const fingerprint = (s?: Info) => s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const mtime = (s: Info) => Number(s.mtimeNs / 1_000_000n);
const decode = (bytes: Buffer): RecordData => {
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { fail('invalid', 'Malformed Kimi Work JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('invalid', 'Invalid Kimi Work JSON record');
  return value as RecordData;
};

function location(path: string) {
  if (!isAbsolute(path) || normalize(path) !== path || basename(path) !== wire || path.includes('\0')) return;
  const folder = dirname(path), parent = dirname(folder);
  const nested = basename(parent) === 'agents';
  const sessionDir = nested ? dirname(parent) : folder;
  const session = basename(sessionDir), workspace = basename(dirname(sessionDir));
  const name = nested ? basename(folder) : undefined;
  if (!conversation(session) || !key(workspace) || nested && !key(name)) return;
  const profile = dirname(dirname(sessionDir));
  const main = join(sessionDir, 'agents', 'main', wire);
  return { session, workspace, name, profile, sessionDir, main,
    id: [workspace, name, session].filter(Boolean).join(':') };
}

export const isKimiWorkWire = (path: string) => !!location(path);
type Location = NonNullable<ReturnType<typeof location>>;

async function children(path: string) {
  if (!(await stat(path))?.isDirectory() || await realpath(path) !== path) return [];
  return (await readdir(path, { withFileTypes: true })).filter(e => e.isDirectory() && key(e.name)).map(e => join(path, e.name));
}

async function* sources(roots: readonly string[]) {
  const seen = new Set<string>();
  const find = async function* (session: string) {
    if (!conversation(basename(session))) return;
    const main = join(session, 'agents', 'main', wire);
    if (!(await stat(main))?.isFile()) yield join(session, wire);
    for (const folder of await children(join(session, 'agents'))) yield join(folder, wire);
  };
  for (const root of await resolveExistingRoots(roots, true)) {
    const candidates = async function* () {
      if ((await stat(root))?.isFile()) { yield root; return; }
      if (conversation(basename(root))) { yield* find(root); return; }
      for (const workspace of await children(root)) {
        if (conversation(basename(workspace))) yield* find(workspace);
        else for (const session of await children(workspace)) yield* find(session);
      }
    };
    for await (const path of candidates()) {
      if (seen.has(path) || !location(path) || !(await stat(path))?.isFile() || await realpath(path) !== path) continue;
      seen.add(path);
      yield path;
    }
  }
}

async function stablePrefix(path: string, before: Info, limit: number) {
  if (!before.isFile() || await realpath(path) !== path) fail('invalid', 'Kimi Work source must be a regular, non-linked file');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stamp = fingerprint(before);
    if (stamp !== fingerprint(await file.stat({ bigint: true }))) fail('conflict', 'Kimi Work source changed; preview again');
    const bytes = Buffer.alloc(Number(before.size <= BigInt(limit) ? before.size : BigInt(limit)));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) fail('conflict', 'Kimi Work source changed; preview again');
      offset += bytesRead;
    }
    if (stamp !== fingerprint(await file.stat({ bigint: true })) || stamp !== fingerprint(await stat(path)) ||
        await realpath(path) !== path) fail('conflict', 'Kimi Work source changed; preview again');
    return bytes;
  } finally { await file.close(); }
}

async function metadata(loc: Location) {
  const dependencies: [string, string | undefined][] = [];
  let row: RecordData = {};
  for (const path of [join(loc.sessionDir, 'state.json'), join(loc.sessionDir, 'session-meta', 'state.json')]) {
    const s = await stat(path);
    dependencies.push([path, fingerprint(s)]);
    if (!s) continue;
    if (s.size > 1024n * 1024n) fail('too-large', 'Kimi Work metadata exceeds 1 MiB');
    row = decode(await stablePrefix(path, s, 1024 * 1024));
    if (row.id !== undefined && row.id !== loc.session) fail('conflict', 'Kimi Work metadata belongs to another session');
    break;
  }
  const title = titleCandidateFromUserText(row.title);
  const cwd = workingDir(row.cwd) ?? workingDir(row.workDir) ?? workingDir(row.custom?.cwd);
  return { title, cwd, archived: row.archived === true,
    created: row.createdAt, updated: row.updatedAt, dependencies };
}

function readHeader(row: RecordData, loc: Location) {
  if (row.type !== 'metadata') return;
  checkKimiWorkMetadata(row);
  if (row.session_id !== undefined && row.session_id !== loc.session) fail('conflict', 'Kimi Work journal names a different session');
}

function prompt(row: RecordData) {
  if (row.type === 'turn.prompt' && (row.origin === undefined || row.origin?.kind === 'user')) return kimiWorkText(row.input);
  if (row.message?.type === 'TurnBegin') return kimiWorkText(row.message.payload?.user_input);
}

export class KimiWorkAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'Kimi Work';
  readonly vendor = 'Moonshot';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const home = homedir();
    const candidates = await resolveExistingRoots([process.env.KIMI_WORK_DIR ?? '',
      ...[join(home, 'Library/Application Support'), process.env.XDG_CONFIG_HOME || join(home, '.config'),
        process.env.XDG_DATA_HOME || join(home, '.local/share'), process.env.APPDATA || join(home, 'AppData/Roaming')]
        .map(root => join(root, defaultSuffix)), ...overrides], true);
    const roots: string[] = [];
    for (const root of candidates) for await (const _ of sources([root])) { roots.push(root); break; }
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    try {
      for await (const path of sources(roots)) try {
        const loc = location(path)!, s = (await stat(path))!, meta = await metadata(loc);
        const head = await stablePrefix(path, s, 256 * 1024);
        const end = head.lastIndexOf(10);
        let title: string | undefined, cwd: string | undefined, found = false, created: unknown;
        if (end >= 0) for (const line of new TextDecoder('utf-8', { fatal: true }).decode(head.subarray(0, end)).split('\n')) {
          if (!line.trim()) continue;
          const row = decode(Buffer.from(line));
          if (row.type === 'metadata') { readHeader(row, loc); created = row.created_at; }
          if (row.type === 'config.update') cwd ??= workingDir(row.cwd);
          const text = prompt(row);
          if (text) {
            found = true;
            title ??= titleCandidateFromUserText(text);
            created ??= row.time ?? row.timestamp;
          }
        }
        const subagent = loc.name && loc.name !== 'main';
        const project = localProject(agent, 'native', JSON.stringify([loc.profile, loc.workspace]), null,
          loc.workspace.replace(/^wd_/, '').replace(/_[a-f0-9]{12}$/i, '') || loc.workspace);
        const updated = normalizeTimestamp(meta.updated, mtime(s));
        sessions.push({ agentId: agent, sessionId: loc.id, sourcePath: path, sourceProfile: loc.profile,
          workspacePath: meta.cwd ?? cwd, title: subagent ? title ?? loc.name! : meta.title ?? title ?? loc.session,
          createdAt: normalizeTimestamp(meta.created ?? created, updated), updatedAt: updated, sizeBytes: Number(s.size),
          project, projectSource: project.projectSource, archived: meta.archived,
          bodyAvailable: found || s.size > BigInt(head.length), parentSessionId: subagent ? `${loc.workspace}:main:${loc.session}` : undefined,
          relation: subagent ? 'subagent' : undefined, agentLabel: subagent ? loc.name : undefined });
      } catch { warning = 'Some Kimi Work journals could not be inspected safely.'; }
    } catch { warning = 'Some Kimi Work directories could not be inspected safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const row of (await this.discoverLocal(roots)).sessions) {
      const p = row.project!, old = groups.get(p.id);
      const path = row.workspacePath ?? old?.path ?? '';
      groups.set(p.id, { agentId: agent, id: p.id, path, displayName: p.displayName,
        sourceRoot: row.sourceProfile!, sourceRoots: roots, existsOnDisk: !!path && await isDirectory(path),
        sessionCount: (old?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(old?.lastActiveAt ?? 0, row.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(row => row.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath, loc = location(path);
    if (!loc || ref.agentId !== agent || ref.sessionId !== loc.id ||
        ref.sourceProfile !== undefined && ref.sourceProfile !== loc.profile) fail('invalid', 'Invalid Kimi Work session reference');
    try {
      const before = await stat(path);
      if (!before?.isFile() || await realpath(path) !== path) fail('missing', 'Kimi Work source is not a regular, non-linked file');
      const main = loc.name === undefined ? await stat(loc.main) : undefined;
      if (main?.isFile()) fail('conflict', 'Kimi Work has a newer main-agent journal; select it instead');
      const meta = await metadata(loc), hash = createHash('sha256').update('kimi-work-v1\0');
      const counts = { malformedLines: 0 };
      let bytes = 0;
      const native = kimiWorkNativeJournal(), legacy = kimiLegacyWire(text => {
        bytes += Buffer.byteLength(text);
        if (bytes > 64 * 1024 * 1024) fail('too-large', 'Kimi Work public history exceeds 64 MiB');
        return text;
      });
      let format: 'native' | 'legacy' | undefined;
      let cwd: string | undefined, created: unknown, index = 0;
      for await (const row of rolloutJsonRows(path, hash, counts, 'Kimi Work', true) as AsyncIterable<RecordData>) {
        if (++index > 1_000_000) fail('too-large', 'Kimi Work journal exceeds the record limit');
        if (row.type === 'metadata') {
          if (index !== 1) fail('invalid', 'Unexpected Kimi Work metadata record');
          readHeader(row, loc); created = row.created_at;
          continue;
        }
        if (row.type === 'config.update') { cwd ??= workingDir(row.cwd); continue; }
        const candidate = typeof row.message?.type === 'string' ? 'legacy' : typeof row.type === 'string' ? 'native' : undefined;
        if (!candidate || format && format !== candidate) fail('invalid', 'Mixed or invalid Kimi Work journal encoding');
        format = candidate;
        if (format === 'native') native.add(row);
        else if (!legacy.add(row)) fail('invalid', 'Invalid Kimi Work legacy event');
      }
      if (counts.malformedLines) fail('invalid', 'Malformed Kimi Work journal; preview again after the source settles');
      const parsed = format === 'native' ? native.finish() : undefined;
      const rows = parsed?.records ?? legacy.finish() ?? [];
      if (!rows.some(row => row.role === 'user' && row.content)) fail('missing', 'No readable public user turns in the Kimi Work journal');
      cwd = meta.cwd ?? cwd;
      if (ref.workspacePath !== undefined && ref.workspacePath !== cwd) fail('conflict', 'Kimi Work workspace changed; preview again');
      for (const [dependency, expected] of meta.dependencies) {
        if (expected !== fingerprint(await stat(dependency))) fail('conflict', 'Kimi Work metadata changed; preview again');
      }
      if (fingerprint(before) !== fingerprint(await stat(path)) || await realpath(path) !== path ||
          loc.name === undefined && (await stat(loc.main))?.isFile()) fail('conflict', 'Kimi Work source changed; preview again');
      const subagent = loc.name && loc.name !== 'main';
      const updated = normalizeTimestamp(meta.updated, mtime(before));
      const start = normalizeTimestamp(meta.created ?? created ?? rows.find(row => row.role === 'user')?.timestamp, updated);
      const sourceHash = hash.update('\0').update(JSON.stringify([meta.title, cwd, meta.archived, meta.created, meta.updated])).digest('hex');
      const canonical = await sessionFromRecords({ agent, id: loc.id, path, cwd, title: subagent ? undefined : meta.title,
        created: start, updated, sourceHash, rows, warnings: [note] });
      return { ...canonical, droppedThinkingCount: canonical.droppedThinkingCount + (parsed?.thinking ?? 0),
        droppedSystemInjections: canonical.droppedSystemInjections + (parsed?.omitted ?? 0),
        parentSessionId: subagent ? `${loc.workspace}:main:${loc.session}` : undefined,
        relation: subagent ? 'subagent' as const : undefined, agentLabel: subagent ? loc.name : undefined };
    } catch (error) {
      if (error instanceof ImporterError) throw error;
      fail('invalid', 'Kimi Work journal could not be read safely');
    }
  }
}
