import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import test, { type TestContext } from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const agent = 'codex-cloud';
const adapter = () => {
  const a = new AdapterRegistry().get(agent);
  assert.ok(a?.discoverLocal, 'Codex Cloud mirrors need their own offline adapter');
  return { detect: a.detect.bind(a), discover: a.discoverLocal.bind(a), read: a.readSession.bind(a) };
};
async function temp(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-codex-cloud-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const jsonl = (rows: object[]) => Buffer.from(rows.map(row => JSON.stringify(row)).join('\n') + '\n');
const row = (kind: string, data: object) => ({ kind, fetched_at: '2026-10-01T12:00:00Z', data });
const item = (turnId: string, item: object) => row('item', { turnId, item });
const prompt = (turnId: string, text: string) => item(turnId, { id: 'user', type: 'userMessage', content: [{ type: 'text', text }] });
const reply = (turnId: string, text: string) => item(turnId, { id: 'reply', type: 'agentMessage', text });
const thread = (id: string, extra: object = {}) => row('thread', {
  id, name: 'Native cloud title', preview: 'Never treat this as a turn', cwd: '/var/empty',
  environments: [{ environmentId: 'environment-1', cwd: '/workspace/app' }],
  createdAt: 1759320000, updatedAt: 1759323600, status: { type: 'idle' }, ...extra,
});

test('Codex Cloud reads concatenated offline frames, dedupes revisions and keeps history outside the bounded continuation', async t => {
  const root = await temp(t), mirror = join(root, 'sources', agent);
  const profile = join(mirror, 'a'.repeat(32)), second = join(mirror, 'b'.repeat(32));
  await mkdir(profile, { recursive: true });
  await mkdir(second);
  const sourcePath = join(profile, 'thread-a.jsonl.zstd');
  const bytes = Buffer.concat([
    zstdCompressSync(jsonl([
      thread('thread-a'), row('turn', { id: 'late', startedAt: 1759320800 }), prompt('late', 'Recent request'),
      reply('late', 'stale partial response'), row('turn', { id: 'early', startedAt: 1759320010 }),
      prompt('early', 'Earlier request'), item('early', { id: 'private', type: 'reasoning', summary: ['PRIVATE_REASONING'] }),
      item('early', { id: 'shell', type: 'commandExecution', command: 'go test', status: 'completed', exitCode: 1, aggregatedOutput: 'test failed' }),
      reply('early', 'Long archived reply '.repeat(8000)), item('early', { id: 'compact', type: 'contextCompaction' }),
    ])),
    zstdCompressSync(jsonl([reply('late', 'Final answer'), row('thread_resume', { id: 'thread-a', cwd: '/different', updatedAt: 1800000000 })])),
  ]);
  await writeFile(sourcePath, bytes);
  await writeFile(join(second, 'thread-a.jsonl'), jsonl([thread('thread-a')]));
  const a = adapter();
  assert.deepEqual((await a.detect([root])).roots, [root]);
  const listing = (await a.discover([root, sourcePath])).sessions;
  assert.equal(listing.length, 2);
  assert.equal(new Set(listing.map(s => s.project?.id)).size, 2);
  const s = listing.find(s => s.sourcePath === sourcePath)!;
  assert.equal(s.title, 'Native cloud title');
  assert.equal(s.updatedAt, 1759323600000);
  assert.equal(s.project?.displayName, 'app');
  assert.equal(s.workspacePath, undefined, 'cloud cwd must not be used as a local DSH workspace');
  assert.equal(s.bodyAvailable, true);
  assert.equal(listing.find(x => x.sourcePath !== sourcePath)?.bodyAvailable, false);
  const source = await adapter().read(s);
  assert.deepEqual(source.turns.map(x => x.userText), ['Earlier request', 'Recent request']);
  assert.equal(source.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'test failed');
  assert.equal(source.turns[0]?.steps[0]?.toolCalls[0]?.isError, true);
  assert.equal(source.turns[1]?.steps[0]?.assistantText, 'Final answer');
  assert.equal(source.compactions[0]?.kind, 'source-boundary');
  assert.equal(source.activeContext, undefined, 'the mirror does not capture a native active context');
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_REASONING|stale partial response|Never treat this as a turn/);
  const compiled = compileToDshV4(source, { sessionId: 'destination', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.coverage.observedTurns, 2);
  assert.equal(compiled.manifest.coverage.originalCompleteness, 'unknown');
  assert.equal(compiled.manifest.coverage.status, 'unknown');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
  assert.match(JSON.stringify(compiled.events), /Long archived reply/);
  if (process.env.DSH_SESSION_MODULE) {
    const { Session } = await import(process.env.DSH_SESSION_MODULE);
    const messages = JSON.stringify(new Session(compiled.header.id, compiled.events, compiled.header, 'restore').deriveMessages());
    assert.match(messages, /Recent request/);
    assert.match(messages, /Final answer/);
    assert.ok(!messages.includes(source.turns[0]!.steps.at(-1)!.assistantText));
    assert.ok(Buffer.byteLength(messages) < 4096, 'DSH reads an excerpt, not the archive');
  }
  assert.deepEqual(await readFile(sourcePath), bytes);
});

test('Codex Cloud rejects cross-thread and corrupt mirrors and never imports a catalog preview as dialogue', async t => {
  const dir = await temp(t), a = adapter();
  const sourcePath = join(dir, 'thread-a.jsonl');
  const ref = { agentId: agent, sourcePath, sessionId: 'thread-a' };
  await writeFile(sourcePath, jsonl([thread('thread-a')]));
  assert.equal((await a.discover([sourcePath])).sessions[0]?.bodyAvailable, false);
  await assert.rejects(a.read(ref), /readable user/i);
  await writeFile(sourcePath, jsonl([thread('thread-a'), prompt('t1', 'Actual prompt'), thread('thread-b')]));
  await assert.rejects(a.read(ref), /identity/i);
  const broken = join(dir, 'thread-a.jsonl.zstd');
  const compressed = zstdCompressSync(jsonl([thread('thread-a'), prompt('t1', 'Actual prompt')]));
  await writeFile(broken, Buffer.concat([compressed, compressed.subarray(0, 16)]));
  await assert.rejects(a.read({ ...ref, sourcePath: broken }), /decode|malformed/i);
});

test('Codex Cloud reads the public AgentsView mirror fixture', { skip: !process.env.CODEX_CLOUD_PUBLIC_FIXTURE }, async t => {
  const root = await temp(t), sourcePath = join(root, 'thread-a.jsonl');
  await writeFile(sourcePath, await readFile(process.env.CODEX_CLOUD_PUBLIC_FIXTURE!));
  const a = adapter(), { sessions } = await a.discover([sourcePath]);
  assert.equal(sessions[0]?.title, 'Fix the build');
  const source = await a.read(sessions[0]!);
  assert.equal(source.turns[0]?.userText, 'Make the integration tests pass');
  assert.equal(source.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'FAIL TestSignup');
  assert.doesNotMatch(JSON.stringify(source), /Look at the failing test/);
});
