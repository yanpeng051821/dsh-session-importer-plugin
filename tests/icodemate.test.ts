import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { IcodeMateAdapter } from '../src/adapters/icodemate.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const agentId = 'icodemate', cwd = '/workspace/repo', time = 1_770_000_000_000;
const text = (text: string) => ({ type: 'text', text });
async function temp(t: { after(fn: () => Promise<void>): void }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icodemate-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function transcript(path: string, rows: object[]) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, rows.map(value => JSON.stringify(value)).join('\n') + '\n');
}
async function restore(source: Awaited<ReturnType<IcodeMateAdapter['readSession']>>, budget?: number) {
  const compiled = compileToDshV4(source, { sessionId: 'mate-dsh', cwd, mode: 'full-fidelity', budget: { nativeMaxTokens: budget ?? 64_000 } });
  validateDshV4Events(compiled.header, compiled.events);
  const { DSH_CONTRACT_MODULE: contract, DSH_SESSION_MODULE: session, DSH_FORMAT_MODULE: format } = process.env;
  if (!contract || !session || !format) return { compiled };
  const sdk = { ...await import(contract), ...await import(session), ...await import(format) };
  const events = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
  sdk.assertReleasedV4Relationships({ header: compiled.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
  return { compiled, messages: JSON.stringify(new sdk.Session(compiled.header.id, events, compiled.header, 'restore').deriveMessages()) };
}
const record = (type: string, uuid: string, parentUuid: string | null, content: unknown, id?: string) => ({
  type, uuid, parentUuid, cwd, timestamp: time, message: { role: type, id, content },
});

test('iCodeMate keeps CLI branches distinct and collapses streamed assistant snapshots', async t => {
  const root = await temp(t), profile = join(root, 'projects'), path = join(profile, 'native-project', 'session.jsonl');
  const base = [
    record('user', 'u1', null, 'First prompt'),
    record('assistant', 'a1', 'u1', [text('Working')], 'msg-one'),
    record('assistant', 'a2', 'a1', [text('Finished')], 'msg-one'),
    { type: 'custom-title', customTitle: 'Saved custom title' },
    { type: 'ai-title', aiTitle: 'Generated title' },
    { type: 'user', sessionName: 'Fallback name' },
    record('user', 'u2', 'a2', 'Main followup'),
    record('assistant', 'b1', 'u2', [text('Main answer')]),
    record('assistant', 'fork', 'a2', [text('Fork answer')]),
  ];
  await transcript(path, base);
  const a = new IcodeMateAdapter();
  assert.ok(new AdapterRegistry().get(agentId) instanceof IcodeMateAdapter);
  const projects = await a.listWorkspaces([profile, path]);
  assert.equal(projects.length, 1);
  assert.equal(projects[0]?.sessionCount, 2);
  const sessions = await a.listSessions(projects[0]!);
  assert.deepEqual(sessions.map(s => s.sessionId).sort(), ['session:b1', 'session:fork']);
  for (const ref of sessions) {
    const s = await a.readSession(ref);
    assert.equal(s.rootSessionId, 'session');
    assert.equal(s.title, ref.title);
    assert.match(s.title, /^Saved custom title/);
    assert.doesNotMatch(JSON.stringify(s.turns), /Working/);
    const isMain = ref.sessionId.endsWith(':b1');
    assert.match(JSON.stringify(s.turns), isMain ? /Main answer/ : /Fork answer/);
    assert.doesNotMatch(JSON.stringify(s.turns), isMain ? /Fork answer/ : /Main answer|Main followup/);
    await restore(s);
  }
  await transcript(path, [...base, record('assistant', 'future', 'missing', [text('Wrong parent')])]);
  await assert.rejects(a.readSession(sessions[0]!), /Unverified iCodeMate CLI parent/);
});

test('iCodeMate CLI retains compaction evidence and tool pairs, while DSH excerpts stay within budget', async t => {
  const root = await temp(t), path = join(root, 'project', 'session.jsonl'), a = new IcodeMateAdapter();
  const outside = join(root, 'outside.txt');
  await writeFile(outside, 'PRIVATE_OUTSIDE_FILE');
  await transcript(path, [
    record('user', 'u1', null, 'Initial question'),
    record('assistant', 'a1', 'u1', [text('Older reply. '.repeat(20_000))]),
    { type: 'system', subtype: 'compact_boundary', uuid: 'compaction', parentUuid: 'a1' },
    { ...record('user', 's1', 'compaction', 'Recorded summary'), isCompactSummary: true },
    record('user', 'u2', 's1', 'Latest question'),
    record('assistant', 'a2', 'u2', [{ type: 'thinking', thinking: 'PRIVATE_THINK' },
      { type: 'tool_use', id: 'call-1', name: 'read', input: { path: 'app.ts' } }]),
    { ...record('user', 'r1', 'a2', [{ type: 'tool_result', tool_use_id: 'call-1', content: 'Stored preview' }]),
      toolUseResult: { persistedOutputPath: outside } },
    record('assistant', 'a3', 'r1', [text('Latest answer')]),
  ]);
  const { sessions } = await a.discoverLocal([path]), s = await a.readSession(sessions[0]!);
  assert.equal(s.activeContext, undefined);
  assert.deepEqual(s.turns.map(t => t.userText), ['Initial question', 'Latest question']);
  assert.equal(s.turns[1]?.steps[0]?.toolCalls[0]?.resultText, 'Stored preview');
  assert.equal(s.compactions[0]?.summaryText, 'Recorded summary');
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE_THINK|PRIVATE_OUTSIDE_FILE/);
  const { compiled, messages } = await restore(s, 512);
  assert.equal(compiled.manifest.coverage.observedTurns, 2);
  assert.equal(compiled.manifest.activeContext.kind, 'bounded-history');
  assert.equal(compiled.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
  if (messages !== undefined) assert.match(messages, /Latest question.*Latest answer/);
});

test('iCodeMate opens SQLite WAL without changing source files and keeps revisions with identical IDs separate', async t => {
  const root = await temp(t), a = new IcodeMateAdapter(), paths = ['p1', 'p2'].map(p => join(root, p, 'icodemate.db'));
  const databases: DatabaseSync[] = [];
  t.after(() => databases.forEach(d => d.close()));
  for (const [i, path] of paths.entries()) {
    await mkdir(dirname(path), { recursive: true });
    const db = new DatabaseSync(path);
    databases.push(db);
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
      CREATE TABLE project(id TEXT PRIMARY KEY, worktree TEXT, name TEXT);
      CREATE TABLE session_v2(id TEXT PRIMARY KEY,directory TEXT,title TEXT,time_created INTEGER,time_updated INTEGER,project_id TEXT);
      CREATE TABLE session_message(id TEXT PRIMARY KEY,session_id TEXT,type TEXT,seq INTEGER,time_created INTEGER,data TEXT);`);
    db.prepare('INSERT INTO project VALUES(?,?,?)').run('p', cwd, 'Native workspace');
    db.prepare('INSERT INTO session_v2 VALUES(?,?,?,?,?,?)').run('same', cwd, `Native title ${i}`, time, time, 'p');
    db.prepare('INSERT INTO session_message VALUES(?,?,?,?,?,?)').run('u', 'same', 'user', 4, time, JSON.stringify({ text: `Prompt ${i}` }));
    db.prepare('INSERT INTO session_message VALUES(?,?,?,?,?,?)').run('a', 'same', 'assistant', 14, time, JSON.stringify({ content: [text('Answer')] }));
  }
  const snapshot = await Promise.all(paths.flatMap(p => [p, `${p}-wal`]).map(p => readFile(p)));
  const { sessions } = await a.discoverLocal(paths);
  assert.equal(sessions.length, 2);
  assert.notEqual(sessions[0]?.project?.id, sessions[1]?.project?.id);
  for (const [i, ref] of sessions.entries()) {
    const s = await a.readSession(ref);
    assert.equal(s.title, `Native title ${i}`);
    assert.equal(s.turns[0]?.userText, `Prompt ${i}`);
    await restore(s);
  }
  assert.deepEqual(await Promise.all(paths.flatMap(p => [p, `${p}-wal`]).map(p => readFile(p))), snapshot);
});

test('iCodeMate workbench admits explicit CLI and SQLite files and previews no transcript excerpts', async t => {
  const root = await temp(t), path = join(root, 'project', 'session.jsonl'), sql = join(root, 'icodemate.db');
  await transcript(path, [{ type: 'custom-title', customTitle: 'CLI title' }, record('user', 'u1', null, 'PRIVATE_CLI_PROMPT')]);
  const db = new DatabaseSync(sql);
  try {
    db.exec(`CREATE TABLE session(id TEXT PRIMARY KEY,directory TEXT,time_created INTEGER,time_updated INTEGER,title TEXT);
      CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,time_created INTEGER,data TEXT);
      CREATE TABLE part(id TEXT PRIMARY KEY,session_id TEXT,message_id TEXT,data TEXT);`);
    db.prepare('INSERT INTO session VALUES(?,?,?,?,?)').run('db-session', cwd, time, time, 'DB title');
    db.prepare('INSERT INTO message VALUES(?,?,?,?)').run('u', 'db-session', time, '{"role":"user"}');
    db.prepare('INSERT INTO part VALUES(?,?,?,?)').run('p', 'db-session', 'u', JSON.stringify(text('PRIVATE_SQL_PROMPT')));
  } finally { db.close(); }
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const cleanup: (() => void | Promise<void>)[] = [];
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
  for (const source of [path, sql]) await request('custom-roots', { agentId, path: source });
  const { sessions } = await request('local-index?agent=icodemate');
  for (const [source, title] of [[path, 'CLI title'], [sql, 'DB title']]) {
    const selected = sessions.find((s: { sourcePath: string }) => s.sourcePath === source);
    assert.equal(selected.title, title);
    const preview = await request('preview', { ref: selected });
    assert.equal(preview.manifest.coverage.observedTurns, 1);
    assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_|previewTurns/);
  }
});

test('iCodeMate reads the public embedded SQLite fixture, including ordered tool results and failure status',
  { skip: !process.env.ICODEMATE_PUBLIC_DB }, async () => {
    const a = new IcodeMateAdapter(), { sessions } = await a.discoverLocal([process.env.ICODEMATE_PUBLIC_DB!]);
    assert.equal(sessions.length, 3);
    const canonical = await Promise.all(sessions.map(s => a.readSession(s)));
    assert.deepEqual(sessions.map(s => s.title), canonical.map(s => s.title));
    assert.deepEqual(canonical.map(s => s.turns.length).sort(), [1, 1, 2]);
    const calls = canonical.flatMap(s => s.turns.flatMap(t => t.steps.flatMap(s => s.toolCalls)));
    assert.match(calls.find(c => c.name === 'read')?.resultText ?? '', /alpha.*beta.*gamma/s);
    assert.equal(calls.find(c => c.name === 'shell')?.isError, true);
    assert.doesNotMatch(JSON.stringify(canonical), /The user is asking me/);
    for (const s of canonical) await restore(s);
  });
