import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { KiloCliAdapter } from '../src/adapters/kilo-cli.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

test('Kilo CLI uses old timestamp/ID order and keeps legacy-only history separately', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kilo-legacy-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'kilo.db'), db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec(`CREATE TABLE session (id TEXT PRIMARY KEY,directory TEXT,title TEXT,time_created INTEGER,time_updated INTEGER,
    project_id TEXT,parent_id TEXT,time_archived INTEGER,revert TEXT);
    INSERT INTO session VALUES ('ses_projection','/work','Timestamp order',1700000000000,1700000006000,'global',NULL,NULL,NULL),
      ('ses_legacy','/work','Legacy title',1700000000000,1700000006000,'global',NULL,NULL,NULL);
    CREATE TABLE session_message (id TEXT PRIMARY KEY,session_id TEXT REFERENCES session(id),type TEXT,time_created INTEGER,data TEXT);
    INSERT INTO session_message VALUES
      ('msg_z','ses_projection','assistant',1700000002000,'{"content":[{"type":"text","text":"Second reply"}]}'),
      ('msg_a','ses_projection','assistant',1700000002000,'{"content":[{"type":"text","text":"First reply"}]}'),
      ('msg_q','ses_projection','user',1700000001000,'{"text":"Ask in old format"}'),
      ('msg_compact','ses_projection','compaction',1700000003000,'{"summary":"Saved summary","recent":"","reason":"auto"}'),
      ('msg_tail','ses_projection','user',1700000004000,'{"text":"Recent prompt"}');
    CREATE TABLE message (id TEXT PRIMARY KEY,session_id TEXT REFERENCES session(id),time_created INTEGER,data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY,message_id TEXT REFERENCES message(id),session_id TEXT,data TEXT);
    INSERT INTO message VALUES ('msg_la','ses_legacy',1700000001000,'{"role":"user"}'),
      ('msg_lb','ses_legacy',1700000002000,'{"role":"assistant"}');
    INSERT INTO part VALUES ('prt_q','msg_la','ses_legacy','{"type":"text","text":"Legacy question"}'),
      ('prt_t','msg_lb','ses_legacy','{"type":"tool","callID":"inspect","tool":"read","state":{"status":"completed","output":"Saved output","input":{}}}');`);
  const adapter = new KiloCliAdapter(), catalog = await adapter.discoverLocal([path]);
  assert.equal(catalog.warning, undefined);
  assert.equal(catalog.sessions.length, 2);
  const projection = catalog.sessions.find(row => row.sessionId === 'ses_projection')!;
  const legacy = catalog.sessions.find(row => row.sessionId === 'ses_legacy')!;
  assert.ok(projection.bodyAvailable && legacy.bodyAvailable);
  const projected = await adapter.readSession(projection);
  assert.deepEqual(projected.turns.map(turn => turn.userText), ['Ask in old format', 'Recent prompt']);
  assert.deepEqual(projected.turns[0]?.steps.map(step => step.assistantText), ['First reply', 'Second reply']);
  assert.match(JSON.stringify(projected.activeContext), /Saved summary.*Recent prompt/);
  assert.doesNotMatch(JSON.stringify(projected.activeContext), /Ask in old format/);
  const old = await new KiloCliAdapter().readSession(legacy);
  assert.equal(old.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Saved output');
  assert.equal(old.activeContext, undefined);
  db.exec(`INSERT INTO session_message VALUES ('msg_overlap','ses_legacy','user',1700000003000,'{"text":"Ambiguous overlap"}');`);
  assert.equal((await adapter.discoverLocal([path])).sessions.find(row => row.sessionId === legacy.sessionId)?.bodyAvailable, false);
  await assert.rejects(adapter.readSession(legacy), /relative order is not verified/);
  db.exec(`DROP TABLE session_message; UPDATE part SET session_id='ses_projection' WHERE id='prt_t';`);
  assert.equal((await adapter.discoverLocal([path])).sessions.find(row => row.sessionId === legacy.sessionId)?.bodyAvailable, true);
  await assert.rejects(adapter.readSession(legacy), /part ownership/);
});

test('Kilo CLI follows the sequenced table owner when beta and release metadata coexist', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kilo-beta-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'kilo.db'), db = new DatabaseSync(path);
  t.after(() => db.close());
  const metadata = `(id TEXT PRIMARY KEY,directory TEXT,title TEXT,time_created INTEGER,time_updated INTEGER,
    project_id TEXT,parent_id TEXT,time_archived INTEGER,revert TEXT)`;
  db.exec(`CREATE TABLE session ${metadata};
    CREATE TABLE session_v2 ${metadata};
    INSERT INTO session VALUES ('s','/stale','Stale mirror title',1,2,'global',NULL,NULL,NULL);
    INSERT INTO session_v2 VALUES
      ('s','/beta','Beta title',1,2,'global','parent',2,NULL),
      ('parent','/beta','Beta parent',1,2,'global',NULL,NULL,NULL),
      ('tools','/beta','Assistant-only session',1,2,'global',NULL,NULL,NULL);
    CREATE TABLE session_message (id TEXT PRIMARY KEY,session_id TEXT REFERENCES session_v2(id),
      type TEXT,seq INTEGER,data TEXT,time_created INTEGER);
    INSERT INTO session_message VALUES
      ('m1','s','user',1,'{"text":"Beta question"}',1),
      ('m2','s','assistant',2,'{"content":[{"type":"text","text":"Beta answer"}]}',2),
      ('m3','tools','assistant',1,'{"content":[{"type":"text","text":"Assistant only"}]}',1);`);
  const adapter = new KiloCliAdapter();
  const catalog = await adapter.discoverLocal([path]);
  assert.equal(catalog.warning, undefined);
  assert.equal(catalog.sessions.length, 3);
  const selected = catalog.sessions.find(row => row.sessionId === 's')!;
  assert.equal(selected.title, 'Beta title');
  assert.equal(selected.workspacePath, '/beta');
  assert.equal(selected.archived, true);
  assert.equal(selected.parentSessionId, 'parent');
  const session = await new KiloCliAdapter().readSession(selected);
  assert.equal(session.title, 'Beta title');
  assert.deepEqual(session.turns.map(turn => turn.userText), ['Beta question']);
  assert.equal(session.parentSessionId, 'parent');
  const assistantOnly = catalog.sessions.find(row => row.sessionId === 'tools')!;
  assert.equal(assistantOnly.bodyAvailable, false);
  await assert.rejects(adapter.readSession(assistantOnly), /no readable sequenced public user messages/);
  db.exec(`INSERT INTO session_message VALUES ('collision','s','user',2,'{"text":"Unordered duplicate"}',3);`);
  await assert.rejects(adapter.readSession(selected), /ambiguous Kilo message order/i);
  db.exec(`ALTER TABLE session_message RENAME TO old_messages;
    CREATE TABLE session_message AS SELECT * FROM old_messages;`);
  assert.equal((await adapter.discoverLocal([path])).sessions.length, 0);
  await assert.rejects(adapter.readSession(selected), /ambiguous Kilo session table/i);
});

test('Kilo CLI legacy SQLite reads message/part content from the public Kilo 7.5.0 export',
  { skip: !process.env.KILO_CLI_LEGACY_PUBLIC_EXPORT }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'kilo-public-legacy-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const path = join(root, 'kilo.db'), db = new DatabaseSync(path);
    try {
      const { info, messages } = JSON.parse(await readFile(process.env.KILO_CLI_LEGACY_PUBLIC_EXPORT!, 'utf8'));
      db.exec(`CREATE TABLE session (id TEXT PRIMARY KEY,directory TEXT,title TEXT,time_created INTEGER,time_updated INTEGER,
        project_id TEXT,parent_id TEXT,time_archived INTEGER,revert TEXT);
        CREATE TABLE message (id TEXT PRIMARY KEY,session_id TEXT REFERENCES session(id),time_created INTEGER,data TEXT);
        CREATE TABLE part (id TEXT PRIMARY KEY,message_id TEXT REFERENCES message(id),session_id TEXT,data TEXT);`);
      db.prepare(`INSERT INTO session (id,directory,title,time_created,time_updated,project_id,parent_id,time_archived)
        VALUES (?,?,?,?,?,?,?,?)`).run(info.id, info.directory, info.title,
        info.time.created, info.time.updated, info.projectID, info.parentID ?? null, info.time.archived ?? null);
      const insertMessage = db.prepare('INSERT INTO message VALUES (?,?,?,?)');
      const insertPart = db.prepare('INSERT INTO part VALUES (?,?,?,?)');
      for (const { info: message, parts } of messages) {
        insertMessage.run(message.id, message.sessionID, message.time.created, JSON.stringify(message));
        for (const part of parts) insertPart.run(part.id, part.messageID, part.sessionID, JSON.stringify(part));
      }
    } finally { db.close(); }
    const adapter = new KiloCliAdapter(), catalog = await adapter.discoverLocal([path]);
    assert.equal(catalog.warning, undefined);
    assert.equal(catalog.sessions.length, 1);
    assert.equal(catalog.sessions[0]?.bodyAvailable, true);
    const source = await adapter.readSession(catalog.sessions[0]!);
    assert.equal(source.turns.length, 4);
    assert.equal(source.turns.flatMap(turn => turn.steps.flatMap(step => step.toolCalls)).filter(tool => tool.resultText !== undefined).length, 3);
    assert.equal(source.activeContext, undefined);
    const out = compileToDshV4(source, { mode: 'full-fidelity', sessionId: 'kilo-public-legacy', cwd: root,
      budget: { nativeMaxTokens: 512 } });
    await verifyReadback(out);
    assert.equal(out.manifest.coverage.importedSpan, 'all-observed');
    assert.ok(out.manifest.activeContext.estimatedTokens <= 512);
  });

async function verifyReadback(out: ReturnType<typeof compileToDshV4>) {
  validateDshV4Events(out.header, out.events);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(out.header, JSON.parse(JSON.stringify(out.events)));
    sdk.assertReleasedV4Relationships({ header: out.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    assert.ok(new sdk.Session(out.header.id, stored, out.header, 'restore').deriveMessages().length);
  }
}

test('Kilo CLI imports the public beta database without promoting reasoning to conversation',
  { skip: !process.env.KILO_CLI_BETA_PUBLIC_DB }, async () => {
    const path = process.env.KILO_CLI_BETA_PUBLIC_DB!;
    const before = await readFile(path), adapter = new KiloCliAdapter();
    const catalog = await adapter.discoverLocal([path]);
    assert.equal(catalog.warning, undefined);
    assert.equal(catalog.sessions.length, 3);
    assert.equal(new Set(catalog.sessions.map(row => row.project?.id)).size, 1);
    let turns = 0, tools = 0;
    for (const [i, ref] of catalog.sessions.entries()) {
      assert.equal(ref.bodyAvailable, true);
      const source = await new KiloCliAdapter().readSession(ref);
      turns += source.turns.length;
      tools += source.turns.flatMap(turn => turn.steps.flatMap(step => step.toolCalls)).filter(tool => tool.resultText !== undefined).length;
      const out = compileToDshV4(source, { mode: 'full-fidelity', sessionId: `kilo-public-beta-${i}`, cwd: '/tmp',
        budget: { nativeMaxTokens: 512 } });
      await verifyReadback(out);
      assert.equal(out.manifest.coverage.importedSpan, 'all-observed');
      assert.ok(out.manifest.activeContext.estimatedTokens <= 512);
    }
    assert.equal(turns, 4);
    assert.equal(tools, 2);
    assert.deepEqual(await readFile(path), before);
  });
