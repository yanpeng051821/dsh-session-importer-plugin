import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DockerAgentAdapter } from '../src/adapters/docker-agent.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const date = '2026-12-04T01:00:00Z';
const call = { id: 'read-1', type: 'function', function: { name: 'read', arguments: '{}' } };

test('Docker Agent SQLite respects compaction anchors and does not merge child sessions', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'docker-agent-sessions-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'session.db'), db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE sessions(id TEXT PRIMARY KEY,title TEXT,created_at TEXT,working_dir TEXT,tools_approved BOOLEAN,parent_id TEXT);
    CREATE TABLE session_items(session_id TEXT,position INTEGER,item_type TEXT,message_json TEXT,implicit BOOLEAN,
      summary_text TEXT,first_kept_entry INTEGER,subsession_id TEXT);`);
  const insertSession = db.prepare('INSERT INTO sessions VALUES (?,?,?,?,0,?)');
  insertSession.run('root', 'Saved conversation', date, root, null);
  insertSession.run('child', 'Saved child', date, root, 'root');
  const insert = db.prepare('INSERT INTO session_items VALUES(?,?,?,?,?,?,?,?)');
  const put = (key: string, i: number, role: string, content: string, extra = {}, implicit = false) =>
    insert.run(key, i, 'message', JSON.stringify({ role, content, created_at: date, ...extra }), Number(implicit), null, null, null);
  put('root', 0, 'user', 'Earlier question');
  put('root', 1, 'assistant', 'Earlier reply');
  insert.run('root', 2, 'subsession', null, 0, null, null, 'child');
  put('root', 3, 'user', 'Retained question');
  put('root', 4, 'assistant', '', { tool_calls: [call], reasoning_content: 'PRIVATE_REASONING' });
  put('root', 5, 'tool', 'Paired result', { tool_call_id: call.id });
  insert.run('root', 6, 'summary', null, 0, 'Saved compact summary', 3, null);
  put('root', 7, 'user', 'PRIVATE_SYSTEM', {}, true);
  put('root', 8, 'user', 'Latest question');
  put('root', 9, 'assistant', 'Long answer '.repeat(2000));
  put('child', 0, 'user', 'PRIVATE_CHILD_SEED', {}, true);
  put('child', 1, 'user', 'Independent child question');
  const adapter = new DockerAgentAdapter();
  assert.ok(new AdapterRegistry().get('docker-agent') instanceof DockerAgentAdapter);
  const roots = (await adapter.detect([root, path])).roots.filter(p => p.startsWith(root));
  const sessions = (await adapter.discoverLocal(roots)).sessions;
  assert.equal(sessions.length, 2);
  assert.equal(sessions.find(s => s.sessionId === 'child')?.parentSessionId, 'root');
  const ref = sessions.find(s => s.sessionId === 'root')!;
  assert.equal(ref.workspacePath, root);
  assert.equal(ref.title, 'Saved conversation');
  const before = await Promise.all([readFile(path), readFile(`${path}-wal`)]);
  const source = await new DockerAgentAdapter().readSession(ref);
  assert.deepEqual(source.turns.map(x => x.userText), ['Earlier question', 'Retained question', 'Latest question']);
  assert.equal(source.turns[1]?.steps[0]?.toolCalls[0]?.resultText, 'Paired result');
  assert.equal(source.compactions[0]?.beforeTurnIndex, 2);
  assert.equal(source.activeContext?.kind, 'native-resume');
  assert.match(JSON.stringify(source.activeContext), /Saved compact summary.*Retained question.*Paired result.*Latest question/s);
  assert.doesNotMatch(JSON.stringify(source.activeContext), /Earlier question|Earlier reply/);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_|Independent child question/);
  const compiled = compileToDshV4(source, { sessionId: 'docker-agent-import', cwd: root, mode: 'full-fidelity',
    budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.coverage.observedTurns, 3);
  assert.equal(compiled.manifest.activeContext.excerptFrom, 'source-window');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const native = compileToDshV4(source, { sessionId: 'docker-agent-native', cwd: root, mode: 'full-fidelity',
      budget: { nativeMaxTokens: 40_000 } });
    assert.equal(native.manifest.activeContext.kind, 'native-resume');
    for (const { header, events } of [compiled, native]) {
      const stored = sdk.validateStoredEvents(header, JSON.parse(JSON.stringify(events)));
      sdk.assertReleasedV4Relationships({ header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
      const restored = JSON.stringify(new sdk.Session(header.id, stored, header, 'restore').deriveMessages());
      assert.match(restored, /Latest question/);
      assert.doesNotMatch(restored, /Earlier question|PRIVATE_/);
      if (header.id === native.header.id) assert.match(restored, /Saved compact summary.*Retained question.*Paired result/s);
    }
  }
  assert.deepEqual(await Promise.all([readFile(path), readFile(`${path}-wal`)]), before);
  db.exec("UPDATE session_items SET subsession_id=NULL WHERE item_type='subsession'");
  assert.equal((await adapter.readSession(ref)).activeContext, undefined);
  db.exec("UPDATE session_items SET subsession_id='child' WHERE item_type='subsession'");
  db.exec("UPDATE session_items SET message_json='{}' WHERE item_type='summary'");
  const opaque = await adapter.readSession(ref);
  assert.equal(opaque.activeContext, undefined);
  assert.equal(opaque.compactions[0]?.summaryText, 'Saved compact summary');
  db.exec("UPDATE session_items SET position=8 WHERE session_id='root' AND position=9");
  await assert.rejects(adapter.readSession(ref), /order is ambiguous/);
});

test('Docker Agent reads legacy item arrays without replaying embedded sub-agents or implicit messages', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'docker-agent-legacy-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'legacy.sqlite'), db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY,title TEXT,created_at TEXT,working_dir TEXT,tools_approved BOOLEAN,messages TEXT)');
  const item = (role: string, content: string, implicit = false) => ({ message: { message: { role, content }, implicit } });
  const messages = [item('user', 'PRIVATE_INJECTED', true), item('user', 'Public request'),
    { sub_session: { id: 'child', messages: [item('user', 'PRIVATE_CHILD')] } }, item('assistant', 'Public response')];
  db.prepare('INSERT INTO sessions VALUES(?,?,?,?,0,?)').run('root', 'Native title', date, '', JSON.stringify(messages));
  db.prepare('INSERT INTO sessions VALUES(?,?,?,?,0,?)').run('empty', 'Empty', date, '', '[]');
  const adapter = new DockerAgentAdapter();
  const { sessions } = await adapter.discoverLocal([path]);
  assert.equal(sessions.length, 2);
  assert.equal(sessions.find(s => s.sessionId === 'empty')?.bodyAvailable, false);
  const source = await adapter.readSession(sessions.find(s => s.sessionId === 'root')!);
  assert.equal(source.originalCwd, undefined);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Public request']);
  assert.match(JSON.stringify(source.activeContext), /Public response/);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
});
