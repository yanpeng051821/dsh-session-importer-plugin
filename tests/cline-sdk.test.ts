import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ClineAdapter } from '../src/adapters/cline.ts';
import { compileToDshV4, previewDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const id = '1784094124598_rruoq';
const indexSchema = `CREATE TABLE sessions (session_id TEXT PRIMARY KEY, source TEXT NOT NULL,
  started_at TEXT NOT NULL, updated_at TEXT NOT NULL, cwd TEXT NOT NULL, workspace_root TEXT NOT NULL,
  is_subagent INTEGER NOT NULL, parent_session_id TEXT, metadata_json TEXT, messages_path TEXT, prompt TEXT)`;

test('Cline SDK separates transcript from prefix-verified compaction and rejects stale or foreign sidecars', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cline-sdk-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'data', 'sessions'), folder = join(root, id);
  await mkdir(folder, { recursive: true });
  const path = join(folder, `${id}.json`), body = join(folder, `${id}.messages.json`);
  const sidecar = join(folder, `${id}.compaction.json`);
  const manifest = { version: 1, session_id: id, source: 'cli', started_at: '2026-11-25T08:00:00Z',
    cwd: dir, metadata: { title: 'Cline SDK title' }, compaction_path: sidecar };
  const normalized = [
    { role: 'user', content: [{ type: 'text', text: 'Original SDK prompt' }] },
    { role: 'assistant', content: 'Original SDK answer' },
  ];
  const hash = createHash('sha256').update('cline-session-compaction-source-v2\n2\n');
  for (const m of normalized) hash.update(JSON.stringify([
    ['role', m.role], ['content', m.content], ['agent', null], ['sessionId', null], ['metadata', null],
    ['modelInfo', null], ['metrics', null],
  ])).update('\n');
  const state = { version: 1, conversation_id: id, updated_at: '2026-11-25T08:01:00Z',
    source_message_count: 2, source_prefix_hash: `sha256:${hash.digest('hex')}`, system_prompt: 'PRIVATE_SYSTEM',
    messages: [{ role: 'user', content: 'Saved Cline SDK summary', metadata: { kind: 'compaction_summary' } }] };
  const messages = [
    { ...normalized[0], id: 'regenerated-id', ts: 1, content: [
      { type: 'text', text: '<mode_notice>PRIVATE_MODE</mode_notice><user_input mode="act">Original SDK prompt</user_input>' },
    ] },
    { ...normalized[1], id: 'a', ts: 2 },
    { role: 'user', content: 'PRIVATE_DISPLAY', metadata: { displayOnly: true } },
    { role: 'user', content: [{ type: 'text', text: 'Latest SDK prompt' }, { type: 'file', content: 'PRIVATE_FILE' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'a1', name: 'inspect', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a1', content: 'Visible SDK evidence' }] },
    { role: 'assistant', content: 'Latest SDK answer' },
  ];
  const put = (path: string, value: object) => writeFile(path, JSON.stringify(value));
  await put(path, manifest);
  await put(body, { version: 1, sessionId: id, messages, system_prompt: 'PRIVATE_SYSTEM' });
  await put(sidecar, state);
  const originals = await Promise.all([path, body, sidecar].map(p => readFile(p)));
  const a = new ClineAdapter(), ref = { agentId: a.id, sessionId: id, sourcePath: path };
  const source = await a.readSession(ref);
  assert.equal(source.title, 'Cline SDK title');
  assert.deepEqual((await a.discoverLocal([dir, root])).sessions.map(row => [row.sessionId, row.bodyAvailable]), [[id, true]]);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Original SDK prompt', 'Latest SDK prompt']);
  assert.equal(source.activeContext?.kind, 'native-snapshot');
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  const opts = { sessionId: 'imported-cline', cwd: dir, mode: 'full-fidelity' } as const;
  const compiled = compileToDshV4(source, opts);
  validateDshV4Events(compiled.header, compiled.events);
  assert.deepEqual(compiled.manifest, previewDshV4(source, opts));
  const first = compiled.events[0];
  assert.ok(first?.type === 'plugin:session-importer/provenance' && first.data.contextProjection);
  const projected = JSON.stringify(compiled.events.slice(first.data.contextProjection.startSeq));
  assert.match(projected, /Saved Cline SDK summary.*Latest SDK prompt.*Visible SDK evidence.*Latest SDK answer/);
  assert.doesNotMatch(projected, /Original SDK/);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
    sdk.assertReleasedV4Relationships({ header: compiled.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    assert.doesNotMatch(JSON.stringify(new sdk.Session(compiled.header.id, stored, compiled.header, 'restore').deriveMessages()), /Original SDK|PRIVATE_/);
  }
  assert.deepEqual(await Promise.all([path, body, sidecar].map(p => readFile(p))), originals);
  for (const invalid of [
    { ...state, conversation_id: 'foreign' },
    { ...state, updated_at: 'not-a-date' },
    { ...state, source_message_count: 30 },
    { ...state, source_prefix_hash: undefined, source_last_message_key: 'id:a' },
    { ...state, source_prefix_hash: 'sha256:stale' },
  ]) {
    await put(sidecar, invalid);
    const stale = await a.readSession(ref);
    assert.equal(stale.activeContext, undefined);
    assert.notEqual(stale.sourceHash, source.sourceHash);
    assert.deepEqual(stale.turns, source.turns);
  }
  await put(sidecar, state);
  await put(path, { ...manifest, compaction_path: '/nonexistent/unsafe.compaction.json' });
  assert.equal((await a.readSession(ref)).activeContext, undefined);
  await rm(body);
  assert.equal((await a.discoverLocal([root])).sessions[0]?.bodyAvailable, false);
  await assert.rejects(a.readSession(ref), /session file is missing/);
});

test('Cline SDK reads a WAL-backed root index and keeps its verified continuation separate from history', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cline-sdk-sqlite-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbDir = join(dir, 'custom-db'), root = join(dir, 'custom-sessions'), folder = join(root, id);
  const workspaceRoot = join(dir, 'project'), cwd = join(workspaceRoot, 'nested');
  await Promise.all([mkdir(dbDir), mkdir(folder, { recursive: true })]);
  const oldEnv = [process.env.CLINE_DB_DATA_DIR, process.env.CLINE_SESSION_DATA_DIR];
  const envKeys = ['CLINE_DB_DATA_DIR', 'CLINE_SESSION_DATA_DIR'];
  process.env.CLINE_DB_DATA_DIR = dbDir;
  process.env.CLINE_SESSION_DATA_DIR = root;
  t.after(() => envKeys.forEach((key, i) => {
    const old = oldEnv[i];
    if (old === undefined) delete process.env[key];
    else process.env[key] = old;
  }));
  const dbPath = join(dbDir, 'sessions.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; ${indexSchema};`);
    const manifestPath = join(folder, `${id}.json`), bodyPath = join(folder, `${id}.messages.json`);
    const insert = db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const [key, child, parent] of [
      [id, 0, null], ['index-only', 0, null], ['child', 1, id], ['team-task', 0, id], ['../escaped', 0, null],
      ['symlinked', 0, null], ['foreign', 0, null],
    ] as const) {
      insert.run(key, 'cli', '2026-11-25T08:00:00Z', '2026-11-25T08:01:00Z', cwd, workspaceRoot, child, parent,
        JSON.stringify({ title: 'Title from Cline index' }), bodyPath, 'PRIVATE_INDEX_PROMPT');
    }
    await symlink(folder, join(root, 'symlinked'), 'dir');
    const put = (path: string, value: unknown) => writeFile(path, JSON.stringify(value));
    const manifest = { version: 1, session_id: id, source: 'cli', started_at: '2026-11-25T08:00:00Z',
      cwd: dir, metadata: { title: 'Title from Cline manifest' } };
    await put(manifestPath, manifest);
    await mkdir(join(root, 'foreign'));
    await put(join(root, 'foreign', 'foreign.json'), manifest);
    await mkdir(join(root, 'child'));
    await put(join(root, 'child', 'child.json'), { ...manifest, session_id: 'child' });
    const original = { role: 'user', content: 'Original Cline request' };
    const hash = createHash('sha256').update('cline-session-compaction-source-v2\n1\n').update(JSON.stringify([
      ['role', original.role], ['content', original.content], ['agent', null], ['sessionId', null],
      ['metadata', null], ['modelInfo', null], ['metrics', null],
    ])).update('\n').digest('hex');
    const messages = { version: 1, sessionId: id, agent: 'lead', origin: { source: 'cli', mode: 'user', sessionId: id },
      messages: [original, { role: 'user', content: 'Current Cline request' }, { role: 'assistant', content: 'Current answer' }] };
    await put(bodyPath, messages);
    await put(join(folder, `${id}.compaction.json`), { version: 1, conversation_id: id,
      updated_at: '2026-11-25T08:01:00Z', source_message_count: 1, source_prefix_hash: `sha256:${hash}`,
      messages: [{ role: 'user', content: 'Saved Cline context', metadata: { kind: 'compaction_summary' } }] });
    const snapshot = () => Promise.all([dbPath, `${dbPath}-wal`, `${dbPath}-shm`].map(path => readFile(path)));
    const before = await snapshot();
    const a = new ClineAdapter(), detected = await a.detect();
    assert.ok(detected.roots.some(path => path.endsWith('/custom-db')));
    const rows = (await a.discoverLocal([dbDir, root, dir])).sessions;
    assert.deepEqual(rows.map(row => [row.sessionId, row.title, row.workspacePath, row.bodyAvailable]), [
      [id, manifest.metadata.title, workspaceRoot, true],
      ['index-only', 'Title from Cline index', workspaceRoot, false],
    ]);
    const source = await new ClineAdapter().readSession(rows[0]!);
    assert.equal(source.originalCwd, cwd);
    assert.equal(source.activeContext?.kind, 'native-snapshot');
    assert.deepEqual(source.turns.map(turn => turn.userText), ['Original Cline request', 'Current Cline request']);
    assert.doesNotMatch(JSON.stringify(source), /PRIVATE_INDEX_PROMPT/);
    await assert.rejects(a.readSession(rows[1]!), /session body is missing/);
    await assert.rejects(a.readSession({ ...rows[0]!, sessionId: 'child',
      sourcePath: join(root, 'child', 'child.json') }), /not an independent transcript/);
    const compiled = compileToDshV4(source, { sessionId: 'imported-cline-sqlite', cwd, mode: 'full-fidelity' });
    validateDshV4Events(compiled.header, compiled.events);
    assert.equal(compiled.manifest.coverage.observedTurns, 2);
    const provenance = compiled.events[0];
    assert.ok(provenance?.type === 'plugin:session-importer/provenance' && provenance.data.contextProjection);
    const restored = JSON.stringify(compiled.events.slice(provenance.data.contextProjection.startSeq));
    assert.match(restored, /Saved Cline context.*Current Cline request.*Current answer/);
    assert.doesNotMatch(restored, /Original Cline request|PRIVATE_/);
    if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
      const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
        ...await import(process.env.DSH_FORMAT_MODULE) };
      const stored = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
      sdk.assertReleasedV4Relationships({ header: compiled.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
      const restored = JSON.stringify(new sdk.Session(compiled.header.id, stored, compiled.header, 'restore').deriveMessages());
      assert.match(restored, /Saved Cline context.*Current Cline request/);
      assert.doesNotMatch(restored, /Original Cline request|PRIVATE_/);
    }
    assert.deepEqual(await snapshot(), before);
    const otherRoot = join(dir, 'other-profile', 'data', 'sessions'), otherFolder = join(otherRoot, id);
    await mkdir(otherFolder, { recursive: true });
    await put(join(otherFolder, `${id}.json`), { ...manifest, metadata: { title: 'Different profile' } });
    await put(join(otherFolder, `${id}.messages.json`), { ...messages, messages: [{ role: 'user', content: 'Independent profile request' }] });
    const other = (await a.discoverLocal([otherRoot])).sessions[0]!;
    assert.equal(other.sessionId, rows[0]!.sessionId);
    assert.equal(other.title, 'Different profile');
    const independent = await a.readSession(other);
    assert.equal(independent.originalCwd, dir);
    assert.notEqual(independent.sourceHash, source.sourceHash);
    assert.equal(independent.activeContext, undefined);
    assert.deepEqual(independent.turns.map(turn => turn.userText), ['Independent profile request']);
    await rm(manifestPath);
    const indexBacked = await a.readSession(rows[0]!);
    assert.equal(indexBacked.title, 'Title from Cline index');
    assert.equal(indexBacked.activeContext?.kind, 'native-snapshot');
    assert.notEqual(indexBacked.sourceHash, source.sourceHash);
    db.prepare('UPDATE sessions SET metadata_json = ? WHERE session_id = ?').run('{"title":"Renamed in WAL"}', id);
    const renamed = await a.readSession(rows[0]!);
    assert.equal(renamed.title, 'Renamed in WAL');
    assert.notEqual(renamed.sourceHash, indexBacked.sourceHash);
    await put(bodyPath, { ...messages, origin: { sessionId: 'other-profile' } });
    await assert.rejects(a.readSession(rows[0]!), /transcript version or identity/);
    await put(bodyPath, { ...messages, version: 99 });
    await assert.rejects(a.readSession(rows[0]!), /transcript version or identity/);
    await put(bodyPath, messages);
    await put(manifestPath, { ...manifest, version: 99 });
    await assert.rejects(a.readSession(rows[0]!), /Unsupported Cline SDK manifest/);
  } finally { db.close(); }
});

test('Cline SDK discovers the default db/sessions.db even when the sessions directory is absent', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cline-sdk-layout-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbDir = join(dir, 'data', 'db');
  await mkdir(dbDir, { recursive: true });
  const db = new DatabaseSync(join(dbDir, 'sessions.db'));
  try {
    db.exec(indexSchema);
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, 0, NULL, NULL, NULL, NULL)')
      .run(id, 'cli', '2026-11-25T08:00:00Z', '2026-11-25T08:01:00Z', dir, dir);
  } finally { db.close(); }
  const { sessions } = await new ClineAdapter().discoverLocal([dir, dbDir, join(dir, 'data')]);
  assert.deepEqual(sessions.map(row => [row.sessionId, row.bodyAvailable]), [[id, false]]);
});

test('Cline SDK discovers independent subagents and teammate runs from their own verified files', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'cline-sdk-children-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'data', 'sessions'), folder = join(root, id);
  await mkdir(folder, { recursive: true });
  await mkdir(join(dir, 'data', 'db'));
  const db = new DatabaseSync(join(dir, 'data', 'db', 'sessions.db'));
  t.after(() => db.close());
  db.exec(indexSchema);
  const date = '2026-11-25T08:00:00Z', cwd = join(dir, 'project', 'cwd'), project = join(dir, 'project');
  const put = (path: string, value: object) => writeFile(path, JSON.stringify(value));
  const manifest = { version: 1, session_id: id, source: 'cli', started_at: date, cwd, workspace_root: project };
  const mainPath = join(folder, `${id}.json`);
  await put(mainPath, manifest);
  await put(join(folder, `${id}.messages.json`), {
    version: 1, sessionId: id, agent: 'lead', messages: [{ role: 'user', content: 'Main body' }],
  });
  const sub = `${id}__worker`, runA = `${id}__teamtask__worker__runA`, runB = `${id}__teamtask__worker__runB`;
  const payload = (sessionId: string, label: string, team: boolean) => ({
    version: 1, sessionId, agent: team ? 'teammate' : 'subagent', taskType: team ? 'team' : 'subagent_task',
    updated_at: date, origin: { source: 'cli', sessionId, subagent: 'worker', parentThreadId: id },
    messages: [{ role: 'user', content: [{ type: 'text', text: `<user_input>${label}</user_input>` },
      { type: 'file', content: 'PRIVATE_FILE' }] }, { role: 'assistant', content: 'Delegated answer' }],
  });
  const aPath = join(folder, 'worker__runA.messages.json');
  await put(join(folder, 'worker.messages.json'), payload(sub, 'Ordinary child', false));
  await put(aPath, payload(runA, 'Run A', true));
  const bPath = join(folder, 'worker__runB.messages.json'), b = payload(runB, 'Run B', true);
  await put(bPath, { ...b, messages: [
    ...b.messages, { role: 'user', content: `ARCHIVE_ONLY ${'discarded detail '.repeat(1200)}` },
    { role: 'user', content: 'Current delegated request' },
  ] });
  const invalid = payload(`${id}__teamtask__worker__foreign`, 'Wrong parent', true);
  await put(join(folder, 'worker__foreign.messages.json'), { ...invalid, origin: { ...invalid.origin, parentThreadId: 'different' } });
  await symlink(aPath, join(folder, 'worker__linked.messages.json'));
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)').run(runA, 'cli', date, date, cwd, project, id,
    '{"title":"Native team title"}', '/foreign/messages.json', 'PRIVATE_INDEX');

  const adapter = new ClineAdapter();
  const { sessions } = await adapter.discoverLocal([dir, root]);
  assert.deepEqual(sessions.map(s => s.sessionId).sort(), [id, sub, runA, runB].sort());
  const main = sessions.find(row => row.sessionId === id)!;
  const ref = sessions.find(row => row.sessionId === runA)!;
  assert.equal(ref.sourceProfile, root);
  assert.equal(ref.parentSessionId, id);
  assert.equal(ref.title, 'Native team title');
  assert.equal(ref.project?.id, main.project?.id);
  const cold = new ClineAdapter(), source = await cold.readSession(ref);
  assert.equal(source.originalCwd, cwd);
  assert.equal(source.activeContext, undefined);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Run A']);
  assert.doesNotMatch(JSON.stringify(source), /Main body|Run B|PRIVATE_/);
  assert.deepEqual((await cold.readSession(main)).turns.map(turn => turn.userText), ['Main body']);
  await assert.rejects(cold.readSession({ ...ref, sourcePath: bPath }), /identity/i);
  const { header, events, manifest: compiled } = compileToDshV4(source, {
    mode: 'full-fidelity', sessionId: 'cline-child', cwd, budget: { nativeMaxTokens: 512 },
  });
  validateDshV4Events(header, events);
  assert.equal(compiled.coverage.observedTurns, 1);
  const long = compileToDshV4(await cold.readSession(sessions.find(s => s.sessionId === runB)!), {
    mode: 'full-fidelity', sessionId: 'cline-long-child', cwd, budget: { nativeMaxTokens: 512 },
  });
  validateDshV4Events(long.header, long.events);
  assert.equal(long.manifest.coverage.observedTurns, 3);
  assert.equal(long.manifest.activeContext.kind, 'bounded-history');
  assert.ok(long.manifest.activeContext.estimatedTokens <= 512);
  assert.match(JSON.stringify(long.events), /ARCHIVE_ONLY/);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(long.header, JSON.parse(JSON.stringify(long.events)));
    sdk.assertReleasedV4Relationships({ header: long.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const modelInput = JSON.stringify(new sdk.Session(long.header.id, stored, long.header, 'restore').deriveMessages());
    assert.match(modelInput, /Current delegated request/);
    assert.doesNotMatch(modelInput, /ARCHIVE_ONLY|Main body|PRIVATE_/);
  }
  db.prepare('UPDATE sessions SET parent_session_id = ? WHERE session_id = ?').run('different', runA);
  await assert.rejects(cold.readSession(ref), /index.*identity/i);
  assert.ok(!(await adapter.discoverLocal([root])).sessions.some(s => s.sessionId === runA));
});
