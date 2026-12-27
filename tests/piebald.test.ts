import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const agentId = 'piebald', time = '2026-01-01T00:00:00Z', cwd = '/repo/worktree';
const adapter = () => {
  const a = new AdapterRegistry().get(agentId);
  assert.ok(a?.discoverLocal, 'Piebald must be available in the default registry');
  return a as typeof a & { discoverLocal: NonNullable<typeof a.discoverLocal> };
};

async function temp(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'piebald-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function fixture(t: TestContext, legacy = false) {
  const path = join(await temp(t), 'app.db'), db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE projects(id INTEGER PRIMARY KEY,directory TEXT,name TEXT);
    CREATE TABLE chats(id INTEGER PRIMARY KEY,title TEXT,created_at TEXT,updated_at TEXT,is_deleted INTEGER,
      message_count INTEGER,worktree_path TEXT,project_id INTEGER${legacy ? '' : ',current_directory TEXT'});
    CREATE TABLE messages(id INTEGER PRIMARY KEY,parent_chat_id INTEGER,parent_message_id INTEGER,role TEXT,created_at TEXT,
      updated_at TEXT,status TEXT,enabled INTEGER);
    CREATE TABLE message_parts(id INTEGER PRIMARY KEY,parent_chat_message_id INTEGER,part_index INTEGER,part_type TEXT);
    CREATE TABLE message_part_text(message_part_id INTEGER PRIMARY KEY,is_thinking INTEGER);
    CREATE TABLE message_content_nodes(id INTEGER PRIMARY KEY,parent_text_part_id INTEGER,node_index INTEGER,node_type TEXT);
    CREATE TABLE message_node_text(node_id INTEGER PRIMARY KEY,content TEXT);
    CREATE TABLE message_part_tool_call(message_part_id INTEGER PRIMARY KEY,provider_tool_use_id TEXT,tool_name TEXT,
      tool_input TEXT,tool_result TEXT,tool_error TEXT,tool_state TEXT,sub_agent_chat_id INTEGER);
    INSERT INTO projects VALUES(1,'/repo/main','Native project');`);
  const chat = (id: number, title: string, deleted = 0) => db.prepare(
    'INSERT INTO chats(id,title,created_at,updated_at,is_deleted,message_count,worktree_path,project_id) VALUES(?,?,?,?,?,?,?,?)'
  ).run(id, title, time, time, deleted, 1, cwd, 1);
  const message = (chatId: number, id: number, parent: number | null, role: string, text: string, enabled = 1, status = 'completed') => {
    db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?)').run(id, chatId, parent, role, time, time, status, enabled);
    part(id, id * 10, 0, text);
  };
  const part = (id: number, partId: number, position: number, text: string, thinking = 0) => {
    db.prepare("INSERT INTO message_parts VALUES(?,?,?,'text')").run(partId, id, position);
    db.prepare('INSERT INTO message_part_text VALUES(?,?)').run(partId, thinking);
    db.prepare("INSERT INTO message_content_nodes VALUES(?,?,0,'text')").run(partId, partId);
    db.prepare('INSERT INTO message_node_text VALUES(?,?)').run(partId, text);
  };
  return { path, db, chat, message, part };
}

async function restore(compiled: ReturnType<typeof compileToDshV4>) {
  validateDshV4Events(compiled.header, compiled.events);
  const { DSH_CONTRACT_MODULE: contract, DSH_SESSION_MODULE: session, DSH_FORMAT_MODULE: format } = process.env;
  if (!contract || !session || !format) return;
  const sdk = { ...await import(contract), ...await import(session), ...await import(format) };
  const events = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
  sdk.assertReleasedV4Relationships({ header: compiled.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
  return JSON.stringify(new sdk.Session(compiled.header.id, events, compiled.header, 'restore').deriveMessages());
}

test('Piebald retains shared history but does not mix sibling or nested fork answers', async t => {
  const f = await fixture(t);
  f.chat(42, 'Native title');
  f.message(42, 100, null, 'user', 'Shared question');
  f.message(42, 101, 100, 'assistant', 'Shared answer');
  f.message(42, 102, 101, 'user', 'Main question');
  f.message(42, 103, 102, 'assistant', 'Main answer');
  f.message(42, 200, 101, 'user', 'Fork question', 0);
  f.message(42, 201, 200, 'assistant', 'Fork answer');
  f.message(42, 202, 201, 'user', 'Fork followup');
  f.message(42, 300, 201, 'user', 'Nested question', 0);
  f.message(42, 301, 300, 'assistant', 'Nested answer');
  f.chat(90, 'Deleted chat', 1);
  f.message(90, 900, null, 'user', 'PRIVATE_DELETED');
  const a = adapter(), { sessions } = await a.discoverLocal([f.path]);
  assert.deepEqual(sessions.map(s => s.sessionId).sort(), ['42', '42-200', '42-300']);
  const main = sessions.find(s => s.sessionId === '42')!, fork = sessions.find(s => s.sessionId === '42-200')!;
  const nested = sessions.find(s => s.sessionId === '42-300')!;
  assert.equal(main.title, 'Native title');
  assert.equal(main.project?.path, '/repo/main');
  assert.equal(main.workspacePath, cwd);
  assert.equal(main.project?.displayName, 'Native project');
  assert.equal(fork.parentSessionId, '42');
  assert.equal(nested.parentSessionId, '42-200');
  assert.equal(nested.relation, 'fork');
  const archived = await adapter().readSession(nested);
  assert.deepEqual(archived.turns.map(turn => turn.userText), ['Shared question', 'Fork question', 'Nested question']);
  assert.doesNotMatch(JSON.stringify(archived), /Main answer|Fork followup|PRIVATE_DELETED/);
  assert.deepEqual((await a.readSession(main)).turns.map(turn => turn.userText), ['Shared question', 'Main question']);
  f.db.exec('UPDATE messages SET enabled=CASE id WHEN 200 THEN 1 ELSE 0 END WHERE id IN (200,102)');
  await assert.rejects(a.readSession(main), /Piebald branch changed/);
});

test('Piebald reads legacy WAL history without exposing thinking, drafts or fake tool output', async t => {
  const f = await fixture(t, true);
  f.chat(1, '');
  f.message(1, 11, null, 'user', 'Early question');
  f.message(1, 12, null, 'assistant', 'Old answer. '.repeat(1000));
  f.part(12, 121, 1, 'PRIVATE_THINKING', 1);
  f.message(1, 13, null, 'user', 'Latest question');
  f.message(1, 14, null, 'assistant', 'Latest reply');
  f.message(1, 15, null, 'assistant', 'PRIVATE_DRAFT', 1, 'streaming');
  f.db.exec(`INSERT INTO message_parts VALUES(141,14,1,'tool_call'),(142,14,2,'tool_call');
    INSERT INTO message_part_tool_call VALUES
      (141,'run-a','Read','{"path":"README"}','recorded output',NULL,'completed',NULL),
      (142,'run-b','Read','{"path":"lost"}',NULL,NULL,'pending',NULL);`);
  const before = await Promise.all(['', '-wal', '-shm'].map(suffix => readFile(f.path + suffix)));
  const a = adapter(), [selected] = (await a.discoverLocal([f.path])).sessions;
  assert.equal(selected?.title, 'Early question');
  assert.equal(selected?.workspacePath, cwd);
  const s = await a.readSession(selected!);
  const calls = s.turns[1]!.steps.flatMap(step => step.toolCalls);
  assert.deepEqual(calls.map(call => call.resultText), ['recorded output', undefined]);
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE_|"\[pending\]"/);
  assert.deepEqual(await Promise.all(['', '-wal', '-shm'].map(suffix => readFile(f.path + suffix))), before);
  const full = compileToDshV4(s, { mode: 'full-fidelity', cwd, sessionId: 'piebald-budget', budget: { nativeMaxTokens: 256 } });
  assert.equal(full.manifest.coverage.observedTurns, 2);
  assert.equal(full.manifest.activeContext.kind, 'bounded-history');
  assert.ok(full.manifest.activeContext.estimatedTokens <= 256);
  assert.match(JSON.stringify(full.events), /(Old answer\. ){300}/);
  const messages = await restore(full);
  if (messages !== undefined) {
    assert.match(messages, /Latest question.*Latest reply/);
    assert.doesNotMatch(messages, /(Old answer\. ){300}/);
  }
});

test('Piebald refuses broken graph links and shows healthy chats from the same database', async t => {
  const f = await fixture(t), a = adapter();
  f.chat(1, 'Broken');
  f.message(1, 10, null, 'user', 'Root');
  f.message(1, 11, 99, 'assistant', 'Cross-chat parent');
  f.chat(2, 'Healthy');
  f.message(2, 99, null, 'user', 'Other chat');
  const { sessions, warning } = await a.discoverLocal([f.path]);
  assert.deepEqual(sessions.map(s => s.sessionId), ['2']);
  assert.match(warning ?? '', /Piebald/);
  await assert.rejects(a.readSession({ agentId, sessionId: '1', sourcePath: f.path }), /Piebald.*parent/);
});

test('Piebald accepts an explicit app.db in the workbench without exposing preview replies', async t => {
  const f = await fixture(t);
  f.chat(1, 'Workbench title');
  f.message(1, 11, null, 'user', 'Prompt');
  f.message(1, 12, 11, 'assistant', 'PRIVATE_PREVIEW');
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const cleanup: (() => void | Promise<void>)[] = [];
  apply({
    connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    workspaceRegistry: { list: async () => [], create: async () => { throw Error('Unexpected workspace creation'); } },
    sessionPersistence: { create: async () => { throw Error('Unexpected session creation'); }, open: async () => { throw Error('Unexpected session access'); } },
    effect(fn) { const dispose = fn(); if (dispose) cleanup.push(dispose); },
  }, { directory: await temp(t) });
  t.after(async () => { for (const dispose of cleanup.reverse()) await dispose(); });
  async function request(endpoint: string, data?: object) {
    const url = new URL(`http://local/api/session-importer/${endpoint}`);
    const response = await routes.get(url.pathname)!.fetch(new Request(url, data && { method: 'POST', body: JSON.stringify(data) }));
    assert.equal(response.status, 200);
    return response.json();
  }
  await request('custom-roots', { agentId, path: f.path });
  const { sessions } = await request('local-index?agent=piebald');
  const selected = sessions.find((r: { sourcePath: string }) => r.sourcePath === f.path);
  assert.equal(selected.title, 'Workbench title');
  const preview = await request('preview', { ref: selected });
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_PREVIEW|previewTurns/);
});

test('Piebald public database separates branches and relates its saved subagent without creating human prompts',
  { skip: !process.env.PIEBALD_PUBLIC_DB }, async t => {
    const path = join(await temp(t), 'app.db'), a = adapter();
    await copyFile(process.env.PIEBALD_PUBLIC_DB!, path);
    const { sessions } = await a.discoverLocal([path]);
    assert.deepEqual(sessions.map(s => s.sessionId).sort(), ['42', '42-200', '7', '99']);
    const sub = sessions.find(s => s.sessionId === '99')!, owner = sessions.find(s => s.sessionId === '7')!;
    assert.equal(sub.relation, 'subagent');
    assert.equal(sub.parentSessionId, owner.sessionId);
    assert.equal(owner.bodyAvailable, false);
    await assert.rejects(a.readSession(owner), /no readable public user turns/);
    for (const [id, prompts] of [['42', ['main start', 'main followup']], ['42-200', ['main start', 'fork question']]] as const) {
      const s = await a.readSession(sessions.find(row => row.sessionId === id)!);
      assert.deepEqual(s.turns.map(turn => turn.userText), prompts);
      assert.equal(s.turns[0]?.steps.flatMap(step => step.toolCalls)[0]?.resultText, 'file contents');
      assert.equal(s.activeContext, undefined);
      await restore(compileToDshV4(s, { mode: 'full-fidelity', cwd, sessionId: `piebald-${id}` }));
    }
  });
