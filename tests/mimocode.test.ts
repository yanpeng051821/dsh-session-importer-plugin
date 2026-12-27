import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { MiMoCodeAdapter } from '../src/adapters/mimocode.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const t0 = 1_720_000_000_000;
async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mimocode-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (name: string, value: object) => {
    const path = join(root, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(value));
    return path;
  };
  const database = (name: string) => {
    const path = join(root, name), db = new DatabaseSync(path);
    t.after(() => db.close());
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
    return { db, path };
  };
  return { root, put, database };
}

test('MiMo Code archives the main actor only and restores the verified compaction projection without removed tool output', async t => {
  const { root, database } = await fixture(t);
  const { db, path } = database('mimocode.db');
  db.exec(`CREATE TABLE project(id TEXT PRIMARY KEY, worktree TEXT, name TEXT);
    CREATE TABLE session(id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER,
      project_id TEXT, parent_id TEXT, time_archived INTEGER, revert TEXT, context_from TEXT);
    CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, agent_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);
    CREATE TABLE inbox(receiver_session_id TEXT,receiver_actor_id TEXT,input_message_id TEXT,state TEXT);`);
  db.prepare('INSERT INTO project VALUES(?,?,?)').run('native-project', '/work/root', 'MiMo project');
  db.prepare('INSERT INTO session VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run('selected', '/work/root/subdir', 'Native title', t0, t0 + 100, 'native-project', 'parent', t0 + 90, null, null);
  const add = (id: string, index: number, data: object, parts: object[], actor = 'main') => {
    db.prepare('INSERT INTO message VALUES(?,?,?,?,?)').run(id, 'selected', actor, t0 + index, JSON.stringify(data));
    parts.forEach((part, i) => db.prepare('INSERT INTO part VALUES(?,?,?,?)')
      .run(`${id}-${i}`, id, 'selected', JSON.stringify(part)));
  };
  const text = (value: string) => ({ type: 'text', text: value });
  const early = `EARLY_ARCHIVE ${'earlier history '.repeat(1500)}`, fullOutput = `OLD_TOOL ${'complete output '.repeat(1000)}`;
  const summary = 'The first issue was investigated.';
  add('u0', 0, { role: 'user' }, [text(early)]);
  add('a0', 1, { role: 'assistant', finish: 'stop' }, [text('Archived response')]);
  add('cut', 2, { role: 'user' }, [{ type: 'compaction', projection: { version: 1, summary_message_id: 'sum',
    trigger: 'automatic', summary: `<conversation-summary trigger="automatic">\nHost wrapper\n\n${summary}\n</conversation-summary>`,
    manifest: 'PRIVATE_MANIFEST', tail_start_id: 'retained', tail_end_id: 'tool', compacted_tool_calls: [{ call_id: 'old-call', tokens: 2000 }] } }]);
  add('retained', 3, { role: 'user' }, [text('Retained question')]);
  add('tool', 4, { role: 'assistant', finish: 'tool-calls' }, [{ type: 'tool', callID: 'old-call', tool: 'read',
    state: { status: 'completed', input: { path: 'sample.txt' }, output: fullOutput } }]);
  add('sum', 5, { role: 'assistant', summary: true, parentID: 'cut', finish: 'stop' }, [text(summary)]);
  add('recent', 6, { role: 'user' }, [text('RECENT_PUBLIC')]);
  add('answer', 7, { role: 'assistant', finish: 'stop' }, [text('Final answer'), { type: 'reasoning', text: 'PRIVATE_REASONING' }]);
  add('worker', 8, { role: 'user' }, [text('PRIVATE_ACTOR')], 'actor-one');
  const before = await readFile(`${path}-wal`);
  const adapter = new MiMoCodeAdapter();
  assert.ok(new AdapterRegistry().get('mimocode') instanceof MiMoCodeAdapter);
  const { sessions, warning } = await adapter.discoverLocal([root, path]);
  assert.equal(warning, undefined);
  assert.equal(sessions.length, 1);
  const ref = sessions[0]!;
  assert.equal(ref.project?.path, '/work/root');
  assert.equal(ref.workspacePath, '/work/root/subdir');
  assert.equal(ref.title, 'Native title');
  assert.equal(ref.archived, true);
  const saved = await new MiMoCodeAdapter().readSession(ref);
  assert.equal(saved.parentSessionId, 'parent');
  assert.deepEqual(saved.turns.map(turn => turn.userText), [early, 'Retained question', 'RECENT_PUBLIC']);
  assert.equal(saved.compactions[0]?.summaryText, summary);
  assert.equal(saved.turns[1]?.steps[0]?.toolCalls[0]?.resultText, fullOutput);
  assert.equal(saved.activeContext?.kind, 'native-resume');
  assert.doesNotMatch(JSON.stringify(saved), /PRIVATE_/);
  assert.deepEqual(await readFile(`${path}-wal`), before);
  const built = compileToDshV4(saved, { sessionId: 'mimo-import', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(built.header, built.events);
  assert.equal(built.manifest.coverage.observedTurns, 3);
  assert.equal(built.manifest.activeContext.kind, 'native-resume');
  assert.ok(built.manifest.activeContext.estimatedTokens <= 512);
  assert.match(JSON.stringify(built.events), /EARLY_ARCHIVE/);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const events = sdk.validateStoredEvents(built.header, JSON.parse(JSON.stringify(built.events)));
    sdk.assertReleasedV4Relationships({ header: built.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const restored = JSON.stringify(new sdk.Session(built.header.id, events, built.header, 'restore').deriveMessages());
    assert.match(restored, /first issue.*Retained question.*result omitted.*RECENT_PUBLIC/);
    assert.doesNotMatch(restored, /EARLY_ARCHIVE|OLD_TOOL|PRIVATE_/);
  }
  add('queued', 9, { role: 'user' }, [text('PRIVATE_WAITING')]);
  db.prepare('INSERT INTO inbox VALUES(?,?,?,?)').run('selected', 'main', 'queued', 'accepted');
  const pending = await adapter.readSession(ref);
  assert.equal(pending.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(pending), /PRIVATE_WAITING/);
  assert.notEqual(pending.sourceHash, saved.sourceHash);

  db.prepare('UPDATE session SET revert=?').run(JSON.stringify({ messageID: 'msg_missing' }));
  await assert.rejects(adapter.readSession(ref), /MiMo Code.*revert/i);
});

test('MiMo Code legacy SQLite uses native part keys for a partial revert', async t => {
  const { database } = await fixture(t);
  const { db, path } = database('mimocode.db');
  db.exec(`CREATE TABLE session(id TEXT PRIMARY KEY,directory TEXT,title TEXT,time_created INTEGER,time_updated INTEGER,revert TEXT);
    CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,time_created INTEGER,data TEXT);
    CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,session_id TEXT,data TEXT);
    INSERT INTO session VALUES('demo','/work','Legacy SQLite',1,3,'{"messageID":"msg_2","partID":"prt_3"}');
    INSERT INTO message VALUES('msg_1','demo',1,'{"role":"user"}'),('msg_2','demo',2,'{"role":"assistant"}');
    INSERT INTO part VALUES('prt_1','msg_1','demo','{"type":"text","text":"Keep prompt"}'),
      ('prt_3','msg_2','demo','{"type":"text","text":"REVERTED_TEXT"}'),
      ('prt_2','msg_2','demo','{"type":"text","text":"Keep answer"}');`);
  const adapter = new MiMoCodeAdapter();
  const source = await adapter.readSession({ agentId: adapter.id, sessionId: 'demo', sourcePath: path });
  assert.equal(source.turns[0]?.steps[0]?.assistantText, 'Keep answer');
  assert.doesNotMatch(JSON.stringify(source), /REVERTED_/);
  assert.equal(source.activeContext, undefined);
});

test('MiMo Code reads beta inline parts without importing a second format or unrelated SQLite database', async t => {
  const { root, put, database } = await fixture(t);
  const { db, path } = database('mimocode-beta.db');
  db.exec(`CREATE TABLE session_v2(id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, fork_session_id TEXT);
    CREATE TABLE session_message(id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);
    CREATE TABLE session(id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER,time_updated INTEGER);
    CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,time_created INTEGER,data TEXT);
    CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,session_id TEXT,data TEXT);`);
  db.prepare('INSERT INTO session_v2 VALUES(?,?,?,?,?,?)').run('id', '/source', 'Sequenced title', t0, t0, 'parent');
  db.prepare('INSERT INTO session VALUES(?,?,?,?,?)').run('id', '/source', 'Legacy duplicate', t0, t0);
  db.prepare('INSERT INTO session_message VALUES(?,?,?,?,?,?)').run('u', 'id', 'user', 9, t0, JSON.stringify({ text: 'Visible beta prompt' }));
  db.prepare('INSERT INTO session_message VALUES(?,?,?,?,?,?)').run('a', 'id', 'assistant', 17, t0 - 10, JSON.stringify({
    content: [{ type: 'tool', id: 'call-1', name: 'shell', state: { status: 'completed', input: { command: 'exit 7' },
      metadata: { exit: 7 }, content: [{ type: 'text', text: 'Exited with code 7' }] } }],
  }));
  database('opencode.db');
  const adapter = new MiMoCodeAdapter();
  const { sessions, warning } = await adapter.discoverLocal([root]);
  assert.equal(warning, undefined);
  assert.deepEqual(sessions.map(s => [s.sourcePath, s.title, s.relation]), [[path, 'Sequenced title', 'fork']]);
  const data = await new MiMoCodeAdapter().readSession(sessions[0]!);
  assert.equal(data.activeContext, undefined);
  assert.equal(data.turns[0]?.steps[0]?.toolCalls[0]?.isError, true);
  assert.equal(data.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Exited with code 7');
  db.exec(`ALTER TABLE session_v2 ADD COLUMN revert TEXT;
    UPDATE session_v2 SET revert='{"messageID":"a"}' WHERE id='id'`);
  await assert.rejects(adapter.readSession(sessions[0]!), /MiMo Code.*revert/i);
  db.exec('UPDATE session_v2 SET revert=NULL');
  db.prepare('INSERT INTO session_message VALUES(?,?,?,?,?,?)').run('dup', 'id', 'user', 9, t0, '{"text":"Duplicate"}');
  await assert.rejects(adapter.readSession(sessions[0]!), /Ambiguous MiMo Code message order/);
});

test('MiMo Code discovers both legacy JSON layouts and verifies message, part and project ownership on cold read', async t => {
  const { root, put } = await fixture(t);
  const session = await put('storage/session_diff/proj/legacy.json', {
    id: 'legacy', projectID: 'proj', parentID: 'parent', directory: '/code/worktree/child', title: 'Old title',
    time: { created: t0, updated: t0 + 20 },
  });
  await put('storage/session/global/other.json', { id: 'other', directory: '/another', title: 'Index only' });
  await put('storage/project/proj.json', { id: 'proj', worktree: '/code/worktree', name: 'Native project' });
  await put('storage/message/legacy/u.json', { id: 'u', sessionID: 'legacy', role: 'user', time: { created: t0 } });
  const part = await put('storage/part/u/p.json', { id: 'p', sessionID: 'legacy', messageID: 'u', type: 'text', text: 'Legacy prompt' });
  const adapter = new MiMoCodeAdapter();
  const { sessions } = await adapter.discoverLocal([root, session, join(root, 'storage')]);
  assert.equal(sessions.length, 2);
  const ref = sessions.find(s => s.sessionId === 'legacy')!;
  assert.equal(ref.title, 'Old title');
  assert.equal(ref.project?.path, '/code/worktree');
  assert.equal(ref.workspacePath, '/code/worktree/child');
  assert.equal(sessions.find(s => s.sessionId === 'other')?.bodyAvailable, false);
  const before = await readFile(part);
  const data = await new MiMoCodeAdapter().readSession(ref);
  assert.equal(data.turns[0]?.userText, 'Legacy prompt');
  assert.equal(data.activeContext, undefined);
  assert.deepEqual(await readFile(part), before);
  await writeFile(part, JSON.stringify({ id: 'p', sessionID: 'different', messageID: 'u', type: 'text', text: 'Foreign' }));
  await assert.rejects(adapter.readSession(ref), /belongs to another message/);
});

test('MiMo Code JSON slices a verified legacy revert before archive and continuation', async t => {
  const { root, put } = await fixture(t);
  const meta = { id: 'legacy', projectID: 'proj', title: 'Legacy revert' };
  const path = await put('storage/session/proj/legacy.json', { ...meta, revert: { messageID: 'msg_2', partID: 'prt_2b' } });
  for (const [i, [id, role, texts]] of ([
    ['msg_1', 'user', ['Keep prompt']],
    ['msg_2', 'assistant', ['Keep answer', 'REVERTED_PART']],
    ['msg_3', 'user', ['REVERTED_PROMPT']],
  ] as const).entries()) {
    await put(`storage/message/legacy/${id}.json`, { id, role, sessionID: 'legacy', time: { created: t0 + i } });
    for (const [j, text] of texts.entries()) {
      const part = `prt_${i + 1}${j ? 'b' : 'a'}`;
      await put(`storage/part/${id}/${part}.json`, { id: part, sessionID: 'legacy', messageID: id, type: 'text', text });
    }
  }
  const ref = { agentId: 'mimocode', sessionId: 'legacy', sourcePath: path };
  const adapter = new MiMoCodeAdapter(), source = await adapter.readSession(ref);
  assert.equal(source.activeContext, undefined);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Keep prompt']);
  assert.equal(source.turns[0]?.steps[0]?.assistantText, 'Keep answer');
  assert.doesNotMatch(JSON.stringify(source), /REVERTED_/);
  for (const mode of ['full-fidelity', 'resume-lite'] as const) {
    const { header, events, manifest } = compileToDshV4(source, { mode, sessionId: mode, cwd: root });
    validateDshV4Events(header, events);
    assert.equal(manifest.coverage.observedTurns, 1);
    assert.doesNotMatch(JSON.stringify(events), /REVERTED_/);
  }
  await writeFile(path, JSON.stringify({ ...meta, revert: { messageID: 'msg_2', partID: 'prt_missing' } }));
  await assert.rejects(adapter.readSession(ref), /MiMo Code.*revert/i);
});
