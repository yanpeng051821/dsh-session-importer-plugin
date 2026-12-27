import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import { NanobotAdapter } from '../src/adapters/nanobot.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const date = '2026-12-01T15:00:00.000';
const marker = 'Continue the active task from the working-memory checkpoint above.';
const msg = (role: string, content: string, extra = {}) => ({ role, content, timestamp: date, ...extra });

test('Nanobot legacy JSONL keeps public turns and never claims a native context window', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'nanobot-legacy-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'cli_direct.jsonl');
  const bytes = [
    { _type: 'metadata', created_at: date, updated_at: date, metadata: { title: 'Saved title' } },
    { _type: 'provider_state', state: { instructions: 'PRIVATE_PROVIDER' } },
    msg('user', 'Real prompt\n\nPRIVATE_RUNTIME', { _runtime_context: { version: 1, suffix: 'PRIVATE_RUNTIME' } }),
    msg('user', 'PRIVATE_UNVERIFIED', { _runtime_context: { version: 1, suffix: 'different' } }),
    msg('user', 'PRIVATE_AUTOMATION', { _cron_turn: true }),
    msg('assistant', 'Visible reply', { reasoning_content: 'PRIVATE_REASONING' }),
  ].map(row => JSON.stringify(row)).join('\n') + '\n';
  await writeFile(path, bytes);
  const adapter = new NanobotAdapter();
  assert.ok(new AdapterRegistry().get('nanobot') instanceof NanobotAdapter);
  const { sessions } = await adapter.discoverLocal([root]);
  assert.equal(sessions[0]?.sessionId, 'cli:direct');
  assert.equal(sessions[0]?.title, 'Saved title');
  assert.equal(sessions[0]?.workspacePath, undefined);
  const source = await new NanobotAdapter().readSession(sessions[0]!);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Real prompt']);
  assert.equal(source.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  assert.equal(await readFile(path, 'utf8'), bytes);
  await writeFile(path, `${bytes}{bad\n`);
  assert.equal((await adapter.discoverLocal([root])).sessions.length, 0);
  await assert.rejects(adapter.readSession(sessions[0]!), /Invalid Nanobot JSON/);
});

test('Nanobot SQLite cold archive keeps display evidence separate from the saved resume suffix', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'nanobot-sqlite-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'sessions', 'a'.repeat(32)), workspace = join(root, 'project');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, '.workspace'), `${workspace}\n`);
  const path = join(dir, 'sessions.sqlite3'), db = new DatabaseSync(path), key = 'webui:sample';
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      PRAGMA user_version=7;
      CREATE TABLE sessions (key TEXT PRIMARY KEY,created_at TEXT,updated_at TEXT,metadata TEXT,
        title TEXT,generation TEXT,revision INTEGER,last_archived INTEGER,provider_state BLOB);
      CREATE TABLE messages(session_key TEXT,position INTEGER,record TEXT,PRIMARY KEY(session_key,position));
      CREATE TABLE history_turns(session_key TEXT,ordinal INTEGER,record_count INTEGER,user_count INTEGER);
      CREATE TABLE history_entries(session_key TEXT,turn_ordinal INTEGER,position INTEGER,kind TEXT,record TEXT,archived_record BLOB);
      CREATE TABLE session_archives(key TEXT,archived_at TEXT);
      CREATE TABLE checkpoints(session_key TEXT,record TEXT);`);
    const add = db.prepare('INSERT INTO sessions VALUES(?,?,?,?,?,?,?, ?,?)');
    add.run(key, date, date, JSON.stringify({ _last_summary: { text: 'Earlier summary' } }), 'Native title', 'generation', 1, 2, 'PRIVATE_PROVIDER');
    add.run('subagent:x', date, date, '{"session_type":"subagent"}', 'Private child', 'child', 1, 0, null);
    db.prepare('INSERT INTO session_archives VALUES(?,?)').run(key, date);
    const items = [
      msg('user', 'Old prompt'), msg('assistant', 'Old reply'),
      msg('user', marker, { _hidden_history: true }),
      msg('user', 'Latest prompt'),
      msg('assistant', '', { tool_calls: [{ type: 'function', id: 'a', function: { name: 'read', arguments: '{}' } }] }),
      msg('tool', 'Visible tool result', { tool_call_id: 'a' }),
      msg('assistant', 'Long reply '.repeat(3000)),
    ];
    const addMessage = db.prepare('INSERT INTO messages VALUES(?,?,?)');
    items.forEach((message, i) => addMessage.run(key, i, i === 6 ? deflateSync(JSON.stringify(message)) : JSON.stringify(message)));
    const facts = [
      ['input', 'Old prompt'], ['reasoning', 'PRIVATE_REASONING'], ['answer', 'Public old reply'],
      ['answer_fragment', 'UNCOMMITTED_FRAGMENT'], ['completion', ''],
      ['input', 'Latest prompt'], ['answer_segment', 'Public latest reply'],
    ];
    const addFact = db.prepare('INSERT INTO history_entries VALUES(?,?,?,?,?,?)');
    for (const [i, [kind, text]] of facts.entries()) {
      const raw = JSON.stringify({ kind, content: { text }, created_at_ms: 1796108400000 + i });
      addFact.run(key, i < 5 ? 0 : 1, i < 5 ? i : i - 5, kind!, i === 2 ? '{}' : raw, i === 2 ? deflateSync(raw) : null);
    }
    db.prepare('INSERT INTO history_turns VALUES(?,0,5,1),(?,1,2,1)').run(key, key);
    const before = await Promise.all([readFile(path), readFile(`${path}-wal`)]);
    const adapter = new NanobotAdapter();
    const { sessions } = await adapter.discoverLocal([root, dir, join(root, 'sessions')]);
    assert.equal(sessions.length, 1);
    const ref = sessions[0]!;
    assert.equal(ref.title, 'Native title');
    assert.equal(ref.workspacePath, workspace);
    assert.equal(ref.archived, true);
    const source = await new NanobotAdapter().readSession(ref);
    assert.deepEqual(source.turns.map(turn => [turn.userText, turn.steps[0]?.assistantText]),
      [['Old prompt', 'Public old reply'], ['Latest prompt', 'Public latest reply']]);
    assert.equal(source.compactions[0]?.summaryText, 'Earlier summary');
    assert.equal(source.activeContext?.kind, 'native-resume');
    assert.match(JSON.stringify(source.activeContext), /Earlier summary.*Latest prompt.*Visible tool result/s);
    assert.doesNotMatch(JSON.stringify(source.activeContext), /Old prompt|Old reply|working-memory checkpoint above/);
    assert.doesNotMatch(JSON.stringify(source), /PRIVATE_|UNCOMMITTED_FRAGMENT/);
    const compiled = compileToDshV4(source, { sessionId: 'imported-nanobot', cwd: workspace, mode: 'full-fidelity',
      budget: { nativeMaxTokens: 512 } });
    validateDshV4Events(compiled.header, compiled.events);
    assert.equal(compiled.manifest.coverage.observedTurns, 2);
    assert.equal(compiled.manifest.coverage.originalCompleteness, 'unknown');
    assert.equal(compiled.manifest.activeContext.excerptFrom, 'source-window');
    assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
    if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
      const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
        ...await import(process.env.DSH_FORMAT_MODULE) };
      const stored = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
      sdk.assertReleasedV4Relationships({ header: compiled.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
      const restored = new sdk.Session(compiled.header.id, stored, compiled.header, 'restore').deriveMessages();
      assert.match(JSON.stringify(restored), /Latest prompt/);
      assert.doesNotMatch(JSON.stringify(restored), /Old prompt|PRIVATE_|UNCOMMITTED_FRAGMENT/);
    }
    assert.deepEqual(await Promise.all([readFile(path), readFile(`${path}-wal`)]), before);
    db.prepare('INSERT INTO checkpoints VALUES(?,?)').run(key, '{}');
    const recovery = await adapter.readSession(ref);
    assert.equal(recovery.activeContext, undefined);
    assert.notEqual(recovery.sourceHash, source.sourceHash);
    db.prepare('DELETE FROM checkpoints WHERE session_key=?').run(key);
    db.exec('UPDATE history_turns SET record_count=CASE ordinal WHEN 0 THEN 4 ELSE 3 END');
    await assert.rejects(adapter.readSession(ref), /display turn count/);
    db.exec('UPDATE history_turns SET record_count=CASE ordinal WHEN 0 THEN 5 ELSE 2 END');
    db.prepare('UPDATE sessions SET last_archived=1 WHERE key=?').run(key);
    assert.equal((await adapter.readSession(ref)).activeContext, undefined);
    db.prepare('UPDATE history_entries SET archived_record=? WHERE kind=?')
      .run(Buffer.concat([deflateSync('{}'), Buffer.from('trailing')]), 'answer');
    await assert.rejects(adapter.readSession(ref), /Invalid Nanobot compressed record/);
  } finally { db.close(); }
});
