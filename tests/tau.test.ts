import assert from 'node:assert/strict';
import { appendFile, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const agentId = 'tau', cwd = '/work/tau-repo';
const head = { id: 'head', type: 'session_info', cwd, title: 'Recorded title', timestamp: 1_700_000_000 };
const entry = (id: string, parent_id: string, type: string, data: object = {}) => ({ id, parent_id, type, ...data });
const message = (id: string, parent: string, role: string, content: unknown, extra = {}) =>
  entry(id, parent, 'message', { message: { role, content, ...extra } });
const lines = (rows: object[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const adapter = () => {
  const value = new AdapterRegistry().get(agentId);
  assert.ok(value?.discoverLocal, 'Tau must be registered');
  return value as typeof value & { discoverLocal: NonNullable<typeof value.discoverLocal> };
};
async function temp(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tau-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function put(path: string, rows: object[]) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, lines(rows));
}
async function restore(full: ReturnType<typeof compileToDshV4>) {
  validateDshV4Events(full.header, full.events);
  const { DSH_CONTRACT_MODULE: contract, DSH_SESSION_MODULE: session, DSH_FORMAT_MODULE: format } = process.env;
  if (!contract || !session || !format) return;
  const sdk = { ...await import(contract), ...await import(session), ...await import(format) };
  const events = sdk.validateStoredEvents(full.header, JSON.parse(JSON.stringify(full.events)));
  sdk.assertReleasedV4Relationships({ header: full.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
  return JSON.stringify(new sdk.Session(full.header.id, events, full.header, 'restore').deriveMessages());
}

test('Tau reads the latest durable branch even with a later stale legacy leaf and uses native titles', async t => {
  const root = await temp(t), bucket = join(root, 'sessions', 'repo-aabbcc'), path = join(bucket, 'default.jsonl');
  await put(path, [head, message('u', 'head', 'user', 'First question'), message('a', 'u', 'assistant', 'PRIVATE_ABANDONED'),
    message('b', 'u', 'assistant', 'Chosen answer'),
    entry('title', 'b', 'session_info', { cwd, title: 'Renamed conversation' }),
    entry('bookmark', 'title', 'label', { target_id: 'b', label: 'Not a title' }),
    entry('leaf', 'a', 'leaf', { entry_id: 'a' })]);
  await put(join(bucket, 'index.jsonl'), [{ id: 'default-repo-aabbcc', path, cwd, title: 'Renamed in Tau', updated_at: 1_700_000_002 }]);
  await put(join(root, 'sessions', 'archive.jsonl'), [{ id: 'default-repo-aabbcc', path, cwd,
    title: 'Old archive title', updated_at: 1_700_000_001 }]);
  const a = adapter(), { sessions } = await a.discoverLocal([join(root, 'sessions'), path]);
  assert.equal(sessions.length, 1);
  const s = sessions[0]!;
  assert.equal(s.sessionId, 'default-repo-aabbcc');
  assert.equal(s.title, 'Renamed in Tau');
  assert.equal(s.workspacePath, cwd);
  assert.equal(s.archived, true);
  const before = await readFile(path), canonical = await adapter().readSession(s);
  assert.equal(canonical.turns[0]?.steps[0]?.assistantText, 'Chosen answer');
  assert.doesNotMatch(JSON.stringify(canonical), /PRIVATE_ABANDONED|Not a title/);
  assert.deepEqual(await readFile(path), before);
  await appendFile(path, lines([message('different-branch', 'a', 'user', 'A different branch')]));
  await assert.rejects(a.readSession(s), /Tau history selection changed/);
});

test('Tau keeps the CWD and title of the selected profile when session IDs collide', async t => {
  const root = await temp(t), one = join(root, 'one', 'sessions', 'project'), two = join(root, 'two', 'sessions', 'project');
  for (const [folder, text] of [[one, 'First profile'], [two, 'Second profile']]) {
    await put(join(folder!, 'session.jsonl'), [{ ...head, title: undefined }, message('u', 'head', 'user', text)]);
  }
  const a = adapter(), sessions = (await a.discoverLocal([one, two])).sessions;
  assert.deepEqual(sessions.map(s => s.title).sort(), ['First profile', 'Second profile']);
  assert.equal(new Set(sessions.map(s => s.project?.id)).size, 2);
  assert.equal((await a.readSession(sessions.find(s => s.sourceProfile === two)!)).turns[0]?.userText, 'Second profile');
});

test('Tau keeps the archive but restores the verified summary and retained pre-marker tail', async t => {
  const path = join(await temp(t), 'story.jsonl');
  await put(path, [head, message('u', 'head', 'user', 'Early question'),
    message('a', 'u', 'assistant', 'OLD_ARCHIVE_ONLY '.repeat(500)),
    message('kept', 'a', 'user', 'Retained before marker'),
    message('reply', 'kept', 'assistant', 'Long retained answer. '.repeat(400)),
    entry('compact', 'reply', 'compaction', { summary: 'Retained summary', first_kept_entry_id: 'kept' }),
    entry('custom', 'compact', 'custom_message', { custom_type: 'extension', content: 'PRIVATE_EXTENSION' }),
    message('latest', 'custom', 'user', 'Latest question'),
    message('tool', 'latest', 'assistant', [{ type: 'thinking', thinking: 'PRIVATE_THINKING' },
      { type: 'toolCall', id: 'read-1', name: 'read', arguments: { path: 'file.txt' } }]),
    message('result', 'tool', 'toolResult', [{ type: 'text', text: 'Recorded output' }], { toolCallId: 'read-1', toolName: 'read' }),
    message('end', 'result', 'assistant', 'Latest answer')]);
  const a = adapter(), selected = (await a.discoverLocal([path])).sessions[0]!, s = await a.readSession(selected);
  assert.deepEqual(s.turns.map(turn => turn.userText), ['Early question', 'Retained before marker', 'Latest question']);
  assert.equal(s.activeContext?.kind, 'native-resume');
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE_/);
  const full = compileToDshV4(s, { mode: 'full-fidelity', cwd, sessionId: 'tau-replay' });
  assert.match(JSON.stringify(full.events), /OLD_ARCHIVE_ONLY/);
  const restored = await restore(full);
  if (restored !== undefined) {
    assert.match(restored, /Retained summary.*Retained before marker.*Latest question.*Recorded output.*Latest answer/);
    assert.doesNotMatch(restored, /OLD_ARCHIVE_ONLY/);
  }
  const bounded = compileToDshV4(s, { mode: 'full-fidelity', cwd, sessionId: 'tau-budget', budget: { nativeMaxTokens: 256 } });
  assert.equal(bounded.manifest.activeContext.excerptFrom, 'source-window');
  assert.ok(bounded.manifest.activeContext.estimatedTokens <= 256);
  assert.equal(bounded.manifest.coverage.observedTurns, 3);
});

test('Tau legacy replacement set takes precedence and a broken modern boundary is not trusted', async t => {
  const path = join(await temp(t), 'legacy.jsonl'), a = adapter();
  const prefix = [head, message('u', 'head', 'user', 'old user'), message('a', 'u', 'assistant', 'kept reply'),
    message('u2', 'a', 'user', 'removed later user')];
  await put(path, [...prefix, entry('c', 'u2', 'compaction', {
    first_kept_entry_id: 'u2', replaces_entry_ids: ['u', 'u2'], summary: 'legacy summary',
  }), message('end', 'c', 'assistant', 'continued reply')]);
  const original = await a.readSession({ agentId, sessionId: 'legacy', sourcePath: path });
  const window = JSON.stringify(original.activeContext);
  assert.match(window, /legacy summary.*kept reply.*continued reply/);
  assert.doesNotMatch(window, /removed later user|old user/);
  await put(path, [...prefix, entry('c', 'u2', 'compaction', { first_kept_entry_id: 'unknown', summary: 'Unverified' })]);
  const unknown = await a.readSession({ agentId, sessionId: 'legacy', sourcePath: path });
  assert.equal(unknown.activeContext, undefined);
  assert.equal(unknown.turns.length, 2);
});

test('Tau rejects broken ancestry and malformed rows without guessing a history', async t => {
  const path = join(await temp(t), 'broken.jsonl'), a = adapter(), ref = { agentId, sessionId: 'broken', sourcePath: path };
  await put(path, [head, message('u', 'missing', 'user', 'Not safely readable')]);
  await assert.rejects(a.readSession(ref), /Tau.*parent/);
  await put(path, [head, message('u', 'head', 'user', 'Prompt')]);
  await appendFile(path, '{"type"');
  await assert.rejects(a.readSession(ref), /Malformed Tau transcript/);
});

test('Tau explicit file workbench preview does not expose transcript excerpts', async t => {
  const root = await temp(t), path = join(root, 'api.jsonl');
  await put(path, [head, message('u', 'head', 'user', 'Prompt'), message('a', 'u', 'assistant', 'PRIVATE_PREVIEW')]);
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
  await request('custom-roots', { agentId, path });
  const { sessions } = await request('local-index?agent=tau');
  const selected = sessions.find((r: { sourcePath: string }) => r.sourcePath === path);
  const preview = await request('preview', { ref: selected });
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_PREVIEW|previewTurns/);
});

test('Tau reads public tool history and the official legacy compaction export',
  { skip: !process.env.TAU_PUBLIC_FIXTURE || !process.env.TAU_LEGACY_FIXTURE }, async t => {
    const root = await temp(t), a = adapter(), path = join(root, 'public.jsonl'), legacy = join(root, 'legacy.jsonl');
    await copyFile(process.env.TAU_PUBLIC_FIXTURE!, path);
    await copyFile(process.env.TAU_LEGACY_FIXTURE!, legacy);
    const s = await a.readSession({ agentId, sessionId: 'public', sourcePath: path });
    assert.equal(s.originalCwd, '/workspace/projects/sample-project');
    assert.ok(s.turns.flatMap(turn => turn.steps).flatMap(step => step.toolCalls).some(call => call.name === 'edit' && call.resultText));
    const old = await a.readSession({ agentId, sessionId: 'legacy', sourcePath: legacy });
    assert.deepEqual(old.turns.map(turn => turn.userText), ['replace root', 'replace tail']);
    assert.match(JSON.stringify(old.activeContext), /legacy summary.*keep middle.*after compaction/);
    for (const [i, source] of [s, old].entries()) await restore(compileToDshV4(source, { mode: 'full-fidelity', cwd, sessionId: `tau-fixture-${i}` }));
  });
