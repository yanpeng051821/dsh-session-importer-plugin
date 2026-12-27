import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { discoverSessionRepositories, githubStatus } from '../src/relay/github-account.ts';
import { GithubWebLogin } from '../src/relay/github-login.ts';
import { assertEmptyMirrorDir, ensureMirrorRepo, parseGithubRepoSlug } from '../src/relay/git-ops.ts';
import { createSessionRepositoryContract } from '../src/relay/repository-contract.ts';

test('login status distinguishes install, web sign-in, offline and ready without CLI output', async () => {
  for (const [error, state] of [
    [{code: 'ENOENT'}, 'missing'], [{code: 4}, 'signed-out'], [{code: 1, stderr: 'bad credentials HTTP 401'}, 'signed-out'],
    [{code: 1, stderr: 'failed to connect or private text'}, 'unavailable'],
  ] as const) {
    assert.deepEqual(await githubStatus(async () => { throw error; }), { state });
  }
  assert.deepEqual(await githubStatus(async () => '{"login":"alice","secret":"synthetic-only"}'), { state: 'ready', login: 'alice' });
  assert.deepEqual(await githubStatus(async () => 'unstructured output'), { state: 'unavailable' });
});

test('web sign-in scopes user code to request, cancels only its process and expires', async () => {
  const id = randomUUID(), another = randomUUID();
  let launches = 0, stops = 0;
  let finish: () => void = () => {};
  const flow = new GithubWebLogin((write, done) => {
    ++launches;
    write('! First copy your one-time code: \x1b[1mAB');
    write('CD-1234\x1b[m\nOpen this URL to continue in your web browser: https://github.com/login/device\nprivate');
    finish = () => done({ state: 'done' });
    return () => { ++stops; };
  }, 35);
  assert.throws(() => flow.handle({action:'start',id:'bad'}));
  assert.equal(launches, 0);
  assert.deepEqual(flow.handle({action:'start',id}), {state:'waiting', code:'ABCD-1234'});
  assert.throws(() => flow.handle({action:'start',id:another}));
  flow.handle({action:'start',id});
  assert.equal(launches,1);
  assert.deepEqual(flow.handle({action:'poll',id:another}), {state:'expired'});
  flow.handle({action:'cancel',id:another});
  assert.equal(stops, 0);
  flow.handle({action:'cancel',id});
  assert.equal(stops,1);
  flow.handle({action:'start',id:another});
  finish();
  assert.deepEqual(flow.handle({action:'poll',id:another}), {state:'done'});
  flow.handle({action:'start',id});
  await wait(45);
  assert.deepEqual(flow.handle({action:'poll',id}), {state:'expired'});
  assert.equal(stops,2);
  flow.handle({action:'start',id});
  flow.dispose();
  assert.equal(stops,3);
});

test('gh web login receives only fixed flags, never forwards process output or follows supplied URL', async t => {
  if (process.platform === 'win32') return t.skip();
  const dir = await mkdtemp(join(tmpdir(), 'gh-fixture-'));
  const oldPath = process.env.PATH;
  const flow = new GithubWebLogin();
  try {
    await writeFile(join(dir, 'gh'), [
      '#!/bin/sh',
      'test "$*" = "auth login --hostname github.com --web" || exit 1',
      'echo "other output"',
      'echo "! First copy your one-time code: 1111-ZZZZ" >&2',
      'echo "Open this URL: synthetic-origin" >&2',
      'n=0; while test ! -e "$0.done" && test "$n" -lt 200; do /bin/sleep 0.03; n=$((n+1)); done',
    ].join('\n'), {mode:0o700});
    // Restrict PATH so even a fixture failure cannot invoke a real gh binary.
    process.env.PATH = dir;
    const id = randomUUID();
    flow.handle({ action:'start', id, url:'ignored' });
    for (let n=0; n<300; n++) {
      const status = flow.handle({action:'poll',id});
      if (status.state === 'waiting' && status.code) break;
      await wait(10);
    }
    assert.deepEqual(flow.handle({action:'poll',id}), { state:'waiting', code:'1111-ZZZZ' });
    await writeFile(join(dir, 'gh.done'), '');
    for (let n=0; n<300 && flow.handle({action:'poll',id}).state === 'waiting'; n++) await wait(10);
    assert.deepEqual(flow.handle({action:'poll',id}), {state:'done'});
  } finally {
    flow.dispose(); process.env.PATH = oldPath;
    await rm(dir,{recursive:true,force:true});
  }
});

test('discovery validates the complete private archive contract and checks bounded candidates only', async () => {
  const valid = createSessionRepositoryContract();
  const visited: string[] = [];
  const result = await discoverSessionRepositories(async args => {
    if (args[0] === 'repo') return JSON.stringify(['dsh-sync', 'Agent-session-sync', 'code', 'session-public'].map(name =>
      ({ name, isPrivate: name !== 'session-public', url: 'https://github.com/alice/' + name, nameWithOwner:'alice/' + name })));
    if (args[1] === 'user') return '{"login":"alice"}';
    visited.push(args[1]!);
    const raw = args[1]!.includes('dsh-sync/') ? valid : { repositoryId:valid.repositoryId };
    return JSON.stringify({encoding:'base64',content:Buffer.from(JSON.stringify(raw)).toString('base64')});
  });
  assert.equal(visited.length, 2);
  assert.deepEqual(result.map(row => [row.name,row.marker]), [['dsh-sync',true],['Agent-session-sync',false]]);
  assert.equal(result[1]?.repositoryId,undefined);
});

test('rejects embedded credentials, extra URL segments and query text before persisting', () => {
  for (const url of ['https://alice:example@github.com/a/b', 'https://github.com/a/b/tree/main',
    'https://github.com/a/b?example', 'http://github.com/a/b', 'https://example.com/a/b']) {
    assert.equal(parseGithubRepoSlug(url), undefined);
  }
  for (const url of ['https://github.com/a/b.git', 'git@github.com:a/b.git', 'ssh://git@github.com/a/b']) {
    assert.equal(parseGithubRepoSlug(url),'a/b');
  }
});

test('mirror initialization never deletes a pre-existing directory when clone fails', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mirror-guard-'));
  try {
    const target = join(dir, 'kept'), empty = join(dir, 'empty'), link = join(dir,'symlink');
    await mkdir(target); await mkdir(empty);
    await writeFile(join(target,'keep.txt'), 'owned by user');
    await assert.rejects(ensureMirrorRepo(join(dir,'missing'),target), /已有内容/);
    assert.equal(await readFile(join(target,'keep.txt'),'utf8'), 'owned by user');
    if (process.platform !== 'win32') {
      await symlink(empty,link);
      await assert.rejects(assertEmptyMirrorDir(link));
    }
    await assert.rejects(ensureMirrorRepo(join(dir,'missing'),empty));
    assert.deepEqual(await readdir(empty), []);
    assert.equal((await readdir(dir)).some(name => name.startsWith('.dsh-clone-')), false);
  } finally { await rm(dir,{recursive:true,force:true}); }
});
