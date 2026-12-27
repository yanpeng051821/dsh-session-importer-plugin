import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { CursorAdapter } from '../src/adapters/cursor.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cursor-ide-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourcePath = join(root, 'globalStorage/state.vscdb');
  await mkdir(dirname(sourcePath));
  const db = new DatabaseSync(sourcePath);
  db.exec('CREATE TABLE cursorDiskKV(key TEXT PRIMARY KEY, value BLOB)');
  const put = db.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)');
  return { root, sourcePath, db, put: (key: string, data: unknown) => put.run(key, data === null ? null : JSON.stringify(data)) };
}
const agentId = 'cursor', sessionId = 'composer-1';
const composer = `composerData:${sessionId}`;
const chunk = (index: number) => `composerConvHeaders:${sessionId}:${String(index).padStart(6, '0')}`;
const bubble = (id: string) => `bubbleId:${sessionId}:${id}`;

test('Cursor IDE reads v18 header chunks in declared order, prefers the native title, and ignores stale extra chunks', async t => {
  const { root, sourcePath, db, put } = await fixture(t);
  put(composer, { _v: 18, name: 'Native composer title', fullConversationHeadersOnly: [],
    headerLog: { count: 4, chunkCount: 2 }, workspaceIdentifier: { id: 'ws1', uri: { fsPath: '/workspace/native' } } });
  put(chunk(1), [{ bubbleId: 'a', type: 2 }, { bubbleId: 'next', type: 1 }, { bubbleId: 'final', type: 2 }]);
  put(chunk(0), [{ bubbleId: 'u', type: 1 }]);
  put(chunk(2), [{ bubbleId: 'extra', type: 1 }]);
  put(bubble('u'), { text: 'User question', createdAt: '2026-10-01T12:00:00Z' });
  const longReply = 'Assistant response '.repeat(8000);
  put(bubble('a'), { text: longReply, createdAt: '2026-10-01T12:01:00Z' });
  put(bubble('next'), { text: 'Current Cursor question' });
  put(bubble('final'), { text: 'Current Cursor reply' });
  put(bubble('extra'), { text: 'Stale cached message' });
  db.close();
  const before = await readFile(sourcePath), a = new CursorAdapter();
  const { sessions } = await a.discoverLocal([root]);
  assert.equal(sessions[0]?.title, 'Native composer title');
  assert.equal(sessions[0]?.project?.path, '/workspace/native');
  assert.equal(sessions[0]?.bodyAvailable, true);
  const source = await new CursorAdapter().readSession(sessions[0]!);
  assert.equal(source.turns[0]?.timestamp, Date.parse('2026-10-01T12:00:00Z'));
  assert.equal(source.turns[0]?.userText, 'User question');
  assert.equal(source.turns[0]?.steps[0]?.assistantText, longReply);
  assert.equal(source.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(source), /Stale cached message/);
  const compiled = compileToDshV4(source, { sessionId: 'destination', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.coverage.observedTurns, 2);
  assert.equal(compiled.manifest.coverage.originalCompleteness, 'unknown');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
  assert.match(JSON.stringify(compiled.events), /Assistant response/);
  if (process.env.DSH_SESSION_MODULE) {
    const { Session } = await import(process.env.DSH_SESSION_MODULE);
    const messages = JSON.stringify(new Session(compiled.header.id, compiled.events, compiled.header, 'restore').deriveMessages());
    assert.match(messages, /Current Cursor question/);
    assert.match(messages, /Current Cursor reply/);
    assert.ok(!messages.includes(longReply));
    assert.ok(Buffer.byteLength(messages) < 4096, 'DSH reads an excerpt, not the archive');
  }
  assert.deepEqual(await readFile(sourcePath), before);
});

test('Cursor IDE tolerates NULL composers and does not attach replies across known gaps', async t => {
  const { root, db, put } = await fixture(t);
  put('composerData:deleted', null);
  put(composer, { name: 'Partial composer', headerLog: { count: 5, chunkCount: 3 } });
  put(chunk(0), [{ bubbleId: 'u1', type: 1 }]);
  put(chunk(1), null);
  put(chunk(2), [{ bubbleId: 'a1', type: 2 }, { bubbleId: 'null', type: 1 }, { bubbleId: 'u2', type: 1 }, { bubbleId: 'a2', type: 2 }]);
  put(bubble('u1'), { text: 'Earlier surviving question' });
  put(bubble('a1'), { text: 'Not known to answer the earlier question' });
  put(bubble('null'), null);
  put(bubble('u2'), { text: 'Later surviving question' });
  put(bubble('a2'), { text: 'Later answer' });
  db.close();
  const a = new CursorAdapter(), { sessions, warning } = await a.discoverLocal([root]);
  assert.equal(warning, undefined);
  assert.deepEqual(sessions.map(s => s.sessionId), [sessionId]);
  const source = await a.readSession(sessions[0]!);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Earlier surviving question', 'Later surviving question']);
  assert.equal(source.turns[0]?.steps.length, 0);
  assert.equal(source.turns[1]?.steps[0]?.assistantText, 'Later answer');
  assert.match(source.warnings.join(' '), /missing|incomplete|gap/i);
});

test('Cursor IDE does not silently fall back to stale inline payloads when declared chunks are malformed', async t => {
  const { root, sourcePath, db, put } = await fixture(t);
  put(composer, { headerLog: { count: 1, chunkCount: 1 }, conversationMap: { stale: { type: 1, text: 'Stale' } } });
  db.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)').run(chunk(0), '{bad-json');
  db.close();
  const a = new CursorAdapter();
  assert.equal((await a.discoverLocal([root])).sessions[0]?.bodyAvailable, false);
  await assert.rejects(a.readSession({ agentId, sessionId, sourcePath }), /header|json/i);
});

test('Cursor IDE retains the keyed legacy inline body when an older header references it', async t => {
  const { root, db, put } = await fixture(t);
  put(composer, { fullConversationHeadersOnly: [{ bubbleId: 'u', type: 1 }, { bubbleId: 'a', type: 2 }],
    conversationMap: { u: { text: 'Legacy inline question' }, a: { text: 'Legacy inline reply' } } });
  db.close();
  const a = new CursorAdapter(), { sessions } = await a.discoverLocal([root]);
  assert.equal(sessions[0]?.bodyAvailable, true);
  const source = await a.readSession(sessions[0]!);
  assert.equal(source.turns[0]?.userText, 'Legacy inline question');
  assert.equal(source.turns[0]?.steps[0]?.assistantText, 'Legacy inline reply');
});
