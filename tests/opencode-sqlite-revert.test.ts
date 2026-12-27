import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { OpenCodeAdapter } from '../src/adapters/opencode.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import type { CanonicalSession } from '../src/ir/types.ts';

const id = 'ses_fixture';
const sdk = process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE
  ? { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
    ...await import(process.env.DSH_FORMAT_MODULE) } : undefined;

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'opencode-sqlite-revert-'));
  const path = join(dir, 'opencode.db'), db = new DatabaseSync(path), adapter = new OpenCodeAdapter();
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { db, dir, path, read: () => adapter.readSession({ agentId: adapter.id, sessionId: id, sourcePath: path }) };
}

function verifyContinuation(source: CanonicalSession, cwd: string, expected: RegExp) {
  assert.equal(source.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(source), /REVERTED_/);
  for (const mode of ['full-fidelity', 'resume-lite'] as const) {
    const { header, events, manifest } = compileToDshV4(source, { sessionId: `revert-${mode}`, cwd, mode });
    validateDshV4Events(header, events);
    assert.equal(manifest.activeContext.kind, mode === 'full-fidelity' ? 'unverified-history' : 'resume-lite');
    assert.equal(manifest.coverage.observedTurns, 1);
    assert.equal(manifest.coverage.originalCompleteness, 'unknown');
    assert.doesNotMatch(JSON.stringify(events), /REVERTED_/);
    assert.match(JSON.stringify(events), expected);
    if (sdk) {
      const stored = sdk.validateStoredEvents(header, JSON.parse(JSON.stringify(events)));
      sdk.assertReleasedV4Relationships({ header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
      const messages = new sdk.Session(header.id, stored, header, 'restore').deriveMessages();
      assert.match(JSON.stringify(messages), expected);
      assert.doesNotMatch(JSON.stringify(messages), /REVERTED_/);
    }
  }
}

test('OpenCode legacy SQLite stops before the reverted part or whole message', async t => {
  const { db, dir, path, read } = await fixture(t);
  db.exec(`CREATE TABLE session(id TEXT,directory TEXT,title TEXT,time_created INTEGER,time_updated INTEGER,revert TEXT);
    CREATE TABLE message(id TEXT,session_id TEXT,time_created INTEGER,data TEXT);
    CREATE TABLE part(id TEXT,message_id TEXT,session_id TEXT,time_created INTEGER,data TEXT);`);
  db.prepare('INSERT INTO session VALUES (?,?,?,?,?,NULL)').run(id, dir, 'Reverted legacy example', 1, 5);
  const msg = (key: string, time: number, data: object) =>
    db.prepare('INSERT INTO message VALUES (?,?,?,?)').run(key, id, time, JSON.stringify(data));
  const part = (key: string, message: string, time: number, data: object) =>
    db.prepare('INSERT INTO part VALUES (?,?,?,?,?)').run(key, message, id, time, JSON.stringify(data));
  msg('msg_1', 1, { role: 'user' });
  msg('msg_2', 2, { role: 'assistant', parentID: 'msg_1' });
  msg('msg_3', 3, { role: 'user' });
  msg('msg_4', 4, { role: 'assistant', parentID: 'msg_3', summary: true, finish: 'stop' });
  part('prt_1', 'msg_1', 1, { type: 'text', text: 'Kept question' });
  part('prt_3', 'msg_2', 2, { type: 'tool', tool: 'read', callID: 'call-3',
    state: { status: 'completed', input: {}, output: 'REVERTED_TOOL' } });
  part('prt_2', 'msg_2', 3, { type: 'text', text: 'Kept answer' });
  part('prt_4', 'msg_3', 4, { type: 'text', text: 'REVERTED_PROMPT' });
  part('prt_5', 'msg_4', 5, { type: 'text', text: 'REVERTED_SUMMARY' });
  const mark = (marker: unknown) => db.prepare('UPDATE session SET revert=?').run(JSON.stringify(marker));
  mark({ messageID: 'msg_2', partID: 'prt_3', diff: 'REVERTED_DIFF' });
  const before = await readFile(path);
  const partial = await read();
  verifyContinuation(partial, dir, /Kept question.*Kept answer/);
  assert.deepEqual(partial.compactions, []);
  assert.deepEqual(await readFile(path), before);
  mark({ messageID: 'msg_2' });
  const whole = await read();
  verifyContinuation(whole, dir, /Kept question/);
  assert.notEqual(whole.sourceHash, partial.sourceHash);
  assert.equal(whole.turns[0]?.steps.length, 0);

  for (const marker of [{}, { messageID: 'msg_missing' }, { messageID: 'msg_2', partID: '' },
    { messageID: 'msg_2', partID: 'prt_1' }, { messageID: 'msg_2', partID: 'prt_missing' }]) {
    mark(marker);
    await assert.rejects(read, /revert/i);
  }
  mark({ messageID: 'msg_2', partID: 'prt_3' });
  db.exec("UPDATE part SET session_id='ses_other' WHERE id='prt_3'");
  await assert.rejects(read, /revert/i);
  db.exec("UPDATE part SET session_id='ses_fixture' WHERE id='prt_3'; UPDATE message SET time_created=0 WHERE id='msg_3'");
  await assert.rejects(read, /revert/i);
});

test('OpenCode modern SQLite cuts by sequence, refusing ambiguous and legacy part boundaries', async t => {
  const { db, dir, read } = await fixture(t);
  db.exec(`CREATE TABLE session_v2(id TEXT,directory TEXT,title TEXT,time_created INTEGER,time_updated INTEGER,revert TEXT);
    CREATE TABLE session_message(id TEXT,session_id TEXT,type TEXT,seq INTEGER,time_created INTEGER,data TEXT);
    CREATE TABLE session_part(message_id TEXT,type TEXT,ordinal INTEGER,call_id TEXT,data TEXT);`);
  db.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?,NULL)').run(id, dir, 'Reverted modern example', 1, 5);
  const msg = (key: string, type: string, seq: number, data: object) =>
    db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?)').run(key, id, type, seq, 100 - seq, JSON.stringify(data));
  msg('msg_b', 'user', 20, { text: 'REVERTED_BOUNDARY' });
  msg('msg_z', 'user', 10, { text: 'Kept modern question' });
  msg('msg_y', 'assistant', 15, { time: { completed: 6 }, content: [{ type: 'text', text: 'Kept modern answer' }] });
  msg('msg_a', 'compaction', 30, { status: 'completed', reason: 'auto', summary: 'REVERTED_SUMMARY' });
  const mark = (marker: unknown) => db.prepare('UPDATE session_v2 SET revert=?').run(JSON.stringify(marker));
  mark({ messageID: 'msg_b' });
  verifyContinuation(await read(), dir, /Kept modern question.*Kept modern answer/);
  mark({ messageID: 'msg_b', partID: 'prt_legacy' });
  await assert.rejects(read, /revert/i);
  mark({ messageID: 'msg_b' });
  db.exec("UPDATE session_message SET seq=20 WHERE id='msg_a'");
  await assert.rejects(read, /revert/i);
});
