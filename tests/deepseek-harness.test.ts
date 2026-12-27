import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import test, { type TestContext } from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { sessionFromRecords } from '../src/adapters/message-records.ts';

const agent = 'deepseek-harness', id = 'source-dsh', cwd = '/workspace/example';
const getAdapter = () => {
  const value = new AdapterRegistry().get(agent);
  assert.ok(value?.discoverLocal, 'DSH offline logs must be independently registered');
  return { detect: value.detect.bind(value), discover: value.discoverLocal.bind(value), read: value.readSession.bind(value) };
};
async function temp(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-native-import-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function put(path: string, data: string | Buffer) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data);
}
const jsonl = (...rows: object[]) => rows.map(r => JSON.stringify(r)).join('\n') + '\n';

test('DSH offline import keeps the archive and restores the source surface without adding synthetic turns', async t => {
  const root = await temp(t), path = join(root, 'session.v4.jsonl.zstd');
  const original = await sessionFromRecords({ agent: 'fixture', id, cwd, path, title: 'Original DSH title',
    created: 1700000000000, updated: 1700000001000, sourceHash: 'fixture', rows: [
      { role: 'user', content: 'Old archive question' },
      { role: 'assistant', content: 'Legacy reply '.repeat(8000) },
      { role: 'user', content: 'Current archive question' },
      { role: 'assistant', content: 'Current answer' },
    ] });
  const c = compileToDshV4({ ...original, activeContext: { kind: 'native-resume', messages: [
    { role: 'user', text: 'Current archive question' }, { role: 'assistant', text: 'Current answer' },
  ] } }, { sessionId: id, cwd, mode: 'full-fidelity' });
  const bytes = zstdCompressSync(Buffer.from(jsonl({ type: 'session', ...c.header }, ...c.events)));
  await put(path, bytes);
  const a = getAdapter();
  assert.deepEqual((await a.detect([path])).roots, [path]);
  const { sessions } = await a.discover([path]);
  assert.equal(sessions[0]?.title, 'Original DSH title');
  assert.equal(sessions[0]?.project?.path, cwd);
  const source = await getAdapter().read(sessions[0]!);
  assert.deepEqual(source.turns.map(t => t.userText), ['Old archive question', 'Current archive question']);
  assert.deepEqual(source.activeContext?.kind === 'native-snapshot' && source.activeContext.messages.map(m => m.text),
    ['Current archive question', 'Current answer']);
  const restored = compileToDshV4(source, { sessionId: 'destination', cwd, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(restored.header, restored.events);
  assert.equal(restored.manifest.coverage.observedTurns, 2);
  assert.equal(restored.manifest.activeContext.kind, 'native-snapshot');
  if (process.env.DSH_SESSION_MODULE) {
    const { Session } = await import(process.env.DSH_SESSION_MODULE);
    const messages = JSON.stringify(new Session(restored.header.id, restored.events, restored.header, 'restore').deriveMessages());
    assert.match(messages, /Current archive question/);
    assert.doesNotMatch(messages, /Old archive question/);
  }
  assert.deepEqual(await readFile(path), bytes);
});

test('DSH offline import never substitutes a stale generation for a newer session artifact', async t => {
  const root = await temp(t), folder = join(root, 'example', id);
  const old = join(folder, 'session.jsonl'), newest = join(folder, 'session.v5.jsonl');
  const head = { type: 'session', id, createdAt: 1700000000000, cwd, delegationDepth: 0 };
  await put(old, jsonl({ ...head, version: 0 }));
  await put(newest, jsonl({ ...head, version: 5 }));
  const a = getAdapter();
  assert.equal((await a.discover([root])).sessions.length, 0);
  await assert.rejects(a.read({ agentId: agent, sessionId: id, sourcePath: old }), /generation/i);
});

test('DSH offline import excludes inherited parent turns from a fork', async t => {
  const root = await temp(t), path = join(root, 'example', id, 'session.v4.jsonl');
  const original = await sessionFromRecords({ agent: 'fixture', id, cwd, path, title: 'Fork',
    created: 1700000000000, updated: 1700000001000, sourceHash: 'fixture', rows: [
      { role: 'user', content: 'PRIVATE_PARENT_PROMPT' }, { role: 'assistant', content: 'PRIVATE_PARENT_ANSWER' },
      { role: 'user', content: 'Fork question' }, { role: 'assistant', content: 'Fork answer' },
    ] });
  const c = compileToDshV4(original, { sessionId: id, cwd, mode: 'full-fidelity' });
  const cut = c.events.findIndex(e => e.type === 'turn/start' && e.data.turn === 2);
  assert.ok(cut > 0);
  await put(path, jsonl({ type: 'session', ...c.header, parentSession: 'parent', isSeeded: true },
    ...c.events.slice(0, cut),
    { type: 'session/end-seed', seq: cut, time: c.events[cut]!.time, data: { inherited: true } },
    ...c.events.slice(cut).map(e => ({ ...e, seq: e.seq + 1 }))));
  const a = getAdapter(), { sessions } = await a.discover([root]);
  const s = await a.read(sessions[0]!);
  assert.equal(s.parentSessionId, 'parent');
  assert.deepEqual(s.turns.map(t => t.userText), ['Fork question']);
  assert.equal(s.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE_PARENT_/);
});

test('DSH offline import decodes the public v0 fixture with the released migration catalog',
  { skip: !process.env.DSH_PUBLIC_V0_FIXTURE }, async t => {
    const root = await temp(t), path = join(root, 'session.jsonl');
    await put(path, await readFile(process.env.DSH_PUBLIC_V0_FIXTURE!));
    const a = getAdapter(), { sessions } = await a.discover([path]);
    assert.equal(sessions[0]?.title, 'Summarize notes');
    const s = await a.read(sessions[0]!);
    assert.equal(s.turns[0]?.userText, 'Open notes.txt and summarize it');
    assert.equal(s.turns[0]?.steps[0]?.toolCalls[0]?.name, 'read_file');
    assert.match(s.turns[0]?.steps[0]?.toolCalls[0]?.resultText ?? '', /milk/);
    assert.doesNotMatch(JSON.stringify(s), /Read the file first/);
  });
