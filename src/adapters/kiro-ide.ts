import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { isCodexSystemInjection, normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, ImporterError, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const agent = 'kiro-ide';
const indexName = 'sessions.json';
const actionDir = '414d1636299d2b9e4ce7e17fb11f63e9';
const note = 'Kiro IDE disk history only; no verified native model context. Kiro CLI is a separate source.';
const MiB = 1024 * 1024;
const key = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(v);
const workspaceKey = (v: string) => !!v && !v.startsWith('.') && !/[/\\:\x00-\x1f]/.test(v);
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const pathOf = (v: unknown): string | undefined =>
  typeof v === 'string' && !v.includes('\0') && isAbsolute(v) ? v : undefined;
const workspaceHash = (cwd: string) => createHash('sha256').update(cwd).digest('hex').slice(0, 32);
const stamp = (s: { dev: bigint; ino: bigint; size: bigint; ctimeNs: bigint; mtimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.ctimeNs}:${s.mtimeNs}`;
const info = (path: string) => lstat(path, { bigint: true }).catch(error => {
  if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  return undefined;
});

type Layout = { profile: string; bucket: string; fileId: string; kind: 'modern' | 'legacy' };
function layout(path: string): Layout | undefined {
  if (!isAbsolute(path) || path !== normalize(path) || path.includes('\0')) return;
  const name = basename(path), dir = dirname(path), bucket = basename(dir), base = dirname(dir);
  if (!workspaceKey(bucket)) return;
  if (basename(base) === 'workspace-sessions' && name.endsWith('.json') && name !== indexName && key(name.slice(0, -5))) {
    return { profile: dirname(base), bucket, fileId: name.slice(0, -5), kind: 'modern' };
  }
  if (name.endsWith('.chat') && key(name.slice(0, -5)) &&
      !['default', 'dev_data', 'index', 'workspace-sessions'].includes(bucket)) {
    return { profile: base, bucket, fileId: name.slice(0, -5), kind: 'legacy' };
  }
}

export const isKiroIdeSession = (path: string) => !!layout(path);

class KiroFiles {
  private readonly observed = new Map<string, string | undefined>();
  private readonly hash = createHash('sha256').update('kiro-ide-v1\n');
  private budget = 192 * MiB;

  async directories(path: string) {
    const files = await this.entries(path);
    return files.filter(f => f.isDirectory() && workspaceKey(f.name)).map(f => join(path, f.name));
  }

  async entries(path: string) {
    const s = await info(path);
    this.observed.set(path, s && stamp(s));
    if (!s) return [];
    if (!s.isDirectory() || await realpath(path) !== path) fail('invalid', 'Kiro IDE source directory must not be linked');
    const rows = await readdir(path, { withFileTypes: true });
    if (rows.length > 50_000) fail('too-large', 'Kiro IDE directory exceeds the entry limit');
    return rows;
  }

  async read(path: string, limit: number, optional = false, primary = false) {
    const s = await info(path);
    if (!s) {
      this.observed.set(path, undefined);
      if (optional) return;
      fail('missing', 'Kiro IDE session body is missing');
    }
    if (!s.isFile() || await realpath(path) !== path) fail('invalid', 'Kiro IDE source file must not be linked');
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = stamp(s);
      if (before !== stamp(await file.stat({ bigint: true }))) fail('conflict', 'Kiro IDE source changed; preview again');
      if (s.size > BigInt(limit) || (this.budget -= Number(s.size)) < 0) fail('too-large', 'Kiro IDE source exceeds its read budget');
      const bytes = Buffer.alloc(Number(s.size));
      for (let offset = 0; offset < bytes.length;) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) fail('conflict', 'Kiro IDE source changed; preview again');
        offset += bytesRead;
      }
      if (before !== stamp(await file.stat({ bigint: true }))) fail('conflict', 'Kiro IDE source changed; preview again');
      this.observed.set(path, before);
      if (primary) this.hash.update('body\0').update(bytes).update('\0');
      let value: unknown;
      try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
      catch { fail('invalid', 'Malformed Kiro IDE JSON'); }
      return { value, size: bytes.length, updated: Number(s.mtimeNs / 1_000_000n) };
    } finally { await file.close(); }
  }

  async revision(dependencies: unknown) {
    for (const [path, was] of this.observed) {
      const current = await info(path);
      if (was !== (current && stamp(current)) || current && await realpath(path) !== path) {
        fail('conflict', 'Kiro IDE source changed; preview again');
      }
    }
    return this.hash.update(JSON.stringify(dependencies)).digest('hex');
  }
}

type IndexEntry = { id: string; title?: string; cwd?: string; created?: string };
async function readIndex(files: KiroFiles, dir: string) {
  const json = await files.read(join(dir, indexName), 4 * MiB, true);
  if (!json) return [];
  if (!Array.isArray(json.value)) fail('invalid', 'Invalid Kiro IDE session index');
  const seen = new Set<string>(), entries: IndexEntry[] = [];
  for (const row of json.value) {
    if (!object(row) || !key(row.sessionId)) continue;
    if (seen.has(row.sessionId)) fail('conflict', 'Duplicate Kiro IDE session index identity');
    seen.add(row.sessionId);
    entries.push({ id: row.sessionId, title: titleCandidateFromUserText(row.title), cwd: pathOf(row.workspaceDirectory),
      created: typeof row.dateCreated === 'string' ? row.dateCreated : undefined });
  }
  return entries;
}

const injected = (text: string) => isCodexSystemInjection(text) ||
  /^(?:# System Prompt|# Identity|<identity>|## Included Rules|You are operating in a workspace)/.test(text.trim());
function publicText(value: unknown, user = false) {
  const parts = typeof value === 'string' ? [value] : Array.isArray(value)
    ? value.filter(p => object(p) && p.type === 'text' && typeof p.text === 'string' && !p.thought).map(p => p.text as string)
    : [];
  return parts.map(p => {
    const text = p.trim();
    return user ? text.replace(/^<kiro-ide-message>/, '').replace(/<\/kiro-ide-message>$/, '').trim() : text;
  }).filter(p => p && (!user || !injected(p))).join('\n');
}

function history(body: RecordData | undefined, source: Layout) {
  if (!body) return [];
  const rows = source.kind === 'legacy' ? body.chat : body.history;
  if (!Array.isArray(rows)) fail('invalid', 'Unsupported Kiro IDE session body');
  if (rows.length > 100_000) fail('too-large', 'Kiro IDE session exceeds the message limit');
  return rows.flatMap((row: unknown) => {
    if (!object(row)) fail('invalid', 'Invalid Kiro IDE history record');
    const message = source.kind === 'modern' ? row.message : row;
    if (!object(message)) fail('invalid', 'Invalid Kiro IDE message');
    const role = source.kind === 'legacy'
      ? message.role === 'human' ? 'user' : message.role === 'bot' ? 'assistant' : message.role
      : message.role;
    const content = publicText(message.content, role === 'user');
    if (role === 'assistant' && content === 'I will follow these instructions.') return [];
    if (role !== 'user' && role !== 'assistant') return [];
    return [{ role, content, execution: role === 'assistant' && key(row.executionId) ? row.executionId : undefined }];
  });
}

async function session(files: KiroFiles, path: string, source: Layout, index: IndexEntry[], legacyCwd?: string) {
  const json = await files.read(path, 64 * MiB, source.kind === 'modern', true);
  if (json && !object(json.value)) fail('invalid', 'Invalid Kiro IDE session document');
  const body = json?.value as RecordData | undefined;
  const id = source.kind === 'legacy' ? `${source.bucket}:${source.fileId}` : body?.sessionId ?? source.fileId;
  if (source.kind === 'modern' && (!key(id) || id !== source.fileId && index.some(entry => entry.id === source.fileId))) {
    fail('conflict', 'Conflicting Kiro IDE session identity');
  }
  const entry = source.kind === 'modern' ? index.find(e => e.id === id) : undefined;
  if (!body && !entry) fail('missing', 'Kiro IDE session does not exist');
  const bodyCwd = pathOf(body?.workspaceDirectory);
  if (bodyCwd && entry?.cwd && bodyCwd !== entry.cwd) fail('conflict', 'Conflicting Kiro IDE workspace identity');
  const cwd = source.kind === 'legacy' ? legacyCwd : bodyCwd ?? entry?.cwd;
  const rows = history(body, source);
  const first = rows.find(r => r.role === 'user' && r.content)?.content;
  const updated = normalizeTimestamp(body?.metadata?.endTime, json?.updated ?? 0);
  return { id: id as string, cwd, rows, first, entry, size: json?.size ?? 0, updated,
    created: normalizeTimestamp(body?.metadata?.startTime ?? entry?.created, updated),
    title: titleCandidateFromUserText(body?.title ?? body?.metadata?.title) ?? entry?.title ?? titleCandidateFromUserText(first) ?? id };
}

async function legacyWorkspaces(files: KiroFiles, profile: string) {
  const result = new Map<string, { cwd: string; bucket?: string } | undefined>();
  for (const dir of await files.directories(join(profile, 'workspace-sessions'))) {
    for (const { cwd } of await readIndex(files, dir)) {
      if (!cwd) continue;
      const h = workspaceHash(cwd), bucket = basename(dir), prior = result.get(h);
      if (!result.has(h)) result.set(h, { cwd, bucket });
      else if (!prior || prior.cwd !== cwd) result.set(h, undefined);
      else if (prior.bucket !== bucket) result.set(h, { cwd });
    }
  }
  return result;
}

type History = Awaited<ReturnType<typeof session>>['rows'];
type Action = { text: string } | { id: string; name: string; file: string; output?: string };
async function recoverActions(files: KiroFiles, source: Layout, cwd: string | undefined, rows: History) {
  const ids = new Map<string, number>();
  for (const row of rows) if (row.execution) ids.set(row.execution, (ids.get(row.execution) ?? 0) + 1);
  const matches = new Map<string, Action[] | undefined>();
  if (source.kind !== 'modern' || !cwd || !ids.size) return matches;
  const dir = join(source.profile, workspaceHash(cwd), actionDir);
  for (const file of await files.entries(dir)) {
    if (!file.isFile() || file.name.startsWith('.')) continue;
    const doc = await files.read(join(dir, file.name), 16 * MiB).catch(error => {
      if (error instanceof ImporterError && error.code === 'invalid') return undefined;
      throw error;
    });
    const v = doc?.value;
    if (!object(v) || !key(v.executionId) || ids.get(v.executionId) !== 1 || !Array.isArray(v.actions)) continue;
    if (matches.has(v.executionId)) { matches.set(v.executionId, undefined); continue; }
    matches.set(v.executionId, v.actions.flatMap((a: unknown): Action[] => {
      if (!object(a)) return [];
      if (a.actionType === 'say') return typeof a.output?.message === 'string' && a.output.message.trim() ? [{ text: a.output.message }] : [];
      const name = a.actionType === 'replace' ? 'Edit' : a.actionType === 'create' ? 'Write' : a.actionType === 'readCode' ? 'readCode' : undefined;
      if (!name || !key(a.actionId) ||
          typeof a.input?.file !== 'string' || !a.input.file || a.input.file.includes('\0')) return [];
      return [{ id: a.actionId, name, file: a.input.file, output: typeof a.output?.message === 'string' ? a.output.message : undefined }];
    }));
  }
  return matches;
}

export class KiroIdeAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'Kiro IDE';
  readonly vendor = 'AWS';
  readonly storageKind = 'json' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const home = homedir();
    const roots = await resolveExistingRoots([
      process.env.KIRO_IDE_DIR ?? '',
      ...[join(home, 'Library/Application Support'), process.env.XDG_CONFIG_HOME || join(home, '.config'),
        process.env.APPDATA || join(home, 'AppData/Roaming')].map(dir => join(dir, 'Kiro/User/globalStorage/kiro.kiroagent')),
      ...overrides,
    ], true);
    const valid = roots.filter(p => !/\.(?:json|chat)$/.test(p) || isKiroIdeSession(p));
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!valid.length, roots: valid };
  }

  async discoverLocal(roots: readonly string[]) {
    const candidates = new Set<string>(), sessions = new Map<string, DiscoveredSession>();
    const duplicates = new Set<string>();
    let warning: string | undefined;
    for (const root of await resolveExistingRoots(roots, true)) try {
      const files = new KiroFiles(), s = await info(root);
      if (s?.isFile()) { if (isKiroIdeSession(root)) candidates.add(root); continue; }
      if (!s?.isDirectory()) continue;
      const modern = basename(root) === 'workspace-sessions' ? root : join(root, 'workspace-sessions');
      const dirs = new Set([root, ...await files.directories(root), ...await files.directories(modern)]);
      for (const dir of dirs) {
        for (const e of await files.entries(dir)) if (e.isFile() && isKiroIdeSession(join(dir, e.name))) candidates.add(join(dir, e.name));
        if (basename(dirname(dir)) === 'workspace-sessions') {
          for (const e of await readIndex(files, dir)) candidates.add(join(dir, `${e.id}.json`));
        }
      }
    } catch { warning = 'Some Kiro IDE paths could not be indexed safely.'; }
    const indexes = new Map<string, Promise<IndexEntry[]>>(), workspaces = new Map<string, ReturnType<typeof legacyWorkspaces>>();
    for (const path of candidates) try {
      const source = layout(path)!;
      const files = new KiroFiles(), dir = dirname(path);
      if (source.kind === 'modern' && !indexes.has(dir)) indexes.set(dir, readIndex(new KiroFiles(), dir));
      if (source.kind === 'legacy' && !workspaces.has(source.profile)) workspaces.set(source.profile, legacyWorkspaces(new KiroFiles(), source.profile));
      const indexed = await indexes.get(dir) ?? [];
      const legacyWorkspace = (await workspaces.get(source.profile))?.get(source.bucket);
      const s = await session(files, path, source, indexed, legacyWorkspace?.cwd);
      await files.revision(null);
      const modernBucket = source.kind === 'modern' ? source.bucket : legacyWorkspace?.bucket;
      const group = modernBucket ? `modern:${modernBucket}` : `legacy:${source.bucket}`;
      const project = localProject(agent, 'native', JSON.stringify([source.profile, group]),
        s.cwd ?? null, s.cwd ? undefined : `Workspace ${source.bucket}`);
      const catalogId = JSON.stringify([dir, s.id]);
      if (sessions.has(catalogId)) {
        if (sessions.get(catalogId)!.sizeBytes > 0 && !s.size) continue;
        if (s.size && !sessions.get(catalogId)!.sizeBytes) sessions.delete(catalogId);
        else { duplicates.add(catalogId); sessions.delete(catalogId); warning = 'Duplicate Kiro IDE session identities were omitted.'; continue; }
      }
      if (!duplicates.has(catalogId)) sessions.set(catalogId, { agentId: agent, sourcePath: path, sessionId: s.id, sourceProfile: source.profile,
        workspacePath: s.cwd, project, projectSource: 'native', title: s.title, createdAt: s.created, updatedAt: s.updated,
        sizeBytes: s.size, bodyAvailable: !!s.first, archived: false });
    } catch { warning = 'Some Kiro IDE sessions could not be indexed safely.'; }
    return { sessions: [...sessions.values()], warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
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

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath, source = layout(path);
    if (ref.agentId !== agent || !source || ref.sourceProfile !== undefined && ref.sourceProfile !== source.profile) {
      fail('invalid', 'Invalid Kiro IDE session reference');
    }
    try {
      const files = new KiroFiles();
      const index = source.kind === 'modern' ? await readIndex(files, dirname(path)) : [];
      const legacyWorkspace = source.kind === 'legacy' ? (await legacyWorkspaces(files, source.profile)).get(source.bucket) : undefined;
      const s = await session(files, path, source, index, legacyWorkspace?.cwd);
      if (s.id !== ref.sessionId || ref.workspacePath !== undefined && s.cwd !== ref.workspacePath) {
        fail('conflict', 'Kiro IDE session identity or workspace changed; preview again');
      }
      if (!s.first) fail('missing', 'No readable user turns in the Kiro IDE session');
      const actions = await recoverActions(files, source, s.cwd, s.rows);
      const rows: RecordData[] = [];
      let started = false;
      for (const row of s.rows) {
        if (row.role === 'user' && row.content) started = true;
        if (!started) continue;
        const recovered = row.execution ? actions.get(row.execution) ?? [] : [];
        if (!recovered.some(a => 'text' in a) && row.content) rows.push({ role: row.role, content: row.content });
        for (const [i, a] of recovered.entries()) {
          if ('text' in a) { rows.push({ role: 'assistant', content: a.text }); continue; }
          const id = `${row.execution}:${i}:${a.id}`;
          rows.push({ role: 'assistant', content: [{ type: 'tool_use', id, name: a.name, input: { filePath: a.file } }] });
          if (a.output !== undefined) rows.push({ role: 'tool', tool_call_id: id, content: a.output });
        }
      }
      const sourceHash = await files.revision([s.entry, s.cwd, rows]);
      return sessionFromRecords({ agent, id: s.id, path, cwd: s.cwd, title: s.title, created: s.created, updated: s.updated,
        rows, sourceHash, warnings: [note] });
    } catch (error) {
      if (error instanceof ImporterError) throw error;
      fail('invalid', 'Kiro IDE session could not be read safely');
    }
  }
}
