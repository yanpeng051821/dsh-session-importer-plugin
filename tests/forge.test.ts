import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ForgeAdapter } from '../src/adapters/forge.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const agent = 'forge', created = '2026-05-02 09:58:15.741021507', updated = '2026-05-02 10:00:16.848497543';
const msg = (role: string, content: string, extra = {}) => ({ message: { text: { role, content, ...extra } } });
const tool = (call_id: string, values: unknown[], is_error = false) =>
  ({ message: { tool: { call_id, name: 'read', output: { values, is_error } } } });
const frame = `Use the following summary frames as the authoritative reference for all coding suggestions and decisions. Do not re-explain or revisit it unless I ask. Additional summary frames will be added as the conversation progresses.

## Summary

### 1. User
Older work was summarized.

---

Proceed with implementation based on this context.`;

async function temp(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'forge-import-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function database(path: string) {
  await mkdir(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE conversations(conversation_id TEXT PRIMARY KEY, title TEXT, workspace_id INTEGER NOT NULL,
      context TEXT, created_at TEXT NOT NULL, updated_at TEXT, metrics TEXT);`);
  const put = db.prepare('INSERT INTO conversations VALUES (?,?,?,?,?,?,NULL)');
  return { db, add(id: string, name: string | null, workspace: bigint, body: object | string | null) {
    put.run(id, name, workspace, body === null || typeof body === 'string' ? body : JSON.stringify(body), created, updated);
  } };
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

test('ForgeCode reads the WAL snapshot, groups by native workspace and separates compaction evidence from user turns', async t => {
  const root = await temp(t), profile = join(root, 'forge'), path = join(profile, '.forge.db'), other = join(root, 'other', '.forge.db');
  const a = await database(path), b = await database(other);
  t.after(() => { a.db.close(); b.db.close(); });
  const stack = [
    msg('System', '<system_information><current_working_directory>/work/project</current_working_directory></system_information>\nPRIVATE_POLICY'),
    msg('User', frame), msg('User', `ARCHIVE_ONLY ${'old evidence '.repeat(1400)}`), msg('Assistant', 'Previous answer'),
    { text: { role: 'User', content: '<task>PRIVATE_INJECTED_TEMPLATE</task>',
      raw_content: { Text: 'Current question' } } },
    msg('User', 'PRIVATE_DROPPABLE', { droppable: true }),
    msg('User', 'PRIVATE_EXPANDED_COMMAND', { raw_content: { Command: { template: 'PRIVATE_COMMAND' } } }),
    { message: { image: { url: 'PRIVATE_IMAGE' } } },
    msg('Assistant', 'Checking', { reasoning_details: [{ text: 'PRIVATE_THOUGHT' }], tool_calls: [
      { call_id: 'call1', name: 'read', arguments: { path: 'example.txt' }, thought_signature: 'PRIVATE_SIG' },
      { call_id: 'call2', name: 'read', arguments: { path: 'missing.txt' } },
      { name: 'read', arguments: { path: 'PRIVATE_UNKEYED' } },
    ] }),
    tool('call0', [{ text: 'PRIVATE_ORPHAN' }]), tool('call1', [{ text: 'Evidence' }, { image: { url: 'PRIVATE_TOOL_IMAGE' } }]),
    tool('call2', [{ pair: [{ markdown: 'Not found' }, { text: 'PRIVATE_PAIR' }] }], true),
    msg('Assistant', 'Current answer'),
  ];
  a.add('common', 'Native Forge title', 9007199254740992n, { conversation_id: 'common', messages: stack, tools: ['PRIVATE_DEFINITION'] });
  a.add('other-project', null, 9007199254740993n, { messages: [msg('User', 'Different project')] });
  a.add('metadata-only', 'Not started', 9007199254740992n, null);
  b.add('common', 'Other profile title', 9007199254740992n, { messages: [msg('User', 'Other profile')] });
  const files = () => Promise.all([path, other].flatMap(p => ['', '-wal', '-shm'].map(s => readFile(p + s))));
  const before = await files(), adapter = new ForgeAdapter();
  assert.ok(new AdapterRegistry().get(agent) instanceof ForgeAdapter);
  const { sessions } = await adapter.discoverLocal([profile, path, other]);
  assert.equal(sessions.length, 4);
  assert.equal(new Set(sessions.map(s => s.project!.id)).size, 3);
  assert.equal(sessions.find(s => s.sessionId === 'metadata-only')?.bodyAvailable, false);
  const ref = sessions.find(s => s.sourcePath === path && s.sessionId === 'common')!;
  assert.equal(ref.projectSource, 'native');
  assert.equal(ref.workspacePath, '/work/project');
  assert.match(ref.project!.id, /9007199254740992/);
  assert.equal(ref.project!.displayName, 'project');
  assert.equal(ref.title, 'Native Forge title');
  const canonical = await new ForgeAdapter().readSession(ref);
  assert.equal(canonical.title, ref.title);
  assert.equal(canonical.createdAt, Date.parse('2026-05-02T09:58:15.741Z'));
  assert.deepEqual(canonical.turns.map(turn => turn.userText.slice(0, 16)), ['ARCHIVE_ONLY old', 'Current question']);
  assert.deepEqual(canonical.compactions.map(c => [c.kind, c.beforeTurnIndex, c.summaryText]),
    [['source-boundary', 0, '### 1. User\nOlder work was summarized.']]);
  assert.equal(canonical.activeContext, undefined);
  assert.equal(canonical.droppedThinkingCount, 1);
  assert.deepEqual(canonical.turns[1]?.steps[0]?.toolCalls.map(c => [c.callId, c.resultText, c.isError]),
    [['call1', 'Evidence', false], ['call2', 'Not found', true]]);
  assert.doesNotMatch(JSON.stringify(canonical), /PRIVATE_/);
  assert.deepEqual(await files(), before);
  await assert.rejects(adapter.readSession({ ...ref, sourcePath: other }), /Invalid ForgeCode session reference/);
  const result = compileToDshV4(canonical, { sessionId: 'forge-compacted', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 256 } });
  assert.equal(result.manifest.coverage.originalCompleteness, 'unknown');
  assert.deepEqual(result.manifest.coverage.retainedRanges, [{ start: 1, end: 2 }]);
  assert.equal(result.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(result.manifest.activeContext.estimatedTokens <= 256);
  assert.match(JSON.stringify(result.events), /ARCHIVE_ONLY/);
  const model = await restored(result);
  if (model) {
    assert.match(model, /Current question.*Current answer/);
    assert.doesNotMatch(model, /PRIVATE_|(?:old evidence ){100}/);
  }
  a.db.prepare('UPDATE conversations SET title=? WHERE conversation_id=?').run('Renamed', 'common');
  assert.notEqual((await adapter.readSession(ref)).sourceHash, canonical.sourceHash);
});

test('ForgeCode explicit SQLite sources preview metadata only and reject damaged or foreign contexts', async t => {
  const root = await temp(t), path = join(root, '.forge.db'), source = await database(path);
  t.after(() => source.db.close());
  source.add('session', null, 1n, { conversation_id: 'session', messages: [msg('User', 'PRIVATE_PROMPT')] });
  source.add('command', null, 1n, { messages: [msg('User', 'PRIVATE_EXPANSION', {
    raw_content: { Command: { name: 'review', parameters: ['changes'], template: 'PRIVATE_TEMPLATE' } },
  })] });
  source.add('foreign', null, 1n, { conversation_id: 'different', messages: [msg('User', 'Foreign prompt')] });
  source.add('oversized', null, 1n, null);
  source.db.exec("UPDATE conversations SET context=printf('%.*c',33554433,'x') WHERE conversation_id='oversized'");
  const adapter = new ForgeAdapter(), routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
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
  t.after(async () => { for (const dispose of cleanup.reverse()) await dispose(); });
  async function request(endpoint: string, body?: object) {
    const url = new URL(`http://local/api/session-importer/${endpoint}`);
    const response = await routes.get(url.pathname)!.fetch(new Request(url, body && { method: 'POST', body: JSON.stringify(body) }));
    assert.equal(response.status, 200);
    return response.json();
  }
  await request('custom-roots', { agentId: agent, path });
  const { sessions } = await request('local-index?agent=forge');
  const ref = sessions.find((row: { sessionId: string }) => row.sessionId === 'session');
  const preview = await request('preview', { ref });
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.equal(preview.manifest.coverage.mode, 'full-fidelity');
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_PROMPT|previewTurns/);
  const command = sessions.find((row: { sessionId: string }) => row.sessionId === 'command');
  const canonical = await adapter.readSession(command);
  assert.deepEqual(canonical.turns.map(turn => turn.userText), ['/review changes']);
  assert.doesNotMatch(JSON.stringify(canonical), /PRIVATE_/);
  const foreign = sessions.find((row: { sessionId: string }) => row.sessionId === 'foreign');
  assert.equal(foreign.bodyAvailable, false);
  await assert.rejects(adapter.readSession(foreign), /identity does not match/);
  const oversized = sessions.find((row: { sessionId: string }) => row.sessionId === 'oversized');
  assert.equal(oversized.bodyAvailable, false);
  await assert.rejects(adapter.readSession(oversized), /exceeds 32 MiB/);
  source.db.prepare('UPDATE conversations SET context=? WHERE conversation_id=?').run('{', 'session');
  await assert.rejects(adapter.readSession(ref), /Invalid ForgeCode conversation JSON/);
});

test('ForgeCode imports the public database with the native title and paired results',
  { skip: !process.env.FORGE_PUBLIC_FIXTURE }, async () => {
    const adapter = new ForgeAdapter();
    const { sessions } = await adapter.discoverLocal([process.env.FORGE_PUBLIC_FIXTURE!]);
    assert.equal(sessions.length, 1);
    const canonical = await adapter.readSession(sessions[0]!);
    assert.equal(canonical.title, 'Add Forge Support');
    assert.equal(canonical.originalCwd, '/workspace/dev/projects/agentsview');
    assert.equal(canonical.turns.length, 1);
    assert.equal(canonical.turns[0]?.steps[0]?.toolCalls[0]?.resultText, '<file path="/tmp/example.go">package main</file>');
    assert.doesNotMatch(JSON.stringify(canonical), /Inspecting the code first/);
    await restored(compileToDshV4(canonical, { sessionId: 'forge-public', cwd: '/tmp', mode: 'full-fidelity' }));
  });
