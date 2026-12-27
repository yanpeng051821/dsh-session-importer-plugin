import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { OpenInterpreterAdapter } from '../src/adapters/open-interpreter.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const agent = 'open-interpreter';
const id = '01a1ad20-5c4f-7010-9529-8716a3356361';
const ancestor = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const timestamp = '2026-11-05T19:12:26.956Z';
const name = `rollout-2026-11-05T19-12-21-${id}.jsonl`;
const envelope = (type: string, payload: object) => ({ timestamp, type, payload });
const header = (extra = {}) => envelope('session_meta', { id, cwd: '/work/project/subdir', history_mode: 'paginated', ...extra });
const message = (role: string, content: string) => envelope('response_item', { type: 'message', role,
  content: [{ type: role === 'user' ? 'input_text' : 'output_text', text: content }] });
const event = (type: string, extra = {}) => envelope('event_msg', { type, ...extra });
const encode = (rows: object[]) => rows.map((row, ordinal) => JSON.stringify({ ...row, ordinal })).join('\n') + '\n';
async function temp(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'interpreter-import-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function put(path: string, body: string | Buffer) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, body);
}
async function check(result: ReturnType<typeof compileToDshV4>) {
  validateDshV4Events(result.header, result.events);
  if (!process.env.DSH_CONTRACT_MODULE || !process.env.DSH_SESSION_MODULE || !process.env.DSH_FORMAT_MODULE) return;
  const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
    ...await import(process.env.DSH_FORMAT_MODULE) };
  const events = sdk.validateStoredEvents(result.header, JSON.parse(JSON.stringify(result.events)));
  sdk.assertReleasedV4Relationships({ header: result.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
  return JSON.stringify(new sdk.Session(result.header.id, events, result.header, 'restore').deriveMessages());
}

test('Open Interpreter isolates product roots, uses native titles and preserves block and tool order', async t => {
  const root = await temp(t), profile = join(root, '.openinterpreter'), codex = join(root, '.codex');
  const active = join(profile, 'sessions', '2026', '11', '05', name), archived = join(profile, 'archived_sessions', name);
  const contents = encode([
    header({ runtime_workspace_roots: ['/work/project', '/work/dependency'], history_base: { rollout_id: ancestor, ordinal_exclusive: 5 },
      forked_from_id: ancestor }),
    envelope('session_meta', { id: ancestor, cwd: '/wrong' }),
    event('task_started'),
    message('developer', 'PRIVATE_POLICY'),
    message('user', '<environment_context>\nPRIVATE_ENV\n</environment_context>'),
    event('user_message', { message: 'Earlier question' }),
    message('user', 'Earlier question'),
    message('assistant', `ARCHIVE_ONLY ${'early context '.repeat(1500)}`),
    event('task_complete'),
    envelope('compacted', { message: 'Archive summary', replacement_history: [
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'PRIVATE_SNAPSHOT' }] },
    ] }),
    event('task_started'),
    message('user', 'Current question'),
    envelope('response_item', { type: 'function_call', name: 'read_file', arguments: '{"path":"a.txt"}', call_id: 'read-1' }),
    envelope('response_item', { type: 'function_call_output', call_id: 'read-1', output: 'Evidence' }),
    message('assistant', 'Current answer'),
  ]);
  await put(active, contents);
  await put(archived, contents);
  await put(join(codex, 'sessions', name), contents);
  await writeFile(join(profile, 'session_index.jsonl'), [
    { id, thread_name: 'Old title' }, { id, thread_name: 'Saved title' },
  ].map(row => JSON.stringify(row)).join('\n'));
  const previous = { interpreter: process.env.INTERPRETER_HOME, codex: process.env.CODEX_HOME };
  process.env.INTERPRETER_HOME = profile; process.env.CODEX_HOME = codex;
  t.after(() => {
    for (const [key, value] of [['INTERPRETER_HOME', previous.interpreter], ['CODEX_HOME', previous.codex]]) {
      if (value === undefined) delete process.env[key!]; else process.env[key!] = value;
    }
  });
  const adapter = new OpenInterpreterAdapter();
  assert.ok(new AdapterRegistry().get(agent) instanceof OpenInterpreterAdapter);
  const detected = await adapter.detect();
  assert.ok(detected.roots.includes(join(profile, 'sessions')));
  assert.ok(detected.roots.every(path => !path.startsWith(codex)));
  const { sessions } = await adapter.discoverLocal([profile]);
  assert.equal(sessions.length, 1);
  const ref = sessions[0]!;
  assert.equal(ref.sourcePath, active);
  assert.equal(ref.workspacePath, '/work/project/subdir');
  assert.deepEqual(ref.project?.roots, ['/work/dependency', '/work/project']);
  assert.equal(ref.project?.path, null);
  assert.equal(ref.title, 'Saved title');
  const canonical = await new OpenInterpreterAdapter().readSession(ref);
  assert.equal(canonical.title, ref.title);
  assert.equal(canonical.parentSessionId, ancestor);
  assert.equal(canonical.activeContext, undefined);
  assert.deepEqual(canonical.turns.map(turn => turn.userText), ['Earlier question', 'Current question']);
  assert.equal(canonical.turns[1]?.steps[0]?.toolCalls[0]?.resultText, 'Evidence');
  assert.match(canonical.warnings.join(' '), /inherited prefix/);
  assert.doesNotMatch(JSON.stringify(canonical), /PRIVATE_/);
  assert.equal(await readFile(active, 'utf8'), contents);
  assert.equal((await adapter.readSession({ ...ref, sourcePath: archived })).sourceHash, canonical.sourceHash);
  const compiled = compileToDshV4(canonical, { sessionId: id, cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 256 } });
  assert.deepEqual(compiled.manifest.coverage.retainedRanges, [{ start: 1, end: 2 }]);
  assert.equal(compiled.manifest.coverage.originalCompleteness, 'unknown');
  assert.equal(compiled.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 256);
  assert.match(JSON.stringify(compiled.events), /ARCHIVE_ONLY/);
  const model = await check(compiled);
  if (model) {
    assert.match(model, /Current question.*Current answer/);
    assert.doesNotMatch(model, /PRIVATE_|(?:early context ){100}/);
  }
  await writeFile(join(profile, 'session_index.jsonl'), JSON.stringify({ id, thread_name: 'New title' }));
  assert.notEqual((await adapter.readSession(ref)).sourceHash, canonical.sourceHash);
  const dbPath = join(profile, 'state_5.sqlite'), db = new DatabaseSync(dbPath);
  t.after(() => db.close());
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, title TEXT, name TEXT);');
  db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?)').run(id, active, 'Derived preview', 'Native paginated name');
  const dbFiles = () => Promise.all(['', '-wal', '-shm'].map(suffix => readFile(dbPath + suffix)));
  const beforeDb = await dbFiles();
  assert.equal((await adapter.discoverLocal([profile])).sessions[0]?.title, 'Native paginated name');
  assert.equal((await adapter.readSession(ref)).title, 'Native paginated name');
  assert.equal((await adapter.readSession({ ...ref, sourcePath: archived })).title, 'New title');
  assert.deepEqual(await dbFiles(), beforeDb);
});

test('Open Interpreter preserves compressed child suffixes and rejects a nonportable rewrite', async t => {
  const root = await temp(t), path = join(root, 'archived_sessions', name + '.zst');
  const rows = [header({ parent_thread_id: ancestor, session_id: ancestor, subagent_history_start_ordinal: 3 }),
    message('user', 'PRIVATE_PARENT'), message('assistant', 'PRIVATE_REPLY'),
    message('user', 'Child question'), message('assistant', 'Child answer')];
  await put(path, zstdCompressSync(encode(rows)));
  const a = new OpenInterpreterAdapter(), { sessions } = await a.discoverLocal([root]);
  assert.equal(sessions.length, 1);
  const ref = sessions[0]!;
  assert.equal(ref.archived, true);
  const session = await a.readSession(ref);
  assert.equal(session.relation, 'subagent');
  assert.equal(session.rootSessionId, ancestor);
  assert.deepEqual(session.turns.map(t => t.userText), ['Child question']);
  assert.doesNotMatch(JSON.stringify(session), /PRIVATE_/);
  await put(path, zstdCompressSync(encode([...rows, event('thread_rolled_back')])));
  await assert.rejects(a.readSession(ref), /history rewrite/);
  await put(path, zstdCompressSync(encode([{ ...header(), ordinal: 0 }, ...rows.slice(1)]) + '{\n'));
  await assert.rejects(a.readSession(ref), /malformed/);
});

test('Open Interpreter Python source is explicit, read-only, and keeps unkeyed console output out of user turns', async t => {
  const root = await temp(t), path = join(root, 'conversations', 'Check__November_05_2026_19-12-21.json');
  const body = JSON.stringify([
    { role: 'system', type: 'message', content: 'PRIVATE_SYSTEM' },
    { role: 'user', type: 'message', content: 'PRIVATE_QUESTION' },
    { role: 'assistant', type: 'code', format: 'python', content: 'print(1)' },
    { role: 'computer', type: 'console', format: 'output', content: '1' },
    { role: 'assistant', type: 'message', content: 'PRIVATE_ANSWER' },
  ]);
  await put(path, body);
  const a = new OpenInterpreterAdapter(), routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const cleanup: Array<() => void | Promise<void>> = [];
  t.mock.method(a, 'detect', async (roots: string[]) => ({
    agentId: a.id, displayName: a.displayName, vendor: a.vendor, storageKind: a.storageKind, detected: !!roots.length, roots,
  }));
  t.mock.method(AdapterRegistry.prototype, 'list', () => [a]);
  apply({
    connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    workspaceRegistry: { list: async () => [], create: async () => { throw Error('Unexpected workspace creation'); } },
    sessionPersistence: { create: async () => { throw Error('Unexpected session creation'); }, open: async () => { throw Error('Unexpected session access'); } },
    effect(fn) { const dispose = fn(); if (dispose) cleanup.push(dispose); },
  }, { directory: join(root, 'host') });
  t.after(async () => { for (const dispose of cleanup.reverse()) await dispose(); });
  async function request(endpoint: string, data?: object) {
    const url = new URL(`http://local/api/session-importer/${endpoint}`);
    const response = await routes.get(url.pathname)!.fetch(new Request(url, data && { method: 'POST', body: JSON.stringify(data) }));
    assert.equal(response.status, 200);
    return response.json();
  }
  await request('custom-roots', { agentId: agent, path });
  const { sessions } = await request('local-index?agent=open-interpreter');
  assert.equal(sessions.length, 1);
  const session = await a.readSession(sessions[0]);
  assert.equal(session.originalCwd, undefined);
  assert.equal(session.activeContext, undefined);
  assert.deepEqual(session.turns[0]?.steps.map(step => step.assistantText),
    ['[Recorded code]\nprint(1)', '[Recorded console output]\n1', 'PRIVATE_ANSWER']);
  assert.equal(session.turns[0]?.steps.flatMap(step => step.toolCalls).length, 0);
  assert.equal(await readFile(path, 'utf8'), body);
  const preview = await request('preview', { ref: sessions[0] });
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_/);
});

test('Open Interpreter reads the public paginated rollout sample and its parallel tool outputs',
  { skip: !process.env.OPEN_INTERPRETER_PUBLIC_FIXTURE }, async t => {
    const root = await temp(t), source = process.env.OPEN_INTERPRETER_PUBLIC_FIXTURE!;
    const path = join(root, 'sessions', basename(source));
    await put(path, await readFile(source));
    const a = new OpenInterpreterAdapter(), { sessions } = await a.discoverLocal([root]);
    assert.equal(sessions.length, 1);
    const canonical = await a.readSession(sessions[0]!);
    assert.deepEqual(canonical.turns.map(t => t.userText), ['which model', 'List the notes directory.']);
    assert.deepEqual(canonical.turns[1]?.steps.flatMap(step => step.toolCalls).map(call => call.resultText),
      ['README.md\ntodo.md\n', '- ship it\n']);
    assert.doesNotMatch(JSON.stringify(canonical), /sandbox_mode|environment_context|base_instructions/);
    await check(compileToDshV4(canonical, { sessionId: id, cwd: root, mode: 'full-fidelity' }));
  });
