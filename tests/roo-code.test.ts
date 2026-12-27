import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const adapter = () => new AdapterRegistry().get('roo-code')!;
const current = 'api_conversation_history.json', legacy = 'claude_messages.json';
const epoch = 1796280000000;
const user = (content: unknown, extra = {}) => ({ role: 'user', content, ...extra });
const text = (content: string) => ({ type: 'text', text: content });
const json = (path: string, value: unknown) => writeFile(path, JSON.stringify(value));

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-roo-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const task = async (id: string, profile = root) => {
    const path = join(profile, 'tasks', id);
    await mkdir(path, { recursive: true });
    return path;
  };
  return { root, task };
}

test('Roo Code catalogs native task titles, working directories and lineage without crossing profiles', async t => {
  const { root, task } = await fixture(t);
  const other = join(root, 'profile-b');
  const a = await task('child'), b = await task('child', other);
  const body = [user('Not the project title', { ts: epoch }),
    { role: 'assistant', content: 'Reply', ts: epoch + 1 }, user('Next prompt', { ts: epoch + 2 })];
  const native = { id: 'child', task: 'Native child title', workspace: root, ts: epoch + 2,
    parentTaskId: 'parent', rootTaskId: 'root-task' };
  await mkdir(join(root, 'state'));
  const stale = [{ ...native, task: 'Stale title', workspace: '/wrong', parentTaskId: 'wrong-parent' }];
  await Promise.all([
    json(join(a, current), body), json(join(b, current), body),
    json(join(a, 'history_item.json'), native),
    json(join(b, 'history_item.json'), { ...native, task: 'Other profile title' }),
    json(join(root, 'state', 'taskHistory.json'), stale),
    json(join(root, 'tasks', '_index.json'), { version: 1, entries: stale }),
  ]);

  const reader = adapter();
  const { sessions } = await reader.discoverLocal!([root, other, join(root, 'tasks'), a, join(a, current)]);
  assert.equal(sessions.length, 2);
  const ref = sessions.find(session => session.sourceProfile === root)!;
  assert.equal(ref.title, native.task);
  assert.equal(ref.workspacePath, native.workspace);
  assert.equal(ref.parentSessionId, 'parent');
  assert.equal(ref.rootSessionId, 'root-task');
  assert.equal(ref.relation, 'subagent');
  assert.notEqual(ref.project?.id, sessions.find(session => session.sourceProfile === other)?.project?.id);
  const workspaces = await reader.listWorkspaces([root, other]);
  assert.equal(workspaces.length, 2);
  for (const workspace of workspaces) assert.equal((await reader.listSessions(workspace)).length, 1);

  const source = await adapter().readSession(ref);
  assert.equal(source.title, native.task);
  assert.equal(source.parentSessionId, 'parent');
  assert.equal(source.rootSessionId, 'root-task');
  assert.equal(source.originalCwd, native.workspace);
  assert.deepEqual(source.turns.map(turn => turn.timestamp), [epoch, epoch + 2]);
  await assert.rejects(reader.readSession({ ...ref, sourcePath: join(b, current) }), /identity/);
  assert.equal(await readFile(join(a, current), 'utf8'), JSON.stringify(body));
  assert.equal(await readFile(join(a, 'history_item.json'), 'utf8'), JSON.stringify(native));
  assert.equal(await readFile(join(root, 'state', 'taskHistory.json'), 'utf8'), JSON.stringify(stale));
});

test('Roo Code reads one API revision, rejects stale refs and never falls back from corrupt current history', async t => {
  const { root, task } = await fixture(t);
  const folder = await task('migrate'), oldPath = join(folder, legacy), newPath = join(folder, current);
  const oldBody = [user('Old prompt')], newBody = [user('New prompt')];
  await mkdir(join(root, 'state'));
  await json(join(root, 'state', 'taskHistory.json'), [{ id: 'migrate', task: 'Legacy title', cwd: root }]);
  await json(oldPath, oldBody);

  const reader = adapter();
  const [oldRef] = (await reader.discoverLocal!([root])).sessions;
  assert.equal(oldRef?.sourcePath, oldPath);
  assert.equal(oldRef?.title, 'Legacy title');
  assert.equal((await reader.readSession(oldRef!)).turns[0]?.userText, 'Old prompt');

  await json(newPath, newBody);
  await assert.rejects(reader.readSession(oldRef!), /layout changed/);
  const [newRef] = (await reader.discoverLocal!([oldPath])).sessions;
  assert.equal(newRef?.sourcePath, newPath);
  const source = await reader.readSession(newRef!);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['New prompt']);
  await writeFile(newPath, ` ${JSON.stringify(newBody)}`);
  assert.notEqual((await reader.readSession(newRef!)).sourceHash, source.sourceHash);

  await writeFile(newPath, '{');
  const broken = await reader.discoverLocal!([oldPath, root]);
  assert.ok(broken.warning);
  assert.equal(broken.sessions[0]?.bodyAvailable, false);
  await assert.rejects(reader.readSession(newRef!), /Malformed Roo JSON/);
  assert.equal(await readFile(oldPath, 'utf8'), JSON.stringify(oldBody));
});

test('Roo Code stores observed turns separately from the filtered, budgeted DSH continuation', async t => {
  const { root, task } = await fixture(t);
  const path = join(await task('context'), current);
  const archived = `ARCHIVED_ROO ${'Older task details '.repeat(1500)}`;
  const summary = user([text('Saved Roo summary'), text('<environment_details>PRIVATE_SUMMARY</environment_details>'),
    text('<system-reminder>PRIVATE_FOLDED</system-reminder>')], { isSummary: true, condenseId: 's' });
  const rows = [user(archived), summary,
    user('TRUNCATED_ROO', { truncationParent: 't' }),
    user('Truncation marker', { isTruncationMarker: true, truncationId: 't' }),
    user([text('Current Roo request'), text('<environment_details>PRIVATE_CURRENT</environment_details>')]),
    { type: 'reasoning', role: 'assistant', text: 'PRIVATE_REASONING', encrypted_content: 'PRIVATE_ENCRYPTED' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'read_file', input: { path: 'README.md' } }] },
    user([{ type: 'tool_result', tool_use_id: 'c1', content: 'Saved tool result' }]),
    { role: 'assistant', content: 'Current Roo answer' },
  ];
  await json(path, rows);
  const reader = adapter();
  const [ref] = (await reader.discoverLocal!([root])).sessions;
  const source = await reader.readSession(ref!);
  assert.equal(source.activeContext?.kind, 'native-snapshot');
  assert.ok(source.turns[0]?.userText === archived);
  assert.deepEqual(source.turns.slice(1).map(turn => turn.userText), ['TRUNCATED_ROO', 'Current Roo request']);
  assert.equal(source.turns[2]?.steps[0]?.toolCalls[0]?.resultText, 'Saved tool result');
  assert.equal(source.compactions[0]?.summaryText, 'Saved Roo summary');
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  const opts = { mode: 'full-fidelity', sessionId: 'roo-import', cwd: root, budget: { nativeMaxTokens: 512 } } as const;
  const output = compileToDshV4(source, opts);
  validateDshV4Events(output.header, output.events);
  assert.equal(output.manifest.coverage.observedTurns, 3);
  assert.equal(output.manifest.coverage.originalCompleteness, 'unknown');
  assert.equal(output.manifest.activeContext.kind, 'native-snapshot');
  assert.ok(output.manifest.activeContext.estimatedTokens <= 512);
  const expected = /Saved Roo summary.*Truncation marker.*Current Roo request.*Saved tool result.*Current Roo answer/;
  assert.match(JSON.stringify(source.activeContext), expected);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(output.header, JSON.parse(JSON.stringify(output.events)));
    sdk.assertReleasedV4Relationships({ header: output.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const active = JSON.stringify(new sdk.Session(output.header.id, stored, output.header, 'restore').deriveMessages());
    assert.match(active, expected);
    assert.doesNotMatch(active, /ARCHIVED_ROO|TRUNCATED_ROO|PRIVATE_/);
  }
  assert.equal(await readFile(path, 'utf8'), JSON.stringify(rows));

  await json(path, [...rows, user(`Large follow-up ${'word '.repeat(1500)}`)]);
  const large = compileToDshV4(await reader.readSession(ref!), opts);
  assert.equal(large.manifest.activeContext.excerptFrom, 'source-window');
  assert.equal(large.manifest.coverage.observedTurns, 4);
  assert.ok(large.manifest.activeContext.estimatedTokens <= 512);
  await json(path, [...rows, user('<system-reminder>PRIVATE_EMPTY_SUMMARY</system-reminder>', { isSummary: true }),
    user('Unverified continuation')]);
  const ambiguous = await reader.readSession(ref!);
  assert.equal(ambiguous.activeContext, undefined);
  assert.equal(compileToDshV4(ambiguous, opts).manifest.activeContext.excerptFrom, 'archive');
});

test('Roo Code workbench accepts explicit API files and keeps UI-only or injected input non-importable', async t => {
  const { root, task } = await fixture(t);
  const folder = await task('explicit'), path = join(folder, current);
  await json(join(folder, 'history_item.json'), { id: 'explicit', task: 'Native title', workspace: root });
  await json(path, [user('PRIVATE_PREVIEW')]);
  await json(join(folder, 'ui_messages.json'), [{ type: 'say', say: 'text', text: 'UI_ONLY' }]);
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const no = async () => { throw new Error('Unexpected DSH write'); };
  apply({
    connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    workspaceRegistry: { list: async () => [], create: no },
    sessionPersistence: { create: no, open: no },
    effect(fn) { const dispose = fn(); if (dispose) t.after(dispose); },
  }, { directory: join(root, 'index') });
  const request = (endpoint: string, body?: unknown) => {
    const url = new URL(`/api/session-importer/${endpoint}`, 'http://localhost');
    return routes.get(url.pathname)!.fetch(new Request(url,
      body === undefined ? undefined : { method: 'POST', body: JSON.stringify(body) }));
  };
  assert.equal((await request('custom-roots', { agentId: 'roo-code', path })).status, 200);
  const listing = await request('local-index?agent=roo-code');
  assert.equal(listing.status, 200);
  const ref = (await listing.json()).sessions.find((row: { sourcePath: string }) => row.sourcePath === path);
  assert.equal(ref?.title, 'Native title');
  const preview = await request('preview', { ref });
  assert.equal(preview.status, 200);
  const result = await preview.json();
  assert.equal(result.manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_PREVIEW|UI_ONLY/);
  await json(path, [user('<environment_details>PRIVATE_INJECTION</environment_details>')]);
  assert.equal((await adapter().discoverLocal!([path])).sessions[0]?.bodyAvailable, false);
  assert.equal((await request('preview', { ref })).status, 404);
  await rm(path);
  assert.equal((await adapter().discoverLocal!([root])).sessions[0]?.bodyAvailable, false);
  assert.equal((await request('preview', { ref })).status, 404);
});

test('Roo Code discovers native metadata without inventing messages in a public UI-only fixture',
  { skip: !process.env.ROO_PUBLIC_ROOT }, async () => {
    const root = await realpath(process.env.ROO_PUBLIC_ROOT!);
    const reader = adapter();
    const { sessions } = await reader.discoverLocal!([root]);
    const ref = sessions.find(row => row.sessionId === 'test-task-tools')!;
    assert.equal(ref.title, 'Tool call test');
    assert.equal(ref.workspacePath, '/workspace/project');
    assert.equal(ref.bodyAvailable, false);
    await assert.rejects(reader.readSession(ref), /no readable public prompts/);
  });
