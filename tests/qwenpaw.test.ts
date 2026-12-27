import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { QwenPawAdapter } from '../src/adapters/qwenpaw.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const time = '2026-03-15T10:00:00Z';
const text = (value: string) => ({ type: 'text', text: value });
const message = (role: string, ...content: object[]) => ({ role, content, timestamp: time });
const legacy = (...messages: object[]) => ({ agent: { memory: { content: messages.map(msg => [msg, []]) },
  _sys_prompt: 'PRIVATE_STATE' } });

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'qwenpaw-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspaces', 'default');
  const put = async (name: string, value: object, ws = workspace) => {
    const path = join(ws, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(value));
    return path;
  };
  return { root, workspace, put };
}

test('QwenPaw discovers legacy namespaces and registry titles without importing synthetic messages or tool results as user turns', async t => {
  const { root, workspace, put } = await fixture(t);
  const json = await put('sessions/person@example.com_session.json', legacy(
    { ...message('user', text('PRIVATE_MODEL_HINT')), metadata: { qwenpaw_original_user_content: [text('Actual question')] } },
    { ...message('user', text('PRIVATE_SYNTHETIC')), metadata: { qwenpaw_tag: 'loop_continuation' } },
    message('assistant', { type: 'thinking', thinking: 'PRIVATE_THINKING' },
      { type: 'tool_use', id: 'call1', name: 'read_file', raw_input: '{"file_path":"notes.md"}' }),
    message('system', text('PRIVATE_SYSTEM'), { type: 'tool_result', id: 'call1', name: 'read_file', output: [text('Result')] }),
    message('assistant', text('Final answer')),
  ));
  const console = await put('sessions/console/shared.json', legacy(message('user', text('Console question'))));
  const flat = await put('sessions/shared.json', legacy(message('user', text('Root question'))));
  const empty = await put('sessions/empty.json', legacy());
  await put('sessions/.archive/ignore.json', legacy(message('user', text('Ignored'))));
  await put('chats.json', { version: 1, chats: [{
    id: 'desktop-chat', session_id: 'session', user_id: 'person@example.com', channel: 'wechat', name: 'Renamed',
    created_at: time,
  }] });
  const adapter = new QwenPawAdapter();
  assert.ok(new AdapterRegistry().get('qwenpaw') instanceof QwenPawAdapter);
  const { sessions, warning } = await adapter.discoverLocal([root, workspace, json]);
  assert.equal(warning, undefined);
  assert.equal(sessions.length, 4);
  const find = (path: string) => sessions.find(s => s.sourcePath === path)!;
  assert.notEqual(find(console).sessionId, find(flat).sessionId);
  assert.equal(find(empty).bodyAvailable, false);
  assert.equal(find(json).title, 'Renamed');
  assert.equal(find(json).project?.path, workspace);
  assert.equal(find(json).workspacePath, undefined);
  const original = await readFile(json);
  const source = await new QwenPawAdapter().readSession(find(json));
  assert.equal(source.title, 'Renamed');
  assert.equal(source.activeContext, undefined);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Actual question']);
  assert.equal(source.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Result');
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  assert.deepEqual(await readFile(json), original);
  await assert.rejects(adapter.readSession({ ...find(console), sourcePath: flat }), /Invalid QwenPaw session reference/);
});

test('QwenPaw v2 keeps the visible transcript separate from its hash-verified current context', async t => {
  const { root, workspace, put } = await fixture(t);
  const path = join(workspace, 'transcripts', 'native-chat.db');
  await mkdir(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    PRAGMA application_id=0x51504345; PRAGMA user_version=1;
    CREATE TABLE transcript_sessions(session_id TEXT,storage_id TEXT,user_id TEXT,channel TEXT);
    CREATE TABLE transcript_turns(session_id TEXT,turn_seq INTEGER,turn_id TEXT,status TEXT,replaces_turn_id TEXT,created_at TEXT,finished_at TEXT);
    CREATE TABLE transcript_messages(session_id TEXT,turn_id TEXT,message_id TEXT,ordinal INTEGER,role TEXT,envelope_json TEXT,
      superseded_at TEXT,created_at TEXT,finished_at TEXT);
    CREATE TABLE transcript_blocks(session_id TEXT,message_id TEXT,ordinal INTEGER,kind TEXT,content_hash TEXT,byte_length INTEGER,payload_json TEXT);
    CREATE TABLE event_log(seq INTEGER,turn_id TEXT,event_type TEXT);
    CREATE TABLE projection_watermarks(projector_name TEXT,projector_version INTEGER,last_event_seq INTEGER);
    CREATE TABLE current_context_revision(session_id TEXT,revision_id TEXT);
    CREATE TABLE context_revisions(session_id TEXT,revision_id TEXT,kind TEXT);
    CREATE TABLE revision_components(session_id TEXT,revision_id TEXT,component_key TEXT,content_hash TEXT);
    CREATE TABLE context_nodes(node_hash TEXT,parent_node_hash TEXT,item_hash TEXT,length INTEGER);
    CREATE TABLE content_objects(content_hash TEXT,codec TEXT,payload BLOB,byte_length INTEGER);`);
  db.prepare('INSERT INTO transcript_sessions VALUES(?,?,?,?)').run('session', 'native-chat', 'session', 'console');
  const turn = (id: string, seq: number, status: string, replaces: string | null = null) =>
    db.prepare('INSERT INTO transcript_turns VALUES(?,?,?,?,?,?,?)').run('session', seq, id, status, replaces, time, time);
  const record = (id: string, turnId: string, order: number, role: string, parts: object[], type = 'message', superseded = false) => {
    db.prepare('INSERT INTO transcript_messages VALUES(?,?,?,?,?,?,?,?,?)')
      .run('session', turnId, id, order, role, JSON.stringify({ id, role, type, status: 'completed' }), superseded ? time : null, time, time);
    parts.forEach((part, i) => {
      const payload = JSON.stringify(part);
      db.prepare('INSERT INTO transcript_blocks VALUES(?,?,?,?,?,?,?)')
        .run('session', id, i, (part as { type: string }).type, hash(payload), Buffer.byteLength(payload), payload);
    });
  };
  turn('old', 1, 'completed');
  turn('superseded', 2, 'completed');
  turn('recent', 3, 'completed', 'superseded');
  const long = `ARCHIVE_ONLY ${'saved dialogue '.repeat(1800)}`;
  record('u1', 'old', 0, 'user', [text(long)]);
  record('a1', 'old', 1, 'assistant', [text('Old answer')]);
  record('u2', 'superseded', 0, 'user', [text('PRIVATE_REPLACED')]);
  record('u3', 'recent', 0, 'user', [text('LATEST_QUESTION')]);
  record('call', 'recent', 1, 'assistant', [{ type: 'data', data: { call_id: 'tool', name: 'inspect', arguments: '{}' } }], 'plugin_call');
  record('out', 'recent', 2, 'system', [{ type: 'data',
    data: { call_id: 'tool', name: 'inspect', output: JSON.stringify([text('Tool evidence')]) } }], 'plugin_call_output');
  record('a3', 'recent', 3, 'assistant', [text('LATEST_ANSWER')]);
  record('discarded', 'recent', 4, 'assistant', [text('PRIVATE_SUPERSEDED')], 'message', true);
  db.exec(`INSERT INTO event_log VALUES(1,'recent','turn.completed');
    INSERT INTO projection_watermarks VALUES('conversation',1,1);
    INSERT INTO current_context_revision VALUES('session','rev');
    INSERT INTO context_revisions VALUES('session','rev','turn_commit');`);
  const content = (codec: string, value: object) => {
    const payload = JSON.stringify(value), data = Buffer.from(payload), id = hash(`${codec}\0${payload}`);
    db.prepare('INSERT INTO content_objects VALUES(?,?,?,?)').run(id, codec, data, data.length);
    return id;
  };
  let head: string | null = null;
  const snapshot = [
    { ...message('user', text('PRIVATE_SCROLL')), metadata: { qwenpaw_tag: 'scroll_memory' } },
    message('user', text('LATEST_QUESTION')),
    message('assistant', { type: 'tool_call', id: 'tool', name: 'inspect', input: {} }),
    message('system', { type: 'tool_result', id: 'tool', name: 'inspect', output: '[folded output]' }),
    message('assistant', text('LATEST_ANSWER')),
  ];
  for (const [i, msg] of snapshot.entries()) {
    const item = content('context-item-v1', msg), length = i + 1;
    const node: string = hash(`context-node-v1\0${JSON.stringify({ item, length, parent: head })}`);
    db.prepare('INSERT INTO context_nodes VALUES(?,?,?,?)').run(node, head, item, length);
    head = node;
  }
  const refHash = content('context-ref-v1', { head, length: snapshot.length });
  db.prepare('INSERT INTO revision_components VALUES(?,?,?,?)').run('session', 'rev', 'agent.state.context', refHash);
  await put('chats.json', { version: 1, chats: [{ id: 'ui-id', storage_id: 'native-chat', session_id: 'session', user_id: '',
    channel: 'console', name: 'Native title', parent_chat_id: 'parent', archived_at: time }] });
  await put('sessions/console/session.json', legacy(message('user', text('PRIVATE_STALE_LEGACY'))));
  const adapter = new QwenPawAdapter();
  const { sessions, warning } = await adapter.discoverLocal([root]);
  assert.equal(warning, undefined);
  assert.equal(sessions.length, 1);
  const ref = sessions[0]!;
  assert.equal(ref.title, 'Native title');
  assert.equal(ref.archived, true);
  const wal = await readFile(`${path}-wal`);
  const source = await new QwenPawAdapter().readSession(ref);
  assert.equal(source.parentSessionId, 'parent');
  assert.equal(source.relation, 'fork');
  assert.equal(source.activeContext?.kind, 'native-resume');
  assert.deepEqual(source.turns.map(turn => turn.userText), [long, 'LATEST_QUESTION']);
  assert.equal(source.turns[1]?.steps[0]?.toolCalls[0]?.resultText, 'Tool evidence');
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  assert.deepEqual(await readFile(`${path}-wal`), wal);
  const compiled = compileToDshV4(source, { sessionId: 'qwenpaw-import', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.coverage.observedTurns, 2);
  assert.equal(compiled.manifest.activeContext.kind, 'native-resume');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
  assert.match(JSON.stringify(compiled.events), /ARCHIVE_ONLY/);
  assert.match(JSON.stringify(compiled.events), /Tool evidence/);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const events = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
    sdk.assertReleasedV4Relationships({ header: compiled.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const restored = JSON.stringify(new sdk.Session(compiled.header.id, events, compiled.header, 'restore').deriveMessages());
    assert.match(restored, /LATEST_QUESTION.*folded output.*LATEST_ANSWER/);
    assert.doesNotMatch(restored, /ARCHIVE_ONLY|PRIVATE_|Tool evidence/);
  }
  turn('live', 4, 'running');
  record('live-u', 'live', 0, 'user', [text('Running user question')]);
  record('live-a', 'live', 1, 'assistant', [text('PRIVATE_STREAMING')]);
  const running = await adapter.readSession(ref);
  assert.equal(running.activeContext, undefined);
  assert.equal(running.turns.at(-1)?.userText, 'Running user question');
  assert.doesNotMatch(JSON.stringify(running), /PRIVATE_/);
  db.exec("DELETE FROM transcript_turns WHERE turn_id='live'");
  db.prepare('UPDATE content_objects SET payload=? WHERE content_hash=?').run(Buffer.from('{}'), refHash);
  const corrupt = await adapter.readSession(ref);
  assert.equal(corrupt.activeContext, undefined);
  assert.deepEqual(corrupt.turns, source.turns);
  db.exec("INSERT INTO event_log VALUES(2,'recent','turn.completed')");
  await assert.rejects(adapter.readSession(ref), /projection is not current/);
});
