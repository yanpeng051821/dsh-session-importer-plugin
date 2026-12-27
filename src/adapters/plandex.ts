import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { promisify } from 'node:util';
import { cleanTitleText, normalizeTimestamp, truncateTitle } from '../ir/normalize.ts';
import { fail, ImporterError, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { resolveExistingRoots } from './utils.ts';

const agent = 'plandex', filename = 'plandex-import.json';
const note = 'Committed Plandex branch conversation. The model-specific request and summaries are not imported.';
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const branchName = /^[^\x00-\x20\x7f~^:?*[\\]+$/u;
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown) => typeof v === 'string' ? truncateTitle(cleanTitleText(v)) : '';
const isoTime = (v: unknown) => typeof v === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(v) ? normalizeTimestamp(v, 0) : 0;
const nanos = (v: string) => BigInt(isoTime(v)) * 1_000_000n +
  BigInt(((/\.(\d{1,9})/.exec(v)?.[1] ?? '').padEnd(9, '0').slice(3)));
const utf8 = new TextDecoder('utf-8', { fatal: true });
export const isPlandexManifest = (path: string) => basename(path) === filename;

async function fileInfo(path: string) {
  return lstat(path, { bigint: true }).catch(error => {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
    return undefined;
  });
}
const stamp = (s: Awaited<ReturnType<typeof fileInfo>>) => s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
async function readManifest(path: string) {
  const before = await fileInfo(path);
  if (!before?.isFile() || before.size > 8n * 1024n * 1024n || await realpath(path) !== path) fail('invalid', 'Invalid Plandex snapshot manifest');
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let raw: unknown;
  try {
    const revision = stamp(before);
    if (revision !== stamp(await fd.stat({ bigint: true }))) fail('conflict', 'Plandex metadata changed');
    raw = JSON.parse(utf8.decode(await fd.readFile()));
    if (revision !== stamp(await fd.stat({ bigint: true })) || revision !== stamp(await fileInfo(path))) fail('conflict', 'Plandex metadata changed');
  } finally { await fd.close(); }
  if (!object(raw) || raw.version !== 1 || typeof raw.organizationId !== 'string' || !uuid.test(raw.organizationId) ||
    !Array.isArray(raw.projects) || !Array.isArray(raw.plans) || !Array.isArray(raw.branches) ||
    raw.projects.length > 10_000 || raw.plans.length > 20_000 || raw.branches.length > 50_000) {
    fail('invalid', 'Unsupported Plandex snapshot manifest');
  }
  function index(rows: unknown[]) {
    const map = new Map<string, RecordData>();
    for (const row of rows) {
      if (!object(row) || typeof row.id !== 'string' || !uuid.test(row.id) || map.has(row.id) || !text(row.name)) {
        fail('invalid', 'Invalid or duplicate Plandex metadata identity');
      }
      map.set(row.id, row);
    }
    return map;
  }
  const projects = index(raw.projects), plans = index(raw.plans), branches = index(raw.branches);
  for (const p of plans.values()) if (!projects.has(p.projectId) || typeof p.archived !== 'boolean') fail('invalid', 'Invalid Plandex plan ownership');
  const refs = new Set<string>();
  for (const b of branches.values()) {
    const parent = b.parentId == null ? undefined : branches.get(b.parentId);
    if (!plans.has(b.planId) || !branchName.test(b.name) || b.name.length > 255 ||
      b.name.includes('..') || b.name.includes('@{') || b.name.endsWith('.') ||
      b.name.split('/').some((part: string) => !part || part.startsWith('.') || part.endsWith('.lock')) ||
      !isoTime(b.createdAt) || !isoTime(b.updatedAt) || typeof b.archived !== 'boolean' ||
      b.parentId != null && (!uuid.test(b.parentId) || parent && parent.planId !== b.planId)) fail('invalid', 'Invalid Plandex branch metadata');
    const ref = `${b.planId}:${b.name}`;
    if (refs.has(ref)) fail('conflict', 'Ambiguous Plandex branch name');
    refs.add(ref);
  }
  const checked = new Set<string>();
  for (const b of branches.values()) {
    const chain = new Set<string>();
    for (let p: RecordData | undefined = b; p && !checked.has(p.id); p = branches.get(p.parentId)) {
      if (chain.has(p.id)) fail('invalid', 'Cyclic Plandex branch lineage');
      chain.add(p.id);
    }
    for (const id of chain) checked.add(id);
  }
  return { organizationId: raw.organizationId, projects, plans, branches, revision: stamp(before) };
}

const gitEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
const gitArgs = (dir: string, args: string[]) => [`--git-dir=${dir}`, '-c', 'protocol.allow=never', ...args];
async function git(dir: string, ...args: string[]) {
  return (await promisify(execFile)('git', gitArgs(dir, args), { env: gitEnv, timeout: 20_000, maxBuffer: 8 * 1024 * 1024 })).stdout;
}

async function repoFor(path: string, org: string, p: string) {
  const dir = join(dirname(path), 'orgs', org, 'plans', p, '.git');
  if (!(await fileInfo(dir))?.isDirectory()) return;
  if (await realpath(dir) !== dir) fail('invalid', 'Plandex snapshot repository must not be linked');
  for (const name of ['commondir', 'objects/info/alternates', 'objects/info/http-alternates']) {
    if (await fileInfo(join(dir, name))) fail('invalid', 'Plandex snapshot repository must be self-contained');
  }
  return dir;
}

async function tips(dir: string) {
  const refs = new Map<string, string>();
  for (const line of (await git(dir, 'for-each-ref', '--format=%(refname)%09%(objectname)%09%(objecttype)', 'refs/heads/')).trimEnd().split('\n')) {
    if (!line) continue;
    const [name, hash, type] = line.split('\t');
    if (name?.startsWith('refs/heads/') && hash && oid.test(hash) && type === 'commit') refs.set(name.slice(11), hash);
  }
  return refs;
}

async function tree(dir: string, commit: string) {
  const files: { id: string; hash: string }[] = [];
  for (const row of (await git(dir, 'ls-tree', '-rz', commit, '--', 'conversation')).split('\0')) {
    if (!row) continue;
    const m = /^100(?:644|755) blob ([a-f0-9]+)\tconversation\/([^/]+)\.json$/.exec(row);
    if (!m || !oid.test(m[1]!) || !uuid.test(m[2]!) || files.length >= 35_000) fail('invalid', 'Invalid Plandex conversation tree');
    files.push({ hash: m[1]!, id: m[2]! });
  }
  return files;
}

async function* blobs(dir: string, files: Awaited<ReturnType<typeof tree>>) {
  const child = spawn('git', gitArgs(dir, ['cat-file', '--batch']), { env: gitEnv, stdio: ['pipe', 'pipe', 'ignore'] });
  const done = new Promise<boolean>(resolve => {
    child.once('error', () => resolve(false));
    child.once('close', code => resolve(code === 0));
  });
  child.stdin.on('error', () => child.kill('SIGKILL'));
  const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
  const chunks = child.stdout[Symbol.asyncIterator]();
  let buffered = Buffer.alloc(0);
  async function take(n: number) {
    const bytes = Buffer.alloc(n);
    for (let i = 0; i < n;) {
      if (!buffered.length) {
        const next = await chunks.next();
        if (next.done) fail('invalid', 'Incomplete Plandex Git object');
        buffered = next.value;
      }
      const count = Math.min(n - i, buffered.length);
      buffered.copy(bytes, i, 0, count);
      buffered = buffered.subarray(count);
      i += count;
    }
    return bytes;
  }
  try {
    let total = 0;
    for (const entry of files) {
      child.stdin.write(`${entry.hash}\n`);
      let header = '';
      for (let i = 0; i < 128; i++) {
        const b = (await take(1))[0];
        if (b === 10) break;
        header += String.fromCharCode(b!);
      }
      const [hash, type, size] = header.split(' '), n = Number(size);
      if (hash !== entry.hash || type !== 'blob' || !size || !/^[1-9]\d*$/.test(size) || n > 8 * 1024 * 1024 ||
        (total += n) > 128 * 1024 * 1024) fail('too-large', 'Invalid or oversized Plandex conversation object');
      const bytes = await take(n);
      if ((await take(1))[0] !== 10) fail('invalid', 'Invalid Plandex Git object delimiter');
      yield { id: entry.id, data: JSON.parse(utf8.decode(bytes)) as unknown };
    }
    child.stdin.end();
    if (!await done) fail('invalid', 'Plandex Git object read failed');
  } finally {
    clearTimeout(timer);
    child.kill('SIGKILL');
    await done;
  }
}

type Catalog = Awaited<ReturnType<typeof readManifest>>;
function catalogEntry(path: string, catalog: Catalog, branch: RecordData, available: boolean): DiscoveredSession {
  const plan = catalog.plans.get(branch.planId)!, p = catalog.projects.get(plan.projectId)!;
  const project = localProject(agent, 'native', JSON.stringify([path, catalog.organizationId, p.id]), null, text(p.name));
  return { agentId: agent, sessionId: branch.id, sourcePath: path, sourceProfile: path,
    title: truncateTitle(branch.name === 'main' ? text(plan.name) : `${text(plan.name)} (${branch.name})`),
    createdAt: isoTime(branch.createdAt), updatedAt: isoTime(branch.updatedAt), bodyAvailable: available,
    sizeBytes: 0, archived: plan.archived || branch.archived, project, projectSource: 'native',
    ...(catalog.branches.has(branch.parentId) ? { parentSessionId: branch.parentId, relation: 'fork' } : {}) };
}

async function manifests(roots: readonly string[]) {
  const out = new Set<string>();
  for (const p of await resolveExistingRoots(roots, true)) {
    const path = (await fileInfo(p))?.isDirectory() ? join(p, filename) : p;
    if (isPlandexManifest(path) && (await fileInfo(path))?.isFile() && await realpath(path) === path) out.add(path);
  }
  return [...out];
}

export class PlandexAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'Plandex (self-hosted snapshot)';
  readonly vendor = 'Plandex';
  readonly storageKind = 'json' as const;
  readonly compatibility = 'export-only' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const roots = await manifests([process.env.PLANDEX_IMPORT_DIR ?? '', ...overrides]);
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of await manifests(roots)) try {
      const catalog = await readManifest(path), byPlan = new Map<string, Map<string, string>>();
      for (const branch of catalog.branches.values()) {
        let refs = byPlan.get(branch.planId);
        if (!refs) {
          const dir = await repoFor(path, catalog.organizationId, branch.planId).catch(() => undefined);
          refs = dir ? await tips(dir).catch(() => new Map()) : new Map();
          byPlan.set(branch.planId, refs);
        }
        sessions.push(catalogEntry(path, catalog, branch, refs.has(branch.name)));
      }
    } catch { warning ??= 'A Plandex snapshot has invalid or ambiguous metadata.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, old = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.id, displayName: p.displayName, sourceRoot: s.sourcePath,
        sourceRoots: roots, existsOnDisk: false, sessionCount: (old?.sessionCount ?? 0) + 1,
        lastActiveAt: Math.max(old?.lastActiveAt ?? 0, s.updatedAt) });
    }
    return [...groups.values()];
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions.filter(s => s.project?.id === workspace.id);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath;
    if (ref.agentId !== agent || !isAbsolute(path) || normalize(path) !== path || !isPlandexManifest(path) ||
      !uuid.test(ref.sessionId) || ref.workspacePath !== undefined || ref.sourceProfile !== undefined && ref.sourceProfile !== path) {
      fail('invalid', 'Invalid Plandex snapshot reference');
    }
    try {
      const catalog = await readManifest(path), branch = catalog.branches.get(ref.sessionId);
      if (!branch) fail('missing', 'Plandex branch is not in the snapshot');
      const summary = catalogEntry(path, catalog, branch, true);
      const dir = await repoFor(path, catalog.organizationId, branch.planId);
      if (!dir) fail('missing', 'Plandex plan Git repository is missing');
      const commit = (await tips(dir)).get(branch.name);
      if (!commit) fail('missing', 'Plandex branch tip is missing');
      const time = new Set<bigint>();
      const rows: (RecordData & { order: bigint })[] = [];
      let started = false;
      for await (const entry of blobs(dir, await tree(dir, commit))) {
        const m = entry.data;
        if (!object(m) || m.id !== entry.id || m.orgId !== catalog.organizationId || m.planId !== branch.planId ||
          !isoTime(m.createdAt) || typeof m.message !== 'string') fail('invalid', 'Plandex message identity or schema does not match its plan');
        if (m.role === 'system' || m.role === 'developer') continue;
        if (m.role !== 'user' && m.role !== 'assistant') fail('invalid', 'Unsupported Plandex message role');
        // The Go reader sorts time.Time at nanosecond precision rather than by filename or message number.
        const order = nanos(m.createdAt);
        if (time.has(order)) fail('conflict', 'Ambiguous Plandex message order');
        time.add(order);
        const content = portableText(m.message).trim();
        if (content) rows.push({ role: m.role, content, timestamp: m.createdAt, order });
      }
      if (!rows.some(r => r.role === 'user')) fail('missing', 'Plandex branch has no readable user prompts');
      if (catalog.revision !== stamp(await fileInfo(path)) || commit !== (await tips(dir)).get(branch.name)) {
        fail('conflict', 'Plandex snapshot changed; preview again');
      }
      rows.sort((a, b) => a.order < b.order ? -1 : 1);
      const publicRows = rows.filter(row => {
        if (row.role === 'user') started = true;
        return started;
      });
      const sourceHash = createHash('sha256').update(JSON.stringify([commit, summary, branch.planId])).digest('hex');
      const source = await sessionFromRecords({ agent, id: summary.sessionId, path, rows: publicRows, sourceHash,
        title: summary.title, created: summary.createdAt, updated: summary.updatedAt, warnings: [note] });
      return { ...source, parentSessionId: summary.parentSessionId, relation: summary.relation };
    } catch (error) {
      if (error instanceof ImporterError) throw error;
      fail('invalid', 'Plandex snapshot could not be read safely');
    }
  }
}
