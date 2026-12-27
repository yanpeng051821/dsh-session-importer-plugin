import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { CrushAdapter } from '../src/adapters/crush.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

test('Crush scopes explicit catalogs and refuses synthetic-only prompts', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-crush-scope-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previous = process.env.CRUSH_GLOBAL_DATA;
  process.env.CRUSH_GLOBAL_DATA = join(root, 'global');
  t.after(() => {
    if (previous === undefined) delete process.env.CRUSH_GLOBAL_DATA;
    else process.env.CRUSH_GLOBAL_DATA = previous;
  });
  const project = join(root, 'work'), one = join(root, 'global-db', 'crush.db'), two = join(root, 'selected-db', 'crush.db');
  const register = async (dir: string, path: string) => {
    await mkdir(dir);
    await writeFile(join(dir, 'projects.json'), JSON.stringify({ projects: [{ path: project, data_dir: dirname(path) }] }));
  };
  await register(process.env.CRUSH_GLOBAL_DATA, one);
  const custom = join(root, 'custom-catalog');
  await register(custom, two);
  for (const [i, path] of [one, two].entries()) {
    await mkdir(dirname(path));
    const db = new DatabaseSync(path);
    try {
      db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,title TEXT,created_at INTEGER,updated_at INTEGER,parent_session_id TEXT);
        CREATE TABLE messages(id TEXT PRIMARY KEY,session_id TEXT,role TEXT,parts TEXT,created_at INTEGER,finished_at INTEGER);
        INSERT INTO sessions VALUES ('same','Saved name',1,2,NULL),('synthetic','Not a chat',1,2,NULL);`);
      const put = db.prepare("INSERT INTO messages VALUES (?,?,'user',?,1,1)");
      const text = (text: string) => ({ type: 'text', data: { text } });
      put.run('q', 'same', JSON.stringify([text(`Source ${i}`)]));
      put.run('shell', 'synthetic', JSON.stringify([text('Shell wrapper'), { type: 'shell_command', data: {} }]));
      put.run('report', 'synthetic', JSON.stringify([text('Report wrapper'), { type: 'sub_agent_report', data: {} }]));
    } finally { db.close(); }
  }
  const a = new CrushAdapter(), detected = await a.detect([custom]);
  const rows = (await a.discoverLocal(detected.roots)).sessions;
  const refs = rows.filter(r => r.sessionId === 'same');
  assert.equal(refs.length, 2);
  assert.notEqual(refs[0]?.project?.id, refs[1]?.project?.id);
  assert.deepEqual(new Set((await a.discoverLocal([two])).sessions.map(r => r.sourcePath)), new Set([two]));
  assert.deepEqual(new Set((await a.discoverLocal([custom])).sessions.map(r => r.sourcePath)), new Set([two]));
  for (const ref of refs) assert.equal(ref.sourceProfile, ref.sourcePath);
  const selected = refs.find(r => r.sourcePath === two)!;
  assert.deepEqual((await new CrushAdapter().readSession(selected)).turns.map(t => t.userText), ['Source 1']);
  await assert.rejects(a.readSession({ ...selected, sourcePath: one }), /source identity/);
  const unavailable = rows.find(r => r.sessionId === 'synthetic' && r.sourcePath === two)!;
  assert.equal(unavailable.bodyAvailable, false);
  await assert.rejects(a.readSession(unavailable), /no readable public prompts/);
  const spaces = await a.listWorkspaces(detected.roots);
  assert.equal(spaces.length, 2);
  for (const workspace of spaces) assert.equal((await a.listSessions(workspace)).length, 2);
});

test('Crush public SQLite reads its old tool pair without claiming a native model window',
  { skip: !process.env.CRUSH_PUBLIC_DB }, async () => {
    const path = process.env.CRUSH_PUBLIC_DB!, before = await readFile(path);
    const adapter = new CrushAdapter(), { sessions, warning } = await adapter.discoverLocal([path]);
    assert.equal(warning, undefined);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]?.title, 'Hello');
    assert.equal(sessions[0]?.bodyAvailable, true);
    const source = await new CrushAdapter().readSession(sessions[0]!);
    assert.equal(source.turns.length, 1);
    const calls = source.turns.flatMap(t => t.steps.flatMap(s => s.toolCalls));
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.name, 'view');
    assert.ok(calls[0]?.resultText);
    assert.equal(source.activeContext, undefined);
    const out = compileToDshV4(source, { mode: 'full-fidelity', sessionId: 'crush-public', cwd: '/tmp',
      budget: { nativeMaxTokens: 512 } });
    validateDshV4Events(out.header, out.events);
    if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
      const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
        ...await import(process.env.DSH_FORMAT_MODULE) };
      const stored = sdk.validateStoredEvents(out.header, JSON.parse(JSON.stringify(out.events)));
      sdk.assertReleasedV4Relationships({ header: out.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
      assert.ok(new sdk.Session(out.header.id, stored, out.header, 'restore').deriveMessages().length);
    }
    assert.equal(out.manifest.coverage.observedTurns, 1);
    assert.ok(out.manifest.activeContext.estimatedTokens <= 512);
    assert.deepEqual(await readFile(path), before);
  });

test('Crush discovers registered project stores and restores the summary ID even with tied timestamps', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-crush-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'project'), path = join(root, 'custom-data', 'crush.db');
  await mkdir(dirname(path));
  await writeFile(join(root, 'projects.json'), JSON.stringify({ projects: [
    { path: project, data_dir: dirname(path) }, { path: join(root, 'other'), data_dir: join(root, 'missing') },
  ] }));
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE sessions(id TEXT PRIMARY KEY, title TEXT, created_at INTEGER, updated_at INTEGER,
        parent_session_id TEXT, summary_message_id TEXT);
      CREATE TABLE messages(id TEXT PRIMARY KEY, session_id TEXT, role TEXT, parts TEXT, created_at INTEGER,
        finished_at INTEGER, is_summary_message INTEGER NOT NULL DEFAULT 0);
      INSERT INTO sessions VALUES ('root','Native title',1796280000,1796280001,NULL,'cut'),
        ('child','Child title',1796280000,1796280001,'root',NULL);`);
    const insert = db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?)');
    const msg = (id: string, role: string, parts: unknown[], summary = 0, session = 'root') =>
      insert.run(id, session, role, JSON.stringify(parts), 1796280000, 1796280000, summary);
    const text = (text: string, extra = {}) => ({ type: 'text', data: { text, ...extra } });
    msg('old', 'user', [text('Archive-only question')]);
    msg('old-answer', 'assistant', [text('Old answer '.repeat(1700))]);
    msg('cut', 'assistant', [text('Saved Crush summary'), { type: 'finish', data: { reason: 'end_turn' } }], 1);
    msg('hidden', 'user', [text('PRIVATE_SCAFFOLD', { hidden: true })]);
    msg('new', 'user', [text('Current question', { context: 'PRIVATE_HOST_CONTEXT' })]);
    msg('call', 'assistant', [{ type: 'tool_call', data: { id: 'call-1', name: 'read_file', input: '{}', finished: true } }]);
    msg('result', 'tool', [{ type: 'tool_result', data: { tool_call_id: 'call-1', content: 'Recorded tool result', metadata: 'PRIVATE_TOOL_META' } }]);
    msg('reply', 'assistant', [text('Current answer'), { type: 'reasoning', data: { thinking: 'PRIVATE_REASONING' } }]);
    msg('child-prompt', 'user', [text('Child prompt')], 0, 'child');
    const bytes = await Promise.all([readFile(path), readFile(`${path}-wal`)]);
    const adapter = new AdapterRegistry().get('crush')!;
    assert.ok(adapter);
    const roots = (await adapter.detect([root])).roots;
    const { sessions } = await adapter.discoverLocal!(roots);
    assert.deepEqual(sessions.map(s => s.sessionId).sort(), ['child', 'root']);
    const saved = sessions.find(s => s.sessionId === 'root')!;
    assert.equal(saved.projectSource, 'native');
    assert.equal(saved.workspacePath, project);
    assert.equal(saved.title, 'Native title');
    assert.equal(sessions.find(s => s.sessionId === 'child')?.parentSessionId, 'root');
    const source = await new AdapterRegistry().get('crush')!.readSession(saved);
    assert.deepEqual(source.turns.map(turn => turn.userText), ['Archive-only question', 'Current question']);
    assert.equal(source.turns[1]?.steps[0]?.toolCalls[0]?.resultText, 'Recorded tool result');
    assert.equal(source.compactions[0]?.beforeTurnIndex, 1);
    assert.equal(source.activeContext?.kind, 'native-resume');
    assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
    const output = compileToDshV4(source, { sessionId: 'imported-crush', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
    validateDshV4Events(output.header, output.events);
    assert.equal(output.manifest.activeContext.kind, 'native-resume');
    assert.equal(output.manifest.coverage.observedTurns, 2);
    if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
      const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
        ...await import(process.env.DSH_FORMAT_MODULE) };
      const stored = sdk.validateStoredEvents(output.header, JSON.parse(JSON.stringify(output.events)));
      sdk.assertReleasedV4Relationships({ header: output.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
      const messages = JSON.stringify(new sdk.Session(output.header.id, stored, output.header, 'restore').deriveMessages());
      assert.match(messages, /Saved Crush summary.*Current question.*Recorded tool result.*Current answer/);
      assert.doesNotMatch(messages, /Archive-only question|PRIVATE_/);
    }
    assert.deepEqual(await Promise.all([readFile(path), readFile(`${path}-wal`)]), bytes);
    db.exec("UPDATE sessions SET summary_message_id='child-prompt' WHERE id='root'");
    const stale = await adapter.readSession(saved);
    assert.equal(stale.activeContext, undefined);
    assert.deepEqual(stale.turns, source.turns);
    assert.equal(compileToDshV4(stale, { sessionId: 'bounded-crush', cwd: root, mode: 'full-fidelity',
      budget: { nativeMaxTokens: 256 } }).manifest.activeContext.excerptFrom, 'archive');
    db.exec("UPDATE sessions SET summary_message_id='reply' WHERE id='root'");
    const wrong = await adapter.readSession(saved);
    assert.equal(wrong.activeContext, undefined);
    assert.deepEqual(wrong.turns, source.turns);
    db.exec(`UPDATE sessions SET summary_message_id='cut' WHERE id='root';
      UPDATE messages SET finished_at=NULL WHERE id='reply'`);
    assert.equal((await adapter.readSession(saved)).activeContext, undefined);
    db.exec(`UPDATE messages SET finished_at=1796280000 WHERE id='reply'`);
    msg('long', 'assistant', [text('Long current context '.repeat(1700))]);
    const bounded = compileToDshV4(await adapter.readSession(saved), { sessionId: 'bounded-crush-current', cwd: root,
      mode: 'full-fidelity', budget: { nativeMaxTokens: 256 } });
    assert.equal(bounded.manifest.activeContext.excerptFrom, 'source-window');
    assert.ok(bounded.manifest.activeContext.estimatedTokens <= 256);
    assert.equal(bounded.manifest.coverage.observedTurns, 2);
  } finally { db.close(); }
});
