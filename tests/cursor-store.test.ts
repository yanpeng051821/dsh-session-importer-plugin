import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { CursorAdapter } from '../src/adapters/cursor.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const id = '12345678-0000-4000-8000-000000000001';
const id2 = '12345678-0000-4000-8000-000000000002';
const id3 = '12345678-0000-4000-8000-000000000003';
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const bytes = (row: object) => Buffer.from(JSON.stringify(row));

function field(tag: number, body: Buffer) {
  let left = body.length;
  const length: number[] = [];
  while (left >= 128) { length.push(128 | (left % 128)); left = Math.floor(left / 128); }
  return Buffer.concat([Buffer.from([tag, ...length, left]), body]);
}

test('Cursor discovers CLI and ACP Store independently and follows only verified reachable blobs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cursor-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'chats', 'workspace-hash', id, 'store.db');
  const acp = join(root, 'acp-sessions', id2);
  const empty = join(root, 'acp-sessions', id3);
  for (const directory of [dirname(path), acp, empty]) await mkdir(directory, { recursive: true });
  await writeFile(join(dirname(path), 'meta.json'), JSON.stringify({ schemaVersion: 1, cwd: root }));
  await writeFile(join(acp, 'meta.json'), JSON.stringify({ schemaVersion: 1, cwd: root, title: 'ACP listing' }));
  await writeFile(join(empty, 'meta.json'), JSON.stringify({ schemaVersion: 1, cwd: root, title: 'Metadata only' }));
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE blobs(id TEXT PRIMARY KEY,data BLOB); CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT)');
  const insert = db.prepare('INSERT OR IGNORE INTO blobs VALUES (?,?)');
  const put = (data: Buffer) => { const digest = sha(data); insert.run(digest, data); return Buffer.from(digest, 'hex'); };
  const prompt = put(bytes({ role: 'user', content: 'Original Cursor question' }));
  const call = put(field(0x22, bytes({ role: 'assistant', content: [
    { type: 'text', text: 'Inspecting' }, { type: 'reasoning', text: 'PRIVATE_REASONING' },
    { type: 'tool-call', toolCallId: 'c', toolName: 'inspect', args: {} },
  ] })));
  const response = put(bytes({ role: 'tool', tool_call_id: 'c', content: 'Actual tool output' }));
  const reply = put(bytes({ role: 'assistant', content: 'Final reply '.repeat(2700) }));
  const system = put(bytes({ role: 'system', content: 'PRIVATE_SYSTEM' }));
  put(bytes({ role: 'tool', tool_call_id: 'c', content: 'ABANDONED_OUTPUT' }));
  const subtree = put(Buffer.concat([field(0x0a, call), field(0x0a, response), field(0x0a, reply)]));
  const graph = put(Buffer.concat([field(0x0a, system), field(0x0a, prompt), field(0x12, subtree)]));
  db.prepare('INSERT INTO meta VALUES (?,?)').run('0', bytes({ latestRootBlobId: graph.toString('hex'),
    name: 'Cursor Store native title', createdAt: 1_790_000_000_000 }).toString('hex'));
  db.close();
  const before = await readFile(path);
  await writeFile(join(acp, 'store.db'), before);
  const a = new CursorAdapter();
  const discovered = await a.discoverLocal([root, join(root, 'chats'), join(root, 'acp-sessions')]);
  assert.deepEqual(discovered.sessions.map(row => [row.sessionId, row.bodyAvailable, row.workspacePath]).sort(),
    [[id, true, root], [id2, true, root], [id3, false, root]]);
  assert.equal(discovered.sessions.find(row => row.sessionId === id)?.title, 'Cursor Store native title');
  const ref = { agentId: 'cursor', sessionId: id, sourcePath: path };
  const source = await a.readSession(ref);
  assert.equal(source.title, 'Cursor Store native title');
  assert.equal(source.activeContext, undefined);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Original Cursor question']);
  assert.equal(source.turns[0]!.steps[0]!.toolCalls[0]!.resultText, 'Actual tool output');
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_|ABANDONED_/);
  assert.deepEqual((await a.readSession({ ...ref, sourcePath: join(acp, 'store.db'), sessionId: id2 })).turns, source.turns);
  const compiled = compileToDshV4(source, { sessionId: 'target', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.activeContext.excerptFrom, 'archive');
  assert.equal(compiled.manifest.coverage.originalCompleteness, 'unknown');
  assert.deepEqual(await readFile(path), before);
  await assert.rejects(a.readSession({ ...ref, sessionId: id2 }), /identity/);
  const broken = new DatabaseSync(path);
  broken.prepare('UPDATE blobs SET data=? WHERE id=?').run(bytes({ role: 'user', content: 'Changed' }), prompt.toString('hex'));
  broken.close();
  await assert.rejects(a.readSession(ref), /blob digest mismatch/);
  const missing = new DatabaseSync(path);
  missing.prepare('DELETE FROM blobs WHERE id=?').run(prompt.toString('hex'));
  missing.close();
  await assert.rejects(a.readSession(ref), /blob reference is missing/);
});

test('Cursor reads the ordered 2026.03.20 CLI turn store without treating it as a compressed model window', async t => {
  const config = await mkdtemp(join(tmpdir(), 'cursor-native-turns-'));
  t.after(() => rm(config, { recursive: true, force: true }));
  const path = join(config, 'chats', 'workspace-a', id, 'store.db');
  await mkdir(dirname(path), { recursive: true });
  const original = process.env.CURSOR_CONFIG_DIR;
  process.env.CURSOR_CONFIG_DIR = config;
  t.after(() => {
    if (original === undefined) delete process.env.CURSOR_CONFIG_DIR;
    else process.env.CURSOR_CONFIG_DIR = original;
  });
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA user_version=1; CREATE TABLE blobs(id TEXT PRIMARY KEY,data BLOB); CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT)');
    const insert = db.prepare('INSERT OR IGNORE INTO blobs VALUES (?,?)');
    const put = (value: Buffer) => { const hash = sha(value); insert.run(hash, value); return Buffer.from(hash, 'hex'); };
    const testTurn = (prompt: string, answer: string, request: string) => {
      const p = put(Buffer.concat([field(0x0a, Buffer.from(prompt)), field(0x12, Buffer.from(request))]));
      const a = put(field(0x0a, field(0x0a, Buffer.from(answer))));
      return put(field(0x0a, Buffer.concat([field(0x0a, p), field(0x12, a), field(0x1a, Buffer.from(request))])));
    };
    const early = testTurn('Earlier Cursor prompt', 'Earlier Cursor reply', 'one');
    const late = testTurn('Latest Cursor prompt', 'Latest Cursor reply '.repeat(2000), 'two');
    testTurn('Unreachable prompt', 'Unreachable reply', 'orphan');
    const state = Buffer.concat([field(0x42, early), field(0x42, late)]);
    const publish = (root: Buffer, agentId: string = id) => db.prepare('INSERT OR REPLACE INTO meta VALUES (?,?)').run('0',
      bytes({ agentId, latestRootBlobId: root.toString('hex'), name: 'Cursor turn store' }).toString('hex'));
    publish(put(state));
    const adapter = new CursorAdapter();
    const { roots } = await adapter.detect();
    const detected = roots.find(root => root.endsWith(`${config.split('/').at(-1)}/chats`));
    assert.ok(detected);
    const { sessions } = await adapter.discoverLocal([detected]);
    assert.equal(sessions.length, 1);
    const ref = sessions[0]!;
    assert.equal(ref.projectSource, 'fallback');
    assert.equal(ref.project?.displayName, 'workspace-a');
    assert.equal(ref.workspacePath, undefined);
    assert.equal(ref.title, 'Cursor turn store');
    const before = await readFile(path);
    const source = await new CursorAdapter().readSession(ref);
    assert.deepEqual(source.turns.map(turn => turn.userText), ['Earlier Cursor prompt', 'Latest Cursor prompt']);
    assert.equal(source.turns[0]?.steps[0]?.assistantText, 'Earlier Cursor reply');
    assert.equal(source.activeContext, undefined);
    assert.doesNotMatch(JSON.stringify(source), /Unreachable/);
    const result = compileToDshV4(source, { sessionId: 'target', cwd: config, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
    validateDshV4Events(result.header, result.events);
    assert.equal(result.manifest.coverage.observedTurns, 2);
    assert.equal(result.manifest.activeContext.excerptFrom, 'archive');
    assert.ok(result.manifest.activeContext.estimatedTokens <= 512);
    if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
      const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
        ...await import(process.env.DSH_FORMAT_MODULE) };
      const stored = sdk.validateStoredEvents(result.header, JSON.parse(JSON.stringify(result.events)));
      sdk.assertReleasedV4Relationships({ header: result.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
      const messages = new sdk.Session(result.header.id, stored, result.header, 'restore').deriveMessages();
      assert.match(JSON.stringify(messages), /Latest Cursor prompt/);
      assert.doesNotMatch(JSON.stringify(messages), /Unreachable/);
    }
    assert.deepEqual(await readFile(path), before);
    publish(put(state), id2);
    await assert.rejects(adapter.readSession(ref), /agent ID does not match/);
    publish(put(Buffer.concat([state, Buffer.from([0x48, 0x01])])));
    await assert.rejects(adapter.readSession(ref), /Unsupported Cursor Store conversation state/);
    publish(put(Buffer.concat([state, field(0x42, Buffer.alloc(32))])));
    await assert.rejects(adapter.readSession(ref), /blob reference is missing/);
  } finally { db.close(); }
});
