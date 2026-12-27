import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { TraeAdapter } from '../src/adapters/trae.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { apply, type HostContext } from '../src/host.ts';

const now = 1796338400000;
const user = (content: string) => ({ role: 'user', content });
const reply = (content: string) => ({ role: 'assistant', content });

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'trae-modular-')));
  const path = join(root, 'decrypted.db');
  const db = new DatabaseSync(path);
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE project (id INTEGER PRIMARY KEY, project_id TEXT, absolute_path TEXT);
    CREATE TABLE chat_session (session_id TEXT, project_id TEXT, session_title TEXT, created_at INTEGER, updated_at INTEGER, deleted_at INTEGER);
    CREATE TABLE history_v2 (id INTEGER, session_id TEXT, messages TEXT, created_at INTEGER);
    CREATE TABLE settings (secret TEXT);
    INSERT INTO settings VALUES ('PRIVATE_CREDENTIAL');
    INSERT INTO project VALUES (1,'project-one','/work/project'), (2,'project-two','/work/project');`);
  const session = db.prepare('INSERT INTO chat_session VALUES (?,?,?,?,?,?)');
  const entry = db.prepare('INSERT INTO history_v2 VALUES (?,?,?,?)');
  return { root, path, db,
    session: (id: string, project = 'project-one', deleted = 0) => session.run(id, project, 'Native title', now, now + 1, deleted),
    entry: (order: number, id: string, value: unknown) => entry.run(order, id, JSON.stringify(value), now + order),
  };
}

test('TRAE ModularData discovers native projects and imports only the selected public history from WAL', async t => {
  const f = await fixture(t);
  f.session('first');
  f.session('second', 'project-two');
  f.session('deleted', 'project-two', now);
  f.entry(2, 'first', { raw_messages: [user('Next request '.repeat(900)), reply('Final answer')] });
  f.entry(1, 'first', { raw_messages: [{ role: 'system', content: 'PRIVATE_SYSTEM' }, user('First request'),
    { role: 'assistant', content: [{ type: 'thinking', text: 'PRIVATE_THINKING' }, { type: 'text', text: 'Public reply' }] },
    { role: 'tool', content: 'PRIVATE_TOOL' }], messages: [user('PRIVATE_MIRROR')] });
  f.entry(3, 'second', [user('PRIVATE_OTHER_SESSION')]);
  const before = await Promise.all([readFile(f.path), readFile(`${f.path}-wal`)]);
  const adapter = new TraeAdapter();
  assert.deepEqual((await adapter.discoverLocal([f.root])).sessions, []);
  assert.ok((await adapter.detect([f.path])).roots.includes(f.path));
  const { sessions } = await adapter.discoverLocal([f.path]);
  assert.deepEqual(sessions.map(s => s.sessionId), ['first', 'second']);
  const first = sessions[0]!;
  assert.equal(first.project?.path, '/work/project');
  assert.equal(first.workspacePath, undefined);
  assert.equal(first.title, 'Native title');
  assert.notEqual(first.project?.id, sessions[1]?.project?.id);
  const canonical = await new TraeAdapter().readSession(first);
  assert.equal(canonical.turns[0]?.userText, 'First request');
  assert.equal(canonical.turns[0]?.steps[0]?.assistantText, 'Public reply');
  assert.match(canonical.turns[1]!.userText, /^Next request/);
  assert.doesNotMatch(JSON.stringify(canonical), /PRIVATE_/);
  assert.equal(canonical.activeContext, undefined);
  assert.equal(canonical.originalCwd, undefined);
  const { header, events, manifest } = compileToDshV4(canonical, {
    sessionId: 'trae-modular', cwd: f.root, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 },
  });
  validateDshV4Events(header, events);
  assert.equal(manifest.coverage.observedTurns, 2);
  assert.equal(manifest.activeContext.excerptFrom, 'archive');
  assert.ok(manifest.activeContext.estimatedTokens <= 512);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(header, JSON.parse(JSON.stringify(events)));
    sdk.assertReleasedV4Relationships({ header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const messages = JSON.stringify(new sdk.Session(header.id, stored, header, 'restore').deriveMessages());
    assert.match(messages, /Next request/);
    assert.doesNotMatch(messages, /PRIVATE_/);
  }
  assert.deepEqual(await Promise.all([readFile(f.path), readFile(`${f.path}-wal`)]), before);
  f.db.exec("UPDATE chat_session SET project_id='project-two' WHERE session_id='first'");
  await assert.rejects(adapter.readSession(first), /project changed/);
});

test('TRAE ModularData rejects ambiguous identities, malformed batches and duplicated ordering keys', async t => {
  const f = await fixture(t);
  f.session('duplicate');
  f.session('duplicate', 'project-two', now);
  f.session('bad');
  f.session('bad-order');
  f.entry(1, 'bad', [user('Question')]);
  f.entry(2, 'bad', { unknown: [] });
  f.entry(3, 'bad-order', [user('Ambiguous')]);
  f.entry(3, 'bad-order', [user('Another')]);
  const adapter = new TraeAdapter();
  const ref = { agentId: adapter.id, sourcePath: f.path };
  assert.ok(!(await adapter.discoverLocal([f.path])).sessions.some(s => s.sessionId === 'duplicate'));
  await assert.rejects(adapter.readSession({ ...ref, sessionId: 'duplicate' }), /identity is ambiguous/);
  await assert.rejects(adapter.readSession({ ...ref, sessionId: 'bad' }), /message envelope/);
  await assert.rejects(adapter.readSession({ ...ref, sessionId: 'bad-order' }), /history order/);
});

test('the workbench accepts explicitly selected TRAE ModularData without exposing transcript excerpts', async t => {
  const f = await fixture(t);
  f.session('review');
  f.entry(1, 'review', [user('PRIVATE_TRANSCRIPT'), reply('Reply')]);
  t.mock.method(AdapterRegistry.prototype, 'list', () => [new TraeAdapter()]);
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const disposers: Array<() => void | Promise<void>> = [];
  apply({
    connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    workspaceRegistry: { list: async () => [], create: async () => { throw Error('Not part of preview'); } },
    sessionPersistence: {
      create: async () => { throw Error('Not part of preview'); },
      open: async () => { throw Error('Not part of preview'); },
    },
    effect(fn) { const dispose = fn(); if (dispose) disposers.push(dispose); },
  }, { directory: join(f.root, 'host') });
  t.after(async () => { for (const dispose of disposers) await dispose(); });
  async function request(endpoint: string, body?: object) {
    const url = new URL(`http://local/api/session-importer/${endpoint}`);
    const route = routes.get(url.pathname);
    assert.ok(route);
    const response = await route.fetch(new Request(url, body && { method: 'POST', body: JSON.stringify(body) }));
    assert.equal(response.status, 200);
    return response.json();
  }
  await request('custom-roots', { agentId: 'trae', path: f.path });
  const index = await request('local-index?agent=trae');
  const ref = index.sessions.find((s: { sessionId: string }) => s.sessionId === 'review');
  assert.ok(ref?.bodyAvailable);
  const preview = await request('preview', { ref });
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.equal(preview.manifest.coverage.originalCompleteness, 'unknown');
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_TRANSCRIPT|previewTurns/);
});
