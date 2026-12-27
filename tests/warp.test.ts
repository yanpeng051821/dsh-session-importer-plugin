import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { BinaryWriter, WireType } from '@bufbuild/protobuf/wire';
import { WarpAdapter } from '../src/adapters/warp.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const encode = (...values: [number, string | number | Uint8Array][]) => {
  const writer = new BinaryWriter();
  for (const [no, value] of values) {
    if (typeof value === 'number') writer.tag(no, WireType.Varint).int64(value);
    else if (typeof value === 'string') writer.tag(no, WireType.LengthDelimited).string(value);
    else writer.tag(no, WireType.LengthDelimited).bytes(value);
  }
  return writer.finish();
};
const message = (id: string, kind: number, data: Uint8Array, task = 'main') => encode([1, id], [11, task], [14, encode([1, 1786084460])], [kind, data]);
const query = (id: string, prompt: string, task = 'main') =>
  message(id, 2, encode([1, prompt], [2, encode([1, encode([1, '/source/cwd'], [2, 'PRIVATE_HOME'])])]), task);
const answer = (id: string, body: string, task = 'main') => message(id, 3, encode([1, body]), task);
function task(id: string, title: string, messages: Uint8Array[], parent?: string) {
  const fields: [number, string | Uint8Array][] = [[1, id], [2, title]];
  if (parent) fields.push([3, encode([1, parent])]);
  for (const body of messages) fields.push([5, body]);
  return encode(...fields);
}

function create(path: string, modern = true) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE agent_conversations(id INTEGER PRIMARY KEY, conversation_id TEXT, conversation_data TEXT,
      last_modified_at TEXT${modern ? ', summary TEXT' : ''});
    CREATE TABLE ai_queries(id INTEGER PRIMARY KEY, exchange_id TEXT, conversation_id TEXT, start_ts TEXT, input TEXT, working_directory TEXT);
    ${modern ? 'CREATE TABLE agent_tasks(id INTEGER PRIMARY KEY, conversation_id TEXT, task_id TEXT, task BLOB);' : ''}`);
  return db;
}
const timestamp = '2026-08-07 12:01:00';
function insertConversation(db: DatabaseSync, id: string, summary: object | null = null, data: object = {}) {
  db.prepare('INSERT INTO agent_conversations(conversation_id, conversation_data, last_modified_at, summary) VALUES (?,?,?,?)')
    .run(id, JSON.stringify(data), timestamp, summary && JSON.stringify(summary));
}
const add = (db: DatabaseSync, id: string, taskId: string, bytes: Uint8Array) =>
  db.prepare('INSERT INTO agent_tasks(conversation_id,task_id,task) VALUES (?,?,?)').run(id, taskId, bytes);
const exchange = (db: DatabaseSync, id: string, key: string, parts: unknown[], cwd = '/legacy/project') =>
  db.prepare('INSERT INTO ai_queries(exchange_id,conversation_id,start_ts,input,working_directory) VALUES (?,?,?,?,?)')
    .run(key, id, timestamp, JSON.stringify(parts), cwd);

async function restored(result: ReturnType<typeof compileToDshV4>) {
  validateDshV4Events(result.header, result.events);
  if (!process.env.DSH_CONTRACT_MODULE || !process.env.DSH_SESSION_MODULE || !process.env.DSH_FORMAT_MODULE) return;
  const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
    ...await import(process.env.DSH_FORMAT_MODULE) };
  const events = sdk.validateStoredEvents(result.header, JSON.parse(JSON.stringify(result.events)));
  sdk.assertReleasedV4Relationships({ header: result.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
  return JSON.stringify(new sdk.Session(result.header.id, events, result.header, 'restore').deriveMessages());
}

test('Warp uses the native task snapshot, cached title and workspace, never merges legacy queries or subtask messages', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'warp-modern-')));
  const path = join(root, 'warp.sqlite'), db = create(path), adapter = new WarpAdapter();
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  assert.ok(new AdapterRegistry().get('warp') instanceof WarpAdapter);
  insertConversation(db, 'one', { title: 'Native renamed title', initial_working_directory: '/native/project',
    initial_query: 'Index-only preview text', is_restorable: true }, { server_conversation_token: 'PRIVATE_TOKEN' });
  add(db, 'one', 'main', task('main', 'Task title', [
    query('early', `EARLIEST ${'old material '.repeat(700)}`),
    message('thinking', 15, encode([1, 'PRIVATE_REASONING'])),
    answer('old-answer', 'Initial visible answer'),
    message('wake', 2, encode([1, 'PRIVATE_AUTO_QUERY'], [6, encode([4, encode([1, 2])])])),
    answer('wake-answer', 'PRIVATE_AUTO_ANSWER'),
    message('summary', 16, encode([1, encode([1, 'Native summary evidence'])])),
    query('recent', 'Recent user request'),
    message('call', 4, encode([1, 'sh-1'], [2, encode([1, 'printf result'])])),
    message('running', 5, encode([1, 'sh-1'], [2, encode([4, encode([1, 'PRIVATE_RUNNING'])])])),
    message('result', 5, encode([1, 'sh-1'], [2, encode([5, encode([1, 'Saved output'], [2, 1])])])),
    answer('recent-answer', 'Recent visible reply'),
  ]));
  add(db, 'one', 'stub', task('stub', 'Stub no messages', []));
  add(db, 'one', 'child', task('child', 'Child', [query('child-prompt', 'PRIVATE_CHILD', 'child')], 'main'));
  exchange(db, 'one', 'old-wrong', [{ Query: { text: 'PRIVATE_LEGACY_DUPLICATE' } }]);
  insertConversation(db, 'remote', null, { parent_conversation_id: 'one', is_remote_child: true });
  exchange(db, 'remote', 'remote-stale', [{ Query: { text: 'PRIVATE_REMOTE' } }]);
  const before = await Promise.all(['', '-wal', '-shm'].map(s => readFile(path + s)));
  const { sessions } = await adapter.discoverLocal([root, path]);
  assert.equal(sessions.length, 2);
  const ref = sessions.find(s => s.sessionId === 'one')!;
  assert.equal(ref.title, 'Native renamed title');
  assert.equal(ref.project?.path, '/native/project');
  assert.equal(sessions.find(s => s.sessionId === 'remote')?.bodyAvailable, false);
  assert.equal(sessions.find(s => s.sessionId === 'remote')?.parentSessionId, 'one');
  const source = await new WarpAdapter().readSession(ref);
  assert.equal(source.turns.length, 2);
  assert.equal(source.activeContext, undefined);
  assert.deepEqual(source.compactions.map(item => [item.kind, item.beforeTurnIndex, item.summaryText]), [['source-boundary', 1, 'Native summary evidence']]);
  assert.equal(source.turns[1]?.steps[0]?.toolCalls[0]?.resultText, 'Saved output');
  assert.equal(source.turns[1]?.steps[0]?.toolCalls[0]?.isError, true);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_|Index-only preview text/);
  assert.deepEqual(await Promise.all(['', '-wal', '-shm'].map(s => readFile(path + s))), before);
  const compiled = compileToDshV4(source, { sessionId: 'warp-modern', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 256 } });
  assert.equal(compiled.manifest.coverage.observedTurns, 2);
  assert.equal(compiled.manifest.activeContext.kind, 'bounded-history');
  assert.equal(compiled.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 256);
  assert.match(JSON.stringify(compiled.events), /EARLIEST.*Initial visible answer/);
  const replay = await restored(compiled);
  if (replay) {
    assert.match(replay, /Recent user request.*Recent visible reply/);
    assert.doesNotMatch(replay, /PRIVATE_|(?:old material ){100}/);
  }
});

test('Warp rejects inconsistent modern snapshots instead of falling back to old prompts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'warp-invalid-')), path = join(root, 'warp.sqlite');
  const db = create(path), adapter = new WarpAdapter();
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  for (const id of ['bad-wire', 'bad-id', 'multiple-roots', 'no-user']) {
    insertConversation(db, id);
    exchange(db, id, `x-${id}`, [{ Query: { text: 'Old fallback not allowed' } }]);
  }
  add(db, 'bad-wire', 'main', new Uint8Array([0x0a, 0x20, 0x31]));
  add(db, 'bad-id', 'registered', task('different', '', [query('q', 'Conflicting')]));
  add(db, 'multiple-roots', 'a', task('a', '', [query('qa', 'Root A', 'a')]));
  add(db, 'multiple-roots', 'b', task('b', '', [query('qb', 'Root B', 'b')]));
  add(db, 'no-user', 'main', task('main', '', [message('system', 9, encode([1, encode()])), answer('a', 'Not user history')]));
  const { sessions, warning } = await adapter.discoverLocal([root]);
  assert.ok(warning);
  assert.deepEqual(sessions.map(s => [s.sessionId, s.bodyAvailable]), [['no-user', false]]);
  for (const id of ['bad-wire', 'bad-id', 'multiple-roots', 'no-user']) {
    await assert.rejects(adapter.readSession({ agentId: 'warp', sessionId: id, sourcePath: path }), /decoded safely|does not match|root|no readable/);
  }
});

test('Warp workbench adds a single legacy SQLite file and previews without leaking queries', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'warp-host-')));
  const dir = join(root, 'source');
  await mkdir(dir);
  const path = join(dir, 'selected.sqlite'), db = create(path, false), adapter = new WarpAdapter();
  db.prepare('INSERT INTO agent_conversations(conversation_id, conversation_data, last_modified_at) VALUES (?,?,?)')
    .run('legacy', '{"conversation_usage_metadata":{"tool_usage_metadata":{"run_command_stats":{"count":10}}}}', timestamp);
  exchange(db, 'legacy', 'second-alphabetically', [{ Query: { text: 'PRIVATE_FIRST', context: ['private-not-a-message'] } }]);
  exchange(db, 'legacy', 'first-alphabetically', [{ Query: { text: 'Second question' } }]);
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const cleanup: Array<() => void | Promise<void>> = [];
  const detect = adapter.detect.bind(adapter);
  t.mock.method(adapter, 'detect', async (roots: string[]) => ({ ...await detect(roots), roots }));
  t.mock.method(AdapterRegistry.prototype, 'list', () => [adapter]);
  apply({
    connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    workspaceRegistry: { list: async () => [], create: async () => { throw Error('Unexpected workspace creation'); } },
    sessionPersistence: { create: async () => { throw Error('Unexpected session creation'); }, open: async () => { throw Error('Unexpected session access'); } },
    effect(fn) { const dispose = fn(); if (dispose) cleanup.push(dispose); },
  }, { directory: join(root, 'host') });
  t.after(async () => {
    for (const dispose of cleanup.reverse()) await dispose();
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  async function request(endpoint: string, body?: object) {
    const url = new URL(`http://local/api/session-importer/${endpoint}`);
    const response = await routes.get(url.pathname)!.fetch(new Request(url, body && { method: 'POST', body: JSON.stringify(body) }));
    assert.equal(response.status, 200);
    return response.json();
  }
  await request('custom-roots', { agentId: 'warp', path });
  const { sessions, providers } = await request('local-index?agent=warp');
  assert.equal(sessions.length, 1);
  assert.match(providers[0].warning, /只保存了用户提问/);
  const source = await adapter.readSession(sessions[0]);
  assert.deepEqual(source.turns.map(turn => [turn.userText, turn.steps.length]), [['PRIVATE_FIRST', 0], ['Second question', 0]]);
  assert.match(source.warnings.join('\n'), /only supplies saved user queries/);
  const preview = await request('preview', { ref: sessions[0] });
  assert.equal(preview.manifest.coverage.mode, 'full-fidelity');
  assert.equal(preview.manifest.coverage.observedTurns, 2);
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_FIRST|Second question/);
});

test('Warp reads the public legacy SQLite fixture without inventing tools', { skip: !process.env.WARP_PUBLIC_FIXTURE }, async () => {
  const adapter = new WarpAdapter(), { sessions } = await adapter.discoverLocal([process.env.WARP_PUBLIC_FIXTURE!]);
  assert.equal(sessions.length, 1);
  const source = await adapter.readSession(sessions[0]!);
  assert.equal(source.turns.length, 2);
  assert.equal(source.turns.flatMap(turn => turn.steps).length, 0);
  assert.equal(source.originalCwd, '/workspace/code/myproject');
  assert.equal(source.activeContext, undefined);
  await restored(compileToDshV4(source, { sessionId: 'warp-public', cwd: '/tmp', mode: 'full-fidelity' }));
});
