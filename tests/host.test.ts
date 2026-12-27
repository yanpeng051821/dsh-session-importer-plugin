import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';
import { apply, type HostContext } from '../src/host.ts';
import { IndexDb } from '../src/index-db.ts';
import { DEFAULT_SESSION_REPOSITORY_NAME, SESSION_REPOSITORY_FILE, writeRepositoryContract, createSessionRepositoryContract } from '../src/relay/repository-contract.ts';

type FetchRoute = Parameters<HostContext['connection']['fetch']['register']>[0];
const execFileAsync = promisify(execFile);

test('host registers unique paths and serves both relay config methods', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'session-importer-host-')));
  const routes = new Map<string, FetchRoute>();
  const cleanup: Array<() => void | Promise<void>> = [];
  const context: HostContext = {
    connection: {
      fetch: {
        register(spec) {
          assert.equal(routes.has(spec.path), false, `Duplicate Fetch route: ${spec.path}`);
          routes.set(spec.path, spec);
        },
      },
    },
    workspaceRegistry: {
      list: async () => [],
      create: async () => { throw new Error('Unexpected workspace creation'); },
    },
    sessionPersistence: {
      create: async () => { throw new Error('Unexpected session creation'); },
      open: async () => { throw new Error('Unexpected session access'); },
    },
    effect(fn) {
      const dispose = fn();
      if (dispose) cleanup.push(dispose);
    },
  };

  try {
    apply(context, { directory });
    const targets = routes.get('/api/session-importer/targets');
    assert.ok(targets);
    assert.deepEqual(await (await targets.fetch(new Request('http://localhost/api/session-importer/targets'))).json(), { dshWorkspaces: [] });
    const route = routes.get('/api/session-importer/relay/config');
    assert.ok(route);
    assert.deepEqual(route.methods, ['GET', 'POST']);
    const url = 'http://localhost/api/session-importer/relay/config';
    const get = await route.fetch(new Request(url));
    assert.equal(get.status, 200);
    assert.deepEqual(await get.json(), {
      config: null,
      defaultMirrorDir: join(directory, 'relay-mirror'),
      defaultRepositoryName: DEFAULT_SESSION_REPOSITORY_NAME,
      contractFile: SESSION_REPOSITORY_FILE,
    });
    const post = await route.fetch(new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }));
    assert.equal(post.status, 400);
    assert.equal((await post.json()).error.message, 'remoteUrl is required');
    const after = await route.fetch(new Request(url));
    assert.equal((await after.json()).config, null);
    const createRoute = routes.get('/api/session-importer/github/repository/create')!;
    const unconfirmed = await createRoute.fetch(new Request('http://localhost/api/session-importer/github/repository/create', { method: 'POST', body: '{}' }));
    assert.equal(unconfirmed.status, 403);
    const machineRoute = routes.get('/api/session-importer/machine')!;
    const machineResponse = await machineRoute.fetch(new Request('http://localhost/api/session-importer/machine'));
    const machine = await machineResponse.json();
    const renamed = await machineRoute.fetch(new Request('http://localhost/api/session-importer/machine', { method: 'POST', body: JSON.stringify({ name: 'Laptop' }) }));
    assert.equal((await renamed.json()).id, machine.id);
    const records = await routes.get('/api/session-importer/imports')!.fetch(new Request('http://localhost/api/session-importer/imports'));
    assert.deepEqual(await records.json(), { records: [] });
    const sourcePath=join(directory,'synthetic.jsonl');
    await writeFile(sourcePath,JSON.stringify({role:'user',content:'password=private-secret'})+'\n');
    await mkdir(join(directory,'mirror'),{recursive:true});
    await writeRepositoryContract(join(directory,'mirror'),createSessionRepositoryContract('0b4154a1-fd72-4a00-9f26-3a0e5e6cc31a',1));
    const index=new IndexDb(join(directory,'index.sqlite'));
    index.saveRelayConfig({remoteUrl:'https://github.com/example/private-sessions.git',mirrorDir:join(directory,'mirror'),requirePrivateCheck:true,repositoryId:'0b4154a1-fd72-4a00-9f26-3a0e5e6cc31a',declaredAt:1});index.close();
    await execFileAsync('git', ['init', directory]);
    await execFileAsync('git', ['-C', directory, 'remote', 'add', 'origin', 'https://github.com/example/workspace.git']);
    const ref={agentId:'custom-jsonl',sessionId:'s1',sourcePath,workspacePath:directory};
    const postTo=(path:string,body:unknown)=>routes.get(`/api/session-importer/${path}`)!.fetch(new Request(`http://localhost/api/session-importer/${path}`,{method:'POST',body:JSON.stringify(body)}));
    const geminiFile = join(directory, 'session-explicit.jsonl');
    await writeFile(geminiFile, [
      { sessionId: 'gemini-explicit', projectHash: 'fixture', summary: 'Gemini saved title' },
      { id: 'u', type: 'user', content: 'PRIVATE_GEMINI_PROMPT' },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    assert.equal((await postTo('custom-roots', { agentId: 'gemini-cli', path: geminiFile })).status, 200);
    const geminiUrl = new URL('http://localhost/api/session-importer/local-index?agent=gemini-cli');
    const geminiCatalog = await routes.get(geminiUrl.pathname)!.fetch(new Request(geminiUrl));
    assert.equal(geminiCatalog.status, 200);
    const geminiRef = (await geminiCatalog.json()).sessions.find((row: { sourcePath: string }) => row.sourcePath === geminiFile);
    assert.equal(geminiRef?.title, 'Gemini saved title');
    const geminiPreview = await postTo('preview', { ref: geminiRef });
    assert.equal(geminiPreview.status, 200);
    const gemini = await geminiPreview.json();
    assert.equal(gemini.manifest.coverage.observedTurns, 1);
    assert.doesNotMatch(JSON.stringify(gemini), /PRIVATE_GEMINI_PROMPT/);
    const sharedProject = '/fixture/gemini-shared-project';
    for (const name of ['gemini-profile-one', 'gemini-profile-two']) {
      const profile = join(directory, name), path = join(profile, 'session-same.json');
      await mkdir(profile);
      await writeFile(path, JSON.stringify({ sessionId: 'same', projectPath: sharedProject,
        messages: [{ type: 'user', content: 'Synthetic prompt' }] }));
      assert.equal((await postTo('custom-roots', { agentId: 'gemini-cli', path })).status, 200);
    }
    const workspacesUrl = new URL('http://localhost/api/session-importer/workspaces?agent=gemini-cli');
    const geminiWorkspaces = (await (await routes.get(workspacesUrl.pathname)!.fetch(new Request(workspacesUrl))).json()).workspaces
      .filter((row: { path: string }) => row.path === sharedProject);
    assert.equal(geminiWorkspaces.length, 2);
    const geminiSessions = (workspaceId: string) => {
      const url = new URL('http://localhost/api/session-importer/sessions');
      url.search = new URLSearchParams({ agent: 'gemini-cli', workspaceId }).toString();
      return routes.get(url.pathname)!.fetch(new Request(url));
    };
    assert.equal((await geminiSessions(sharedProject)).status, 409);
    for (const workspace of geminiWorkspaces) {
      const response = await geminiSessions(workspace.id);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).sessions.length, 1);
    }
    const omoPath = join(directory, 'omo.jsonl');
    const timestamp = '2026-11-30T12:00:00Z';
    await writeFile(omoPath, [
      { type: 'session', version: 3, id: 'omo-1', cwd: directory, timestamp },
      { type: 'message', id: 'u1', parentId: null, timestamp, message: { role: 'user', content: 'PRIVATE_OMO_PROMPT' } },
      { type: 'message', id: 'a1', parentId: 'u1', timestamp, message: { role: 'assistant', content: 'PRIVATE_OMO_REPLY' } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    const added = await postTo('custom-roots', { agentId: 'omo', path: omoPath });
    assert.equal(added.status, 200);
    assert.equal((await added.json()).record.path, omoPath);
    const omoPreview = await postTo('preview', { ref: { agentId: 'omo', sessionId: 'omo-1', sourcePath: omoPath } });
    assert.equal(omoPreview.status, 200);
    const omo = await omoPreview.json();
    assert.equal(omo.manifest.coverage.mode, 'full-fidelity');
    assert.equal(omo.manifest.coverage.observedTurns, 1);
    assert.equal(omo.manifest.activeContext.kind, 'native-resume');
    assert.doesNotMatch(JSON.stringify(omo), /PRIVATE_OMO_/);
    const augureId = '3f2b1c9a-7d51-4e0a-9b2f-1c8a4d5e6f70';
    const augurePath = join(directory, `rollout-2026-09-07T14-02-01-${augureId}.jsonl`);
    await writeFile(augurePath, [
      { type: 'session_meta', timestamp, payload: { id: augureId, cwd: directory, originator: 'codex-tui', title: 'Augure synthetic' } },
      { type: 'response_item', timestamp, payload: { type: 'message', role: 'user', content: 'PRIVATE_AUGURE_PROMPT' } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    assert.equal((await postTo('custom-roots', { agentId: 'augure-code', path: augurePath })).status, 200);
    const augurePreview = await postTo('preview', { ref: { agentId: 'augure-code', sessionId: augureId, sourcePath: augurePath } });
    assert.equal(augurePreview.status, 200);
    const augure = await augurePreview.json();
    assert.equal(augure.manifest.coverage.mode, 'full-fidelity');
    assert.equal(augure.manifest.coverage.observedTurns, 1);
    assert.equal(augure.manifest.activeContext.kind, 'unverified-history');
    assert.doesNotMatch(JSON.stringify(augure), /PRIVATE_AUGURE_/);
    const qclawDir = join(directory, 'agents', 'main', 'sessions');
    const qclawPath = join(qclawDir, 'synthetic.jsonl');
    await mkdir(qclawDir, { recursive: true });
    await writeFile(qclawPath, [
      { type: 'session', version: 3, id: 'synthetic', cwd: directory, timestamp },
      { type: 'message', id: 'u1', parentId: null, timestamp, message: { role: 'user', content: 'PRIVATE_QCLAW_PROMPT' } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    assert.equal((await postTo('custom-roots', { agentId: 'qclaw', path: qclawPath })).status, 200);
    const qclawPreview = await postTo('preview', { ref: { agentId: 'qclaw', sessionId: 'synthetic', sourcePath: qclawPath } });
    assert.equal(qclawPreview.status, 200);
    const qclaw = await qclawPreview.json();
    assert.equal(qclaw.manifest.coverage.observedTurns, 1);
    assert.equal(qclaw.manifest.activeContext.kind, 'unverified-history');
    assert.doesNotMatch(JSON.stringify(qclaw), /PRIVATE_QCLAW_/);
    const desktopId = 'local_50000000-0000-4000-8000-000000000001', cliId = 'c0000000-0000-4000-8000-000000000001';
    const coworkDir = join(directory, 'org', 'ws', desktopId);
    const coworkProject = join(coworkDir, '.claude', 'projects', '-sessions-vm');
    const coworkPath = join(coworkProject, `${cliId}.jsonl`);
    await mkdir(coworkProject, { recursive: true });
    await writeFile(coworkDir + '.json', JSON.stringify({ sessionId: desktopId, cliSessionId: cliId, title: 'Synthetic Cowork' }));
    await writeFile(coworkPath, JSON.stringify({ type: 'user', sessionId: cliId, uuid: 'u', parentUuid: null, timestamp,
      message: { role: 'user', content: 'PRIVATE_COWORK_PROMPT' } }) + '\n');
    assert.equal((await postTo('custom-roots', { agentId: 'cowork', path: coworkDir + '.json' })).status, 200);
    const coworkPreview = await postTo('preview', { ref: { agentId: 'cowork', sessionId: desktopId, sourcePath: coworkPath } });
    assert.equal(coworkPreview.status, 200);
    const cowork = await coworkPreview.json();
    assert.equal(cowork.manifest.coverage.observedTurns, 1);
    assert.equal(cowork.manifest.activeContext.kind, 'unverified-history');
    assert.doesNotMatch(JSON.stringify(cowork), /PRIVATE_COWORK_/);
    const augureDbPath = join(directory, 'state.db');
    const augureDb = new DatabaseSync(augureDbPath);
    try {
      augureDb.exec(`CREATE TABLE schema_version(version INTEGER);
        INSERT INTO schema_version VALUES(26);
        CREATE TABLE sessions(id TEXT PRIMARY KEY,source TEXT,parent_session_id TEXT,started_at REAL,title TEXT);
        INSERT INTO sessions VALUES('desktop','desktop',NULL,1789094215,'Desktop name');
        CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id TEXT,role TEXT,content TEXT,timestamp REAL,tool_calls TEXT,tool_call_id TEXT);
        INSERT INTO messages VALUES(1,'desktop','user','PRIVATE_AUGURE_DESKTOP_PROMPT',1789094216,NULL,NULL);`);
    } finally { augureDb.close(); }
    assert.equal((await postTo('custom-roots', { agentId: 'augure-desktop', path: augureDbPath })).status, 200);
    const desktopPreview = await postTo('preview', { ref: { agentId: 'augure-desktop', sessionId: 'desktop', sourcePath: augureDbPath } });
    assert.equal(desktopPreview.status, 200);
    const desktop = await desktopPreview.json();
    assert.equal(desktop.manifest.coverage.observedTurns, 1);
    assert.equal(desktop.manifest.activeContext.kind, 'unverified-history');
    assert.doesNotMatch(JSON.stringify(desktop), /PRIVATE_AUGURE_DESKTOP_/);
    const reviewPath = join(directory, 'review-run.jsonl');
    await writeFile(reviewPath, [
      { type: 'session_start', sessionId: 'review-run', cwd: directory, timestamp, reviewMode: 'commit', diffCommit: 'aabbccd' },
      { type: 'llm_request', sessionId: 'review-run', taskType: 'main_task', filePath: 'file.ts', request_no: 1,
        messages: [{ role: 'user', content: 'PRIVATE_REVIEW_SNAPSHOT' }] },
      { type: 'llm_response', sessionId: 'review-run', taskType: 'main_task', filePath: 'file.ts', content: 'PRIVATE_REVIEW_OUTPUT' },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    assert.equal((await postTo('custom-roots', { agentId: 'opencodereview', path: reviewPath })).status, 200);
    const reviewPreview = await postTo('preview', { ref: { agentId: 'opencodereview', sourcePath: reviewPath, sessionId: 'review-run' } });
    assert.equal(reviewPreview.status, 200);
    const review = await reviewPreview.json();
    assert.equal(review.manifest.coverage.observedTurns, 1);
    assert.equal(review.manifest.coverage.originalCompleteness, 'unknown');
    assert.doesNotMatch(JSON.stringify(review), /PRIVATE_REVIEW_/);
    const personalId = '22222222-3333-4444-8555-666666666666';
    const personalDir = join(directory, 'agents', `agent-${personalId}`, 'sessions');
    const personalPath = join(personalDir, `${personalId}.jsonl`);
    await mkdir(personalDir, { recursive: true });
    await writeFile(personalPath, [
      { type: 'session_header', version: 1, session_id: personalId, agent_id: personalId, created_at: timestamp },
      { type: 'item', seq: 0, source: 'runtime.voice_audio', created_at: timestamp,
        item: { type: 'message', role: 'user', text: 'PRIVATE_MUSE_PERSONAL_PROMPT' } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    assert.equal((await postTo('custom-roots', { agentId: 'muse-personal', path: personalPath })).status, 200);
    const personalPreview = await postTo('preview', { ref: { agentId: 'muse-personal', sourcePath: personalPath, sessionId: personalId } });
    assert.equal(personalPreview.status, 200);
    const personal = await personalPreview.json();
    assert.equal(personal.manifest.coverage.observedTurns, 1);
    assert.equal(personal.manifest.activeContext.kind, 'unverified-history');
    assert.doesNotMatch(JSON.stringify(personal), /PRIVATE_MUSE_PERSONAL_/);
    const cloudId = 'synthetic-cloud', cloudPath = join(directory, `${cloudId}.jsonl.zstd`);
    const cloudRow = (kind: string, data: object) => ({ kind, fetched_at: timestamp, data });
    await writeFile(cloudPath, zstdCompressSync(Buffer.from([
      cloudRow('thread', { id: cloudId, name: 'Cloud task', cwd: '/workspace/cloud-only' }),
      cloudRow('item', { turnId: 'turn', item: { id: 'question', type: 'userMessage', content: [{ type: 'text', text: 'PRIVATE_CLOUD_PROMPT' }] } }),
    ].map(row => JSON.stringify(row)).join('\n') + '\n')));
    assert.equal((await postTo('custom-roots', { agentId: 'codex-cloud', path: cloudPath })).status, 200);
    const cloudPreview = await postTo('preview', { ref: { agentId: 'codex-cloud', sourcePath: cloudPath, sessionId: cloudId } });
    assert.equal(cloudPreview.status, 200);
    const cloud = await cloudPreview.json();
    assert.equal(cloud.manifest.coverage.observedTurns, 1);
    assert.equal(cloud.manifest.activeContext.kind, 'unverified-history');
    assert.doesNotMatch(JSON.stringify(cloud), /PRIVATE_CLOUD_PROMPT|workspace\/cloud-only/);
    const forbidden=await postTo('relay/publish',{ref});assert.equal(forbidden.status,403);
    const preview=await postTo('relay/preview',{ref});assert.equal(preview.status,200);
    const reviewed=await preview.json();assert.ok(reviewed.confirmationToken);assert.ok(!JSON.stringify(reviewed.document).includes('private-secret'));
    await execFileAsync('git', ['-C', directory, 'remote', 'set-url', 'origin', 'https://github.com/example/different-workspace.git']);
    const originChanged=await postTo('relay/publish',{ref,confirmationToken:reviewed.confirmationToken});
    assert.equal(originChanged.status,409);
    assert.match((await originChanged.json()).error.message,/workspace origin changed after preview/);
    const usedToken=await postTo('relay/publish',{ref,confirmationToken:reviewed.confirmationToken});
    assert.equal(usedToken.status,403);
    const updatedPreview=await (await postTo('relay/preview',{ref})).json();
    await writeFile(sourcePath,JSON.stringify({role:'user',content:'Updated question'})+'\n');
    const changed=await postTo('relay/publish',{ref,confirmationToken:updatedPreview.confirmationToken});assert.equal(changed.status,409);
    assert.match((await changed.json()).error.message,/changed after preview/);
  } finally {
    for (const dispose of cleanup.reverse()) await dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
