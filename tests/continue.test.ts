import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { apply, type HostContext } from '../src/host.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const item = (role: string, content: unknown, extra = {}) => ({ message: { role, content }, contextItems: [], ...extra });
const call = { id: 'call-1', type: 'function', function: { name: 'read_file', arguments: '{"path":"README.md"}' } };

test('Continue imports a renamed CLI export using its native identity and a bounded archive', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-continue-export-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'saved copy.json'), copy = join(root, 'other copy.json');
  const record = { version: 1, exportedAt: '2026-12-04T00:00:00.000Z', session: {
    sessionId: 'native-export-id', title: 'Saved title', workspaceDirectory: '/another/machine/project',
    history: [item('user', 'Early request'), item('assistant', 'Early answer'),
      item('user', `MIDDLE_ARCHIVE ${'Long archive detail '.repeat(1600)}`),
      item('assistant', 'Earlier reply', { conversationSummary: 'Saved summary' }),
      item('user', 'RECENT_EXPORT_PROMPT', { contextItems: [{ content: 'PRIVATE_ATTACH' }] }),
      item('assistant', 'Tool call', { message: { role: 'assistant', content: 'Tool call', toolCalls: [call] } }),
      { message: { role: 'tool', toolCallId: call.id, content: 'Saved result' } },
    ],
  } };
  const original = JSON.stringify(record);
  await Promise.all([writeFile(path, original), writeFile(copy, original)]);
  const adapter = new AdapterRegistry().get('continue')!;
  assert.deepEqual((await adapter.discoverLocal!([root])).sessions, []);
  const detected = await adapter.detect([path, copy]);
  assert.ok(detected.roots.includes(path));
  const { sessions } = await adapter.discoverLocal!(detected.roots);
  assert.equal(sessions.length, 2);
  assert.notEqual(sessions[0]?.project?.id, sessions[1]?.project?.id);
  const ref = sessions.find(row => row.sourcePath === path)!;
  assert.equal(ref.title, record.session.title);
  assert.equal(ref.sessionId, record.session.sessionId);
  assert.equal(ref.workspacePath, undefined);
  assert.equal(ref.project?.path, null);
  const source = await new AdapterRegistry().get('continue')!.readSession(ref);
  assert.equal(source.originalCwd, undefined);
  assert.equal(source.activeContext, undefined);
  assert.equal(source.turns.length, 3);
  assert.equal(source.turns[2]?.steps[0]?.toolCalls[0]?.resultText, 'Saved result');
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_ATTACH/);
  const out = compileToDshV4(source, { mode: 'full-fidelity', sessionId: 'continue-export', cwd: root,
    budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(out.header, out.events);
  assert.equal(out.manifest.coverage.importedSpan, 'all-observed');
  assert.equal(out.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(out.manifest.activeContext.estimatedTokens <= 512);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(out.header, JSON.parse(JSON.stringify(out.events)));
    sdk.assertReleasedV4Relationships({ header: out.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const active = JSON.stringify(new sdk.Session(out.header.id, stored, out.header, 'restore').deriveMessages());
    assert.match(active, /RECENT_EXPORT_PROMPT/);
    assert.doesNotMatch(active, /MIDDLE_ARCHIVE|PRIVATE_ATTACH/);
  }
  await assert.rejects(adapter.readSession({ ...ref, sourcePath: copy }), /source identity/);
  assert.equal(await readFile(path, 'utf8'), original);
  await writeFile(path, JSON.stringify({ ...record, version: 2 }));
  await assert.rejects(adapter.readSession(ref), /Unsupported Continue export/);
});

test('Continue workbench registers an explicit export and previews coverage without exposing the prompt', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-continue-host-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'continue-session-export.json');
  await writeFile(path, JSON.stringify({ version: 1, exportedAt: '2026-12-04T00:00:00.000Z',
    session: { sessionId: 'export', title: 'Native title', history: [item('user', 'PRIVATE_PREVIEW')] } }));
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
  assert.equal((await request('custom-roots', { agentId: 'continue', path })).status, 200);
  const listing = await request('local-index?agent=continue');
  assert.equal(listing.status, 200);
  const ref = (await listing.json()).sessions.find((row: { sourcePath: string }) => row.sourcePath === path);
  assert.equal(ref?.sessionId, 'export');
  const preview = await request('preview', { ref });
  assert.equal(preview.status, 200);
  const result = await preview.json();
  assert.equal(result.manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_PREVIEW/);
});

test('Continue discovers disk history and index entries by recorded workspace without touching the source', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-continue-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = join(root, 'sessions');
  await mkdir(store);
  const source = join(store, 'listed.json'), orphan = join(store, 'unlisted.json'), other = join(root, 'other');
  const index = join(store, 'sessions.json');
  const contents = JSON.stringify({ sessionId: 'listed', title: 'Native title', workspaceDirectory: root,
    history: [item('user', 'First prompt'), item('assistant', 'Native answer')] });
  await writeFile(source, contents);
  await writeFile(orphan, JSON.stringify({ sessionId: 'unlisted', title: 'Recovered from disk', workspaceDirectory: other,
    history: [item('user', 'Unlisted question')] }));
  const catalog = JSON.stringify([
    { sessionId: 'listed', title: 'Stale title', workspaceDirectory: other, dateCreated: '1796280000000' },
    { sessionId: 'missing', title: 'No transcript', workspaceDirectory: other, dateCreated: '1796280000000' },
    { sessionId: '../outside', title: 'Unsafe', workspaceDirectory: root },
    { session_id: 'legacy', title: 'Unsupported' },
  ]);
  await writeFile(index, catalog);
  await writeFile(join(store, 'wrong.json'), JSON.stringify({ sessionId: 'different', history: [item('user', 'Not its body')] }));
  await writeFile(join(store, 'unrelated.json'), JSON.stringify({ messages: [item('user', 'Not Continue')] }));
  const adapter = new AdapterRegistry().get('continue')!;
  assert.ok(adapter);
  const detected = await adapter.detect([root, store]);
  const { sessions } = await adapter.discoverLocal!(detected.roots);
  assert.deepEqual(sessions.map(s => s.sessionId).sort(), ['listed', 'missing', 'unlisted']);
  const found = sessions.find(s => s.sessionId === 'listed')!;
  assert.equal(found.title, 'Native title');
  assert.equal(found.workspacePath, root);
  assert.equal(found.createdAt, 1796280000000);
  assert.equal(sessions.find(s => s.sessionId === 'missing')?.bodyAvailable, false);
  assert.equal((await adapter.listWorkspaces(detected.roots)).length, 2);
  const canonical = await adapter.readSession(found);
  assert.equal(canonical.originalCwd, root);
  assert.equal(canonical.activeContext?.kind, 'native-resume');
  await assert.rejects(adapter.readSession({ ...found, sessionId: 'different' }), /identity/);
  await assert.rejects(adapter.readSession({ ...found, sourcePath: join(store, 'wrong.json'), sessionId: 'wrong' }), /identity/);
  assert.equal(await readFile(source, 'utf8'), contents);
  assert.equal(await readFile(index, 'utf8'), catalog);
});

test('Continue uses the IDE summary boundary and CLI replacement snapshot without inventing older turns', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-continue-context-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const adapter = new AdapterRegistry().get('continue')!;
  const save = async (id: string, history: unknown[]) => {
    const path = join(root, `${id}.json`);
    await writeFile(path, JSON.stringify({ sessionId: id, title: 'Continue history', workspaceDirectory: root, history }));
    return adapter.readSession({ agentId: adapter.id, sessionId: id, sourcePath: path });
  };
  const tool = { message: { role: 'assistant', content: 'Tool started', toolCalls: [call] }, contextItems: [],
    toolCallStates: [{ toolCallId: call.id, toolCall: call, status: 'done', output: [{ content: 'Recorded tool result' }] }] };
  const old = [item('user', 'Early request'), item('assistant', 'Early answer', { conversationSummary: 'Superseded summary' }),
    item('user', 'Second request'), item('assistant', 'Last compacted reply', { conversationSummary: 'IDE selected summary' })];
  const tail = [item('system', 'PRIVATE_SYSTEM'), item('thinking', 'PRIVATE_THINKING'),
    item('user', 'Current request', { contextItems: [{ content: 'PRIVATE_ATTACHED_CONTEXT' }] }),
    tool, item('assistant', 'Current answer')];
  const ide = await save('ide', [...old, ...tail]);
  const cli = await save('cli', [item('assistant', 'CLI selected summary', { conversationSummary: 'CLI selected summary' }), ...tail]);
  const ideWithEmptyMarker = await save('ide-empty-marker', [...old, ...tail,
    item('user', 'Follow-up request', { conversationSummary: '' }), item('assistant', 'Follow-up answer')]);
  assert.deepEqual(ide.turns.map(turn => turn.userText), ['Early request', 'Second request', 'Current request']);
  assert.deepEqual(cli.turns.map(turn => turn.userText), ['Current request']);
  assert.deepEqual(ideWithEmptyMarker.turns.map(turn => turn.userText),
    ['Early request', 'Second request', 'Current request', 'Follow-up request']);
  assert.match(JSON.stringify(ideWithEmptyMarker.activeContext), /Follow-up request.*Follow-up answer/);
  assert.equal(ide.turns[2]?.steps[0]?.toolCalls[0]?.resultText, 'Recorded tool result');
  for (const [canonical, label, observed] of [[ide, 'IDE', 3], [cli, 'CLI', 1], [ideWithEmptyMarker, 'IDE', 4]] as const) {
    const output = compileToDshV4(canonical, { sessionId: `imported-${label}`, cwd: root, mode: 'full-fidelity',
      budget: { nativeMaxTokens: 512 } });
    validateDshV4Events(output.header, output.events);
    assert.equal(output.manifest.activeContext.kind, 'native-resume');
    assert.equal(output.manifest.coverage.observedTurns, observed);
    assert.equal(output.manifest.coverage.originalCompleteness, 'unknown');
    const expected = new RegExp(`${label} selected summary.*Current request.*Tool started.*Recorded tool result.*Current answer`);
    assert.match(JSON.stringify(canonical.activeContext), expected);
    assert.doesNotMatch(JSON.stringify(canonical), /PRIVATE_/);
    if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
      const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
        ...await import(process.env.DSH_FORMAT_MODULE) };
      const stored = sdk.validateStoredEvents(output.header, JSON.parse(JSON.stringify(output.events)));
      sdk.assertReleasedV4Relationships({ header: output.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
      const messages = JSON.stringify(new sdk.Session(output.header.id, stored, output.header, 'restore').deriveMessages());
      assert.match(messages, expected);
      if (observed === 4) assert.match(messages, /Follow-up request.*Follow-up answer/);
      assert.doesNotMatch(messages, /Early request|Second request|Last compacted reply|Superseded summary|PRIVATE_/);
    }
  }
  const oversized = await save('oversized', [...old, item('user', 'Current request '.repeat(1300)), item('assistant', 'Final answer')]);
  const bounded = compileToDshV4(oversized, { sessionId: 'imported-bounded', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 256 } });
  assert.equal(bounded.manifest.activeContext.excerptFrom, 'source-window');
  assert.ok(bounded.manifest.activeContext.estimatedTokens <= 256);
  const mixed = await save('mixed', [item('assistant', 'CLI summary', { conversationSummary: 'CLI summary' }), ...old, ...tail]);
  assert.equal(mixed.activeContext, undefined);
  const malformed = await save('malformed-summary', [...old, ...tail,
    item('user', 'Follow-up request', { conversationSummary: { text: 'Unknown marker' } })]);
  assert.equal(malformed.activeContext, undefined);
  const userBoundary = await save('user-boundary', [item('user', 'Marked original prompt', { conversationSummary: 'User marker summary' }),
    item('assistant', 'Retained response'), item('user', 'Newer question')]);
  assert.equal(userBoundary.compactions[0]?.beforeTurnIndex, 1);
  assert.match(JSON.stringify(userBoundary.activeContext), /User marker summary.*Retained response.*Newer question/);
  assert.doesNotMatch(JSON.stringify(userBoundary.activeContext), /Marked original prompt/);
  const unfinished = await save('unfinished', [...old, item('user', 'Current request'),
    { ...tool, toolCallStates: [{ toolCallId: call.id, toolCall: call, status: 'calling' }] }]);
  assert.equal(unfinished.activeContext, undefined);
  assert.equal(unfinished.turns.length, 3);
});
