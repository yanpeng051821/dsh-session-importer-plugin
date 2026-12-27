import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PositronAdapter } from '../src/adapters/positron.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const agentId = 'positron', cwd = '/work/project', sessionId = 'body-id';
const pathOf = (root: string, project = 'ws-1') => join(root, 'workspaceStorage', project, 'chatSessions', 'disk-name.json');
const ref = (sourcePath: string) => ({ sourcePath, agentId, sessionId });
const prompt = (text: string, reply: string, extra?: object) =>
  ({ message: { text }, response: [{ value: reply }], ...extra });
const body = (requests: object[], title?: string) => ({ version: 3, sessionId, customTitle: title, requests });
async function put(path: string, data: unknown, jsonl = false) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, jsonl ? (data as object[]).map(row => JSON.stringify(row)).join('\n') + '\n' : JSON.stringify(data));
}
async function temp(t: { after(fn: () => Promise<void>): void }) {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'positron-test-')));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}
async function restore(source: Awaited<ReturnType<PositronAdapter['readSession']>>, budget = 64_000) {
  const compiled = compileToDshV4(source, { sessionId: 'positron-test', cwd, mode: 'full-fidelity', budget: { nativeMaxTokens: budget } });
  validateDshV4Events(compiled.header, compiled.events);
  const { DSH_CONTRACT_MODULE: contract, DSH_SESSION_MODULE: session, DSH_FORMAT_MODULE: format } = process.env;
  if (!contract || !session || !format) return { compiled };
  const sdk = { ...await import(contract), ...await import(session), ...await import(format) };
  const events = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
  sdk.assertReleasedV4Relationships({ header: compiled.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
  return { compiled, messages: JSON.stringify(new sdk.Session(compiled.header.id, events, compiled.header, 'restore').deriveMessages()) };
}

test('Positron owns profile and workspace discovery and uses the body identity', async t => {
  const root = await temp(t), a = new PositronAdapter();
  const one = join(root, 'profile-1'), two = join(root, 'profile-2'), first = pathOf(one);
  for (const path of [first, pathOf(one, 'ws-2'), pathOf(two)]) {
    await put(path, body([prompt('Visible prompt', 'Visible reply')], 'Saved title'));
    await put(join(dirname(dirname(path)), 'workspace.json'), { folder: `file://${cwd}` });
  }
  await put(join(one, 'globalStorage', 'emptyWindowChatSessions', 'outside.json'), body([prompt('DO NOT LIST', 'Wrong store')]));
  const ws = await a.listWorkspaces([one, two, first, dirname(first)]);
  assert.equal(ws.length, 3);
  assert.ok(ws.every(w => w.path === cwd && w.sessionCount === 1));
  const row = (await a.discoverLocal([first])).sessions[0]!;
  assert.equal(row.sessionId, sessionId);
  assert.equal(row.sourceProfile, one);
  assert.equal(row.title, 'Saved title');
  assert.equal((await a.readSession(row)).originalCwd, cwd);
  await assert.rejects(a.readSession({ ...row, sourceProfile: two }), /Invalid Positron/);
  await assert.rejects(a.readSession({ ...row, sessionId: 'wrong-id' }), /identity differs/);
});

test('Positron prefers mutation history and binds title and workspace revisions', async t => {
  const root = await temp(t), path = pathOf(root), a = new PositronAdapter(), journal = `${path}l`;
  const workspace = join(dirname(dirname(path)), 'workspace.json');
  await put(path, body([prompt('STALE_SNAPSHOT', 'Old answer')]));
  await put(journal, [{ kind: 0, v: body([prompt('Original question', 'Old reply')]) },
    { kind: 1, k: ['customTitle'], v: 'Renamed in journal' },
    { kind: 2, k: ['requests'], v: [prompt('Newest question', 'New answer')] }], true);
  await put(workspace, { workspace: 'file:///work/multi.code-workspace' });
  const before = await readFile(journal);
  const ref = (await a.discoverLocal([path])).sessions[0]!;
  assert.equal(ref.sourcePath, journal);
  assert.equal(ref.project?.path, '/work/multi.code-workspace');
  assert.equal(ref.workspacePath, undefined);
  const s = await a.readSession(ref);
  assert.equal(s.title, 'Renamed in journal');
  assert.deepEqual(s.turns.map(t => t.userText), ['Original question', 'Newest question']);
  assert.deepEqual(await readFile(journal), before);
  await assert.rejects(a.readSession({ ...ref, sourcePath: path }), /mutation log supersedes/);
  await put(workspace, { workspace: 'file:///work/new.code-workspace' });
  assert.notEqual((await a.readSession(ref)).sourceHash, s.sourceHash);
  await writeFile(journal, 'invalid journal\n');
  assert.equal((await a.discoverLocal([root])).sessions.length, 0);
  await assert.rejects(a.readSession(ref), /incomplete/);
  await rm(journal);
  await symlink(path, journal);
  assert.equal((await a.discoverLocal([root])).sessions.length, 0);
});

test('Positron filters hidden requests and preserves only corroborated tool output under DSH input limits', async t => {
  const root = await temp(t), path = pathOf(root), a = new PositronAdapter();
  const tool = { kind: 'toolInvocationSerialized', isComplete: true, toolCallId: 'tool-1', toolId: 'read',
    resultDetails: { input: '{"path":"sample.r"}', output: 'Read successfully' } };
  await put(path, body([
    prompt('Early question', 'Long old reply. '.repeat(14_000)),
    prompt('PRIVATE_PROMPT', 'PRIVATE_HIDDEN', { isSystemInitiated: true }),
    { message: { text: 'Recent question' }, response: [tool,
      { ...tool, toolCallId: 'tool-hidden', presentation: 'hidden', resultDetails: { input: '{}', output: 'PRIVATE_TOOL' } },
      { value: 'Recent answer' }] },
  ]));
  const s = await a.readSession(ref(path));
  assert.equal(s.activeContext, undefined);
  assert.equal(s.turns[1]?.steps[0]?.toolCalls[0]?.resultText, 'Read successfully');
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE_/);
  const { compiled, messages } = await restore(s, 512);
  assert.equal(compiled.manifest.activeContext.kind, 'bounded-history');
  assert.equal(compiled.manifest.coverage.observedTurns, 2);
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
  assert.match(JSON.stringify(compiled.events), /(Long old reply\. ){400}/);
  if (messages !== undefined) {
    assert.match(messages, /Recent question.*Recent answer/);
    assert.doesNotMatch(messages, /(Long old reply\. ){400}/);
  }
});

test('Positron workbench admits the native source and uses its saved catalog title', async t => {
  const root = await temp(t), path = pathOf(root);
  await put(path, body([prompt('PRIVATE_BODY', 'PRIVATE_REPLY')]));
  const index = new DatabaseSync(join(dirname(dirname(path)), 'state.vscdb'));
  try {
    index.exec('CREATE TABLE ItemTable(key TEXT PRIMARY KEY, value TEXT)');
    index.prepare('INSERT INTO ItemTable VALUES (?,?)').run('chat.ChatSessionStore.index',
      JSON.stringify({ version: 1, entries: { [sessionId]: { sessionId, title: 'Catalog title' } } }));
  } finally { index.close(); }
  assert.ok(new AdapterRegistry().get(agentId) instanceof PositronAdapter);
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const dispose: (() => void | Promise<void>)[] = [];
  apply({
    connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    workspaceRegistry: { list: async () => [], create: async () => { throw Error('Unexpected workspace creation'); } },
    sessionPersistence: { create: async () => { throw Error('Unexpected session creation'); }, open: async () => { throw Error('Unexpected session access'); } },
    effect(fn) { const cleanup = fn(); if (cleanup) dispose.push(cleanup); },
  }, { directory: join(root, 'host') });
  t.after(async () => { for (const cleanup of dispose.reverse()) await cleanup(); });
  async function request(endpoint: string, data?: object) {
    const url = new URL(`http://local/api/session-importer/${endpoint}`);
    const response = await routes.get(url.pathname)!.fetch(new Request(url, data && { method: 'POST', body: JSON.stringify(data) }));
    assert.equal(response.status, 200);
    return response.json();
  }
  await request('custom-roots', { agentId, path });
  const { sessions } = await request('local-index?agent=positron');
  const selected = sessions.find((r: { sourcePath: string }) => r.sourcePath === path);
  assert.equal(selected.title, 'Catalog title');
  const preview = await request('preview', { ref: selected });
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_|previewTurns/);
});

test('Positron reads the public workspace and terminal fixtures without inventing tool output',
  { skip: !process.env.POSITRON_PUBLIC_ROOT }, async t => {
    const corpus = process.env.POSITRON_PUBLIC_ROOT!, a = new PositronAdapter();
    const found = (await a.discoverLocal([join(corpus, 'data-version-corpus/positron')])).sessions[0]!;
    const main = await a.readSession(found);
    assert.equal(main.originalCwd, '/workspace/project');
    assert.equal(main.turns.length, 2);
    const root = await temp(t), path = pathOf(root);
    await mkdir(dirname(path), { recursive: true });
    await copyFile(join(corpus, 'positron/terminal_tool.json'), path);
    const terminal = await a.readSession((await a.discoverLocal([root])).sessions[0]!);
    assert.equal(terminal.turns[0]?.userText, 'Run the R unit tests');
    assert.match(terminal.turns[0]?.steps[0]?.assistantText ?? '', /All tests pass/);
    assert.equal(terminal.turns[0]?.steps[0]?.toolCalls.length, 0);
    for (const source of [main, terminal]) await restore(source);
  });
