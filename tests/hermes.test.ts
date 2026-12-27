import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { HermesAdapter } from '../src/adapters/hermes.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

test('Hermes explicit JSON and bundled JSONL preserve public history, not undone rows or model state', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-hermes-export-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const single = join(root, 'download.json'), bundle = join(root, 'sessions.jsonl');
  const first = 'session-one', second = 'session-two';
  const m = (id: number, role: string, content: unknown, extra: object = {}) => ({
    id, session_id: first, role, content, timestamp: 1780000000 + id, active: 1, compacted: 0, ...extra,
  });
  const record = { id: first, title: 'Native exported title', started_at: 1780000000, source: 'cli',
    cwd: '/remote/work', profile_name: 'work', parent_session_id: 'old-root', _branched_from: 'old-root',
    messages: [
      m(1, 'user', `ARCHIVE_FIRST ${'Old history '.repeat(1500)}`, { active: 0, compacted: 1 }),
      m(2, 'user', 'UNDONE', { active: 0 }),
      m(3, 'user', 'PRIVATE_MODEL', { display_metadata: { model_only: true } }),
      m(4, 'user', 'Recent prompt'),
      m(5, 'assistant', null, { tool_calls: [{ id: 'read', type: 'function', function: { name: 'inspect', arguments: '{}' } }] }),
      m(6, 'tool', 'Recorded output', { tool_call_id: 'read' }),
      m(7, 'assistant', 'Answer', { api_content: 'PRIVATE_PROVIDER', reasoning: 'PRIVATE_REASONING' }),
    ] };
  const next = { ...record, id: second, title: 'Second session', messages: [
    m(11, 'user', 'Other session prompt', { session_id: second }),
  ] };
  await writeFile(single, JSON.stringify(record, null, 2));
  const writeBundle = (...rows: object[]) => writeFile(bundle, `${rows.map(row => JSON.stringify(row)).join('\n')}\n`);
  await writeBundle(record, next);
  const a = new HermesAdapter();
  assert.deepEqual((await a.discoverLocal([root])).sessions, []);
  const { sessions, warning } = await a.discoverLocal([single, bundle]);
  assert.equal(warning, undefined);
  assert.equal(sessions.length, 3);
  const select = (path: string, id: string) => sessions.find(row => row.sourcePath === path && row.sessionId === id)!;
  const ref = select(bundle, first);
  assert.equal(ref.title, 'Native exported title');
  assert.equal(ref.relation, 'fork');
  assert.equal(ref.workspacePath, undefined);
  assert.equal(ref.project?.id, select(bundle, second).project?.id);
  assert.notEqual(ref.project?.id, select(single, first).project?.id);
  const source = await new HermesAdapter().readSession(ref);
  assert.equal(source.originalCwd, undefined);
  assert.equal(source.activeContext, undefined);
  assert.equal(source.turns.length, 2);
  assert.equal(source.turns[1]?.steps[0]?.toolCalls[0]?.resultText, 'Recorded output');
  assert.doesNotMatch(JSON.stringify(source), /UNDONE|PRIVATE_|Other session prompt/);
  assert.deepEqual((await a.readSession(select(single, first))).turns, source.turns);
  const compiled = compileToDshV4(source, { mode: 'full-fidelity', sessionId: 'hermes-export', cwd: root,
    budget: { nativeMaxTokens: 512 } });
  await verifyReadback(compiled);
  assert.equal(compiled.manifest.coverage.importedSpan, 'all-observed');
  assert.equal(compiled.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
  await writeBundle(record, record);
  await assert.rejects(a.readSession(ref), /duplicate Hermes export session identity/);
  await writeBundle({ ...record, messages: [m(1, 'user', 'Wrong owner', { session_id: second })] }, next);
  await assert.rejects(a.readSession(ref), /order, state, or ownership/);
  await writeBundle(record, { session_id: second, role: 'user', text: 'Prompt-only record' });
  assert.equal((await a.discoverLocal([bundle])).sessions.length, 0);
  await writeFile(bundle, `${JSON.stringify(record)}\n{broken\n`);
  await assert.rejects(a.readSession(ref), /no partial history/);
});

async function verifyReadback(result: ReturnType<typeof compileToDshV4>) {
  validateDshV4Events(result.header, result.events);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(result.header, JSON.parse(JSON.stringify(result.events)));
    sdk.assertReleasedV4Relationships({ header: result.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    assert.ok(new sdk.Session(result.header.id, stored, result.header, 'restore').deriveMessages().length);
  }
}

test('Hermes 0.20.6 public native capture preserves its observed prompts and closed tool calls',
  { skip: !process.env.HERMES_PUBLIC_DB }, async () => {
    const path = process.env.HERMES_PUBLIC_DB!, before = await readFile(path);
    const adapter = new HermesAdapter(), { sessions, warning } = await adapter.discoverLocal([path]);
    assert.equal(warning, undefined);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]?.bodyAvailable, true);
    const source = await new HermesAdapter().readSession(sessions[0]!);
    assert.equal(source.turns.length, 4);
    assert.equal(source.turns.flatMap(t => t.steps.flatMap(s => s.toolCalls)).filter(call => call.resultText !== undefined).length, 2);
    const result = compileToDshV4(source, { mode: 'full-fidelity', sessionId: 'hermes-public', cwd: '/tmp',
      budget: { nativeMaxTokens: 512 } });
    await verifyReadback(result);
    assert.equal(result.manifest.coverage.importedSpan, 'all-observed');
    assert.ok(result.manifest.activeContext.estimatedTokens <= 512);
    assert.deepEqual(await readFile(path), before);
  });

test('Hermes discovers profiles and separates compacted archive, explicit forks and live continuation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-hermes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = join(root, 'profiles', 'work'), path = join(store, 'state.db');
  await mkdir(store, { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, parent_session_id TEXT, started_at REAL,
        ended_at REAL, end_reason TEXT, model_config TEXT, title TEXT, cwd TEXT, archived INTEGER, hidden INTEGER);
      CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, timestamp REAL,
        active INTEGER, compacted INTEGER, _compressed_summary INTEGER, message_uid TEXT,
        display_kind TEXT, display_metadata TEXT, tool_call_id TEXT, tool_calls TEXT, api_content TEXT);`);
    const session = db.prepare('INSERT INTO sessions VALUES(?,?,?,?,?,?,?,?,?,0,0)');
    session.run('root', 'cli', null, 1796280000, 1796280020, 'compression', '{}', 'Native title', root);
    session.run('tip', 'cli', 'root', 1796280020, null, null, '{}', null, root);
    session.run('branch', 'cli', 'root', 1796280027, null, null, '{"_branched_from":"root"}', 'Separate fork', root);
    const row = db.prepare('INSERT INTO messages VALUES(NULL,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    const put = (id: string, role: string, content: string, stamp: number, options: {
      active?: number; compacted?: number; summary?: number; uid?: string; kind?: string; meta?: string; call?: string; calls?: string;
    } = {}) => row.run(id, role, content, 1796280000 + stamp, options.active ?? 1, options.compacted ?? 0, options.summary ?? 0,
      options.uid ?? null, options.kind ?? null, options.meta ?? null, options.call ?? null, options.calls ?? null, 'PRIVATE_API_SIDECAR');
    put('root', 'user', 'Old prompt', 1, { active: 0, compacted: 1, uid: 'old' });
    put('root', 'assistant', 'Old reply '.repeat(2000), 2, { active: 0, compacted: 1, uid: 'old-reply' });
    put('root', 'user', 'Was rewound', 3, { active: 0, compacted: 1, uid: 'gone' });
    put('root', 'user', 'Retained prompt', 4, { active: 0, compacted: 1, uid: 'keep' });
    put('tip', 'user', '[CONTEXT SUMMARY]:\nSaved Hermes summary\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---', 5, { summary: 1, kind: 'hidden' });
    put('tip', 'user', 'Retained prompt', 4, { uid: 'keep' });
    put('tip', 'user', 'Was rewound', 3, { active: 0, uid: 'gone' });
    put('tip', 'user', 'PRIVATE_CONTEXT', 6, { meta: '{"model_only":true}' });
    put('tip', 'assistant', 'Tool step', 7, { calls: '[{"id":"one","type":"function","function":{"name":"read_file","arguments":"{}"}}]' });
    put('tip', 'tool', 'Tool result', 8, { call: 'one' });
    put('tip', 'assistant', 'Public result', 9);
    put('tip', 'user', '\0json:[{"type":"text","text":"Final structured prompt"}]', 10, { uid: 'last' });
    put('tip', 'user', 'Review the conversation above and consider saving to memory PRIVATE_REVIEW', 11);
    put('tip', 'assistant', 'PRIVATE_CURATOR_REPLY', 12);
    put('branch', 'user', 'Branch question', 10);
    const before = await Promise.all([readFile(path), readFile(`${path}-wal`)]);
    const adapter = new AdapterRegistry().get('hermes')!;
    assert.ok(adapter);
    const detection = await adapter.detect([root, store]);
    const { sessions } = await adapter.discoverLocal!(detection.roots);
    assert.deepEqual(sessions.map(s => s.sessionId).sort(), ['branch', 'root']);
    const rootRef = sessions.find(s => s.sessionId === 'root')!;
    assert.equal(rootRef.segmentCount, 2);
    assert.equal(rootRef.title, 'Native title');
    assert.equal(rootRef.workspacePath, root);
    assert.equal(sessions.find(s => s.sessionId === 'branch')?.relation, 'fork');
    const source = await adapter.readSession(rootRef);
    assert.deepEqual(source.turns.map(turn => turn.userText), ['Old prompt', 'Retained prompt', 'Final structured prompt']);
    assert.equal(source.turns[1]?.steps[0]?.toolCalls[0]?.resultText, 'Tool result');
    assert.equal(source.activeContext?.kind, 'native-resume');
    const wanted = /Saved Hermes summary.*Retained prompt.*Tool step.*Tool result.*Public result/;
    assert.match(JSON.stringify(source.activeContext), wanted);
    assert.doesNotMatch(JSON.stringify(source), /PRIVATE_|Was rewound|Branch question/);
    assert.doesNotMatch(JSON.stringify(source.activeContext), /Old prompt|Old reply/);
    const result = compileToDshV4(source, { sessionId: 'imported-hermes', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
    validateDshV4Events(result.header, result.events);
    assert.equal(result.manifest.coverage.observedTurns, 3);
    assert.equal(result.manifest.activeContext.kind, 'native-resume');
    if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
      const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
        ...await import(process.env.DSH_FORMAT_MODULE) };
      const stored = sdk.validateStoredEvents(result.header, JSON.parse(JSON.stringify(result.events)));
      sdk.assertReleasedV4Relationships({ header: result.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
      const messages = JSON.stringify(new sdk.Session(result.header.id, stored, result.header, 'restore').deriveMessages());
      assert.match(messages, wanted);
      assert.doesNotMatch(messages, /Old prompt|Old reply|Was rewound|PRIVATE_/);
    }
    assert.deepEqual(await Promise.all([readFile(path), readFile(`${path}-wal`)]), before);
    session.run('composite', 'cli', null, 1796280090, null, null, '{}', 'A handoff carrier', root);
    put('composite', 'user', '[CONTEXT SUMMARY]:\nCarry background\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\n\nFresh human question', 91,
      { summary: 1, kind: 'hidden' });
    const carrier = (await adapter.discoverLocal!(detection.roots)).sessions.find(s => s.sessionId === 'composite')!;
    assert.equal(carrier.bodyAvailable, true);
    const composite = await adapter.readSession(carrier);
    assert.deepEqual(composite.turns.map(turn => turn.userText), ['Fresh human question']);
    assert.equal(composite.compactions[0]?.summaryText, 'Carry background');
    session.run('uncertain', 'cli', 'root', 1796280100, null, null, '{}', 'Second possible tip', root);
    await assert.rejects(adapter.readSession(rootRef), /changed|ambiguous/);
    const ambiguous = (await adapter.discoverLocal!(detection.roots)).sessions.find(s => s.sessionId === 'root')!;
    const fallback = await adapter.readSession(ambiguous);
    assert.equal(fallback.activeContext, undefined);
    assert.deepEqual(fallback.turns.map(turn => turn.userText), ['Old prompt', 'Was rewound', 'Retained prompt']);
  } finally { db.close(); }
});
