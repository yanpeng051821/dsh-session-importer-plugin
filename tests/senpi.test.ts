import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const agentId = 'senpi', sessionId = 'native-thread', cwd = '/workspace/example';
const timestamp = '2026-12-03T01:00:00.000Z';
const header = { type: 'session', version: 3, id: sessionId, cwd, timestamp };
const e = (id: string, parentId: string | null, data: object) => ({ id, parentId, timestamp, ...data });
const msg = (id: string, parentId: string | null, role: string, content: unknown, extra: object = {}) =>
  e(id, parentId, { type: 'message', message: { role, content, ...extra, timestamp: Date.parse(timestamp) } });
const block = (text: string) => ({ type: 'text', text });
const call = (runtimeItemKey: string) => ({ type: 'toolCall', id: 'same-native-call-id', name: 'read_file', arguments: { path: 'index.ts' }, runtimeItemKey });
const result = (id: string, parentId: string, key: object, value: string) => ({
  ...msg(id, parentId, 'toolResult', [block(value)], { toolCallId: 'same-native-call-id' }), ...key,
});
const adapter = () => {
  const a = new AdapterRegistry().get(agentId);
  assert.ok(a?.discoverLocal, 'Senpi needs its own CLI session adapter');
  return { detect: a.detect.bind(a), discover: a.discoverLocal.bind(a), read: a.readSession.bind(a) };
};
async function temp(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-senpi-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function put(path: string, ...rows: object[]) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
}

test('Senpi cold reads the selected branch and durable title; only continuation gets compaction and context edits', async t => {
  const dir = await temp(t);
  const journal = join(dir, 'sessions', '--workspace-example--', '2026-12-03T01-00-00_native-thread.jsonl');
  const old = 'Old assistant message '.repeat(8000);
  await put(journal, header,
    msg('u1', null, 'user', 'Old user prompt'), msg('a1', 'u1', 'assistant', [block(old)]),
    msg('stale', 'a1', 'user', 'ABANDONED_BRANCH'),
    e('title', 'stale', { type: 'session_info', name: 'Native Senpi title' }),
    msg('u2', 'a1', 'user', 'Keep this question'), msg('a2', 'u2', 'assistant', [call('blk:m1:0')]),
    result('r2', 'a2', { runtimeItemKey: 'blk:m1:0' }, 'Original tool text'),
    e('c', 'r2', { type: 'compaction', summary: 'Native checkpoint', firstKeptEntryId: 'u2' }),
    e('edit', 'c', { type: 'context_edit', targetId: 'r2', replacement: { content: 'Reduced tool text' } }),
    msg('u3', 'edit', 'user', 'Latest question'),
    msg('a3', 'u3', 'assistant', [call('exe:second')]), result('r3', 'a3', { runtimeItemKey: 'exe:second' }, 'Second result'),
    msg('a4', 'r3', 'assistant', [block('Latest reply'), { type: 'thinking', thinking: 'PRIVATE_REASONING' }]),
    e('arc', 'a4', { type: 'custom', customType: 'session_archived', data: { sessionId, archived: true } }));
  const before = await readFile(journal), a = adapter();
  assert.ok((await a.detect([journal])).roots.includes(journal));
  const { sessions } = await a.discover([join(dir, 'sessions'), journal]);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]?.title, 'Native Senpi title');
  assert.equal(sessions[0]?.project?.path, cwd);
  assert.equal(sessions[0]?.archived, true);
  const source = await adapter().read(sessions[0]!);
  assert.deepEqual(source.turns.map(t => t.userText), ['Old user prompt', 'Keep this question', 'Latest question']);
  assert.deepEqual(source.turns.flatMap(t => t.steps.flatMap(s => s.toolCalls.map(c => c.resultText))), ['Original tool text', 'Second result']);
  assert.doesNotMatch(JSON.stringify(source.turns), /ABANDONED_BRANCH|PRIVATE_REASONING|Reduced tool text/);
  const window = JSON.stringify(source.activeContext);
  assert.match(window, /Native checkpoint.*Keep this question.*Reduced tool text.*Second result.*Latest reply/);
  assert.doesNotMatch(window, /Old assistant message|Original tool text/);
  const compiled = compileToDshV4(source, { sessionId: 'destination', cwd: dir, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.coverage.observedTurns, 3);
  assert.equal(compiled.manifest.activeContext.kind, 'native-resume');
  if (process.env.DSH_SESSION_MODULE) {
    const { Session } = await import(process.env.DSH_SESSION_MODULE);
    const restored = JSON.stringify(new Session(compiled.header.id, compiled.events, compiled.header, 'restore').deriveMessages());
    assert.match(restored, /Native checkpoint.*Reduced tool text.*Latest reply/);
    assert.doesNotMatch(restored, /Old user prompt|Original tool text/);
  }
  assert.deepEqual(await readFile(journal), before);
});

test('Senpi honors retain-none and does not pair explicitly unknown results or pretend to restore ambiguous context', async t => {
  const root = await temp(t), sourcePath = join(root, 'session.jsonl'), a = adapter();
  const ref = { agentId, sessionId, sourcePath };
  const prefix = [header, msg('u1', null, 'user', 'Earlier'), msg('a1', 'u1', 'assistant', [call('blk:old:0')]),
    result('unknown', 'a1', { callUnknown: true }, 'UNPAIRED'),
    e('c', 'unknown', { type: 'compaction', summary: 'Retain none', firstKeptEntryId: 'c' }),
    msg('u2', 'c', 'user', 'New input'), msg('a2', 'u2', 'assistant', [block('New reply')])];
  await put(sourcePath, ...prefix);
  const s = await a.read(ref);
  assert.doesNotMatch(JSON.stringify(s.turns), /UNPAIRED/);
  assert.match(JSON.stringify(s.activeContext), /Retain none.*New input.*New reply/);
  assert.doesNotMatch(JSON.stringify(s.activeContext), /Earlier/);
  await put(sourcePath, ...prefix, e('edit', 'a2', { type: 'context_edit', targetId: 'a2', replacement: { bad: 'opaque' } }));
  assert.equal((await a.read(ref)).activeContext, undefined);
  await put(sourcePath, ...prefix, msg('bad', 'missing', 'user', 'Disjoint'));
  await assert.rejects(a.read(ref), /parent chain/);
  await put(sourcePath, { ...header, version: 4 }, ...prefix.slice(1));
  assert.equal((await a.discover([sourcePath])).sessions.length, 0);
  await assert.rejects(a.read(ref), /CLI session header/i);
});

test('Senpi workbench previews legacy CLI journals without returning transcript excerpts', async t => {
  const root = await temp(t), sourcePath = join(root, 'legacy.jsonl');
  await put(sourcePath, { ...header, version: 1 },
    { type: 'message', message: { role: 'user', content: 'PRIVATE_SENPI_PROMPT' } },
    { type: 'message', message: { role: 'assistant', content: [block('Legacy reply')] } });
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const unexpected = async () => { throw new Error('Unexpected DSH write'); };
  apply({
    connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    workspaceRegistry: { list: async () => [], create: unexpected },
    sessionPersistence: { create: unexpected, open: unexpected },
    effect(fn) { const dispose = fn(); if (dispose) t.after(dispose); },
  }, { directory: join(root, 'plugin') });
  const post = (path: string, body: unknown) => {
    const url = new URL(`/api/session-importer/${path}`, 'http://localhost');
    return routes.get(url.pathname)!.fetch(new Request(url, { method: 'POST', body: JSON.stringify(body) }));
  };
  assert.equal((await post('custom-roots', { agentId, path: sourcePath })).status, 200);
  const response = await post('preview', { ref: { agentId, sessionId, sourcePath } });
  assert.equal(response.status, 200);
  const preview = await response.json();
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.equal(preview.manifest.activeContext.kind, 'unverified-history');
  assert.doesNotMatch(JSON.stringify(preview.manifest), /PRIVATE_SENPI_PROMPT/);
});

test('Senpi reads upstream public CLI compaction fixtures', { skip: !process.env.SENPI_PUBLIC_FIXTURE }, async t => {
  const root = await temp(t), sourcePath = join(root, 'upstream.jsonl');
  await writeFile(sourcePath, await readFile(process.env.SENPI_PUBLIC_FIXTURE!));
  const a = adapter(), { sessions } = await a.discover([sourcePath]);
  assert.equal(sessions[0]?.sessionId, 'test-todo-001');
  const source = await a.read(sessions[0]!);
  assert.equal(source.turns.length, 1);
  assert.equal(source.turns[0]?.userText, 'Continue implementing the core algorithm');
  assert.ok(source.turns[0]?.steps.some(step => step.assistantText));
  assert.equal(source.turns[0]?.steps.flatMap(step => step.toolCalls).length, 0);
  assert.equal(source.compactions[0]?.kind, 'source-boundary');
  assert.equal(source.activeContext, undefined);
});
