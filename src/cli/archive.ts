import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { ClaudeCodeAdapter } from '../adapters/claude-code.ts';
import { CodexAdapter } from '../adapters/codex.ts';
import { fail, type CanonicalSession, type ExternalSessionRef, type ProviderAdapter } from '../ir/types.ts';
import { localSessionLineage, relaySessionDirectory, sanitizeSessionForRelay } from '../relay/format.ts';
import { commitAndPushFiles, ensureMirrorRepo, parseGithubRepoSlug, requireGithubPrivateRepo, withMirrorLock } from '../relay/git-ops.ts';
import { requireRepositoryContract, SESSION_REPOSITORY_FILE, writeRepositoryContract, createSessionRepositoryContract } from '../relay/repository-contract.ts';
import { readRelayHead, writeSnapshot } from '../relay/snapshot-store.ts';

const CLI_AGENTS = ['claude-code', 'codex'];
const usage = [
  'Usage: archive-cli init --remote <private GitHub repository> [--mirror PATH] [--config PATH]',
  '       archive-cli status [--agents claude-code,codex] [--limit 100] [--config PATH]',
  '       archive-cli publish --yes [--agents claude-code,codex] [--limit 100] [--config PATH]',
  'init binds an existing archive or writes its declaration to an empty private repo.',
  'status checks the local mirror. Only publish --yes uploads sessions.',
].join('\n');
const CONFIG_FILE = '.dsh-session-archive.json';

interface CliOptions {
  readonly command: string;
  readonly remote: string;
  readonly mirror: string;
  readonly config: string;
  readonly agents: string[];
  readonly limit: number;
  readonly yes: boolean;
}

interface CliConfig {
  repositoryId: string;
  readonly machineId: string;
  readonly machineName: string;
  readonly remoteUrl: string;
  readonly mirrorDir: string;
}

function parseArgs(argv: readonly string[]): CliOptions {
  const command = argv[0] ?? 'status';
  if (!['init', 'status', 'publish'].includes(command)) fail('invalid', usage);
  const args = new Map<string,string>();
  for (let i = 1; i < argv.length; i++) {
    const flag = argv[i]!;
    if (args.has(flag)) fail('invalid', usage);
    if (flag === '--yes' && command === 'publish') { args.set(flag,'yes'); continue; }
    const value = argv[++i]?.trim();
    if (!['--remote','--mirror','--config','--agents','--limit'].includes(flag) ||
        !value || value.startsWith('--')) fail('invalid', usage);
    args.set(flag, value);
  }
  const yes = args.has('--yes');
  if (command === 'publish' && !yes) fail('forbidden', 'Run status first, then pass --yes to publish after reviewing the plan');
  const agents = args.get('--agents')?.split(',').map(v => v.trim()) ?? CLI_AGENTS;
  if (agents.some(id => !CLI_AGENTS.includes(id))) fail('invalid', 'Supported archive agents: claude-code,codex');
  const limit = Number(args.get('--limit') ?? 100);
  if (!Number.isSafeInteger(limit) || limit <= 0) fail('invalid', 'Specify a positive integer limit');
  const remote = args.get('--remote') ?? process.env.DSH_SESSION_REMOTE?.trim() ?? '';
  const mirror = args.get('--mirror') ?? process.env.DSH_SESSION_MIRROR;
  return { command, remote, mirror: mirror ? resolve(mirror) : '', agents, limit, yes,
    config: resolve(args.get('--config') ?? process.env.DSH_SESSION_ARCHIVE_CONFIG ?? join(homedir(), CONFIG_FILE)) };
}

async function loadConfig(options: CliOptions): Promise<CliConfig> {
  let saved: Partial<CliConfig> = {};
  try { saved = JSON.parse(await readFile(options.config, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (options.command !== 'init') {
    if (!saved.remoteUrl || !parseGithubRepoSlug(saved.remoteUrl) || !saved.mirrorDir ||
        !saved.machineName || !saved.machineId || !saved.repositoryId) {
      fail('invalid', 'No configured archive. Run init --remote <private GitHub repository> first.');
    }
    if ((options.remote && options.remote !== saved.remoteUrl) || (options.mirror && options.mirror !== saved.mirrorDir)) {
      fail('conflict', 'Archive settings differ. Run init explicitly to change the binding.');
    }
    const contract = await requireRepositoryContract(saved.mirrorDir);
    if (contract.repositoryId !== saved.repositoryId) fail('conflict', 'Session archive identity changed');
    return saved as CliConfig;
  }

  // An empty remote can receive its declaration only through an explicit init.
  const remoteUrl = options.remote;
  if (!parseGithubRepoSlug(remoteUrl)) fail('invalid', 'Use init --remote with a private GitHub repository URL without credentials');
  await requireGithubPrivateRepo(remoteUrl);
  const mirrorDir = options.mirror || saved.mirrorDir ||
    join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'session-archive', 'relay-mirror');
  const repositoryId = await withMirrorLock(mirrorDir, async () => {
    const sync = await ensureMirrorRepo(remoteUrl, mirrorDir);
    if (!sync.emptyRemote) return (await requireRepositoryContract(mirrorDir)).repositoryId;
    const contract = createSessionRepositoryContract();
    await writeRepositoryContract(mirrorDir, contract);
    await commitAndPushFiles(mirrorDir, [SESSION_REPOSITORY_FILE], 'Initialize DSH session archive contract');
    return contract.repositoryId;
  });
  const config = { repositoryId, machineId: saved.machineId || randomUUID(),
    machineName: saved.machineName || hostname(), remoteUrl, mirrorDir };
  await mkdir(dirname(options.config), { recursive: true, mode: 0o700 });
  await writeFile(options.config, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  return config;
}

function adaptersFor(agents: readonly string[]): ProviderAdapter[] {
  const available = new Map<string, ProviderAdapter>([
    ['claude-code', new ClaudeCodeAdapter()], ['codex', new CodexAdapter()],
  ]);
  return agents.flatMap(id => { const adapter = available.get(id); return adapter ? [adapter] : []; });
}

async function discover(adapters: readonly ProviderAdapter[]) {
  const rows: Array<{ adapter: ProviderAdapter; ref: ExternalSessionRef; title: string; updatedAt: number }> = [];
  for (const adapter of adapters) {
    const detection = await adapter.detect();
    if (!detection.detected || !detection.roots.length) continue;
    const discovery = adapter.discoverLocal ? await adapter.discoverLocal(detection.roots)
      : { sessions: [] as Array<{ sessionId: string; sourcePath: string; title: string; updatedAt: number; bodyAvailable: boolean; workspacePath?: string; sourceProfile?: string; sourceSetId?: string }> };
    for (const session of discovery.sessions) {
      if (!session.bodyAvailable || !session.sourcePath) continue;
      rows.push({ adapter, ref: { agentId: adapter.id, sessionId: session.sessionId, sourcePath: session.sourcePath,
        workspacePath: session.workspacePath, sourceProfile: session.sourceProfile, sourceSetId: session.sourceSetId },
        title: session.title, updatedAt: session.updatedAt });
    }
  }
  return rows.sort((a, b) => b.updatedAt - a.updatedAt);
}

function stableProjection(value: unknown): string {
  const doc = (value ?? {}) as Record<string, unknown>;
  const session = (doc.session ?? {}) as Record<string, unknown>;
  const { publishedAt: _publishedAt, sourcePath: _sourcePath, sourceHash: _sourceHash, ...stableSession } = session;
  const { publishedAt: _docPublishedAt, revisionHash: _docRevisionHash, session: _docSession, ...stableDocument } = doc;
  return JSON.stringify({ ...stableDocument, session: stableSession });
}

async function statusRows(options: CliOptions, config: CliConfig) {
  const adapters = adaptersFor(options.agents);
  const rows = await discover(adapters);
  const machine = { id: config.machineId, name: config.machineName };
  const results = [];
  for (const row of rows.slice(0, options.limit)) {
    let canonical: CanonicalSession;
    try { canonical = await row.adapter.readSession(row.ref); }
    catch { results.push({ ...row, state: 'unavailable', canonical: undefined, document: undefined, head: undefined }); continue; }
    const lineage = localSessionLineage(canonical, machine);
    const publishedAt = Math.max(Date.now(), row.updatedAt + 1);
    const document = sanitizeSessionForRelay(canonical, { machine, lineage,
      repositoryId: config.repositoryId, publishedAt, publisherHost: config.machineName }).document;
    const directory = relaySessionDirectory(document);
    const head = await readRelayHead(config.mirrorDir, directory);
    let state = head ? 'changed' : 'new';
    if (head) {
      try {
        const stored = JSON.parse(await readFile(join(config.mirrorDir, directory, 'revisions', `${head.revisionHash}.canonical.json`), 'utf8'));
        if (stableProjection(stored) === stableProjection(document)) state = 'unchanged';
      } catch { /* missing immutable revision remains changed */ }
    }
    results.push({ ...row, state, canonical, document, head, directory, lineage, publishedAt });
  }
  return { machine, results, adapters };
}

function report(options: CliOptions, config: CliConfig, results: Awaited<ReturnType<typeof statusRows>>['results']) {
  const counts = { new: 0, changed: 0, unchanged: 0, unavailable: 0 };
  for (const row of results) counts[row.state as keyof typeof counts]++;
  console.log(JSON.stringify({ command: 'status', machine: config.machineName, machineId: config.machineId,
    repositoryId: config.repositoryId, remoteUrl: config.remoteUrl, mirrorDir: config.mirrorDir,
    agents: options.agents, counts, sessions: results.map(row => ({ agentId: row.ref.agentId, sessionId: row.ref.sessionId,
      title: row.title, state: row.state, revisionHash: row.document?.revisionHash,
      relativePath: row.document ? join(relaySessionDirectory(row.document), 'head.json') : undefined })) }, null, 2));
}

async function publish(options: CliOptions, config: CliConfig) {
  if (!options.yes) fail('forbidden', 'Run status first, then pass --yes to publish after reviewing the plan');
  const { machine, results } = await statusRows(options, config);
  const selected = results.filter(row => row.state === 'new' || row.state === 'changed');
  if (!selected.length) { console.log(JSON.stringify({ published: 0, unchanged: results.length, skipped: 0 })); return; }
  await withMirrorLock(config.mirrorDir, async () => {
    await ensureMirrorRepo(config.remoteUrl, config.mirrorDir);
    const contract = await requireRepositoryContract(config.mirrorDir);
    if (contract.repositoryId !== config.repositoryId) fail('conflict', 'Session archive identity changed');
    await requireGithubPrivateRepo(config.remoteUrl);
    const written: string[] = [], resultsOut: Array<{ agentId: string; sessionId: string; state: string; revisionHash?: string }> = [];
    for (const row of selected) {
      if (!row.document || !row.canonical) continue;
      const current = await readRelayHead(config.mirrorDir, row.directory!);
      if ((current?.revisionHash ?? null) !== (row.head?.revisionHash ?? null)) {
        resultsOut.push({ agentId: row.ref.agentId, sessionId: row.ref.sessionId, state: 'skipped' }); continue;
      }
      const recreated = sanitizeSessionForRelay(row.canonical, { machine, lineage: row.lineage!, publishedAt: row.publishedAt,
        publisherHost: config.machineName, repositoryId: config.repositoryId }).document;
      if (JSON.stringify(recreated) !== JSON.stringify(row.document)) {
        resultsOut.push({ agentId: row.ref.agentId, sessionId: row.ref.sessionId, state: 'skipped' }); continue;
      }
      const snapshot = await writeSnapshot(config.mirrorDir, recreated, row.head?.revisionHash ?? null);
      written.push(snapshot.revisionPath, snapshot.headPath);
      resultsOut.push({ agentId: row.ref.agentId, sessionId: row.ref.sessionId,
        state: snapshot.unchanged ? 'unchanged' : 'published', revisionHash: recreated.revisionHash });
    }
    const paths = [SESSION_REPOSITORY_FILE, ...new Set(written)];
    const push = written.length ? await commitAndPushFiles(config.mirrorDir, paths,
      `Sync ${config.machineName} agent sessions ${new Date().toISOString().slice(0, 10)}`) : undefined;
    console.log(JSON.stringify({ published: resultsOut.filter(r => r.state === 'published').length,
      unchanged: resultsOut.filter(r => r.state === 'unchanged').length,
      skipped: resultsOut.filter(r => r.state === 'skipped').length,
      results: resultsOut, ...push }, null, 2));
  });
}

const argv = process.argv.slice(2);
if (argv[0] === 'help' || argv.includes('--help') || argv.includes('-h')) {
  console.log(usage);
} else {
  const options = parseArgs(argv);
  const config = await loadConfig(options);
  if (options.command === 'init') console.log(JSON.stringify({ command: 'init', repositoryId: config.repositoryId }));
  else if (options.command === 'status') report(options, config, (await statusRows(options, config)).results);
  else await publish(options, config);
}
