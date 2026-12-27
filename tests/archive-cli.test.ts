import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createSessionRepositoryContract, SESSION_REPOSITORY_FILE, writeRepositoryContract } from '../src/relay/repository-contract.ts';

const cli = join(import.meta.dirname, '../src/cli/archive.ts');
const remote = 'https://github.com/example/fixture-archive.git';

async function sandbox(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'archive-cli-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, 'bin'), mirror = join(home, 'mirror'), config = join(home, 'config.json');
  await mkdir(bin);
  // No inherited credentials, actual agent roots, Git or gh in the child's environment.
  const env = {
    HOME: home, USERPROFILE: home, PATH: bin, GIT_ALLOW_PROTOCOL: 'file',
    CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(home, '.codex'),
    DSH_SESSION_ARCHIVE_CONFIG: config, DSH_SESSION_MIRROR: mirror,
  };
  const stub = async (name: 'gh' | 'git', body = 'exit 99') => {
    await writeFile(join(bin, name), '#!/bin/sh\necho "' + name + ' $*" >> "$HOME/calls"\n' + body + '\n', { mode: 0o700 });
  };
  await stub('git');
  await stub('gh');
  function run(...args: string[]) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: home, env, encoding: 'utf8', timeout: 10_000 });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return result;
  }
  return { home, mirror, config, run, stub };
}

test('archive help and rejected commands never contact a remote or create configuration', async t => {
  const { home, run } = await sandbox(t);
  for (const args of [['help'], ['--help'], ['init', '--help']]) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage: archive-cli init/);
  }
  const rejected: Array<[string[], RegExp]> = [
    [['unknown', '--remote', remote], /Usage: archive-cli/],
    [['status'], /No configured archive/],
    [['publish', '--remote', remote], /pass --yes/],
    [['init'], /init --remote/],
    [['init', '--remote', 'https://example.invalid/not-github'], /private GitHub/],
  ];
  for (const [args, message] of rejected) {
    const result = run(...args);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
  }
  assert.deepEqual(await readdir(home), ['bin']);
});

test('archive status uses the saved local binding without rewriting it or calling Git', async t => {
  const { home, config, mirror, run } = await sandbox(t);
  const contract = createSessionRepositoryContract();
  await mkdir(mirror);
  await writeRepositoryContract(mirror, contract);
  const saved = { repositoryId: contract.repositoryId, machineId: 'machine-test', machineName: 'Fixture',
    remoteUrl: remote, mirrorDir: mirror };
  await writeFile(config, JSON.stringify(saved));
  const marker = join(mirror, SESSION_REPOSITORY_FILE);
  const stamps = async () => Promise.all([config, marker].map(async path => (await stat(path, { bigint: true })).mtimeNs));
  const before = await stamps();
  const result = run('status', '--agents', 'codex,claude-code', '--limit', '10');
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.repositoryId, saved.repositoryId);
  assert.equal(report.machineId, saved.machineId);
  assert.deepEqual(report.sessions, []);
  assert.deepEqual(await stamps(), before);
  assert.deepEqual(await readdir(mirror), [SESSION_REPOSITORY_FILE]);
  assert.deepEqual((await readdir(home)).sort(), ['bin', 'config.json', 'mirror']);
});

test('archive init binds an existing private archive without pushing a declaration', { skip: process.platform === 'win32' }, async t => {
  const { home, mirror, config, run, stub } = await sandbox(t);
  const contract = createSessionRepositoryContract();
  await mkdir(join(mirror, '.git'), { recursive: true });
  await writeRepositoryContract(mirror, contract);
  await stub('gh', `[ "$*" = "repo view example/fixture-archive --json isPrivate,visibility" ] || exit 1
echo '{"isPrivate":true,"visibility":"PRIVATE"}'`);
  await stub('git', `case "$*" in
  *"config --get remote.origin.url") echo "${remote}" ;;
  *"status --porcelain"|*"fetch origin --prune"|*"pull --ff-only origin main") ;;
  *"for-each-ref "*) echo origin/main ;;
  *"rev-parse --verify HEAD") echo abc123 ;;
  *"symbolic-ref --short HEAD") echo main ;;
  *) exit 1 ;;
esac`);
  const result = run('init', '--remote', remote);
  assert.equal(result.status, 0, result.stderr);
  const saved = JSON.parse(await readFile(config, 'utf8'));
  assert.equal(saved.repositoryId, contract.repositoryId);
  assert.equal(saved.remoteUrl, remote);
  assert.equal(saved.mirrorDir, mirror);
  const calls = await readFile(join(home, 'calls'), 'utf8');
  assert.match(calls, /gh repo view/);
  assert.doesNotMatch(calls, /\b(?:add|commit|push)\b/);
});
