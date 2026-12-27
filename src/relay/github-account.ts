import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fail } from '../ir/types.ts';
import { DEFAULT_SESSION_REPOSITORY_NAME, parseSessionRepositoryContract, SESSION_REPOSITORY_FILE } from './repository-contract.ts';

export type GhRunner = (args: readonly string[]) => Promise<string>;
const exec = promisify(execFile);
const defaultRunner: GhRunner = async args => {
  const result = await exec('gh', [...args], { timeout: 20_000, maxBuffer: 1024 * 1024, env: { ...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_DEBUG: '' } });
  return String(result.stdout);
};

export async function githubStatus(run: GhRunner = defaultRunner) {
  try {
    const data = JSON.parse(await run(['api', 'user'])) as { login?: unknown };
    if (typeof data.login === 'string' && /^[a-zA-Z0-9-]{1,39}$/.test(data.login)) return { state: 'ready', login: data.login } as const;
  } catch (error) {
    const { code, stderr } = error as { code?: string | number; stderr?: string };
    if (code === 'ENOENT') return { state: 'missing' } as const;
    if (code === 4 || /gh auth login|HTTP 401|not logged in|bad credentials/i.test(stderr ?? '')) return { state: 'signed-out' } as const;
  }
  return { state: 'unavailable' } as const;
}

export async function githubAccount(run: GhRunner = defaultRunner): Promise<{ login: string }> {
  const result = await githubStatus(run);
  if (result.state !== 'ready') fail('forbidden', result.state === 'unavailable' ?
    '无法验证 GitHub 账号，请检查网络或用 gh auth login 重新登录。' : '请安装 GitHub CLI 后通过 gh auth login 登录。');
  return { login: result.login };
}

export function validateRepositoryName(name: unknown): string {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(name) || name === '.' || name === '..') fail('invalid', 'Repository name must contain 1-100 letters, numbers, dots, underscores or hyphens');
  return name;
}

export async function createPrivateRepository(login: string, name: string, run: GhRunner = defaultRunner) {
  validateRepositoryName(name);
  const account = await githubAccount(run);
  if (account.login !== login) fail('conflict', 'GitHub account changed; preview repository creation again');
  const slug = `${login}/${name}`;
  try { await run(['repo', 'create', slug, '--private']); }
  catch { fail('forbidden', 'GitHub 未确认仓库创建结果，请刷新并检查同名仓库或账号权限。'); }
  let data: { isPrivate?: boolean; url?: string };
  try { data = JSON.parse(await run(['repo', 'view', slug, '--json', 'isPrivate,url'])); }
  catch { fail('forbidden', '仓库已创建，暂时无法确认可见性。请重试连接，尚未上传会话。'); }
  if (data.isPrivate !== true || data.url !== `https://github.com/${slug}`) fail('forbidden', 'Created repository could not be verified as private; no sessions uploaded');
  return { remoteUrl: `${data.url}.git`, repoSlug: slug };
}

export interface DiscoveredSessionRepository {
  readonly repoSlug: string;
  readonly remoteUrl: string;
  readonly name: string;
  readonly isPrivate: boolean;
  readonly marker: boolean;
  readonly repositoryId?: string;
}

interface GithubRepositoryRow {
  readonly nameWithOwner: string;
  readonly url: string;
  readonly isPrivate: boolean;
  readonly name: string;
}

// Read only the declaration. For connection tests, pin the lookup to the exact
// HEAD returned by the Git transport instead of trusting a previous discovery.
export async function githubRepositoryContract(repoSlug: string, ref?: string, run: GhRunner = defaultRunner) {
  const path = 'repos/' + repoSlug + '/contents/' + SESSION_REPOSITORY_FILE;
  const raw = await run(['api', ref ? path + '?ref=' + ref : path]);
  const file = JSON.parse(raw) as { content?: unknown; encoding?: unknown };
  if (typeof file.content === 'string' && file.encoding === 'base64') {
    return parseSessionRepositoryContract(JSON.parse(Buffer.from(file.content, 'base64').toString('utf8')));
  }
}

export async function discoverSessionRepositories(run: GhRunner = defaultRunner, user?: {login: string}): Promise<DiscoveredSessionRepository[]> {
  const account = user ?? await githubAccount(run);
  let rows: GithubRepositoryRow[];
  try {
    rows = JSON.parse(await run(['repo', 'list', account.login, '--visibility', 'private', '--limit', '200',
      '--json', 'nameWithOwner,url,isPrivate,name']));
  } catch { fail('forbidden', '暂时无法列出私有仓库，请检查网络或 GitHub 授权。'); }
  if (!Array.isArray(rows)) fail('forbidden', '无法识别 GitHub 的仓库列表。');
  // Probe a bounded set of session-like names, never arbitrary project files.
  const candidates = rows.filter(row => row?.isPrivate === true &&
    typeof row.name === 'string' && /^[a-z0-9_.-]{1,100}$/i.test(row.name) &&
    /session|(?:^|[._-])dsh(?:$|[._-])/i.test(row.name) &&
    row.nameWithOwner === account.login + '/' + row.name && row.url === 'https://github.com/' + row.nameWithOwner)
    .sort((a, b) => Number(b.name.toLowerCase() === DEFAULT_SESSION_REPOSITORY_NAME.toLowerCase()) -
      Number(a.name.toLowerCase() === DEFAULT_SESSION_REPOSITORY_NAME.toLowerCase())).slice(0, 8);
  const results = await Promise.all(candidates.map(async row => {
    let marker = false, repositoryId: string | undefined;
    try {
      const contract = await githubRepositoryContract(row.nameWithOwner, undefined, run);
      repositoryId = contract?.repositoryId;
      marker = !!contract;
    } catch { /* A private repository without a marker is still a candidate for manual selection. */ }
    return { repoSlug: row.nameWithOwner, remoteUrl: `${row.url}.git`, name: row.name,
      isPrivate: true, marker, ...(repositoryId ? { repositoryId } : {}) };
  }));
  return results.sort((a, b) => Number(b.marker) - Number(a.marker) ||
    Number(b.name === DEFAULT_SESSION_REPOSITORY_NAME) - Number(a.name === DEFAULT_SESSION_REPOSITORY_NAME) ||
    a.repoSlug.localeCompare(b.repoSlug));
}
