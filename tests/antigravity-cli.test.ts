import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { BinaryWriter, WireType } from '@bufbuild/protobuf/wire';
import { AntigravityCliAdapter } from '../src/adapters/antigravity-cli.ts';
import { AntigravityIdeAdapter } from '../src/adapters/antigravity-ide.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const key = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const child = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
const unknown = 'cccccccc-dddd-eeee-ffff-000000000000';
const brain = (root: string, id: string) => join(root, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
const jsonl = (rows: object[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const when = '2026-12-03T08:00:00Z';
function encode(...fields: [number, string | number | Uint8Array][]) {
  const out = new BinaryWriter();
  for (const [no, value] of fields) {
    if (typeof value === 'number') out.tag(no, WireType.Varint).int32(value);
    else if (typeof value === 'string') out.tag(no, WireType.LengthDelimited).string(value);
    else out.tag(no, WireType.LengthDelimited).bytes(value);
  }
  return out.finish();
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

test('Antigravity CLI uses its native catalog and SQLite snapshot without merging a plaintext or encrypted mirror', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'antigravity-cli-')));
  for (const dir of ['conversations', 'implicit']) await mkdir(join(root, dir));
  const path = join(root, 'conversations', `${key}.db`), db = new DatabaseSync(path);
  const index = new DatabaseSync(join(root, 'conversation_summaries.db'));
  t.after(async () => { db.close(); index.close(); await rm(root, { recursive: true, force: true }); });
  index.exec('CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT)');
  const addMeta = index.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?)');
  addMeta.run(key, 'Native renamed title', '["file:///work/project%20one"]', null);
  addMeta.run(child, 'Encrypted child', '["vscode-remote://ssh-remote+host/work"]', key);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE trajectory_meta(cascade_id TEXT);
    CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB);`);
  db.prepare('INSERT INTO trajectory_meta VALUES(?)').run(key);
  const insert = db.prepare('INSERT INTO steps VALUES(?,?,?)');
  const user = (content: string) => encode([1, 14], [19, encode([3, encode([1, content])], [2, 'PRIVATE_MODEL_PROMPT'])]);
  insert.run(0, 14, user(`ARCHIVE_ONLY ${'prior detail '.repeat(900)}`));
  insert.run(1, 15, encode([1, 15], [20, encode([1, 'Early answer'])]));
  insert.run(2, 23, encode([1, 23], [30, encode([5, 'Checkpoint evidence'])]));
  insert.run(3, 14, user('<USER_REQUEST>\nRecent request\n</USER_REQUEST><ADDITIONAL_METADATA>PRIVATE_CONTEXT</ADDITIONAL_METADATA>'));
  insert.run(4, 15, encode([1, 15], [20, encode([1, 'Checking'], [3, 'PRIVATE_THINKING'],
    [7, encode([1, 'read-1'], [2, 'view_file'], [3, '{"path":"fixture"}'])])]));
  insert.run(5, 132, encode([1, 132], [4, 3], [5, encode([4, encode([1, 'read-1'])])],
    [140, encode([2, encode([1, `Created At: ${when}\nSaved file content`])])]));
  insert.run(6, 15, encode([1, 15], [20, encode([8, 'Recent reply'])]));
  const mirror = join(root, 'conversations', `${key}.pb`), plain = brain(root, key);
  await mkdir(dirname(plain), { recursive: true });
  await writeFile(mirror, 'PRIVATE_CIPHERTEXT');
  await writeFile(plain, jsonl([{ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'PRIVATE_MIRROR' }]));
  await writeFile(join(root, 'implicit', `${key}.pb`), 'PRIVATE_IMPLICIT');
  await writeFile(join(root, 'conversations', `${child}.pb`), 'PRIVATE_CHILD');
  const readBytes = () => Promise.all(['', '-wal', '-shm'].map(suffix => readFile(path + suffix)));
  const before = await readBytes(), adapter = new AntigravityCliAdapter();
  assert.ok(new AdapterRegistry().get(adapter.id) instanceof AntigravityCliAdapter);
  const { sessions, warning } = await adapter.discoverLocal([root, mirror, plain]);
  assert.equal(sessions.length, 3);
  assert.match(warning ?? '', /加密/);
  const ref = sessions.find(s => s.sessionId === key)!;
  assert.equal(ref.sourcePath, path);
  assert.equal(ref.title, 'Native renamed title');
  assert.equal(ref.workspacePath, '/work/project one');
  assert.equal(ref.projectSource, 'native');
  const metadata = sessions.find(s => s.sessionId === child)!;
  assert.equal(metadata.relation, 'subagent');
  assert.equal(metadata.parentSessionId, key);
  assert.equal(metadata.workspacePath, undefined);
  assert.equal(metadata.bodyAvailable, false);
  await assert.rejects(adapter.readSession(metadata), /encrypted data/);
  const source = await new AntigravityCliAdapter().readSession(ref);
  assert.equal(source.activeContext, undefined);
  assert.equal(source.turns.length, 2);
  assert.equal(source.turns[1]?.userText, 'Recent request');
  assert.equal(source.turns[1]?.steps[0]?.toolCalls[0]?.resultText, 'Saved file content');
  assert.equal(source.compactions[0]?.kind, 'source-boundary');
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  assert.deepEqual(await readBytes(), before);
  const compiled = compileToDshV4(source, { sessionId: 'antigravity-db', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 256 } });
  assert.equal(compiled.manifest.coverage.observedTurns, 2);
  assert.equal(compiled.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 256);
  assert.match(JSON.stringify(compiled.events), /ARCHIVE_ONLY.*Early answer/);
  const replay = await restored(compiled);
  if (replay) {
    assert.match(replay, /Recent request.*Recent reply/);
    assert.doesNotMatch(replay, /PRIVATE_|(?:prior detail ){100}/);
  }
  index.prepare('UPDATE conversation_summaries SET title=? WHERE conversation_id=?').run('Another title', key);
  assert.notEqual((await adapter.readSession(ref)).sourceHash, source.sourceHash);
  db.prepare('UPDATE trajectory_meta SET cascade_id=?').run(unknown);
  await assert.rejects(adapter.readSession(ref), /identity differs/);
});

test('Antigravity CLI reads ordered plaintext steps through the workbench without exposing preview prose', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'antigravity-host-')));
  const path = brain(root, key);
  await mkdir(dirname(path), { recursive: true });
  const rows = [
    { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'PRIVATE_PREVIEW_REPLY' },
    { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Tool returned evidence' },
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'PRIVATE_PREVIEW_PROMPT' },
    { step_index: 1, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: 'PRIVATE_INSTRUCTIONS' },
    { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      tool_calls: [{ name: 'view_file', args: { path: 'fixture' } }], thinking: 'PRIVATE_THOUGHT' },
  ];
  await writeFile(path, jsonl(rows));
  const adapter = new AntigravityCliAdapter(), routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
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
  await request('custom-roots', { agentId: adapter.id, path });
  const { sessions } = await request('local-index?agent=antigravity-cli');
  assert.equal(sessions.length, 1);
  const ref = sessions[0], source = await adapter.readSession(ref);
  assert.equal(source.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Tool returned evidence');
  assert.equal(source.turns[0]?.steps[1]?.assistantText, 'PRIVATE_PREVIEW_REPLY');
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_INSTRUCTIONS|PRIVATE_THOUGHT/);
  const preview = await request('preview', { ref });
  assert.equal(preview.manifest.coverage.mode, 'full-fidelity');
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_PREVIEW|Tool returned evidence/);
  await restored(compileToDshV4(source, { sessionId: 'antigravity-brain', cwd: root, mode: 'full-fidelity' }));
  await writeFile(path, jsonl([...rows, rows[0]!]));
  await assert.rejects(adapter.readSession(ref), /step index/);
});

test('Antigravity CLI reads the six public SQLite trajectories and leaves the implicit carrier metadata-only',
  { skip: !process.env.ANTIGRAVITY_CLI_PUBLIC_ROOT }, async () => {
    const adapter = new AntigravityCliAdapter(), { sessions } = await adapter.discoverLocal([process.env.ANTIGRAVITY_CLI_PUBLIC_ROOT!]);
    assert.equal(sessions.length, 7);
    assert.equal(sessions.filter(s => s.bodyAvailable).length, 6);
    assert.equal(sessions.find(s => s.sessionId.startsWith('implicit-'))?.bodyAvailable, false);
    for (const ref of sessions.filter(s => s.bodyAvailable)) {
      const session = await adapter.readSession(ref);
      assert.equal(session.activeContext, undefined);
      if (ref.sessionId.startsWith('dddddddd')) assert.equal(session.turns.flatMap(t => t.steps).flatMap(s => s.toolCalls)
        .filter(c => c.resultText !== undefined).length, 2);
      await restored(compileToDshV4(session, { sessionId: ref.sessionId, cwd: '/tmp', mode: 'full-fidelity' }));
    }
  });

test('Antigravity CLI reads an already decoded sidecar, checks identity, and refuses a superseded archive', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'antigravity-sidecar-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'conversations'), path = join(dir, `${key}.trajectory.json`);
  await mkdir(dir);
  const step = (type: string, fields: object, source = 'MODEL', status = 'DONE', executionId?: string) => ({
    type: `CORTEX_STEP_TYPE_${type}`, status: `CORTEX_STEP_STATUS_${status}`,
    metadata: { createdAt: when, source: `CORTEX_STEP_SOURCE_${source}`, executionId }, ...fields,
  });
  const document = { cascadeId: key, trajectoryId: unknown, agyReader: {
    parentCascadeId: child, completeness: { state: 'unverified', reason: 'PRIVATE_READER_DETAIL' },
  }, steps: [
    step('USER_INPUT', { userInput: { userResponse: 'Old question' } }, 'USER'),
    step('PLANNER_RESPONSE', { plannerResponse: { response: 'Old answer' } }),
    step('CHECKPOINT', { checkpoint: { sessionSummary: 'Checkpoint evidence' } }),
    step('USER_INPUT', { userInput: { userResponse: 'Recent question' } }, 'USER'),
    step('USER_INPUT', { userInput: { userResponse: 'PRIVATE_GENERATED_PROMPT' } }, 'SYSTEM'),
    step('SYSTEM_MESSAGE', { systemMessage: { message: 'PRIVATE_SYSTEM' } }, 'SYSTEM'),
    step('PLANNER_RESPONSE', { plannerResponse: { thinking: 'PRIVATE_THINKING', toolCalls: [
      { id: 'first', name: 'run_command', argumentsJson: '{"command":"printf fixture"}' },
      { id: 'second', name: 'view_file', argumentsJson: '{"path":"missing"}' },
    ] } }),
    step('RUN_COMMAND', { runCommand: { combinedOutput: { full: 'PRIVATE_RUNNING' } } }, 'MODEL', 'RUNNING', 'first'),
    step('RUN_COMMAND', { runCommand: { combinedOutput: { full: 'Observed output', stdout: 'PRIVATE_DUPLICATE' }, exitCode: 1 } }, 'MODEL', 'DONE', 'first'),
    step('VIEW_FILE', { error: { userErrorMessage: 'File missing', modelErrorMessage: 'PRIVATE_ERROR' } }, 'MODEL', 'ERROR', 'second'),
    step('GENERIC', { generic: { result: { text: 'PRIVATE_ORPHAN' } } }, 'MODEL', 'DONE', 'unknown-call'),
    step('PLANNER_RESPONSE', { plannerResponse: { response: 'Final answer' } }, 'MODEL', 'COMPLETED'),
  ] };
  const encoded = JSON.stringify(document);
  await writeFile(path, encoded);
  const adapter = new AntigravityCliAdapter();
  const { sessions } = await adapter.discoverLocal([path, root]);
  assert.equal(sessions.length, 1);
  const ref = sessions[0]!, s = await new AntigravityCliAdapter().readSession(ref);
  assert.equal(ref.parentSessionId, child);
  assert.equal(s.parentSessionId, child);
  assert.equal(s.turns.length, 2);
  assert.deepEqual(s.turns[1]?.steps[0]?.toolCalls.map(c => [c.resultText, c.isError]), [['Observed output', true], ['File missing', true]]);
  assert.equal(s.compactions[0]?.summaryText, 'Checkpoint evidence');
  assert.equal(s.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE_/);
  const compiled = compileToDshV4(s, { sessionId: 'antigravity-sidecar', cwd: root, mode: 'full-fidelity' });
  assert.equal(compiled.manifest.coverage.originalCompleteness, 'unknown');
  await restored(compiled);
  assert.equal(await readFile(path, 'utf8'), encoded);

  await writeFile(path, JSON.stringify({ ...document, cascadeId: unknown }));
  await assert.rejects(adapter.readSession(ref), /identity differs/);
  await writeFile(path, encoded);
  const dbPath = join(dir, `${key}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)');
  db.prepare('INSERT INTO steps VALUES(0,14,?)').run(encode([1, 14], [19, encode([2, 'Native database query'])]));
  db.close();
  await assert.rejects(adapter.readSession(ref), /higher priority/);
  const replacement = (await adapter.discoverLocal([path])).sessions[0]!;
  assert.equal(replacement.sourcePath, dbPath);
  assert.deepEqual((await adapter.readSession(replacement)).turns.map(turn => turn.userText), ['Native database query']);
  const implicit = join(root, 'implicit', `${key}.trajectory.json`);
  await mkdir(dirname(implicit));
  await writeFile(implicit, encoded);
  const { sessions: both } = await adapter.discoverLocal([root]);
  assert.deepEqual(both.map(item => item.sessionId), [key, `implicit-${key}`]);
  const separate = await adapter.readSession(both[1]!);
  assert.equal(separate.turns.length, 2);
  assert.equal(separate.parentSessionId, undefined);
});

test('Antigravity CLI reads the public agy-reader export without inventing unkeyed tool calls',
  { skip: !process.env.ANTIGRAVITY_TRAJECTORY_FIXTURE }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'antigravity-sidecar-public-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const dir = join(root, 'conversations');
    await mkdir(dir);
    const fixture = await readFile(process.env.ANTIGRAVITY_TRAJECTORY_FIXTURE!, 'utf8');
    const path = join(dir, `${JSON.parse(fixture).cascadeId}.trajectory.json`);
    await writeFile(path, fixture);
    const adapter = new AntigravityCliAdapter(), { sessions } = await adapter.discoverLocal([path]);
    assert.equal(sessions.length, 1);
    const s = await adapter.readSession(sessions[0]!);
    assert.equal(s.turns.length, 1);
    assert.match(JSON.stringify(s.turns), /health check returns 200.*package tests pass/);
    assert.equal(s.turns.flatMap(t => t.steps).flatMap(step => step.toolCalls).length, 0);
    await restored(compileToDshV4(s, { sessionId: 'antigravity-sidecar-public', cwd: root, mode: 'full-fidelity' }));
  });

test('Antigravity IDE and CLI isolate profiles, chat identities and manual source registration', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'antigravity-ide-')));
  const ideRoot = join(root, '.gemini', 'antigravity-ide'), cliRoot = join(root, '.gemini', 'antigravity-cli');
  const idePath = brain(ideRoot, key), cliPath = brain(cliRoot, key);
  for (const path of [idePath, cliPath]) await mkdir(dirname(path), { recursive: true });
  const transcript = (text: string) => jsonl([
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: `${text} question` },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: `${text} reply` },
  ]);
  await writeFile(idePath, transcript('IDE'));
  await writeFile(cliPath, transcript('CLI'));
  await mkdir(join(ideRoot, 'implicit'));
  await writeFile(join(ideRoot, 'implicit', `${key}.pb`), 'not an IDE transcript');
  const index = new DatabaseSync(join(ideRoot, 'conversation_summaries.db'));
  index.exec('CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT)');
  index.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?)').run(key, 'Native IDE name', '["file:///ide/project"]', child);
  index.close();
  const ide = new AntigravityIdeAdapter(), cli = new AntigravityCliAdapter();
  assert.ok(new AdapterRegistry().get('antigravity') instanceof AntigravityIdeAdapter);
  const opts = [ideRoot, cliRoot, idePath, cliPath];
  assert.deepEqual((await ide.detect(opts)).roots.filter(path => path.startsWith(root)), [ideRoot, idePath]);
  assert.deepEqual((await cli.detect(opts)).roots.filter(path => path.startsWith(root)), [cliRoot, cliPath]);
  const { sessions: ideSessions } = await ide.discoverLocal(opts);
  const { sessions: cliSessions } = await cli.discoverLocal(opts);
  assert.deepEqual(ideSessions.map(s => s.sourcePath), [idePath]);
  assert.deepEqual(cliSessions.map(s => s.sourcePath), [cliPath]);
  const ref = ideSessions[0]!;
  assert.equal(ref.sessionId, cliSessions[0]!.sessionId);
  assert.notEqual(ref.project?.id, cliSessions[0]!.project?.id);
  assert.equal(ref.title, 'Native IDE name');
  assert.equal(ref.workspacePath, '/ide/project');
  assert.equal(ref.parentSessionId, child);
  await assert.rejects(ide.readSession({ ...cliSessions[0]!, agentId: ide.id }), /Invalid Antigravity session reference/);
  await assert.rejects(cli.readSession({ ...ref, agentId: cli.id }), /Invalid Antigravity session reference/);
  const canonical = await ide.readSession(ref);
  assert.equal(canonical.sourceAgent, 'antigravity');
  assert.equal(canonical.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(canonical.turns), /CLI/);
  await restored(compileToDshV4(canonical, { sessionId: 'antigravity-ide', cwd: root, mode: 'full-fidelity' }));

  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const cleanup: Array<() => void | Promise<void>> = [];
  t.after(async () => {
    for (const dispose of cleanup.reverse()) await dispose();
    await rm(root, { recursive: true, force: true });
  });
  const detect = ide.detect.bind(ide);
  t.mock.method(ide, 'detect', async (roots: string[]) => ({ ...await detect(roots), roots }));
  t.mock.method(AdapterRegistry.prototype, 'list', () => [ide]);
  apply({
    connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    workspaceRegistry: { list: async () => [], create: async () => { throw Error('Unexpected workspace creation'); } },
    sessionPersistence: { create: async () => { throw Error('Unexpected session creation'); }, open: async () => { throw Error('Unexpected session access'); } },
    effect(fn) { const dispose = fn(); if (dispose) cleanup.push(dispose); },
  }, { directory: join(root, 'host') });
  const post = (endpoint: string, body: object) => routes.get(`/api/session-importer/${endpoint}`)!.fetch(
    new Request(`http://local/api/session-importer/${endpoint}`, { method: 'POST', body: JSON.stringify(body) }));
  assert.equal((await post('custom-roots', { agentId: ide.id, path: cliPath })).status, 400);
  assert.equal((await post('custom-roots', { agentId: ide.id, path: idePath })).status, 200);
  const preview = await post('preview', { ref });
  assert.equal(preview.status, 200);
  const result = await preview.json();
  assert.equal(result.manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(result), /IDE question|IDE reply/);
});

test('Antigravity IDE reads the public desktop SQLite corpus as a bounded archive',
  { skip: !process.env.ANTIGRAVITY_IDE_PUBLIC_ROOT }, async () => {
    const adapter = new AntigravityIdeAdapter(), { sessions } = await adapter.discoverLocal([process.env.ANTIGRAVITY_IDE_PUBLIC_ROOT!]);
    assert.equal(sessions.length, 4);
    let turns = 0;
    for (const ref of sessions) {
      const source = await adapter.readSession(ref);
      turns += source.turns.length;
      assert.equal(source.activeContext, undefined);
      const compiled = compileToDshV4(source, { sessionId: ref.sessionId, cwd: '/tmp', mode: 'full-fidelity', budget: { nativeMaxTokens: 256 } });
      assert.ok(compiled.manifest.activeContext.estimatedTokens <= 256);
      assert.ok(['bounded-history', 'unverified-history'].includes(compiled.manifest.activeContext.kind));
      await restored(compiled);
    }
    assert.equal(turns, 5);
  });
