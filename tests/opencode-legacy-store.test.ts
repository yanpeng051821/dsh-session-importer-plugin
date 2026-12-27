import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { OpenCodeAdapter } from '../src/adapters/opencode.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

test('OpenCode discovers legacy storage independently, without joining a migrated SQLite copy', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'opencode-legacy-store-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = join(root, 'storage'), id = 'ses_legacy', group = 'project-id';
  const path = join(store, 'session', group, `${id}.json`);
  const project = join(store, 'project', `${group}.json`);
  const put = async (file: string, value: object) => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(value));
  };
  const info = { id, projectID: group, parentID: 'ses_parent', directory: '/example/worktree',
    title: 'Saved title', version: '1.1.25', time: { created: 1790000000000, updated: 1790000001000 } };
  await put(path, info);
  await put(project, { id: group, name: 'Native project', worktree: '/example/project' });
  const message = (idOfMessage: string, role: string) => put(join(store, 'message', id, `${idOfMessage}.json`),
    { id: idOfMessage, sessionID: id, role, time: { created: info.time.created } });
  await message('msg_b', 'assistant');
  await message('msg_a', 'user');
  const part = (idOfPart: string, messageID: string, fields: object) => put(join(store, 'part', messageID, `${idOfPart}.json`),
    { id: idOfPart, sessionID: id, messageID, ...fields });
  await part('prt_a', 'msg_a', { type: 'text', text: 'Original question' });
  await part('prt_b', 'msg_b', { type: 'reasoning', text: 'PRIVATE_REASONING' });
  await part('prt_c', 'msg_b', { type: 'tool', callID: 'read-1', tool: 'read',
    state: { status: 'completed', input: {}, output: 'Saved output' } });
  await part('prt_d', 'msg_b', { type: 'text', text: 'Final answer' });
  const adapter = new OpenCodeAdapter();
  const [ref] = (await adapter.discoverLocal([root, store])).sessions;
  assert.equal(ref?.sourcePath, path);
  assert.equal(ref?.sourceProfile, root);
  assert.equal(ref?.project?.displayName, 'Native project');
  assert.equal(ref?.project?.path, '/example/project');
  assert.equal(ref?.workspacePath, info.directory);
  assert.equal(ref?.parentSessionId, 'ses_parent');
  assert.equal(ref?.bodyAvailable, true);
  const cold = new OpenCodeAdapter(), original = await readFile(path), source = await cold.readSession(ref!);
  assert.equal(source.parentSessionId, 'ses_parent');
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Original question']);
  assert.equal(source.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Saved output');
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_REASONING/);
  assert.equal(source.activeContext, undefined);
  const { header, events, manifest } = compileToDshV4(source, {
    mode: 'full-fidelity', sessionId: 'opencode-legacy', cwd: root, budget: { nativeMaxTokens: 512 },
  });
  validateDshV4Events(header, events);
  assert.equal(manifest.coverage.observedTurns, 1);
  assert.ok(manifest.activeContext.estimatedTokens <= 512);
  assert.deepEqual(await readFile(path), original);
  const dbPath = join(root, 'opencode.db'), db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE session (id TEXT,directory TEXT,title TEXT,time_created INTEGER,time_updated INTEGER,project_id TEXT);
    INSERT INTO session VALUES ('${id}','/example/worktree','Migrated title',1,2,'${group}');`);
  assert.deepEqual((await adapter.discoverLocal([root])).sessions.map(row => row.sourcePath), [path]);
  db.exec(`CREATE TABLE message (id TEXT,session_id TEXT,time_created INTEGER,data TEXT);
    CREATE TABLE part (id TEXT,message_id TEXT,time_created INTEGER,data TEXT);
    INSERT INTO message VALUES ('msg_a','${id}',1,'{"role":"user"}');
    INSERT INTO part VALUES ('prt_a','msg_a',1,'{"type":"text","text":"Migrated question"}');`);
  db.close();
  assert.deepEqual((await adapter.discoverLocal([root])).sessions.map(row => row.sourcePath), [dbPath]);
  assert.equal((await adapter.discoverLocal([path])).sessions[0]?.sourcePath, path);
  assert.deepEqual((await adapter.discoverLocal([store])).sessions.map(row => row.sourcePath), [path]);
  const separateStore = join(root, 'other-profile', 'storage');
  const separatePath = join(separateStore, 'session', group, `${id}.json`);
  await put(separatePath, info);
  const secondId = 'ses_second', secondPath = join(store, 'session', group, `${secondId}.json`);
  await put(secondPath, { ...info, id: secondId });
  const allPaths = (await adapter.discoverLocal([dbPath, store, separateStore])).sessions.map(row => row.sourcePath);
  assert.deepEqual(new Set(allPaths), new Set([dbPath, secondPath, separatePath]));
  const workspaces = await adapter.listWorkspaces([store]);
  assert.equal(workspaces.length, 1);
  assert.equal(workspaces[0]?.sessionCount, 2);
  assert.deepEqual(new Set((await adapter.listSessions(workspaces[0]!)).map(row => row.sourcePath)), new Set([path, secondPath]));
  const mixedWorkspaces = await adapter.listWorkspaces([dbPath, store, separateStore]);
  assert.deepEqual(mixedWorkspaces.map(row => row.sessionCount).sort(), [1, 2]);
  const sharedWorkspace = mixedWorkspaces.find(row => row.sessionCount === 2)!;
  assert.deepEqual(new Set((await adapter.listSessions(sharedWorkspace)).map(row => row.sourcePath)), new Set([dbPath, secondPath]));
  const selectedWorkspace = (await adapter.listWorkspaces([path]))[0]!;
  assert.deepEqual((await adapter.listSessions(selectedWorkspace)).map(row => row.sourcePath), [path]);
  await part('prt_e', 'msg_b', { type: 'text', text: 'Foreign prompt', sessionID: 'ses_foreign' });
  await assert.rejects(cold.readSession(ref!), /part identity/i);
  const linkedPart = join(store, 'part', 'msg_b', 'prt_e.json');
  await rm(linkedPart);
  await symlink(join(store, 'part', 'msg_b', 'prt_d.json'), linkedPart);
  await assert.rejects(cold.readSession(ref!), /regular|link/i);
});

test('OpenCode legacy archives every observed public turn without replaying an oversized history', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'opencode-legacy-budget-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = join(root, 'storage'), id = 'ses_long';
  const path = join(store, 'session', 'global', `${id}.json`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ id, projectID: 'global', directory: root, title: 'Long legacy',
    version: '1.1.25', time: { created: 1790000000000, updated: 1790000000100 } }));
  const messageDir = join(store, 'message', id);
  await mkdir(messageDir, { recursive: true });
  for (let i = 0; i < 24; i++) {
    const mid = `msg_${String(i).padStart(2, '0')}`, pid = `prt_${mid}`;
    const dir = join(store, 'part', mid);
    await mkdir(dir, { recursive: true });
    await writeFile(join(messageDir, `${mid}.json`), JSON.stringify({
      id: mid, sessionID: id, role: 'user', time: { created: 1790000000000 + i },
    }));
    await writeFile(join(dir, `${pid}.json`), JSON.stringify({
      id: pid, messageID: mid, sessionID: id, type: 'text',
      text: `${i === 0 ? 'FIRST_REQUEST' : i === 12 ? 'ARCHIVE_ONLY' : 'RECENT_MESSAGE'} ${'long source text '.repeat(60)}`,
    }));
  }
  const source = await new OpenCodeAdapter().readSession({ agentId: 'opencode', sessionId: id, sourcePath: path });
  const { header, events, manifest } = compileToDshV4(source, { mode: 'full-fidelity',
    sessionId: 'opencode-legacy-budget', cwd: root, budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(header, events);
  assert.equal(manifest.coverage.observedTurns, 24);
  assert.equal(manifest.coverage.importedSpan, 'all-observed');
  assert.match(JSON.stringify(events), /ARCHIVE_ONLY/);
  assert.ok(manifest.activeContext.estimatedTokens <= 512);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(header, JSON.parse(JSON.stringify(events)));
    sdk.assertReleasedV4Relationships({ header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const active = JSON.stringify(new sdk.Session(header.id, stored, header, 'restore').deriveMessages());
    assert.match(active, /RECENT_MESSAGE/);
    assert.doesNotMatch(active, /ARCHIVE_ONLY/);
  }
});
