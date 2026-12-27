import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { WindsurfAdapter } from '../src/adapters/windsurf.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const primary = 'workbench.panel.aichat.view.aichat.chatdata';
const time = 1_710_000_000_000;
const request = (text: string, ...response: object[]) => ({ message: { text }, response, timestamp: time });
const text = (value: string) => ({ value });

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'windsurf-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = join(root, 'Windsurf - Next');
  const storage = join(app, 'User', 'workspaceStorage');
  const create = async (workspace: string, manifest?: object) => {
    const path = join(storage, workspace, 'state.vscdb');
    await mkdir(dirname(path), { recursive: true });
    if (manifest) await writeFile(join(dirname(path), 'workspace.json'), JSON.stringify(manifest));
    const db = new DatabaseSync(path);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)');
    t.after(() => db.close());
    const put = (key: string, value: object | string, blob = false) => {
      const body = typeof value === 'string' ? value : JSON.stringify(value);
      db.prepare('INSERT OR REPLACE INTO ItemTable VALUES (?,?)').run(key, blob ? Buffer.from(body) : body);
    };
    return { path, db, put };
  };
  return { root, app, storage, create };
}

test('Windsurf imports independent workspace chats from both SQLite keys and scopes cold reads by database', async t => {
  const { app, storage, create } = await fixture(t);
  const a = await create('folder', { folder: 'file:///work/hello%20world' });
  const b = await create('collection', { workspace: 'file:///projects/group.code-workspace' });
  const c = await create('remote', { folder: 'vscode-remote://ssh-remote+host/work/sample' });
  const conversation = { version: 1, sessionId: 'shared-id', customTitle: 'Windsurf title', creationDate: time,
    requests: [request('First question', text('First '), { kind: 'markdownContent', content: { value: 'reply' } },
      { kind: 'thinking', value: 'PRIVATE_THINKING' }, { value: 'PRIVATE_HIDDEN', presentation: 'hidden' },
      { kind: 'toolInvocationSerialized', value: 'PRIVATE_TOOL' }),
    { ...request('PRIVATE_SYSTEM'), isSystemInitiated: true },
    { ...request('PRIVATE_DRAFT'), shouldBeRemovedOnSend: {} },
    request('Second question', text('Second reply'))] };
  a.put(primary, conversation, true);
  a.put('aiChat.chatdata', conversation);
  b.put('aiChat.chatdata', { tabs: [{ tabId: 'shared-id', chatTitle: 'Tab title', bubbles: [
    { type: 2, text: 'PRIVATE_PRELUDE' },
    { type: 1, text: '', rawText: 'Tab question' }, { type: 'ai', initText: 'Tab answer' },
    { type: 'system', text: 'PRIVATE_ROLE' }, { type: 'assistant', hidden: true, text: 'PRIVATE_BUBBLE' },
    { type: 'user', hidden: true, text: 'PRIVATE_PROMPT' }, { type: 'assistant', text: 'PRIVATE_ORPHAN_REPLY' },
    { type: 'user', text: 'Last tab question' },
  ] }] });
  c.put(primary, { requests: [request('Remote question')] });
  const before = await Promise.all([readFile(a.path), readFile(`${a.path}-wal`)]);
  const adapter = new WindsurfAdapter();
  assert.ok(new AdapterRegistry().get('windsurf') instanceof WindsurfAdapter);
  assert.equal((await adapter.detect([app])).detected, true);
  const { sessions, warning } = await adapter.discoverLocal([app, storage, a.path]);
  assert.equal(warning, undefined);
  assert.equal(sessions.length, 3);
  const requests = sessions.find(s => s.sourcePath === a.path)!;
  const tabs = sessions.find(s => s.sourcePath === b.path)!;
  const remote = sessions.find(s => s.sourcePath === c.path)!;
  assert.equal(requests.title, 'Windsurf title');
  assert.equal(requests.workspacePath, '/work/hello world');
  assert.equal(tabs.title, 'Tab title');
  assert.equal(tabs.project?.path, '/projects/group.code-workspace');
  assert.equal(tabs.workspacePath, undefined);
  assert.equal(remote.sessionId, 'workspace-remote');
  assert.equal(remote.project?.path, null);
  assert.equal(remote.workspacePath, undefined);
  const workspaces = await adapter.listWorkspaces([storage]);
  const folder = workspaces.find(w => w.id === requests.project?.id)!;
  assert.equal(folder.existsOnDisk, false);
  assert.deepEqual((await adapter.listSessions(folder)).map(s => s.sourcePath), [a.path]);
  const cold = new WindsurfAdapter();
  const read = await cold.readSession(requests), tab = await cold.readSession(tabs);
  assert.deepEqual(read.turns.map(turn => turn.userText), ['First question', 'Second question']);
  assert.equal(read.turns[0]?.steps[0]?.assistantText, 'First reply');
  assert.deepEqual(tab.turns.map(turn => turn.userText), ['Tab question', 'Last tab question']);
  assert.equal(tab.turns[0]?.steps[0]?.assistantText, 'Tab answer');
  assert.doesNotMatch(JSON.stringify([read, tab]), /PRIVATE_/);
  assert.deepEqual(await Promise.all([readFile(a.path), readFile(`${a.path}-wal`)]), before);
  await assert.rejects(cold.readSession({ ...requests, sourcePath: b.path }), /Invalid Windsurf session reference/);
  await writeFile(join(dirname(a.path), 'workspace.json'), JSON.stringify({ folder: 'file:///work/moved' }));
  await assert.rejects(cold.readSession(requests), /workspace changed/);
});

test('Windsurf ignores unknown storage keys, rejects conflicts, and never makes metadata-only sessions importable', async t => {
  const { storage, create } = await fixture(t);
  const a = await create('ambiguous');
  const b = await create('malformed');
  a.put(primary, { sessionId: 'conflict', requests: [request('one')] });
  a.put('aiChat.chatdata', { tabs: [{ tabId: 'conflict', bubbles: [{ type: 'user', text: 'two' }] },
    { tabId: 'empty', chatTitle: 'No body' }] });
  a.put('cascade.sessionData', { sessions: [{ sessionId: 'index-only', title: 'Index entry' },
    { sessionId: 'visible', title: 'Cascade title', messages: [{ role: 'user', content: 'Public prompt' }] }] });
  b.put(primary, '{"tabs":');
  b.put('cascade.conversationIndex', { sessions: [{ id: 'unknown' }] });
  const adapter = new WindsurfAdapter(), result = await adapter.discoverLocal([storage]);
  assert.match(result.warning ?? '', /conflicting/);
  assert.deepEqual(result.sessions.filter(s => s.bodyAvailable).map(s => s.sessionId), ['visible']);
  for (const id of ['empty', 'index-only']) {
    await assert.rejects(adapter.readSession(result.sessions.find(s => s.sessionId === id)!), /no readable public messages/);
  }
  await assert.rejects(adapter.readSession(result.sessions.find(s => s.sessionId === 'conflict')!), /ambiguous/);
  assert.equal((await adapter.discoverLocal([b.path])).sessions.length, 0);
  assert.match((await adapter.discoverLocal([b.path])).warning ?? '', /not valid JSON/);
});

test('Windsurf keeps observed Cascade history available while DSH restores only a bounded archive excerpt', async t => {
  const { create } = await fixture(t);
  const store = await create('cascade');
  const old = 'EARLY_PUBLIC ' + 'older visible history '.repeat(1200);
  const answer = 'recent visible answer';
  const messages = [
    { role: 'user', content: old, timestamp: time },
    { role: 'assistant', content: 'Earlier answer', timestamp: time + 1 },
    { role: 'developer', content: 'PRIVATE_INSTRUCTION' },
    { role: 'reasoning', content: 'PRIVATE_REASONING' },
    { role: 'user', content: 'LATEST_PROMPT', timestamp: time + 2 },
    { role: 'assistant', content: answer, timestamp: time + 3 },
  ];
  const saved = { sessionId: 'cascade-id', title: 'Native Cascade title', messages };
  const save = (values: object[]) => store.put('cascade.sessionData', { sessions: values });
  save([saved, { sessionId: 'other-id', messages: [{ role: 'user', content: 'Separate session' }] }]);
  const adapter = new WindsurfAdapter(), ref = { agentId: 'windsurf', sessionId: 'cascade-id', sourcePath: store.path };
  const source = await adapter.readSession(ref);
  assert.equal(source.title, 'Native Cascade title');
  assert.equal(source.updatedAt, time + 3);
  assert.equal(source.activeContext, undefined);
  assert.equal(source.turns[0]?.userText, old);
  assert.equal(source.turns[1]?.steps[0]?.assistantText, answer);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_|Separate session/);
  save([saved, { sessionId: 'other-id', messages: [{ role: 'user', content: 'Other session changed' }] }]);
  assert.equal((await adapter.readSession(ref)).sourceHash, source.sourceHash);
  save([{ ...saved, messages: [...messages, { role: 'user', content: 'Source was updated' }] }]);
  assert.notEqual((await adapter.readSession(ref)).sourceHash, source.sourceHash);

  const compiled = compileToDshV4(source, { sessionId: 'imported-windsurf', cwd: '/tmp', mode: 'full-fidelity',
    budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.coverage.observedTurns, 2);
  assert.equal(compiled.manifest.coverage.importedSpan, 'all-observed');
  assert.equal(compiled.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
  assert.match(JSON.stringify(compiled.events), /EARLY_PUBLIC/);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
    sdk.assertReleasedV4Relationships({ header: compiled.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const restored = JSON.stringify(new sdk.Session(compiled.header.id, stored, compiled.header, 'restore').deriveMessages());
    assert.match(restored, /LATEST_PROMPT/);
    assert.ok(restored.length < old.length / 2);
    assert.doesNotMatch(restored, /PRIVATE_/);
  }
});

test('Windsurf registers an explicit DB and keeps same-folder workspace profiles separate', async t => {
  const { root, storage, create } = await fixture(t);
  const manifest = { folder: 'file:///work/same-project' };
  const first = await create('first-profile', manifest);
  const second = await create('second-profile', manifest);
  first.put(primary, { sessionId: 'same-id', customTitle: 'First profile', requests: [request('PRIVATE_FIRST_PROMPT')] });
  second.put(primary, { sessionId: 'same-id', customTitle: 'Second profile', requests: [request('PRIVATE_SECOND_PROMPT')] });
  const a = new WindsurfAdapter();
  const workspaces = await a.listWorkspaces([storage]);
  assert.equal(workspaces.length, 2);
  for (const workspace of workspaces) {
    assert.equal(workspace.path, '/work/same-project');
    assert.deepEqual((await a.listSessions(workspace)).map(row => row.sourcePath), [workspace.sourceRoot]);
  }
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const no = async () => { throw new Error('Unexpected DSH write'); };
  apply({
    connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    workspaceRegistry: { list: async () => [], create: no },
    sessionPersistence: { create: no, open: no },
    effect(fn) { const dispose = fn(); if (dispose) t.after(dispose); },
  }, { directory: join(root, 'index') });
  const requestApi = (path: string, body?: unknown) => {
    const url = new URL(`/api/session-importer/${path}`, 'http://localhost');
    return routes.get(url.pathname)!.fetch(new Request(url,
      body === undefined ? undefined : { method: 'POST', body: JSON.stringify(body) }));
  };
  const added = await requestApi('custom-roots', { agentId: 'windsurf', path: first.path });
  assert.equal(added.status, 200, await added.text());
  const response = await requestApi('local-index?agent=windsurf');
  assert.equal(response.status, 200);
  const { sessions } = await response.json();
  const ref = sessions.find((row: { sourcePath: string }) => row.sourcePath === first.path);
  assert.equal(ref?.title, 'First profile');
  assert.ok(!sessions.some((row: { sourcePath: string }) => row.sourcePath === second.path));
  const preview = await requestApi('preview', { ref });
  assert.equal(preview.status, 200);
  const result = await preview.json();
  assert.equal(result.manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_(FIRST|SECOND)_PROMPT/);
});

test('Windsurf reads the public workspace DB and derives a budgeted DSH archive', {
  skip: !process.env.WINDSURF_PUBLIC_DB,
}, async () => {
  const path = process.env.WINDSURF_PUBLIC_DB!, before = await readFile(path);
  const { sessions, warning } = await new WindsurfAdapter().discoverLocal([path]);
  assert.equal(warning, undefined);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]?.title, 'Hello');
  assert.equal(sessions[0]?.workspacePath, '/work/demo-workspace');
  assert.equal(sessions[0]?.bodyAvailable, true);
  const source = await new WindsurfAdapter().readSession(sessions[0]!);
  assert.equal(source.turns.length, 1);
  assert.equal(source.activeContext, undefined);
  const compiled = compileToDshV4(source, { mode: 'full-fidelity', sessionId: 'windsurf-public', cwd: '/tmp',
    budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.coverage.importedSpan, 'all-observed');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
    sdk.assertReleasedV4Relationships({ header: compiled.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    assert.ok(new sdk.Session(compiled.header.id, stored, compiled.header, 'restore').deriveMessages().length);
  }
  assert.deepEqual(await readFile(path), before);
});
