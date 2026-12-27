import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DevinAdapter } from '../src/adapters/devin.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const stamp = 1_780_000_000;
function schema(db: DatabaseSync, legacy = false) {
  db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, title TEXT, working_directory TEXT,
    created_at INTEGER, last_activity_at INTEGER, hidden INTEGER NOT NULL DEFAULT 0${legacy ? '' : ', main_chain_id INTEGER'});
    ${legacy ? '' : `CREATE TABLE message_nodes(session_id TEXT, node_id INTEGER, parent_node_id INTEGER, created_at INTEGER,
      chat_message TEXT, UNIQUE(session_id,node_id));`}`);
}
async function restored(result: ReturnType<typeof compileToDshV4>) {
  validateDshV4Events(result.header, result.events);
  if (!process.env.DSH_CONTRACT_MODULE || !process.env.DSH_SESSION_MODULE || !process.env.DSH_FORMAT_MODULE) return;
  const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
    ...await import(process.env.DSH_FORMAT_MODULE) };
  const events = sdk.validateStoredEvents(result.header, JSON.parse(JSON.stringify(result.events)));
  sdk.assertReleasedV4Relationships({ header: result.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
  return JSON.stringify(new sdk.Session(result.header.id, events, result.header, 'restore').deriveMessages());
}

test('Devin reads the selected main chain from WAL, excludes retries and never merges a stale export', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'devin-chain-')));
  const dir = join(root, 'cli'), path = join(dir, 'sessions.db');
  await mkdir(join(dir, 'transcripts'), { recursive: true });
  const db = new DatabaseSync(path);
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
  schema(db);
  const add = db.prepare('INSERT INTO sessions VALUES(?,?,?,?,?,?,?)');
  add.run('main', 'Native title', '/work/devin', stamp, (stamp + 9) * 1000, 0, 8);
  add.run('hidden', 'PRIVATE_HIDDEN', '/work/devin', stamp, stamp, 1, null);
  add.run('metadata-only', 'Waiting for body', '/work/devin', stamp, stamp, 0, null);
  const stmt = db.prepare('INSERT INTO message_nodes VALUES(?,?,?,?,?)');
  const node = (id: number, parent: number | null, role: string, content: unknown, more = {}) =>
    stmt.run('main', id, parent, stamp + id, JSON.stringify({ role, content, ...more }));
  node(1, null, 'system', 'PRIVATE_INSTRUCTIONS');
  node(2, 1, 'user', `ARCHIVE_ONLY ${'earlier evidence '.repeat(1000)}`);
  node(3, 2, 'assistant', 'Old answer');
  node(4, 3, 'user', 'Current question');
  node(5, 4, 'assistant', [{ type: 'thinking', thinking: 'PRIVATE_THOUGHT' }, { type: 'text', text: 'Checking record' }], {
    tool_calls: [{ id: 'checked', type: 'function', function: { name: 'read_file', arguments: '{"file_path":"example.txt"}' } }],
  });
  node(6, 5, 'tool', 'Tool evidence', { tool_call_id: 'checked' });
  node(7, 6, 'tool', 'PRIVATE_UNMATCHED', { tool_call_id: 'unknown' });
  node(8, 7, 'assistant', 'Current answer');
  node(9, 4, 'assistant', 'PRIVATE_RETRIED');
  const snapshot = join(dir, 'transcripts', 'main.json');
  await writeFile(snapshot, JSON.stringify({ steps: [{ source: 'user', message: 'PRIVATE_STALE' }] }));
  const files = () => Promise.all(['', '-wal', '-shm'].map(s => readFile(path + s)));
  const before = await files(), adapter = new DevinAdapter();
  assert.ok(new AdapterRegistry().get('devin') instanceof DevinAdapter);
  const { sessions } = await adapter.discoverLocal([root, path]);
  assert.deepEqual(sessions.map(s => [s.sessionId, s.bodyAvailable]), [['main', true], ['metadata-only', false]]);
  const ref = sessions[0]!, source = await new DevinAdapter().readSession(ref);
  assert.equal(source.title, 'Native title');
  assert.equal(source.originalCwd, '/work/devin');
  assert.equal(source.createdAt, stamp * 1000);
  assert.equal(source.updatedAt, (stamp + 9) * 1000);
  assert.equal(source.turns.length, 2);
  assert.equal(source.turns[1]?.steps[0]?.toolCalls[0]?.resultText, 'Tool evidence');
  assert.equal(source.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  assert.deepEqual(await files(), before);
  const compiled = compileToDshV4(source, { sessionId: 'devin-chain', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 256 } });
  assert.equal(compiled.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 256);
  assert.match(JSON.stringify(compiled.events), /ARCHIVE_ONLY.*Old answer/);
  const replay = await restored(compiled);
  if (replay) {
    assert.match(replay, /Current question.*Current answer/);
    assert.doesNotMatch(replay, /PRIVATE_|(?:earlier evidence ){100}/);
  }
  node(10, 10, 'assistant', 'Cycle');
  db.exec("UPDATE sessions SET main_chain_id=10 WHERE id='main'");
  await assert.rejects(adapter.readSession(ref), /Invalid Devin main message chain/);
  db.exec("UPDATE sessions SET main_chain_id=11 WHERE id='main'");
  await assert.rejects(adapter.readSession(ref), /Missing or ambiguous Devin chain node/);
});

test('Devin workbench accepts an explicit legacy store and previews only metadata', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'devin-host-')));
  const path = join(root, 'sessions.db'), dir = join(root, 'transcripts');
  await mkdir(dir);
  const db = new DatabaseSync(path);
  schema(db, true);
  db.prepare('INSERT INTO sessions VALUES(?,?,?,?,?,?)').run('legacy', null, null, stamp, stamp, 0);
  db.close();
  const exportPath = join(dir, 'legacy.json'), value = { session_id: 'legacy', title: 'Export name', cwd: '/work/export',
    steps: [{ source: 'user', message: 'PRIVATE_QUESTION' }, { source: 'agent', message: 'PRIVATE_REPLY' }] };
  await writeFile(exportPath, JSON.stringify(value));
  const adapter = new DevinAdapter(), routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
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
    await rm(root, { recursive: true, force: true });
  });
  async function request(endpoint: string, body?: object) {
    const url = new URL(`http://local/api/session-importer/${endpoint}`);
    const response = await routes.get(url.pathname)!.fetch(new Request(url, body && { method: 'POST', body: JSON.stringify(body) }));
    assert.equal(response.status, 200);
    return response.json();
  }
  await request('custom-roots', { agentId: 'devin', path });
  const { sessions } = await request('local-index?agent=devin');
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].title, 'Export name');
  assert.equal(sessions[0].workspacePath, '/work/export');
  const preview = await request('preview', { ref: sessions[0] });
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_/);
  await writeFile(exportPath, JSON.stringify({ ...value, session_id: 'different' }));
  await assert.rejects(adapter.readSession(sessions[0]), /identity differs/);
});

test('Devin reads the public directory and transcript without turning tool results into prompts',
  { skip: !process.env.DEVIN_PUBLIC_ROOT }, async () => {
    const adapter = new DevinAdapter(), { sessions } = await adapter.discoverLocal([process.env.DEVIN_PUBLIC_ROOT!]);
    assert.equal(sessions.length, 1);
    const source = await adapter.readSession(sessions[0]!);
    assert.equal(source.title, 'DB title wins');
    assert.equal(source.turns.length, 1);
    const tools = source.turns[0]!.steps.flatMap(s => s.toolCalls);
    assert.equal(tools.length, 3);
    assert.equal(tools.filter(c => c.resultText !== undefined).length, 2);
    await restored(compileToDshV4(source, { sessionId: 'devin-public', cwd: '/tmp', mode: 'full-fidelity' }));
  });
