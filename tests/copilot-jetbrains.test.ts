import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const id = 'cde12208-030b-4c40-9901-ba9933c67167', agentId = 'copilot-jetbrains';
const created = '2026-12-03T08:00:00Z';
const event = (type: string, timestamp: string, data: object) => ({ type, timestamp, data });
const start = (title = 'Native JetBrains title', identity = id) =>
  event('session.start', created, { context: { cwd: '', branch: '' }, sessionId: identity, title });
const text = (role: 'user' | 'assistant', content: string, second: number) =>
  event(`${role}.message`, `2026-12-03T08:00:${String(second).padStart(2, '0')}.123Z`, { content });
const put = (path: string, ...rows: object[]) => writeFile(path, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
const adapter = () => {
  const a = new AdapterRegistry().get(agentId);
  assert.ok(a?.discoverLocal);
  return { a, read: a.readSession.bind(a), discover: a.discoverLocal.bind(a) };
};

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-copilot-jetbrains-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const profile = join(dir, 'export'), sourcePath = join(profile, 'session-state', `${id}.jsonl`);
  await mkdir(dirname(sourcePath), { recursive: true });
  return { dir, profile, sourcePath, ref: { agentId, sessionId: id, sourcePath } };
}

test('JetBrains Copilot preserves export title and recorded order without merging profiles or CLI transcripts', async t => {
  const f = await fixture(t), { a, discover, read } = adapter();
  const copy = join(f.dir, 'other', `${id}.jsonl`);
  await mkdir(dirname(copy));
  await put(copy, start('Other profile title'), text('user', 'Other task', 1));
  await put(f.sourcePath, start(), text('user', 'First task', 4), text('assistant', 'First reply', 4),
    text('user', 'Unanswered task', 6), text('assistant', 'ORPHAN_REPLY', 7),
    text('user', 'Second task', 3), text('assistant', 'Second reply', 3));
  const cli = join(dirname(f.sourcePath), 'cli');
  await mkdir(cli);
  await put(join(cli, 'events.jsonl'), { ...start(), id: 'native-event' }, text('user', 'CLI text', 1));
  const before = await readFile(f.sourcePath);
  assert.deepEqual((await a.detect([f.sourcePath])).roots, [f.sourcePath]);
  const { sessions, warning } = await discover([f.profile, f.sourcePath, copy]);
  assert.equal(warning, undefined);
  assert.deepEqual(sessions.map(s => s.title), ['Native JetBrains title', 'Other profile title']);
  assert.equal(new Set(sessions.map(s => s.project?.id)).size, 2);
  assert.ok(sessions.every(s => s.sessionId === id && s.project?.path === null && s.workspacePath === undefined));
  const source = await read(sessions[0]!);
  assert.deepEqual(source.turns.map(r => r.userText), ['First task', 'Unanswered task', 'Second task']);
  assert.deepEqual(source.turns.map(r => r.steps.map(s => s.assistantText)), [['First reply'], [], ['Second reply']]);
  assert.match(source.warnings.join(' '), /without a verifiable matching prompt/);
  assert.equal(source.activeContext, undefined);
  assert.deepEqual(await readFile(f.sourcePath), before);
});

test('JetBrains Copilot compiles a long export to separate DSH archive and bounded continuation', async t => {
  const f = await fixture(t);
  await put(f.sourcePath, start(), text('user', 'First task', 1),
    text('assistant', 'EARLY_BODY '.repeat(12000) + 'ARCHIVE_END', 1),
    text('user', 'New task', 2), text('assistant', 'New response', 2));
  const src = await adapter().read(f.ref);
  const result = compileToDshV4(src, { sessionId: 'target', cwd: f.dir, mode: 'full-fidelity',
    budget: { maxTokens: 512, nativeMaxTokens: 512 } });
  validateDshV4Events(result.header, result.events);
  assert.equal(result.manifest.coverage.observedTurns, 2);
  assert.equal(result.manifest.coverage.originalCompleteness, 'unknown');
  assert.equal(result.manifest.activeContext.kind, 'bounded-history');
  assert.ok(result.manifest.activeContext.estimatedTokens <= 512);
  assert.match(JSON.stringify(result.events), /ARCHIVE_END/);
  if (process.env.DSH_SESSION_MODULE) {
    const { Session } = await import(process.env.DSH_SESSION_MODULE);
    const restored = JSON.stringify(new Session(result.header.id, result.events, result.header, 'restore').deriveMessages());
    assert.match(restored, /New task.*New response/);
    assert.doesNotMatch(restored, /ARCHIVE_END/);
  }
});

test('JetBrains Copilot rejects foreign identities, broken timestamps, native events and linked files', async t => {
  const f = await fixture(t), { read, discover } = adapter();
  await put(f.sourcePath, start('Wrong title', 'foreign-session'), text('user', 'Ignored', 1));
  assert.equal((await discover([f.profile])).sessions.length, 0);
  await assert.rejects(read(f.ref), /identity/i);
  await put(f.sourcePath, start(), event('user.message', 'broken date', { content: 'Ignored' }));
  await assert.rejects(read(f.ref), /unsupported.*event/i);
  await put(f.sourcePath, { ...start(), id: 'native-event' }, text('user', 'Ignored', 1));
  await assert.rejects(read(f.ref), /unsupported.*event/i);
  await put(f.sourcePath, start(), text('user', 'Saved prompt', 1));
  const prior = await read(f.ref);
  await put(f.sourcePath, start(), text('user', 'Saved prompt', 1), text('assistant', 'Late answer', 1));
  assert.notEqual((await read(f.ref)).sourceHash, prior.sourceHash);
  const outside = join(f.dir, 'other.jsonl');
  await put(outside, start(), text('user', 'Ignored', 1));
  await rm(f.sourcePath);
  await symlink(outside, f.sourcePath);
  await assert.rejects(read(f.ref), /regular file/i);
});

test('JetBrains Copilot can register one offline file and preview metadata without DSH writes', async t => {
  const f = await fixture(t);
  await put(f.sourcePath, start(), text('user', 'PRIVATE_PREVIEW', 1));
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const no = async () => { throw new Error('Unexpected DSH write'); };
  apply({
    connection: { fetch: { register(r) { routes.set(r.path, r); } } },
    workspaceRegistry: { list: async () => [], create: no },
    sessionPersistence: { create: no, open: no },
    effect(fn) { const dispose = fn(); if (dispose) t.after(dispose); },
  }, { directory: join(f.dir, 'index') });
  const post = (path: string, body: unknown) => {
    const url = new URL(`/api/session-importer/${path}`, 'http://localhost');
    return routes.get(url.pathname)!.fetch(new Request(url, { method: 'POST', body: JSON.stringify(body) }));
  };
  assert.equal((await post('custom-roots', { agentId, path: f.sourcePath })).status, 200);
  const response = await post('preview', { ref: f.ref });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_PREVIEW/);
});
