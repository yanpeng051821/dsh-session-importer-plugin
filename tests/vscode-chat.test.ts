import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const request = (id: string, text: string, response: unknown[], extra = {}) =>
  ({ requestId: id, message: { text, parts: [] }, response, ...extra });
const session = (id: string, requests: unknown[], extra = {}) =>
  ({ version: 3, sessionId: id, creationDate: 1796280000000, responderUsername: 'GitHub Copilot', requests, ...extra });
const journal = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';

test('VS Code Export Chat JSON is an explicit, offline source with no inherited project or native ID', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-vscode-export-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'My exported chat.json');
  const data = {
    responderUsername: 'GitHub Copilot', initialLocation: 'panel',
    requests: [
      request('hidden', 'PRIVATE_INTERNAL_INPUT', ['PRIVATE_INTERNAL_OUTPUT'], { isSystemInitiated: true }),
      request('r1', 'Exported question', [{ value: 'Exported answer' }], { timestamp: 1796280000000 }),
      request('r2', 'Follow-up question', ['Follow-up answer'], { timestamp: 1796280001000 }),
    ],
  };
  const raw = JSON.stringify(data, null, 2);
  await writeFile(path, raw);
  const foreign = join(root, 'other.json');
  await writeFile(foreign, JSON.stringify({ responderUsername: 'Other', requests: [{ message: { text: 'wrong format' } }] }));
  const adapter = new AdapterRegistry().get('vscode-chat')!;
  assert.deepEqual((await adapter.discoverLocal!([root])).sessions, []);
  assert.ok((await adapter.detect([path])).roots.includes(path));
  assert.match((await adapter.discoverLocal!([foreign])).warning ?? '', /Export Chat JSON/);
  const { sessions } = await adapter.discoverLocal!([path]);
  assert.equal(sessions.length, 1);
  const ref = sessions[0]!;
  assert.match(ref.sessionId, /^export-[0-9a-f]{64}$/);
  assert.equal(ref.project?.path, null);
  assert.equal(ref.workspacePath, undefined);
  assert.equal(ref.title, 'Exported question');
  assert.equal(ref.createdAt, 1796280000000);
  const canonical = await new AdapterRegistry().get('vscode-chat')!.readSession(ref);
  assert.deepEqual(canonical.turns.map(turn => turn.userText), ['Exported question', 'Follow-up question']);
  assert.equal(canonical.originalCwd, undefined);
  assert.equal(canonical.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(canonical), /PRIVATE_/);
  const output = compileToDshV4(canonical, { sessionId: 'vscode-export', cwd: root, mode: 'full-fidelity' });
  validateDshV4Events(output.header, output.events);
  assert.equal(output.manifest.coverage.observedTurns, 2);
  assert.equal(output.manifest.coverage.originalCompleteness, 'unknown');
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(output.header, JSON.parse(JSON.stringify(output.events)));
    sdk.assertReleasedV4Relationships({ header: output.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const messages = JSON.stringify(new sdk.Session(output.header.id, stored, output.header, 'restore').deriveMessages());
    assert.match(messages, /Exported question.*Exported answer.*Follow-up question.*Follow-up answer/);
    assert.doesNotMatch(messages, /PRIVATE_/);
  }
  await assert.rejects(adapter.readSession({ ...ref, sourcePath: foreign }), /export identity changed/);
  assert.equal(await readFile(path, 'utf8'), raw);

  t.mock.method(AdapterRegistry.prototype, 'list', () => [adapter]);
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const disposers: Array<() => void | Promise<void>> = [];
  apply({
    connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    workspaceRegistry: { list: async () => [], create: async () => { throw Error('Not part of preview'); } },
    sessionPersistence: {
      create: async () => { throw Error('Not part of preview'); },
      open: async () => { throw Error('Not part of preview'); },
    },
    effect(fn) { const dispose = fn(); if (dispose) disposers.push(dispose); },
  }, { directory: join(root, 'host') });
  t.after(async () => { for (const dispose of disposers) await dispose(); });
  async function api(endpoint: string, body?: object) {
    const url = new URL(`http://local/api/session-importer/${endpoint}`);
    const route = routes.get(url.pathname);
    assert.ok(route);
    const response = await route.fetch(new Request(url, body && { method: 'POST', body: JSON.stringify(body) }));
    assert.equal(response.status, 200);
    return response.json();
  }
  await api('custom-roots', { agentId: 'vscode-chat', path });
  const index = await api('local-index?agent=vscode-chat');
  const listed = index.sessions.find((s: { sessionId: string }) => s.sessionId === ref.sessionId);
  assert.ok(listed?.bodyAvailable);
  const preview = await api('preview', { ref: listed });
  assert.equal(preview.manifest.coverage.observedTurns, 2);
  assert.doesNotMatch(JSON.stringify(preview), /Follow-up question|PRIVATE_|previewTurns/);
  await writeFile(path, JSON.stringify({ ...data, requests: [request('r1', 'Revised question', ['Revised answer'])] }));
  assert.notEqual((await adapter.readSession(ref)).sourceHash, canonical.sourceHash);
});

test('VS Code Chat independently discovers workspace stores, empty windows and the latest saved title', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-vscode-chat-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ws = join(root, 'workspaceStorage', 'workspace-a');
  const chats = join(ws, 'chatSessions'), empty = join(root, 'globalStorage', 'emptyWindowChatSessions');
  await mkdir(chats, { recursive: true });
  await mkdir(empty, { recursive: true });
  const project = join(root, 'Project A'), sidecar = join(ws, 'workspace.json');
  await writeFile(sidecar, JSON.stringify({ folder: pathToFileURL(project).href }));
  const dbPath = join(ws, 'state.vscdb');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)');
  db.prepare('INSERT INTO ItemTable VALUES (?, ?)').run('chat.ChatSessionStore.index', JSON.stringify({ version: 1, entries: {
    local: { sessionId: 'local', title: 'Stale title', lastMessageDate: 1796280000000 },
    'no-body': { sessionId: 'no-body', title: 'Index-only title', lastMessageDate: 1796280000000 },
    remote: { sessionId: 'remote', title: 'Cloud-only metadata', lastMessageDate: 1796280000000, isExternal: true },
  } }));
  db.close();
  const dbBefore = await readFile(dbPath);
  const path = join(chats, 'local.jsonl');
  const body = journal([
    { kind: 0, v: session('local', [request('r1', 'Start work', [{ value: 'Draft text' }])]) },
    { kind: 2, k: ['requests', 0, 'response'], i: 0, v: [{ value: 'Saved text' }] },
    { kind: 2, k: ['requests'], v: [request('r2', 'Next step', ['Second answer'])] },
    { kind: 1, k: ['customTitle'], v: 'Actual title' },
    { kind: 1, k: ['inputState'], v: { inputText: 'PRIVATE_DRAFT' } },
    { kind: 1, k: ['requests', 1, 'hiddenFromTranscript'], v: true },
    { kind: 3, k: ['requests', 1, 'hiddenFromTranscript'] },
  ]);
  await writeFile(path, body);
  await writeFile(join(chats, 'local.json'), JSON.stringify(session('local', [request('r1', 'Obsolete snapshot', ['stale'])])));
  await writeFile(join(empty, 'blank.json'), JSON.stringify(session('blank', [])));
  const adapter = new AdapterRegistry().get('vscode-chat')!;
  assert.ok(adapter);
  const roots = (await adapter.detect([root, chats])).roots.filter(path => path.startsWith(root));
  const { sessions } = await adapter.discoverLocal!(roots);
  assert.deepEqual(sessions.map(s => s.sessionId).sort(), ['blank', 'local', 'no-body']);
  const found = sessions.find(s => s.sessionId === 'local')!;
  assert.equal(found.sourcePath, path);
  assert.equal(found.workspacePath, project);
  assert.equal(found.title, 'Actual title');
  assert.equal(found.bodyAvailable, true);
  assert.equal(sessions.find(s => s.sessionId === 'blank')?.bodyAvailable, false);
  assert.equal(sessions.find(s => s.sessionId === 'no-body')?.bodyAvailable, false);
  assert.equal(sessions.find(s => s.sessionId === 'no-body')?.title, 'Index-only title');
  const cold = await new AdapterRegistry().get('vscode-chat')!.readSession({ agentId: 'vscode-chat', sourcePath: path, sessionId: 'local' });
  assert.equal(cold.originalCwd, project);
  assert.equal(cold.title, found.title);
  assert.deepEqual(cold.turns.map(turn => turn.userText), ['Start work', 'Next step']);
  assert.equal(cold.turns[0]?.steps[0]?.assistantText, 'Saved text');
  assert.doesNotMatch(JSON.stringify(cold), /PRIVATE_|Draft text|Obsolete snapshot/);
  await assert.rejects(adapter.readSession({ ...found, sessionId: 'wrong' }), /identity/);
  assert.equal(await readFile(path, 'utf8'), body);
  assert.deepEqual(await readFile(dbPath), dbBefore);
  await writeFile(path, body + '{"kind":1,');
  assert.equal((await adapter.discoverLocal!(roots)).sessions.find(s => s.sessionId === 'local')?.bodyAvailable, false);
  await assert.rejects(adapter.readSession(found), /mutation log/);
  await assert.rejects(adapter.readSession({ ...found, sourcePath: join(chats, 'local.json') }), /now has a mutation log/);
});

test('VS Code Chat imports visible text and a bounded DSH context, not model history inferred from the UI', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-vscode-chat-context-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'saved.json');
  await writeFile(path, JSON.stringify(session('saved', [
    request('r1', 'Early public prompt', [{ value: 'Long public answer '.repeat(4000) }]),
    request('r-private', 'PRIVATE_SYSTEM_REQUEST', [{ value: 'PRIVATE_SYSTEM_RESPONSE' }], { isSystemInitiated: true }),
    request('r-hidden', 'PRIVATE_HIDDEN_REQUEST', [{ value: 'PRIVATE_HIDDEN_RESPONSE' }], { hiddenFromTranscript: true }),
    request('r2', 'Latest public prompt', [
      { kind: 'thinking', value: 'PRIVATE_THINKING' },
      { kind: 'progressMessage', content: { value: 'PRIVATE_PROGRESS' } },
      { kind: 'toolInvocationSerialized', toolCallId: 'read-1', toolId: 'read_file', isComplete: true,
        resultDetails: { input: '{"path":"README.md"}', output: [{ type: 'embed', isText: true, value: 'Recorded tool output' }] } },
      { kind: 'toolInvocationSerialized', toolCallId: 'hidden-1', toolId: 'hidden_read', isComplete: true,
        presentation: 'hiddenAfterComplete', resultDetails: { input: '{}', output: 'PRIVATE_TOOL' } },
      { value: 'Latest ' }, { kind: 'markdownContent', content: { value: 'public reply' } },
    ]),
  ], { customTitle: 'Native title', pendingRequests: [{ request: request('queued', 'PRIVATE_PENDING', []) }] })));
  const adapter = new AdapterRegistry().get('vscode-chat')!;
  const canonical = await adapter.readSession({ agentId: adapter.id, sessionId: 'saved', sourcePath: path });
  assert.equal(canonical.activeContext, undefined);
  assert.deepEqual(canonical.turns.map(turn => turn.userText), ['Early public prompt', 'Latest public prompt']);
  assert.equal(canonical.turns[1]?.steps[0]?.toolCalls[0]?.resultText, 'Recorded tool output');
  assert.equal(canonical.turns[1]?.steps[1]?.assistantText, 'Latest public reply');
  assert.doesNotMatch(JSON.stringify(canonical), /PRIVATE_/);
  const output = compileToDshV4(canonical, { sessionId: 'imported-vscode-chat', cwd: root, mode: 'full-fidelity',
    budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(output.header, output.events);
  assert.equal(output.manifest.coverage.observedTurns, 2);
  assert.equal(output.manifest.coverage.originalCompleteness, 'unknown');
  assert.equal(output.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(output.manifest.activeContext.estimatedTokens <= 512);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(output.header, JSON.parse(JSON.stringify(output.events)));
    sdk.assertReleasedV4Relationships({ header: output.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const messages = JSON.stringify(new sdk.Session(output.header.id, stored, output.header, 'restore').deriveMessages());
    assert.match(messages, /Latest public prompt.*Latest public reply/);
    assert.doesNotMatch(messages, /PRIVATE_|Long public answer (?:Long public answer ){100}/);
  }
});
