// Exercise the actual DSH routes and Git transport without a network endpoint,
// a real account or any ability to invoke the developer's gh binary.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { apply, type HostContext } from '../src/host.ts';
import { SESSION_REPOSITORY_FILE } from '../src/relay/repository-contract.ts';

const exec = promisify(execFile);
type Route = Parameters<HostContext['connection']['fetch']['register']>[0];

test('host connects two isolated profiles, creates only a private declaration, does not upload sessions', async t => {
  if (process.platform === 'win32') return t.skip();
  const directory = await mkdtemp(join(tmpdir(),'dsh-setup-host-'));
  const previous = process.env;
  const close: Array<() => void | Promise<void>> = [];
  try {
    const bin = join(directory,'bin'), remote = join(directory,'repo.git');
    await mkdir(bin);
    const git = (await exec('/usr/bin/which', ['git'])).stdout.trim();
    await symlink(git,join(bin,'git'));
    // All GitHub operations are supplied by this fixture; Git is allowed only
    // a local file transport and rewrites the fixture URL before cloning.
    const repoUrl = 'https://github.com/alice/dsh-session.git';
    await writeFile(join(bin,'gh'), [
      '#!/bin/sh',
      'case "$*" in',
      '  "api user") echo "$ACCOUNT" ;;',
      '  "repo create alice/dsh-session --private") git init --bare "$HOME/repo.git" ;;',
      '  "repo view alice/dsh-session --json isPrivate,url") echo \u0027{"isPrivate":true,"url":"https://github.com/alice/dsh-session"}\u0027 ;;',
      '  "repo view alice/dsh-session --json isPrivate,visibility") echo "$VISIBILITY" ;;',
      '  "api repos/alice/dsh-session/contents/dsh-session-importer.json?ref=$HEAD") echo "$MARKER" ;;',
      '  *) exit 1 ;;',
      'esac',
    ].join('\n'), {mode:0o700});
    process.env = { HOME:directory, PATH:bin, GIT_CONFIG_NOSYSTEM:'1', GIT_ALLOW_PROTOCOL:'file',
      ACCOUNT:'{"login":"alice"}', VISIBILITY:'{"isPrivate":true,"visibility":"PRIVATE"}',
      GIT_CONFIG_COUNT:'1', GIT_CONFIG_KEY_0:'url.file://' + remote + '.insteadOf', GIT_CONFIG_VALUE_0:repoUrl };
    const profile = (key:string) => {
      const routes = new Map<string,Route>();
      const ctx = {
        effect(fn) { const dispose=fn(); if (dispose) close.push(dispose); },
        connection:{ fetch:{ register(route) { routes.set(route.path,route); } } },
        workspaceRegistry:{list:async()=>[],create:async()=>{throw Error('unexpected workspace creation');}},
        sessionPersistence:{create:async()=>{throw Error('unexpected session creation');},open:async()=>{throw Error('unexpected session access');}},
      } satisfies HostContext;
      apply(ctx,{directory:join(directory,key)});
      return async(path:string,body?:unknown,status=200) => {
        const endpoint = '/api/session-importer/'+path;
        const response = await routes.get(endpoint)!.fetch(new Request('http://localhost'+endpoint,
          body ? {method:'POST',body:JSON.stringify(body)} : undefined));
        const value=await response.json();
        assert.equal(response.status,status,path+' '+JSON.stringify(value));
        return value;
      };
    };
    const laptop = profile('first'), desktop = profile('second');
    assert.deepEqual(await laptop('github/status'),{state:'ready',login:'alice'});
    await laptop('github/login',{action:'poll',id:'bad'},400);
    await laptop('relay/config',{remoteUrl:'https://private@github.com/alice/repo.git'},403);
    const preview = await laptop('github/repository/preview',{name:'dsh-session'});
    assert.equal(preview.visibility,'private');
    assert.equal((await readdir(directory)).includes('repo.git'),false);
    const confirmation = {confirmationToken:preview.confirmationToken};
    const created = await laptop('github/repository/create',confirmation);
    await laptop('github/repository/create',confirmation,403);
    assert.deepEqual(created,{remoteUrl:repoUrl,repoSlug:'alice/dsh-session',mirrorDir:preview.mirrorDir});
    assert.equal((await laptop('relay/config')).config,null, 'creation cannot bypass testing and binding');
    process.env.HEAD = (await exec('git',['--git-dir='+remote,'rev-parse','HEAD'])).stdout.trim();
    const declaration = (await exec('git',['--git-dir='+remote,'show','HEAD:'+SESSION_REPOSITORY_FILE])).stdout;
    const marker = JSON.stringify({encoding:'base64',content:Buffer.from(declaration).toString('base64')});
    const check = {remoteUrl:repoUrl,login:'alice'};
    const bind = (testToken:string) => ({remoteUrl:repoUrl,testToken,requirePrivateCheck:true});
    await desktop('relay/config',{remoteUrl:repoUrl},403);
    await desktop('relay/test',{...check,remoteUrl:'https://private@github.com/alice/dsh-session.git'},400);
    await desktop('relay/test',{...check,login:'bob'},409);
    process.env.MARKER = JSON.stringify({encoding:'base64',content:'e30='});
    await desktop('relay/test',check,403);
    process.env.MARKER = marker;
    await desktop('relay/test',{...check,mirrorDir:bin},409);
    // Only the exact approved HTTPS URL maps to the file remote. The SSH
    // version must fail its transport test despite passing all API calls.
    const ssh = 'git@github.com:alice/dsh-session.git';
    const failure = await desktop('relay/test',{...check,remoteUrl:ssh},403);
    assert.match(failure.error.message,/连接 Git/);
    const tested = await desktop('relay/test',check);
    assert.equal(tested.repoSlug,created.repoSlug);
    assert.equal(tested.repositoryId,JSON.parse(declaration).repositoryId);
    assert.equal(tested.login,'alice');
    assert.ok(tested.expiresAt > Date.now());
    assert.equal((await desktop('relay/config')).config,null);
    assert.ok(!(await readdir(join(directory,'second'))).includes('relay-mirror'), 'testing does not clone');
    await laptop('relay/config',bind(tested.testToken),403);
    await desktop('relay/config',{...bind(tested.testToken),remoteUrl:ssh},403);
    await desktop('relay/config',bind(tested.testToken),403);
    const preflight = async () => bind((await desktop('relay/test',check)).testToken);
    await desktop('relay/config',{...await preflight(),mirrorDir:join(directory,'other')},403);
    const timed = await desktop('relay/test',check);
    const clock = t.mock.method(Date, 'now', () => timed.expiresAt);
    try { await desktop('relay/config',bind(timed.testToken),403); }
    finally { clock.mock.restore(); }
    const changed = await preflight();
    process.env.ACCOUNT='{"login":"bob"}';
    await desktop('relay/config',changed,409);
    process.env.ACCOUNT='{"login":"alice"}';
    const publicNow = await preflight();
    process.env.VISIBILITY='{"isPrivate":false,"visibility":"PUBLIC"}';
    await desktop('relay/config',publicNow,403);
    await desktop('relay/test',check,403);
    process.env.VISIBILITY='{"isPrivate":true,"visibility":"PRIVATE"}';
    assert.equal((await desktop('relay/config')).config,null);
    const first = await laptop('relay/config',bind((await laptop('relay/test',check)).testToken));
    // With a test fixture mapping, SSH must work too. The local repository
    // retains its original transport and the probe leaves it untouched.
    process.env.GIT_CONFIG_COUNT = '2';
    process.env.GIT_CONFIG_KEY_1 = process.env.GIT_CONFIG_KEY_0;
    process.env.GIT_CONFIG_VALUE_1 = ssh;
    const viaSSH = await desktop('relay/test',{...check,remoteUrl:ssh});
    assert.equal(viaSSH.repositoryId,first.config.repositoryId);
    await desktop('relay/config',bind(viaSSH.testToken),403);
    process.env.GIT_CONFIG_COUNT = '1';
    const save = await preflight();
    const joined = await desktop('relay/config',save);
    await desktop('relay/config',save,403);
    assert.equal(first.config.repositoryId,joined.config.repositoryId);
    assert.notEqual(first.config.mirrorDir,joined.config.mirrorDir);
    assert.deepEqual(JSON.parse(await readFile(join(joined.config.mirrorDir,SESSION_REPOSITORY_FILE),'utf8')).repositoryId,first.config.repositoryId);
    await desktop('relay/test',{...check,remoteUrl:ssh},403);
    assert.deepEqual((await desktop('relay/config')).config,joined.config);
    await desktop('relay/sync',{});
    const files = await exec('git',['--git-dir='+remote, 'ls-tree','--name-only','HEAD']);
    assert.equal(files.stdout.trim(),SESSION_REPOSITORY_FILE);
  } finally {
    process.env = previous;
    for (const dispose of close) await dispose();
    await rm(directory,{recursive:true,force:true});
  }
});
