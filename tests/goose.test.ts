import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { GooseAdapter } from '../src/adapters/goose.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const text = (text: string, audience?: string[]) => ({ type: 'text', text, ...(audience ? { annotations: { audience } } : {}) });
const vis = (userVisible = true, agentVisible = true) => ({ userVisible, agentVisible });

test('Goose SQLite uses native projects, archive flags, WAL rows and independent visibility for continuation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-goose-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = join(root, 'data', 'sessions'), path = join(store, 'sessions.db');
  await mkdir(store, { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE sessions (id TEXT PRIMARY KEY, working_dir TEXT, name TEXT, description TEXT, session_type TEXT,
        created_at TEXT, updated_at TEXT, project_id TEXT, parent_session_id TEXT, archived_at TEXT);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content_json TEXT,
        created_timestamp INTEGER, metadata_json TEXT);`);
    const addSession = db.prepare('INSERT INTO sessions VALUES(?,?,?,?,?,?,?,?,?,?)');
    for (const [id, project, parent, archived, type] of [
      ['a', 'project-a', null, '2026-12-03 08:01:00', 'user'], ['b', 'project-b', 'a', null, 'sub_agent'],
      ['empty', 'project-b', null, null, 'user'], ['hidden', null, null, null, 'hidden'],
      ['tool-only', 'project-a', null, null, 'user'],
    ] as const) addSession.run(id, root, `Title ${id}`, 'Stale description', type, '2026-12-03 08:00:00',
      '2026-12-03 08:02:00', project, parent, archived);
    const insert = db.prepare('INSERT INTO messages(session_id,role,content_json,created_timestamp,metadata_json) VALUES(?,?,?,?,?)');
    const put = (role: string, blocks: unknown[], metadata: Record<string, unknown> = vis(), sessionId = 'a') =>
      insert.run(sessionId, role, JSON.stringify(blocks), 1796284800, JSON.stringify(metadata));
    put('user', [text('Early public prompt')], vis(true, false));
    put('assistant', [text('Earlier public answer '.repeat(2300))], vis(true, false));
    put('user', [text('Reissued task')], vis(true, false));
    put('user', [text('Discarded old summary')], { ...vis(false, false), compactionSummary: true });
    put('user', [text('Current Goose summary')], { ...vis(false, true), compactionSummary: true });
    put('assistant', [text('PRIVATE_AGENT_INSTRUCTIONS')], vis(false, true));
    put('user', [text('Reissued task')], vis(false, true));
    put('user', [text('PRIVATE_TURN_CONTEXT')], { ...vis(false, true), turnContext: true });
    put('assistant', [
      text('Visible prelude'), text('ARCHIVE_ONLY', ['user']), text('PRIVATE_ASSISTANT_AUDIENCE', ['assistant']),
      { type: 'thinking', thinking: 'PRIVATE_THINKING' },
      { type: 'toolRequest', id: 'c1', toolCall: { status: 'success', value: { name: 'read_file', arguments: { path: 'README.md' } } } },
    ]);
    put('user', [{ type: 'toolResponse', id: 'c1', toolResult: { status: 'success', value: {
      content: [text('Shared tool output'), text('PRIVATE_TOOL_AUDIENCE', ['assistant'])], isError: false,
    } } }]);
    put('assistant', [text('After tool')]);
    put('user', [text('Latest question')]);
    put('assistant', [text('Latest answer')]);
    put('user', [text('Other session')], vis(), 'b');
    put('user', [text('PRIVATE_TOOL_WRAPPER'), { type: 'toolResponse', id: 'foreign',
      toolResult: { status: 'success', value: { content: [text('Tool-only result')] } } }], vis(), 'tool-only');
    const before = await Promise.all([readFile(path), readFile(`${path}-wal`)]);
    const adapter = new AdapterRegistry().get('goose')!;
    assert.ok(adapter);
    const roots = (await adapter.detect([root, store])).roots;
    const { sessions } = await adapter.discoverLocal!(roots);
    assert.deepEqual(sessions.map(s => s.sessionId).sort(), ['a', 'b', 'empty', 'tool-only']);
    const a = sessions.find(s => s.sessionId === 'a')!, b = sessions.find(s => s.sessionId === 'b')!;
    assert.notEqual(a.project?.id, b.project?.id);
    assert.equal(a.projectSource, 'native');
    assert.equal(a.archived, true);
    assert.equal(b.parentSessionId, 'a');
    assert.equal(sessions.find(s => s.sessionId === 'empty')?.bodyAvailable, false);
    const toolOnly = sessions.find(s => s.sessionId === 'tool-only')!;
    assert.equal(toolOnly.bodyAvailable, false);
    await assert.rejects(adapter.readSession(toolOnly), /no readable public requests/);
    const source = await adapter.readSession(a);
    assert.equal(source.createdAt, Date.parse('2026-12-03T08:00:00Z'));
    assert.equal(source.title, 'Title a');
    assert.deepEqual(source.turns.map(turn => turn.userText), ['Early public prompt', 'Reissued task', 'Latest question']);
    assert.equal(source.turns[1]?.steps[0]?.toolCalls[0]?.resultText, 'Shared tool output');
    assert.match(JSON.stringify(source.turns), /ARCHIVE_ONLY/);
    assert.equal(source.activeContext?.kind, 'native-resume');
    const current = /Current Goose summary.*Reissued task.*Visible prelude.*Shared tool output.*After tool.*Latest question.*Latest answer/;
    const hidden = /Early public prompt|Discarded old summary|ARCHIVE_ONLY|PRIVATE_/;
    assert.match(JSON.stringify(source.activeContext), current);
    assert.doesNotMatch(JSON.stringify(source.activeContext), hidden);
    const dsh = compileToDshV4(source, { sessionId: 'imported-goose', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
    validateDshV4Events(dsh.header, dsh.events);
    assert.equal(dsh.manifest.coverage.observedTurns, 3);
    assert.equal(dsh.manifest.activeContext.kind, 'native-resume');
    if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
      const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
        ...await import(process.env.DSH_FORMAT_MODULE) };
      const stored = sdk.validateStoredEvents(dsh.header, JSON.parse(JSON.stringify(dsh.events)));
      sdk.assertReleasedV4Relationships({ header: dsh.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
      const messages = JSON.stringify(new sdk.Session(dsh.header.id, stored, dsh.header, 'restore').deriveMessages());
      assert.match(messages, current);
      assert.doesNotMatch(messages, hidden);
    }
    const large = 'Long active reply '.repeat(1300);
    assert.deepEqual(await Promise.all([readFile(path), readFile(`${path}-wal`)]), before);
    put('assistant', [text(large)]);
    const bounded = compileToDshV4(await adapter.readSession(a), { sessionId: 'bounded-goose', cwd: root,
      mode: 'full-fidelity', budget: { nativeMaxTokens: 256 } });
    assert.equal(bounded.manifest.activeContext.excerptFrom, 'source-window');
    assert.ok(bounded.manifest.activeContext.estimatedTokens <= 256);
    assert.equal(bounded.manifest.coverage.observedTurns, 3);
    db.prepare('UPDATE messages SET metadata_json=NULL WHERE session_id=? AND id=1').run('a');
    assert.equal((await adapter.readSession(a)).activeContext, undefined);
    db.prepare('UPDATE messages SET metadata_json=? WHERE session_id=? AND id=1').run('{"userVisible":true,"agentVisible":"false"}', 'a');
    await assert.rejects(adapter.readSession(a), /visibility/);
  } finally { db.close(); }
});

test('Goose legacy JSONL reads only its recorded archive and does not infer a model window', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-goose-legacy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = join(root, 'sessions');
  await mkdir(store);
  const path = join(store, '20240101_120000.jsonl');
  const body = [
    { description: 'Legacy title', working_dir: root, created_at: '2024-01-01T12:00:00Z' },
    { id: 'user', role: 'user', created: 1704110400, content: [text('Legacy request')] },
    { id: 'assistant', role: 'assistant', created: 1704110401, content: [text('Legacy answer')] },
  ].map(row => JSON.stringify(row)).join('\n') + '\n';
  await writeFile(path, body);
  await writeFile(join(store, 'unrelated.jsonl'), '{"title":"Not a Goose transcript"}\n');
  const adapter = new AdapterRegistry().get('goose')!;
  const discovered = (await adapter.discoverLocal!((await adapter.detect([root])).roots)).sessions;
  assert.deepEqual(discovered.map(s => s.sessionId), ['20240101_120000']);
  const source = await adapter.readSession(discovered[0]!);
  assert.equal(source.title, 'Legacy title');
  assert.equal(source.activeContext, undefined);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Legacy request']);
  assert.equal(source.turns[0]?.steps[0]?.assistantText, 'Legacy answer');
  assert.equal(await readFile(path, 'utf8'), body);
  await writeFile(path, body + '{broken\n');
  await assert.rejects(adapter.readSession(discovered[0]!), /malformed/);
});

test('Goose offline export uses the native identity, not the filename, and filters non-prompt user records', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'goose-export-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'renamed download.json'), copy = join(root, 'another export.json');
  const row = (role: string, content: unknown[], metadata = vis()) => ({ role, content, metadata, created: 1700000000 });
  const conversation = [
    row('user', [text('Original request')]),
    row('assistant', [{ type: 'toolRequest', id: 'call', toolCall: { status: 'success', value: { name: 'inspect', arguments: {} } } }]),
    row('user', [text('PRIVATE_TOOL_WRAPPER'), { type: 'toolResponse', id: 'call',
      toolResult: { status: 'success', value: { content: [text('Public result')] } } }]),
    row('user', [text('PRIVATE_ACTION'), { type: 'actionRequired', data: {} }]),
    row('assistant', [text('PRIVATE_MODEL')], vis(false, true)),
    row('assistant', [text('Public answer')]),
  ];
  const value = { id: 'natively-owned', name: 'Native title', working_dir: '/other/machine', project_id: 'project-1',
    session_type: 'sub_agent', parent_session_id: 'parent', archived_at: '2026-12-03T00:00:00Z',
    created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-03T00:00:00Z',
    conversation, message_count: conversation.length - 1, recipe: { instructions: 'PRIVATE_RECIPE' },
  };
  await writeFile(path, JSON.stringify(value));
  await writeFile(copy, JSON.stringify(value));
  const a = new GooseAdapter();
  assert.deepEqual((await a.discoverLocal([root])).sessions, []);
  const { sessions, warning } = await a.discoverLocal([path, copy]);
  assert.equal(warning, undefined);
  assert.equal(sessions.length, 2);
  assert.notEqual(sessions[0]?.project?.id, sessions[1]?.project?.id);
  const ref = sessions[0]!;
  assert.equal(ref.sessionId, value.id);
  assert.equal(ref.title, value.name);
  assert.equal(ref.archived, true);
  assert.equal(ref.workspacePath, undefined);
  assert.equal(ref.parentSessionId, 'parent');
  const source = await new GooseAdapter().readSession(ref);
  assert.equal(source.originalCwd, undefined);
  assert.equal(source.activeContext, undefined);
  assert.equal(source.relation, 'subagent');
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Original request']);
  assert.equal(source.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Public result');
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  const dsh = compileToDshV4(source, { mode: 'full-fidelity', sessionId: 'goose-export', cwd: root, budget: { nativeMaxTokens: 512 } });
  await readback(dsh);
  assert.equal(dsh.manifest.coverage.observedTurns, 1);
  assert.ok(dsh.manifest.activeContext.estimatedTokens <= 512);
  await assert.rejects(a.readSession({ ...ref, sourcePath: copy }), /source identity/);
  await writeFile(path, JSON.stringify({ ...value, message_count: conversation.length + 1 }));
  await assert.rejects(a.readSession(ref), /visible message count does not match/);
});

async function readback(dsh: ReturnType<typeof compileToDshV4>) {
  validateDshV4Events(dsh.header, dsh.events);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(dsh.header, JSON.parse(JSON.stringify(dsh.events)));
    sdk.assertReleasedV4Relationships({ header: dsh.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    assert.ok(new sdk.Session(dsh.header.id, stored, dsh.header, 'restore').deriveMessages().length);
  }
}

test('Goose public SQLite keeps the observed subagent and pairs the public tool result',
  { skip: !process.env.GOOSE_PUBLIC_DB }, async () => {
    const path = process.env.GOOSE_PUBLIC_DB!, before = await readFile(path);
    const { sessions, warning } = await new GooseAdapter().discoverLocal([path]);
    assert.equal(warning, undefined);
    assert.equal(sessions.length, 1);
    const ref = sessions[0]!;
    assert.equal(ref.title, 'Auth review');
    assert.equal(ref.relation, 'subagent');
    assert.equal(ref.parentSessionId, 'parent');
    assert.equal(ref.bodyAvailable, true);
    const source = await new GooseAdapter().readSession(ref);
    assert.equal(source.activeContext, undefined);
    assert.equal(source.turns.length, 1);
    const calls = source.turns.flatMap(turn => turn.steps.flatMap(step => step.toolCalls));
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.name, 'Read');
    assert.ok(calls[0]?.resultText);
    const dsh = compileToDshV4(source, { mode: 'full-fidelity', sessionId: 'goose-public', cwd: '/tmp',
      budget: { nativeMaxTokens: 512 } });
    await readback(dsh);
    assert.equal(dsh.manifest.coverage.importedSpan, 'all-observed');
    assert.ok(dsh.manifest.activeContext.estimatedTokens <= 512);
    assert.deepEqual(await readFile(path), before);
  });
