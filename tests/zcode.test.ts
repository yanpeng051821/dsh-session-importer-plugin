import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ZCodeAdapter } from '../src/adapters/zcode.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const stamp = 1_790_000_000_000, agent = 'zcode', session = 'ses-zcode';
const body = (text: string, blockIndex?: number) => ({ type: 'text', text, blockIndex });
async function temp(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'zcode-import-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function fixture(path: string) {
  await mkdir(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE session(id TEXT PRIMARY KEY, project_id TEXT, workspace_id TEXT, directory TEXT,
      title TEXT, time_created INTEGER, time_updated INTEGER, time_deleted INTEGER, parent_id TEXT, task_type TEXT, revert TEXT);
    CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, sequence INTEGER, data TEXT);
    CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, sequence INTEGER, data TEXT);`);
  function addSession(id: string, project: string, title: string, extra: { deleted?: number; parent?: string; task?: string; rewind?: object } = {}) {
    db.prepare('INSERT INTO session VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id, project, 'workspace', `/work/${project}`,
      title, stamp, stamp, extra.deleted ?? null, extra.parent ?? null, extra.task ?? null, extra.rewind ? JSON.stringify(extra.rewind) : null);
  }
  function add(id: string, sequence: number, role: string, parts: object[], info: object = {}, owner = session) {
    db.prepare('INSERT INTO message VALUES(?,?,?,?,?)').run(id, owner, stamp, sequence, JSON.stringify({ role, ...info }));
    for (const [i, part] of parts.entries()) db.prepare('INSERT INTO part VALUES(?,?,?,?,?,?)')
      .run(`${id}-${i}`, id, owner, stamp, i, JSON.stringify(part));
  }
  return { db, addSession, add };
}
async function readBack(result: ReturnType<typeof compileToDshV4>) {
  validateDshV4Events(result.header, result.events);
  if (!process.env.DSH_CONTRACT_MODULE || !process.env.DSH_SESSION_MODULE || !process.env.DSH_FORMAT_MODULE) return;
  const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
    ...await import(process.env.DSH_FORMAT_MODULE) };
  const events = sdk.validateStoredEvents(result.header, JSON.parse(JSON.stringify(result.events)));
  sdk.assertReleasedV4Relationships({ header: result.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
  return JSON.stringify(new sdk.Session(result.header.id, events, result.header, 'restore').deriveMessages());
}

test('ZCode archives ordered WAL history and restores only the verified compaction window', async t => {
  const root = await temp(t), path = join(root, 'db', 'db.sqlite'), f = await fixture(path);
  t.after(() => f.db.close());
  f.addSession(session, 'one', 'Native ZCode title');
  f.addSession('deleted', 'one', 'PRIVATE_DELETED', { deleted: stamp });
  f.addSession('child', 'two', 'Child', { parent: session, task: 'subagent' });
  f.add('child-u', 0, 'user', [body('Child prompt')], {}, 'child');
  const compact = (anchor = 'summary') => ({
    type: 'compaction', compactBoundary: { boundaryId: 'boundary', summaryMessageIds: ['summary'],
      preservedSegment: { anchorMessageId: anchor, headMessageId: 'kept', tailMessageId: 'kept-a' } },
    metadata: { compactLeadingMessageIds: ['lead'] },
  });
  f.add('current-a', 7, 'assistant', [body('Current answer', 3),
    { type: 'tool', callID: 'read-1', tool: 'Read', blockIndex: 2, state: { status: 'completed', input: { path: 'file.txt' }, output: 'Evidence' } },
    { type: 'reasoning', text: 'PRIVATE_REASONING', blockIndex: 1 }, body('Checking', 0),
    { type: 'tool', callID: 'shot', tool: 'browser', state: { input: { source: 'browser_turn_end' }, output: 'PRIVATE_SCREENSHOT' } }]);
  f.add('early', 0, 'user', [body(`ARCHIVE_ONLY ${'early evidence '.repeat(1300)}`)]);
  f.add('early-a', 1, 'assistant', [body('Earlier answer')]);
  f.add('kept', 2, 'user', [body('Kept question')]);
  f.add('kept-a', 3, 'assistant', [body('Kept answer')]);
  f.add('lead', 4, 'user', [body('PRIVATE_ANNOUNCEMENT')], { synthetic: true });
  f.add('summary', 5, 'user', [{ ...body('PRIVATE_WRAPPER'), synthetic: true }, compact()],
    { semantics: { origin: 'agent_runtime', kind: 'compact_summary', uiVisibility: 'hidden' },
      summary: { body: 'Saved summary', diffs: ['PRIVATE_DIFF'] }, system: 'PRIVATE_SYSTEM' });
  f.add('current', 6, 'user', [body('Current question'), { ...body('PRIVATE_REMINDER'), synthetic: true }]);
  const files = () => Promise.all(['', '-wal', '-shm'].map(s => readFile(path + s)));
  const before = await files(), a = new ZCodeAdapter();
  assert.ok(new AdapterRegistry().get(agent) instanceof ZCodeAdapter);
  const { sessions } = await a.discoverLocal([root, path]);
  assert.equal(sessions.length, 2);
  const ref = sessions.find(row => row.sessionId === session)!;
  assert.equal(ref.title, 'Native ZCode title');
  assert.equal(ref.projectSource, 'native');
  assert.equal(sessions.find(row => row.sessionId === 'child')?.relation, 'subagent');
  const canonical = await new ZCodeAdapter().readSession(ref);
  assert.equal(canonical.originalCwd, '/work/one');
  assert.equal(canonical.turns.length, 3);
  assert.deepEqual(canonical.turns.at(-1)?.steps.map(s => s.assistantText), ['Checking', '', 'Current answer']);
  assert.equal(canonical.turns.at(-1)?.steps[1]?.toolCalls[0]?.resultText, 'Evidence');
  assert.deepEqual(canonical.compactions.map(c => [c.summaryText, c.beforeTurnIndex]), [['Saved summary', 2]]);
  assert.equal(canonical.activeContext?.kind, 'native-resume');
  assert.doesNotMatch(JSON.stringify(canonical), /PRIVATE_/);
  assert.deepEqual(await files(), before);
  const compiled = compileToDshV4(canonical, { sessionId: 'zcode', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 2048 } });
  assert.equal(compiled.manifest.activeContext.kind, 'native-resume');
  assert.deepEqual(compiled.manifest.coverage.retainedRanges, [{ start: 1, end: 3 }]);
  assert.match(JSON.stringify(compiled.events), /ARCHIVE_ONLY/);
  const model = await readBack(compiled);
  if (model) {
    assert.match(model, /Saved summary.*Kept question.*Kept answer.*Current question.*Evidence.*Current answer/);
    assert.doesNotMatch(model, /ARCHIVE_ONLY|PRIVATE_/);
  }
  f.add('unknown-summary', 8, 'user', [], { semantics: { kind: 'compact_summary', uiVisibility: 'hidden' },
    summary: { body: 'New summary with missing boundary' } });
  assert.equal((await a.readSession(ref)).activeContext, undefined);
  f.db.prepare('DELETE FROM message WHERE id=?').run('unknown-summary');
  f.db.prepare('UPDATE part SET data=? WHERE id=?').run(JSON.stringify(compact('unknown')), 'summary-1');
  const fallback = await a.readSession(ref);
  assert.equal(fallback.activeContext, undefined);
  assert.notEqual(fallback.sourceHash, canonical.sourceHash);
  const bounded = compileToDshV4(fallback, { sessionId: 'zcode-bounded', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 256 } });
  assert.equal(bounded.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(bounded.manifest.activeContext.estimatedTokens <= 256);
  await readBack(bounded);
});

test('ZCode explicit stores isolate profiles, preserve the selected rewind branch and preview metadata only', async t => {
  const root = await temp(t), path = join(root, 'db.sqlite'), f = await fixture(path);
  t.after(() => f.db.close());
  f.addSession(session, 'one', 'Saved title', { rewind: { targetMessageID: 'discard', branchCutAfterMessageID: 'discard-a', keptMessageIDs: ['first'] } });
  f.add('new', 3, 'user', [body('PRIVATE_NEW')]);
  f.add('discard', 1, 'user', [body('PRIVATE_ABANDONED')]);
  f.add('discard-a', 2, 'assistant', [body('PRIVATE_OLD_REPLY')]);
  f.add('first', 0, 'user', [body('PRIVATE_FIRST')]);
  const adapter = new ZCodeAdapter(), routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const cleanup: Array<() => void | Promise<void>> = [], detect = adapter.detect.bind(adapter);
  t.mock.method(adapter, 'detect', async (roots: string[]) => ({ ...await detect(roots), roots }));
  t.mock.method(AdapterRegistry.prototype, 'list', () => [adapter]);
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
  const { sessions } = await request('local-index?agent=zcode'), ref = sessions[0];
  const canonical = await adapter.readSession(ref);
  assert.deepEqual(canonical.turns.map(t => t.userText), ['PRIVATE_FIRST', 'PRIVATE_NEW']);
  assert.doesNotMatch(JSON.stringify(canonical), /PRIVATE_ABANDONED|PRIVATE_OLD_REPLY/);
  await assert.rejects(adapter.readSession({ ...ref, sourceProfile: join(root, 'other') }), /Invalid ZCode session reference/);
  const preview = await request('preview', { ref });
  assert.equal(preview.manifest.coverage.observedTurns, 2);
  assert.equal(preview.manifest.coverage.mode, 'full-fidelity');
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_|previewTurns/);
  f.db.prepare('UPDATE session SET revert=? WHERE id=?').run(JSON.stringify({ targetMessageID: 'missing' }), session);
  await assert.rejects(adapter.readSession(ref), /rewind boundary/);
});

test('ZCode public legacy database preserves the native catalog without inventing a user prompt from tool results',
  { skip: !process.env.ZCODE_PUBLIC_FIXTURE }, async t => {
    const adapter = new ZCodeAdapter(), { sessions } = await adapter.discoverLocal([process.env.ZCODE_PUBLIC_FIXTURE!]);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]?.title, 'Tool session');
    assert.equal(sessions[0]?.workspacePath, '/workspace/code/acme-app');
    await assert.rejects(adapter.readSession(sessions[0]!), /No readable user turns/);
    const root = await temp(t), path = join(root, 'db.sqlite');
    await copyFile(process.env.ZCODE_PUBLIC_FIXTURE!, path);
    const db = new DatabaseSync(path), sourceId = sessions[0]!.sessionId;
    try {
      // The public fixture is tool-only; add a user turn to a copy to exercise legacy pairing.
      db.prepare('INSERT INTO message VALUES(?,?,?,?)').run('user-first', sourceId, '2026-07-06T13:00:00Z', '{"role":"user"}');
      db.prepare('INSERT INTO part VALUES(?,?,?,?,?)').run('part-user-first', 'user-first', sourceId, null,
        JSON.stringify(body('Read the auth file')));
    } finally { db.close(); }
    const { sessions: copies } = await adapter.discoverLocal([path]);
    const source = await adapter.readSession(copies[0]!);
    assert.deepEqual(source.turns.map(t => t.userText), ['Read the auth file']);
    assert.equal(source.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'package auth');
    await readBack(compileToDshV4(source, { sessionId: 'zcode-legacy', cwd: root, mode: 'full-fidelity' }));
  });
