import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const agentId = 'augure-desktop';
function adapter() {
  const value = new AdapterRegistry().get(agentId);
  assert.ok(value?.discoverLocal, 'Augure Desktop must be independently registered');
  return { detect: value.detect.bind(value), discover: value.discoverLocal.bind(value),
    workspaces: value.listWorkspaces.bind(value), read: value.readSession.bind(value) };
}

async function store(t: TestContext, version = 26) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-augure-desktop-')));
  const path = join(root, 'profile', 'state.db');
  await mkdir(dirname(path));
  const db = new DatabaseSync(path);
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE schema_version (version INTEGER NOT NULL);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, parent_session_id TEXT, started_at REAL NOT NULL,
      ended_at REAL, title TEXT, cwd TEXT, hidden INTEGER);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT,
      tool_call_id TEXT, tool_calls TEXT, tool_name TEXT, timestamp REAL NOT NULL, reasoning TEXT, codex_message_items TEXT);
  `);
  db.prepare('INSERT INTO schema_version VALUES(?)').run(version);
  const put = (session: string, role: string, text: string, callId?: string, calls?: string, toolName?: string) => {
    db.prepare('INSERT INTO messages VALUES(NULL,?,?,?,?,?,?,1789094222,?,?)')
      .run(session, role, text, callId ?? null, calls ?? null, toolName ?? null, 'PRIVATE_REASONING', 'PRIVATE_MODEL_ITEMS');
  };
  return { root, path, db, put };
}

test('Augure Desktop uses verified SQLite metadata and reads the WAL without writing the source', async t => {
  const { path, db, put } = await store(t);
  db.exec(`INSERT INTO sessions VALUES ('main','desktop',NULL,1789094215,NULL,'Native title','/work/parser',0),
    ('child','subagent','main',1789094220,NULL,'Child title','/work/parser',0),
    ('hidden','desktop',NULL,1789094220,NULL,'PRIVATE_HIDDEN','/work/parser',1);`);
  put('main', 'user', 'Read the parser');
  put('child', 'user', 'Child task');
  put('hidden', 'user', 'PRIVATE_HIDDEN');
  const a = adapter(), profile = dirname(path), detected = await a.detect([profile, path]);
  assert.ok(detected.roots.includes(path));
  const { sessions } = await a.discover([profile, path]);
  assert.deepEqual(sessions.map(s => s.sessionId).sort(), ['child', 'main']);
  const main = sessions.find(s => s.sessionId === 'main')!, child = sessions.find(s => s.sessionId === 'child')!;
  assert.equal(main.agentId, agentId);
  assert.equal(main.project?.path, '/work/parser');
  assert.equal(main.title, 'Native title');
  assert.equal(child.parentSessionId, 'main');
  assert.equal(child.relation, 'subagent');
  assert.equal((await a.workspaces([profile])).length, 1);
  const before = await Promise.all([readFile(path), readFile(path + '-wal')]);
  const source = await adapter().read(main);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Read the parser']);
  assert.deepEqual(await Promise.all([readFile(path), readFile(path + '-wal')]), before);
  db.exec(`UPDATE sessions SET title='Renamed on desktop' WHERE id='main'`);
  const renamed = await a.read(main);
  assert.equal(renamed.title, 'Renamed on desktop');
  assert.notEqual(renamed.sourceHash, source.sourceHash);
  await assert.rejects(a.read({ ...main, sessionId: 'hidden' }), /not readable/);
  await assert.rejects(a.read({ ...main, agentId: 'hermes' }), /Invalid Augure Desktop/);
});

test('Augure Desktop preserves only observed tool pairs and bounds continuation independently', async t => {
  const { path, db, put } = await store(t);
  db.exec("INSERT INTO sessions VALUES ('main','desktop',NULL,1789094215,NULL,NULL,NULL,0)");
  put('main', 'system', 'PRIVATE_INSTRUCTIONS');
  put('main', 'user', '[CONTEXT COMPACTION - REFERENCE ONLY]\nPRIVATE_SUMMARY');
  put('main', 'user', 'Read the parser');
  put('main', 'assistant', 'Reading', undefined, '[{"id":"tool-1","type":"function","function":{"name":"read_file","arguments":"{}"}}]');
  put('main', 'tool', 'PRIVATE_WRONG_RESULT', 'tool-1', undefined, 'different');
  put('main', 'tool', 'Tool output', 'tool-1', undefined, 'read_file');
  put('main', 'tool', 'PRIVATE_ORPHAN', 'orphan');
  put('main', 'user', '\0json:[{"type":"thinking","text":"PRIVATE_THINKING"},{"type":"text","text":"Final prompt"}]');
  put('main', 'assistant', 'Recent answer '.repeat(6400));
  const source = await adapter().read({ agentId, sourcePath: path, sessionId: 'main' });
  assert.deepEqual(source.turns.map(t => t.userText), ['Read the parser', 'Final prompt']);
  assert.equal(source.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Tool output');
  assert.equal(source.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  const c = compileToDshV4(source, { sessionId: 'augure-desktop-dsh', cwd: '/tmp', mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(c.header, c.events);
  assert.equal(c.manifest.coverage.observedTurns, 2);
  assert.equal(c.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(c.manifest.activeContext.estimatedTokens <= 512);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(c.header, JSON.parse(JSON.stringify(c.events)));
    sdk.assertReleasedV4Relationships({ header: c.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const restored = JSON.stringify(new sdk.Session(c.header.id, stored, c.header, 'restore').deriveMessages());
    assert.match(restored, /Final prompt/);
    assert.doesNotMatch(restored, /PRIVATE_/);
    assert.ok(Buffer.byteLength(restored) < 6000);
  }
});

test('Augure Desktop does not recognize an unverified SQLite version', async t => {
  const { path } = await store(t, 999);
  const a = adapter();
  assert.ok(!(await a.detect([path])).roots.includes(path));
  await assert.rejects(a.read({ agentId, sourcePath: path, sessionId: 'any' }), /Unsupported Augure Desktop/);
});

test('Augure Desktop reads public v26 SQLite without inventing its missing tool request',
  { skip: !process.env.AUGURE_DESKTOP_PUBLIC_DB }, async () => {
    const a = adapter(), { sessions } = await a.discover([process.env.AUGURE_DESKTOP_PUBLIC_DB!]);
    assert.equal(sessions.length, 1);
    const s = await a.read(sessions[0]!);
    assert.equal(s.title, 'Augure desktop session');
    assert.equal(s.originalCwd, undefined);
    assert.deepEqual(s.turns.map(t => t.userText), ['List the parser files.']);
    assert.equal(s.turns[0]?.steps[0]?.assistantText, 'Running ls.');
    assert.deepEqual(s.turns[0]?.steps[0]?.toolCalls, []);
    assert.doesNotMatch(JSON.stringify(s.turns), /codex\.go/);
  });
