import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const agentId = 'omnigent', cwd = '/work/project';
const msg = (role: 'user' | 'assistant', text: string, extras = {}) => ({
  role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }], ...extras,
});
const adapter = () => {
  const a = new AdapterRegistry().get(agentId);
  assert.ok(a?.discoverLocal, 'Omnigent must be supported by the default registry');
  return a as typeof a & { discoverLocal: NonNullable<typeof a.discoverLocal> };
};

async function temp(t: { after(fn: () => void | Promise<void>): void }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'omnigent-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function fixture(t: { after(fn: () => void | Promise<void>): void }, binary = false) {
  const root = await temp(t), path = join(root, 'chat.db'), db = new DatabaseSync(path);
  const idType = binary ? 'BLOB' : 'VARCHAR(64)';
  t.after(() => db.close());
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE alembic_version(version_num TEXT);
    CREATE TABLE conversations(workspace_id BIGINT, id ${idType}, title TEXT, created_at INTEGER, updated_at INTEGER,
      parent_conversation_id ${idType}, root_conversation_id ${idType}, archived BOOLEAN, PRIMARY KEY(workspace_id,id));
    CREATE TABLE omnigent_conversation_metadata(workspace_id BIGINT, id ${idType}, kind SMALLINT,
      sub_agent_name TEXT, workspace TEXT, PRIMARY KEY(workspace_id,id));
    CREATE TABLE conversation_items(workspace_id BIGINT, conversation_id ${idType}, id ${idType},
      position INTEGER, type ${binary ? 'SMALLINT' : 'VARCHAR(32)'}, status ${binary ? 'SMALLINT' : 'VARCHAR(32)'},
      created_at INTEGER, data TEXT, search_text TEXT, PRIMARY KEY(workspace_id,conversation_id,id));
    CREATE INDEX ordered_items ON conversation_items(workspace_id,conversation_id,position);
    CREATE TABLE agent_configuration(secret TEXT);
    INSERT INTO agent_configuration VALUES('PRIVATE_CREDENTIAL');`);
  const bind = (id: string) => binary ? Buffer.from(id.padStart(32, '0'), 'hex') : id;
  const conv = (id: string, title: string, space: bigint = 0n, dir: string | null = cwd, parent?: string) => {
    db.prepare('INSERT INTO conversations VALUES(?,?,?,?,?,?,?,?)')
      .run(space, bind(id), title, 1_700_000_000, 1_700_000_010, parent ? bind(parent) : null, bind(parent ?? id), 0);
    db.prepare('INSERT INTO omnigent_conversation_metadata VALUES(?,?,?,?,?)')
      .run(space, bind(id), parent ? 2 : 1, parent ? 'Scout' : null, dir);
  };
  const item = (id: string, position: number, type: string, data: object, space: bigint = 0n,
    status = 'completed', itemId = (position + 16).toString(16)) => {
    const code = ['message', 'function_call', 'function_call_output', 'reasoning', 'error', 'compaction'].indexOf(type) + 1;
    db.prepare('INSERT INTO conversation_items VALUES(?,?,?,?,?,?,?,?,?)')
      .run(space, bind(id), bind(itemId), position, binary ? code : type, binary ? status === 'completed' ? 1 : 2 : status,
        1_700_000_001 + position, JSON.stringify(data), 'PRIVATE_SEARCH');
  };
  return { path, db, conv, item };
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

test('Omnigent isolates colliding conversation IDs by native workspace even above JS safe integer range', async t => {
  const f = await fixture(t, true), a = adapter(), tenant = 9_007_199_254_740_993n;
  const id = 'a1', child = 'a2';
  f.conv(id, 'Saved title', tenant);
  f.conv(id, 'Other tenant');
  f.conv(child, '', tenant, null, id);
  f.item(id, 0, 'message', msg('user', 'First tenant question'), tenant);
  f.item(id, 0, 'message', msg('user', 'Other tenant question'));
  f.item(child, 0, 'message', msg('user', 'Map the project'), tenant);
  const { sessions } = await a.discoverLocal([f.path]);
  assert.equal(sessions.length, 3);
  assert.equal(new Set(sessions.map(s => s.project?.id)).size, 2);
  const parent = sessions.find(s => s.title === 'Saved title')!, sub = sessions.find(s => s.title === 'Scout')!;
  assert.equal(parent.sessionId, '9007199254740993:000000000000000000000000000000a1');
  assert.equal(sub.parentSessionId, parent.sessionId);
  assert.equal(sub.workspacePath, cwd);
  assert.equal(sub.relation, 'subagent');
  assert.deepEqual((await adapter().readSession(parent)).turns.map(t => t.userText), ['First tenant question']);
  assert.equal((await a.listWorkspaces([f.path])).find(w => w.sessionCount === 2)?.path, cwd);
});

test('Omnigent archives visible committed dialogue and same-turn tool pairs from WAL without modifying the source', async t => {
  const f = await fixture(t), a = adapter(), id = 'conv_one';
  f.conv(id, '');
  f.item(id, 0, 'message', msg('user', 'PRIVATE_META', { is_meta: true, user_authored: true }));
  f.item(id, 1, 'message', msg('user', 'PRIVATE_AUTOMATION', { origin: 'loop' }));
  f.item(id, 2, 'message', msg('user', 'Inspect the file'));
  f.item(id, 3, 'function_call', { call_id: 'one', name: 'read', arguments: '{"path":"example.txt"}' });
  f.item(id, 4, 'function_call_output', { call_id: 'unknown', output: 'PRIVATE_ORPHAN' });
  f.item(id, 5, 'function_call_output', { call_id: 'one', output: 'File contents' });
  f.item(id, 6, 'reasoning', { summary: [{ text: 'PRIVATE_REASONING' }] });
  f.item(id, 7, 'message', msg('assistant', 'PRIVATE_DRAFT'), 0n, 'in_progress');
  f.item(id, 8, 'message', msg('assistant', 'Inspection done'));
  const before = await Promise.all(['', '-wal', '-shm'].map(suffix => readFile(f.path + suffix)));
  const selected = (await a.discoverLocal([f.path])).sessions[0]!;
  const s = await a.readSession(selected);
  assert.equal(selected.title, 'Inspect the file');
  assert.equal(s.turns.length, 1);
  assert.equal(s.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'File contents');
  assert.equal(s.turns[0]?.steps.at(-1)?.assistantText, 'Inspection done');
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE_/);
  assert.deepEqual(await Promise.all(['', '-wal', '-shm'].map(suffix => readFile(f.path + suffix))), before);
  const firstHash = s.sourceHash;
  f.db.prepare('UPDATE conversation_items SET data=? WHERE position=8').run(JSON.stringify(msg('assistant', 'Edited reply')));
  assert.notEqual((await a.readSession(selected)).sourceHash, firstHash);
});

test('Omnigent summary uses the explicit anchor, retaining messages between anchor and marker', async t => {
  const f = await fixture(t), a = adapter(), id = 'conv_summary';
  f.conv(id, 'Summary test');
  f.item(id, 0, 'message', msg('user', 'Early input'));
  f.item(id, 1, 'message', msg('assistant', 'EARLY_ARCHIVE_ONLY'), 0n, 'completed', 'anchor');
  f.item(id, 2, 'message', msg('user', 'Intermediate question'));
  f.item(id, 3, 'message', msg('assistant', 'Intermediate answer. '.repeat(300)));
  f.item(id, 4, 'compaction', { summary: 'Context checkpoint', last_item_id: 'anchor' });
  f.item(id, 5, 'message', msg('user', 'Latest question'));
  f.item(id, 6, 'message', msg('assistant', 'Latest answer'));
  const selected = (await a.discoverLocal([f.path])).sessions[0]!, s = await a.readSession(selected);
  assert.deepEqual(s.activeContext, { kind: 'native-checkpoint', checkpointIndex: 0 });
  assert.equal(s.compactions[0]?.beforeTurnIndex, 1);
  const full = compileToDshV4(s, { mode: 'full-fidelity', cwd, sessionId: 'omnigent-anchor' });
  assert.equal(full.manifest.coverage.observedTurns, 3);
  assert.match(JSON.stringify(full.events), /EARLY_ARCHIVE_ONLY/);
  const restored = await restore(full);
  if (restored !== undefined) {
    assert.match(restored, /Context checkpoint.*Intermediate question.*Latest answer/);
    assert.doesNotMatch(restored, /EARLY_ARCHIVE_ONLY/);
  }
  const bounded = compileToDshV4(s, { mode: 'full-fidelity', cwd, sessionId: 'omnigent-budget', budget: { nativeMaxTokens: 256 } });
  assert.equal(bounded.manifest.activeContext.kind, 'bounded-history');
  assert.equal(bounded.manifest.activeContext.excerptFrom, 'source-window');
  assert.ok(bounded.manifest.activeContext.estimatedTokens <= 256);
  for (const data of [
    { summary: 'Missing anchor', last_item_id: 'missing' },
    { summary: 'Anchor cuts through the first turn', last_item_id: '10' },
    { summary: 'Provider-specific checkpoint', last_item_id: 'anchor',
      compacted_messages: [{ type: 'reasoning', encrypted_content: 'PRIVATE_OPAQUE' }] },
  ]) {
    f.db.prepare('DELETE FROM conversation_items WHERE position=7').run();
    f.item(id, 7, 'compaction', data);
    const unknown = await a.readSession(selected);
    assert.equal(unknown.activeContext, undefined);
    assert.doesNotMatch(JSON.stringify(unknown), /PRIVATE_OPAQUE/);
    assert.equal(unknown.turns.length, 3);
  }
});

test('Omnigent refuses ambiguous duplicate positions and unsupported detached metadata', async t => {
  const f = await fixture(t), a = adapter(), id = 'conv_invalid';
  f.conv(id, 'Valid before corruption');
  f.item(id, 0, 'message', msg('user', 'A question'));
  const selected = (await a.discoverLocal([f.path])).sessions[0]!;
  f.item(id, 0, 'message', msg('assistant', 'Conflicting first position'), 0n, 'completed', 'duplicate-position');
  await assert.rejects(a.readSession(selected), /Ambiguous Omnigent item order/);
  f.db.exec('DROP TABLE omnigent_conversation_metadata');
  const { sessions, warning } = await a.discoverLocal([f.path]);
  assert.equal(sessions.length, 0);
  assert.match(warning ?? '', /Omnigent/);
});

test('Omnigent explicit database selection exposes no transcript in DSH preview', async t => {
  const f = await fixture(t);
  f.conv('conv_main', 'Native title');
  f.item('conv_main', 0, 'message', msg('user', 'PRIVATE_PREVIEW'));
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
  const { sessions } = await request('local-index?agent=omnigent');
  const selected = sessions.find((r: { sourcePath: string }) => r.sourcePath === f.path);
  assert.equal(selected.title, 'Native title');
  const preview = await request('preview', { ref: selected });
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.equal(preview.manifest.coverage.originalCompleteness, 'unknown');
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_PREVIEW|previewTurns/);
});

test('Omnigent reads the public SQLite corpus, keeping a child without user turns metadata-only',
  { skip: !process.env.OMNIGENT_PUBLIC_DB }, async t => {
    const target = join(await temp(t), 'chat.db'), a = adapter();
    await copyFile(process.env.OMNIGENT_PUBLIC_DB!, target);
    const { sessions } = await a.discoverLocal([target]);
    assert.equal(sessions.length, 2);
    const parent = sessions.find(s => s.sessionId === '0:conv_root')!, child = sessions.find(s => s.relation === 'subagent')!;
    assert.equal(parent.title, 'top task');
    assert.equal(child.workspacePath, '/work/proj');
    assert.equal(child.bodyAvailable, false);
    await assert.rejects(a.readSession(child), /no readable public user turns/);
    const s = await a.readSession(parent);
    assert.deepEqual(s.turns.map(t => t.userText), ['do the thing']);
    assert.equal(s.turns[0]?.steps.flatMap(step => step.toolCalls)[0]?.resultText, '/work/proj');
    assert.equal(s.activeContext, undefined);
    await restore(compileToDshV4(s, { mode: 'full-fidelity', cwd, sessionId: 'omnigent-public' }));
  });
