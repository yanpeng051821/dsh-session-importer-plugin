import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const agentId = 'mastracode', sessionId = 'thread-one', resource = 'native-project';
const time = '2026-08-31T08:00:00.000Z';
const adapter = () => {
  const a = new AdapterRegistry().get(agentId);
  assert.ok(a?.discoverLocal, 'MastraCode needs its own SQLite adapter');
  return { detect: a.detect.bind(a), discover: a.discoverLocal.bind(a), read: a.readSession.bind(a) };
};
async function temp(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-mastracode-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
function fixture(path: string, cwd: string) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE mastra_threads(id TEXT PRIMARY KEY, resourceId TEXT, title TEXT, metadata TEXT, createdAt TEXT, updatedAt TEXT);
    CREATE TABLE mastra_messages(id TEXT PRIMARY KEY, thread_id TEXT, content TEXT, role TEXT, type TEXT, createdAt TEXT, resourceId TEXT);
    CREATE TABLE mastra_observational_memory(threadId TEXT, activeObservations TEXT);`);
  db.prepare('INSERT INTO mastra_threads VALUES (?, ?, ?, jsonb(?), ?, ?)').run(
    sessionId, resource, 'Native thread title', JSON.stringify({ projectPath: cwd }), time, time);
  db.prepare('INSERT INTO mastra_observational_memory VALUES (?, ?)').run(sessionId, 'PRIVATE_MEMORY');
  const insert = db.prepare('INSERT INTO mastra_messages VALUES (?, ?, ?, ?, ?, ?, ?)');
  return { db, add: (id: string, role: string, parts: object[], options: { type?: string; metadata?: object;
    thread?: string; resource?: string; format?: number; createdAt?: string } = {}) =>
    insert.run(id, options.thread ?? sessionId, JSON.stringify({ format: options.format ?? 2, parts, metadata: options.metadata }),
      role, options.type ?? 'v2', options.createdAt ?? time, options.resource ?? resource) };
}
const text = (text: string) => ({ type: 'text', text });
const signal = { type: 'user', metadata: { signal: { type: 'user' } } };

test('MastraCode uses native title and resource, reads a WAL snapshot, and separates archival history from DSH continuation', async t => {
  const root = await temp(t), sourcePath = join(root, 'mastra.db');
  const alt = join(root, 'other');
  await mkdir(alt);
  const other = fixture(join(alt, 'mastra.db'), '/work/other');
  other.db.close();
  const { db, add } = fixture(sourcePath, '/work/current');
  try {
    const previous = 'Older MastraCode reply '.repeat(8000);
    add('09', 'assistant', [text('Recent assistant reply')]);
    add('08', 'signal', [text('Recent request')], signal);
    add('07', 'user', [text('Portable archive summary')], { metadata: { sessionMigrate: { kind: 'compaction' } } });
    add('06', 'signal', [text('PRIVATE_RUNTIME_SIGNAL')], { type: 'heartbeat' });
    add('05', 'assistant', [text(previous)]);
    add('04', 'assistant', [{ type: 'tool-invocation', toolInvocation: {
      toolCallId: 'failed', toolName: 'read_file', args: { path: 'example.ts' }, state: 'output-error', errorText: 'not found',
    } }]);
    add('03', 'assistant', [{ type: 'tool-invocation', toolInvocation: {
      toolCallId: 'finished', toolName: 'read_file', args: { path: 'index.ts' }, state: 'result', result: 'SOURCE_TOOL_RESULT',
    } }, { type: 'reasoning', reasoning: 'PRIVATE_REASONING' }]);
    add('02', 'system', [text('PRIVATE_SYSTEM')]);
    add('01', 'signal', [text('Old user request'), { type: 'file', data: 'PRIVATE_BINARY' }], signal);
    add('om-continuation', 'user', [text('PRIVATE_SYNTHETIC')]);
    add('foreign', 'user', [text('PRIVATE_OTHER_THREAD')], { thread: 'thread-two' });
    const wal = await readFile(sourcePath + '-wal'), before = await readFile(sourcePath);
    const a = adapter();
    const roots = (await a.detect([root, sourcePath, alt])).roots;
    assert.ok(roots.includes(sourcePath));
    const { sessions } = await a.discover(roots.filter(path => path.startsWith(root)));
    assert.equal(sessions.length, 2);
    assert.equal(new Set(sessions.map(s => s.project?.id)).size, 2);
    const found = sessions.find(s => s.sourcePath === sourcePath)!;
    assert.equal(found.title, 'Native thread title');
    assert.equal(found.workspacePath, '/work/current');
    assert.equal(found.createdAt, Date.parse(time));
    assert.equal(sessions.find(s => s.sourcePath !== sourcePath)?.bodyAvailable, false);
    const source = await adapter().read(found);
    assert.deepEqual(source.turns.map(turn => turn.userText), ['Old user request', 'Recent request']);
    assert.deepEqual(source.turns[0]?.steps.flatMap(s => s.toolCalls).map(c => [c.name, c.resultText, c.isError]),
      [['read_file', 'SOURCE_TOOL_RESULT', false], ['read_file', 'not found', true]]);
    assert.equal(source.compactions[0]?.summaryText, 'Portable archive summary');
    assert.equal(source.activeContext, undefined);
    assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
    const compiled = compileToDshV4(source, { sessionId: 'dsh', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
    validateDshV4Events(compiled.header, compiled.events);
    assert.equal(compiled.manifest.coverage.observedTurns, 2);
    assert.equal(compiled.manifest.activeContext.kind, 'bounded-history');
    assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
    assert.match(JSON.stringify(compiled.events), /Older MastraCode reply/);
    if (process.env.DSH_SESSION_MODULE) {
      const { Session } = await import(process.env.DSH_SESSION_MODULE);
      const restored = JSON.stringify(new Session(compiled.header.id, compiled.events, compiled.header, 'restore').deriveMessages());
      assert.match(restored, /Recent assistant reply/);
      assert.ok(!restored.includes(previous));
    }
    assert.deepEqual(await readFile(sourcePath), before);
    assert.deepEqual(await readFile(sourcePath + '-wal'), wal);
  } finally { db.close(); }
});

test('MastraCode rejects wrong-resource rows, unknown formats and an unverified workspace', async t => {
  const root = await temp(t), sourcePath = join(root, 'mastra.db'), { db, add } = fixture(sourcePath, '/workspace');
  try {
    const a = adapter(), ref = { agentId, sessionId, sourcePath };
    add('1', 'user', [text('Real question')]);
    await assert.rejects(a.read({ ...ref, workspacePath: '/wrong' }), /workspace/i);
    add('2', 'assistant', [text('Foreign resource content')], { resource: 'other' });
    await assert.rejects(a.read(ref), /resource/i);
    db.exec("DELETE FROM mastra_messages WHERE id='2'");
    add('3', 'assistant', [text('Unknown format')], { format: 3 });
    await assert.rejects(a.read(ref), /format/i);
  } finally { db.close(); }
});

test('MastraCode reads the public native CLI capture', { skip: !process.env.MASTRACODE_PUBLIC_DB }, async t => {
  const root = await temp(t), sourcePath = join(root, 'mastra.db');
  await copyFile(process.env.MASTRACODE_PUBLIC_DB!, sourcePath);
  const a = adapter(), { sessions } = await a.discover([sourcePath]);
  assert.equal(sessions[0]?.sessionId, '8987a893-12cb-47e0-acdc-2d45a1c920f0');
  assert.equal(sessions[0]?.title, 'repair-event-window-boundary');
  assert.equal(sessions[0]?.workspacePath, '/fixture/work');
  const source = await a.read(sessions[0]!);
  assert.equal(source.turns.length, 4);
  const calls = source.turns.flatMap(t => t.steps.flatMap(s => s.toolCalls));
  assert.deepEqual(calls.map(c => [c.name, c.isError]), [['execute_command', false], ['view', true]]);
  assert.match(calls[0]?.resultText ?? '', /COPPER_4821/);
});

test('MastraCode is selectable in the workbench and preview returns coverage without dialogue', async t => {
  const root = await temp(t), sourcePath = join(root, 'explicit.sqlite3'), { db, add } = fixture(sourcePath, '/workspace');
  add('1', 'user', [text('PRIVATE_PREVIEW_BODY')]);
  db.close();
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const unexpected = async () => { throw new Error('Unexpected DSH write'); };
  apply({
    connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    workspaceRegistry: { list: async () => [], create: unexpected },
    sessionPersistence: { create: unexpected, open: unexpected },
    effect(fn) { const dispose = fn(); if (dispose) t.after(dispose); },
  }, { directory: join(root, 'plugin') });
  const post = (path: string, body: unknown) => {
    const url = new URL(`/api/session-importer/${path}`, 'http://localhost');
    return routes.get(url.pathname)!.fetch(new Request(url, { method: 'POST', body: JSON.stringify(body) }));
  };
  assert.equal((await post('custom-roots', { agentId, path: sourcePath })).status, 200);
  const response = await post('preview', { ref: { agentId, sessionId, sourcePath } });
  assert.equal(response.status, 200);
  const preview = await response.json();
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.equal(preview.manifest.activeContext.kind, 'unverified-history');
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_PREVIEW_BODY/);
});
