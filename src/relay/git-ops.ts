import { execFile } from 'node:child_process';
import { access, lstat, mkdir, mkdtemp, open, readdir, rename, rm, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fail } from '../ir/types.ts';
import { normalizeGitRemote } from './format.ts';
import { githubRepositoryContract } from './github-account.ts';
import { createSessionRepositoryContract, readRepositoryContract, SESSION_REPOSITORY_FILE, writeRepositoryContract } from './repository-contract.ts';

const execFileAsync = promisify(execFile);

const DEFAULT_GIT_TIMEOUT_MS = 30_000;
const DEFAULT_GH_TIMEOUT_MS = 15_000;

interface ExecOutput {
  readonly stdout: string;
  readonly stderr: string;
}

async function runExecFile(
  bin: string,
  args: readonly string[],
  options: { readonly cwd?: string; readonly timeoutMs?: number; readonly probe?: boolean } = {},
): Promise<ExecOutput> {
  // Use gh only for GitHub HTTPS within this invocation. A user who has signed
  // into gh need not change their global Git helper or paste a token into a URL.
  const localAuth = bin === 'git' ? ['-c', 'credential.https://github.com.helper=',
    '-c', 'credential.https://github.com.helper=!gh auth git-credential'] : [];
  const { stdout, stderr } = await execFileAsync(bin, [...localAuth, ...args], {
    cwd: options.cwd,
    timeout: options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
    maxBuffer: 10 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0', GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_DEBUG: '',
      ...(options.probe ? {
        GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o UpdateHostKeys=no',
        GIT_ASKPASS: '', SSH_ASKPASS_REQUIRE: 'never',
      } : {}),
    },
  });
  return {
    stdout: typeof stdout === 'string' ? stdout : String(stdout),
    stderr: typeof stderr === 'string' ? stderr : String(stderr),
  };
}

export async function withMirrorLock<T>(mirrorDir: string, fn: () => Promise<T>): Promise<T> {
  const path = resolve(mirrorDir);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const lockPath = join(dirname(path), `.${basename(path)}.session-importer.lock`);
  let handle;
  try { handle = await open(lockPath, 'wx', 0o600); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') fail('conflict', 'Sharing repository is busy; retry after the current operation completes'); throw error; }
  try { await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() })); return await fn(); }
  finally { await handle.close(); await unlink(lockPath); }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export function parseGithubRepoSlug(remoteUrl: string): string | undefined {
  // A remote is persisted. Refuse embedded credentials, extra path segments
  // and query strings rather than allowing them into Git config or the ledger.
  if (!/^(?:(?:https:\/\/|ssh:\/\/git@)github\.com\/|git@github\.com:)[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,104}\/?$/i.test(remoteUrl.trim())) return;
  const slug = normalizeGitRemote(remoteUrl.trim().replace(/\/$/, '')).slice('github.com/'.length);
  if (!/^[a-z0-9-]+\/(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/i.test(slug)) return;
  return slug;
}

export async function detectGitRemoteOrigin(dirPath: string): Promise<string | undefined> {
  if (!dirPath || dirPath.includes('\0')) return undefined;
  try {
    const { stdout } = await runExecFile(
      'git',
      ['-C', dirPath, 'config', '--get', 'remote.origin.url'],
      { timeoutMs: 10_000 },
    );
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

export async function findCommitForPath(mirrorDir: string, relPath: string): Promise<string | undefined> {
  if (!mirrorDir || !relPath || relPath.includes('\0')) return undefined;
  try {
    const { stdout } = await runExecFile('git', ['-C', mirrorDir, 'log', '-1', '--format=%H', '--', relPath], { timeoutMs: 10_000 });
    return stdout.trim() || undefined;
  } catch { return undefined; }
}

export interface GithubPrivateCheckResult {
  readonly checked: boolean;
  readonly repoSlug?: string;
  readonly isPrivate?: boolean;
  readonly visibility?: string;
}

export async function checkGithubRepoPrivate(
  remoteUrl: string,
  runner: typeof runExecFile = runExecFile,
): Promise<GithubPrivateCheckResult> {
  const repoSlug = parseGithubRepoSlug(remoteUrl);
  if (!repoSlug) {
    return { checked: false };
  }

  let stdout: string;
  try {
    const res = await runner(
      'gh',
      ['repo', 'view', repoSlug, '--json', 'isPrivate,visibility'],
      { timeoutMs: DEFAULT_GH_TIMEOUT_MS },
    );
    stdout = res.stdout;
  } catch {
    fail(
      'forbidden',
      `Failed to verify privacy of GitHub repository "${repoSlug}" via gh CLI. ` +
        'Ensure gh is installed and authenticated; no sessions were uploaded.',
    );
  }

  let parsed: { isPrivate?: unknown; visibility?: unknown };
  try {
    parsed = JSON.parse(stdout) as { isPrivate?: unknown; visibility?: unknown };
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid privacy response');
  } catch {
    fail('forbidden', `Unexpected output from gh repo view for "${repoSlug}"`);
  }

  const visibility = typeof parsed.visibility === 'string' ? parsed.visibility.toUpperCase() : '';
  const isPrivate = parsed.isPrivate === true && visibility === 'PRIVATE';

  if (parsed.isPrivate === false || visibility === 'PUBLIC' || !isPrivate) {
    fail(
      'forbidden',
      `Refusing to push session data to public GitHub repository "${repoSlug}" (visibility: ${visibility || 'PUBLIC'}). Use a private repository instead.`,
    );
  }

  return {
    checked: true,
    repoSlug,
    isPrivate: true,
    visibility: visibility || 'PRIVATE',
  };
}

export async function requireGithubPrivateRepo(remoteUrl: string): Promise<GithubPrivateCheckResult> {
  if (!parseGithubRepoSlug(remoteUrl)) fail('forbidden', 'A verified private GitHub repository is required');
  return checkGithubRepoPrivate(remoteUrl);
}

/** No clone, fetch, checkout or push. Verify the requested transport as well as
 * the API account, since access through one does not imply access to the other. */
export async function testRelayConnection(remoteUrl: string, mirrorDir: string) {
  const repoSlug = parseGithubRepoSlug(remoteUrl);
  if (!repoSlug) fail('invalid', '请输入不含凭据的 GitHub HTTPS 或 SSH 仓库地址。');
  await requireGithubPrivateRepo(remoteUrl);
  let head: string | undefined;
  try {
    const { stdout } = await runExecFile('git', ['ls-remote', '--', remoteUrl, 'HEAD'], { probe: true });
    head = /^([a-f0-9]{40,64})\s+HEAD$/m.exec(stdout)?.[1];
  } catch {
    fail('forbidden', '无法连接 Git 仓库，请检查地址、网络和 Git 访问权限。');
  }
  if (!head) fail('forbidden', '远端仓库没有可读取的默认分支。');
  const contract = await githubRepositoryContract(repoSlug, head).catch(() => undefined);
  if (!contract) fail('forbidden', '无法读取有效的会话仓库声明，请检查所选仓库和读取权限。');
  // Access the existing mirror without refreshing its Git index, acquiring
  // locks or creating directories. The full checkout checks still run on bind.
  if (await pathExists(join(mirrorDir, '.git'))) {
    if ((await lstat(mirrorDir)).isSymbolicLink()) fail('forbidden', '本机镜像目录不能是符号链接。');
    if (await detectGitRemoteOrigin(mirrorDir) !== remoteUrl) fail('conflict', '该目录已关联其他仓库，请选择空目录。');
    const local = await readRepositoryContract(mirrorDir);
    if (local && local.repositoryId !== contract.repositoryId) fail('conflict', '本机镜像与远端仓库不一致，请选择空目录。');
  } else {
    await assertEmptyMirrorDir(mirrorDir);
  }
  return { repoSlug, repositoryId: contract.repositoryId };
}

async function hasHeadCommit(repoDir: string): Promise<boolean> {
  try {
    await runExecFile('git', ['-C', repoDir, 'rev-parse', '--verify', 'HEAD']);
    return true;
  } catch {
    return false;
  }
}

async function getCurrentBranch(repoDir: string): Promise<string> {
  try {
    const { stdout } = await runExecFile('git', ['-C', repoDir, 'symbolic-ref', '--short', 'HEAD']);
    const branch = stdout.trim();
    if (branch) return branch;
  } catch {
    // detached or unborn HEAD
  }
  return 'main';
}

async function listRemoteBranches(repoDir: string): Promise<string[]> {
  try {
    const { stdout } = await runExecFile('git', [
      '-C',
      repoDir,
      'for-each-ref',
      '--format=%(refname:short)',
      'refs/remotes/origin',
    ]);
    return stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && line !== 'origin/HEAD')
      .map((line) => (line.startsWith('origin/') ? line.slice('origin/'.length) : line));
  } catch {
    return [];
  }
}

async function resolveRemoteDefaultBranch(repoDir: string, remoteBranches: readonly string[]): Promise<string> {
  try {
    const { stdout } = await runExecFile('git', [
      '-C',
      repoDir,
      'symbolic-ref',
      '--short',
      'refs/remotes/origin/HEAD',
    ]);
    const ref = stdout.trim();
    if (ref.startsWith('origin/')) {
      return ref.slice('origin/'.length);
    }
  } catch {
    // origin/HEAD not set
  }
  if (remoteBranches.includes('main')) return 'main';
  if (remoteBranches.includes('master')) return 'master';
  return remoteBranches[0] ?? 'main';
}

export interface EnsureMirrorResult {
  readonly cloned: boolean;
  readonly updated: boolean;
  readonly emptyRemote: boolean;
  readonly branch: string;
  readonly repositoryId?: string;
  readonly declaredAt?: number;
}

export async function assertEmptyMirrorDir(dir: string) {
  try {
    const stat = await lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (await readdir(dir)).length) {
      fail('conflict', '本机目录已有内容，请在高级设置中选择空目录。');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function initializeSessionRepository(remoteUrl: string, mirrorDir: string, contract = createSessionRepositoryContract()) {
  return withMirrorLock(mirrorDir, async () => {
    const sync = await ensureMirrorRepo(remoteUrl, mirrorDir);
    if (!sync.emptyRemote) fail('conflict', '目标仓库不是空仓库；请先确认它是否已有会话仓库声明');
    const existing = await readRepositoryContract(mirrorDir);
    if (!existing) await writeRepositoryContract(mirrorDir, contract);
    const effective = existing ?? contract;
    const result = await commitAndPushFiles(mirrorDir, [SESSION_REPOSITORY_FILE], 'Initialize DSH session archive');
    return { ...result, contract: effective };
  });
}

export async function ensureMirrorRepo(
  remoteUrl: string,
  mirrorDir: string,
  requireDeclared = false,
): Promise<EnsureMirrorResult> {
  const trimmedRemote = remoteUrl.trim();
  if (!trimmedRemote || trimmedRemote.includes('\0')) {
    fail('invalid', 'Relay remoteUrl must be a non-empty string');
  }
  if (!mirrorDir || mirrorDir.includes('\0') || !isAbsolute(mirrorDir)) {
    fail('invalid', `Relay mirrorDir must be an absolute path, got "${mirrorDir}"`);
  }

  const normalizedMirror = resolve(mirrorDir);
  try { if ((await lstat(normalizedMirror)).isSymbolicLink()) fail('forbidden', 'Sharing mirror cannot be a symbolic link'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const gitDir = join(normalizedMirror, '.git');
  const alreadyCloned = await pathExists(gitDir);

  if (!alreadyCloned) {
    await assertEmptyMirrorDir(normalizedMirror);
    const parent = dirname(normalizedMirror);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    // Clone into a private sibling first. Never recursively remove a path
    // supplied by the user, even when the first clone or sparse checkout fails.
    const scratch = await mkdtemp(join(parent, '.dsh-clone-'));
    let target = join(scratch, 'sparse');
    try {
      try {
        await runExecFile('git', ['clone', '--depth', '1', '--filter=blob:none', '--sparse', '--', trimmedRemote, target]);
        await runExecFile('git', ['-C', target, 'sparse-checkout', 'set', '--no-cone',
          '/dsh-session-importer.json', '/sessions/', '!/sessions/**/*.gz', '!/sessions/**/*.zip']);
      } catch {
        target = join(scratch, 'full');
        await runExecFile('git', ['clone', '--depth', '1', '--', trimmedRemote, target]);
      }
      const declared = await readRepositoryContract(target);
      if (!declared && requireDeclared) fail('forbidden', '所选仓库缺少有效的会话仓库声明，请选择其他仓库。');
      await assertEmptyMirrorDir(normalizedMirror);
      await rename(target, normalizedMirror);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
    const hasHead = await hasHeadCommit(normalizedMirror);
    const branch = await getCurrentBranch(normalizedMirror);
    const declared = await readRepositoryContract(normalizedMirror);
    return {
      cloned: true,
      updated: false,
      emptyRemote: !hasHead,
      branch,
      ...(declared ? { repositoryId: declared.repositoryId, declaredAt: declared.createdAt } : {}),
    };
  }

  const currentOrigin = await detectGitRemoteOrigin(normalizedMirror);
  if (currentOrigin !== trimmedRemote) fail('conflict', 'Mirror belongs to another remote; choose a new mirror directory');
  const status = await runExecFile('git', ['-C', normalizedMirror, 'status', '--porcelain']);
  if (status.stdout.trim()) fail('conflict', 'Mirror has uncommitted changes; resolve them before syncing');
  const declared = await readRepositoryContract(normalizedMirror);

  await runExecFile('git', ['-C', normalizedMirror, 'fetch', 'origin', '--prune']);

  const remoteBranches = await listRemoteBranches(normalizedMirror);
  const localHasHead = await hasHeadCommit(normalizedMirror);
  const currentBranch = await getCurrentBranch(normalizedMirror);
  // Shallow clones of an initially empty repository may have no fetch
  // refspec even after publishing the declaration. Pull that named branch
  // explicitly below so these mirrors actually receive subsequent updates.
  if (!remoteBranches.length && declared && localHasHead) {
    const { stdout } = await runExecFile('git', ['-C', normalizedMirror, 'ls-remote', 'origin', 'refs/heads/' + currentBranch]);
    if (stdout.trim()) remoteBranches.push(currentBranch);
  }
  if (remoteBranches.length === 0) {
    return {
      cloned: false,
      updated: false,
      emptyRemote: true,
      branch: currentBranch,
      ...(declared ? { repositoryId: declared.repositoryId, declaredAt: declared.createdAt } : {}),
    };
  }

  const targetBranch = remoteBranches.includes(currentBranch)
    ? currentBranch
    : await resolveRemoteDefaultBranch(normalizedMirror, remoteBranches);

  if (!localHasHead) {
    await runExecFile('git', [
      '-C',
      normalizedMirror,
      'checkout',
      '-B',
      targetBranch,
      `origin/${targetBranch}`,
    ]);
  } else {
    if (currentBranch !== targetBranch) {
      await runExecFile('git', ['-C', normalizedMirror, 'checkout', targetBranch]);
    }
    await runExecFile('git', ['-C', normalizedMirror, 'pull', '--ff-only', 'origin', targetBranch]);
  }

  return {
    cloned: false,
    updated: true,
    emptyRemote: false,
    branch: targetBranch,
    ...(declared ? { repositoryId: declared.repositoryId, declaredAt: declared.createdAt } : {}),
  };
}

async function hasGitIdentity(repoDir: string): Promise<boolean> {
  try {
    const nameRes = await runExecFile('git', ['-C', repoDir, 'config', '--get', 'user.name']);
    const emailRes = await runExecFile('git', ['-C', repoDir, 'config', '--get', 'user.email']);
    return nameRes.stdout.trim().length > 0 && emailRes.stdout.trim().length > 0;
  } catch {
    return false;
  }
}

export interface CommitAndPushResult {
  readonly committed: boolean;
  readonly pushed: boolean;
  readonly commitSha?: string;
  readonly branch: string;
}

export async function commitAndPushFile(
  mirrorDir: string,
  relPath: string,
  message: string,
): Promise<CommitAndPushResult> {
  return commitAndPushFiles(mirrorDir, [relPath], message);
}

export async function commitAndPushFiles(mirrorDir: string, paths: readonly string[], message: string): Promise<CommitAndPushResult> {
  if (!mirrorDir || mirrorDir.includes('\0') || !isAbsolute(mirrorDir)) {
    fail('invalid', `mirrorDir must be an absolute path, got "${mirrorDir}"`);
  }
  if (!paths.length) fail('invalid', 'No snapshot paths to commit');
  const normalizedPaths = paths.map(relPath => {
    const normalized = relPath.replace(/\\/g, '/');
    if (!normalized || normalized.startsWith('/') || normalized.startsWith('-') || normalized.includes('\0') || normalized.split('/').includes('..')) fail('invalid', 'Invalid snapshot path');
    return normalized;
  });

  const normalizedMirror = resolve(mirrorDir);
  const branch = await getCurrentBranch(normalizedMirror);

  await runExecFile('git', ['-C', normalizedMirror, 'add', '--', ...normalizedPaths]);

  let hasStagedChanges = false;
  try {
    await runExecFile('git', ['-C', normalizedMirror, 'diff', '--cached', '--quiet', '--', ...normalizedPaths]);
    hasStagedChanges = false;
  } catch {
    hasStagedChanges = true;
  }

  if (!hasStagedChanges) {
    if (await hasHeadCommit(normalizedMirror)) {
      await runExecFile('git', ['-C', normalizedMirror, 'push', '-u', 'origin', branch]);
      const head = await runExecFile('git', ['-C', normalizedMirror, 'rev-parse', 'HEAD']);
      return { committed: false, pushed: true, commitSha: head.stdout.trim(), branch };
    }
    return {
      committed: false,
      pushed: false,
      branch,
    };
  }

  const identityConfigured = await hasGitIdentity(normalizedMirror);
  const commitArgs = identityConfigured
    ? ['-C', normalizedMirror, 'commit', '-m', message, '--', ...normalizedPaths]
    : [
        '-C',
        normalizedMirror,
        '-c',
        'user.name=dsh-session-importer',
        '-c',
        'user.email=dsh-session-importer@local',
        'commit',
        '-m',
        message,
        '--',
        ...normalizedPaths,
      ];

  await runExecFile('git', commitArgs);

  const shaRes = await runExecFile('git', ['-C', normalizedMirror, 'rev-parse', 'HEAD']);
  const commitSha = shaRes.stdout.trim();
  const activeBranch = await getCurrentBranch(normalizedMirror);

  await runExecFile('git', ['-C', normalizedMirror, 'push', '-u', 'origin', activeBranch]);

  return {
    committed: true,
    pushed: true,
    commitSha,
    branch: activeBranch,
  };
}
