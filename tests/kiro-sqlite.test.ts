import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { KiroCliAdapter } from '../src/adapters/kiro-cli.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const at = 1796338000000;
const ask = (prompt: string) => ({ user: { content: { Prompt: { prompt } } }, assistant: { Response: { content: 'Answer' } } });
const body = (conversation_id: string, history: unknown[]) => JSON.stringify({
  conversation_id, history, transcript: ['PRIVATE_CACHED_TRANSCRIPT'],
  latest_summary: ['PRIVATE_RUNTIME_SUMMARY'],
});

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-kiro-sqlite-')));
  const path = join(root, 'data.sqlite3');
  const db = new DatabaseSync(path);
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE conversations_v2 (
      key TEXT NOT NULL, conversation_id TEXT NOT NULL, value TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (key, conversation_id)
    );
    CREATE TABLE auth_kv (key TEXT, value TEXT);
    INSERT INTO auth_kv VALUES ('token', 'PRIVATE_CREDENTIAL');`);
  const insert = db.prepare('INSERT INTO conversations_v2 VALUES (?, ?, ?, ?, ?)');
  return { root, path, db, save: (key: string, id: string, raw: string, updated = at) => insert.run(key, id, raw, at, updated) };
}

test('Kiro CLI SQLite discovers the latest revision and reads committed WAL without changing the source', async t => {
  const { root, path, save } = await fixture(t);
  save('/old-project', 'main', body('main', [ask('Abandoned copy')]), at - 1);
  save('/current-project', 'main', body('main', [
    { user: { content: { Prompt: { prompt: 'Actual question' } } }, assistant: { ToolUse: {
      content: 'Checking', tool_uses: [{ id: 'read-1', name: 'read', args: { path: 'notes.md' } }],
    } } },
    { user: { content: { ToolUseResults: { tool_use_results: [
      { tool_use_id: 'read-1', status: 'Success', content: [{ Text: 'Recorded result' }] },
    ] } } }, assistant: { Response: { content: 'Final answer' } } },
    ask('Follow-up '.repeat(900)),
  ]));
  save('', 'unassigned', body('unassigned', [ask('Another session')]));
  const adapter = new KiroCliAdapter();
  assert.ok((await adapter.detect([path])).roots.includes(path));
  const sourceBefore = await Promise.all([readFile(path), readFile(`${path}-wal`)]);
  const { sessions, warning } = await adapter.discoverLocal([path, root]);
  assert.equal(warning, undefined);
  assert.equal(sessions.length, 2);
  const ref = sessions.find(s => s.sessionId === 'main')!;
  assert.equal(ref.workspacePath, '/current-project');
  assert.equal(ref.title, 'Actual question');
  assert.equal(ref.updatedAt, at);
  assert.equal(sessions.find(s => s.sessionId === 'unassigned')?.workspacePath, undefined);
  const canonical = await new KiroCliAdapter().readSession(ref);
  assert.equal(canonical.turns.length, 2);
  assert.equal(canonical.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Recorded result');
  assert.equal(canonical.turns[0]?.steps[1]?.assistantText, 'Final answer');
  assert.equal(canonical.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(canonical), /Abandoned copy|PRIVATE_/);
  const { header, events, manifest } = compileToDshV4(canonical, { sessionId: 'kiro-sqlite', cwd: root,
    mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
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
    assert.match(messages, /Follow-up/);
    assert.doesNotMatch(messages, /Abandoned copy|PRIVATE_/);
  }
  assert.deepEqual(await Promise.all([readFile(path), readFile(`${path}-wal`)]), sourceBefore);
  save('/moved-project', 'main', body('main', [ask('Moved')]), at + 1);
  await assert.rejects(adapter.readSession(ref), /changed project/);
});

test('Kiro CLI SQLite does not guess ties, stale revisions or payload identity', async t => {
  const { root, path, save } = await fixture(t);
  save('/a', 'tie', body('tie', [ask('A')]));
  save('/b', 'tie', body('tie', [ask('B')]));
  save('/a', 'broken', body('broken', [ask('Older readable copy')]), at - 1);
  save('/b', 'broken', body('other-id', [ask('Wrong identity')]));
  const adapter = new KiroCliAdapter();
  const { sessions } = await adapter.discoverLocal([root]);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]?.bodyAvailable, false);
  await assert.rejects(adapter.readSession(sessions[0]!), /identity/);
  await assert.rejects(adapter.readSession({ agentId: adapter.id, sourcePath: path, sessionId: 'tie' }), /ambiguous/);
});

test('Kiro CLI SQLite reads the public reference fixture', { skip: !process.env.DSH_KIRO_SQLITE_FIXTURE }, async () => {
  const path = process.env.DSH_KIRO_SQLITE_FIXTURE!;
  const adapter = new KiroCliAdapter();
  const { sessions } = await adapter.discoverLocal([path]);
  const ref = sessions.find(s => s.sessionId === 'sqlite-session');
  assert.ok(ref?.bodyAvailable);
  const canonical = await adapter.readSession(ref);
  assert.deepEqual(canonical.turns.map(t => t.userText), ['Build the Kiro parser', 'Read the source first']);
  assert.equal(canonical.activeContext, undefined);
});

test('the workbench accepts a Kiro SQLite file and previews coverage without returning messages', async t => {
  const { root, path, save } = await fixture(t);
  save('/workspace', 'review', body('review', [ask('Visible title'), ask('PRIVATE_SECOND_MESSAGE')]));
  t.mock.method(AdapterRegistry.prototype, 'list', () => [new KiroCliAdapter()]);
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
  }, { directory: join(root, 'host') });
  t.after(async () => { for (const dispose of disposers) await dispose(); });
  async function request(endpoint: string, body?: object) {
    const url = new URL(`http://local/api/session-importer/${endpoint}`);
    const route = routes.get(url.pathname);
    assert.ok(route);
    const response = await route.fetch(new Request(url, body && { method: 'POST', body: JSON.stringify(body) }));
    assert.equal(response.status, 200);
    return response.json();
  }
  await request('custom-roots', { agentId: 'kiro-cli', path });
  const { sessions } = await request('local-index?agent=kiro-cli');
  const ref = sessions.find((s: { sessionId: string }) => s.sessionId === 'review');
  assert.ok(ref?.bodyAvailable);
  const result = await request('preview', { ref });
  assert.equal(result.manifest.coverage.observedTurns, 2);
  assert.equal(result.manifest.coverage.originalCompleteness, 'unknown');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_|previewTurns/);
});
