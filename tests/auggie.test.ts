import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const agentId = 'auggie', sessionId = '498a7ed4-57c7-4ef0-9398-052d32611974';
const timestamp = '2026-12-03T00:00:00Z', cwd = '/source/project';
const msg = (id: string, parentId: string | null, role: string, content: unknown, extra = {}) =>
  ({ type: 'message', id, parentId, timestamp, message: { role, content, ...extra } });
const header = { type: 'session', version: 3, id: sessionId, cwd, timestamp };
const put = (path: string, ...rows: object[]) => writeFile(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
const adapter = () => {
  const a = new AdapterRegistry().get(agentId);
  assert.ok(a?.discoverLocal);
  return { a, read: a.readSession.bind(a), discover: a.discoverLocal.bind(a) };
};

async function setup(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-auggie-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = join(dir, 'sessions-v2'), sourcePath = join(store, '--source-project--', `${sessionId}.jsonl`);
  await mkdir(dirname(sourcePath), { recursive: true });
  return { dir, store, sourcePath, ref: { agentId, sessionId, sourcePath } };
}

test('Auggie cold reads the saved branch, protected head and kept suffix, with a separate full archive', async t => {
  const f = await setup(t);
  await put(f.sourcePath, { ...header, parentSession: '/private/parent.jsonl' },
    msg('u1', null, 'user', 'Protected goal'),
    msg('a1', 'u1', 'assistant', 'Protected answer'),
    msg('u2', 'a1', 'user', 'Old question'),
    msg('a2', 'u2', 'assistant', 'ARCHIVE_ONLY '.repeat(16000)),
    msg('u3', 'a2', 'user', 'Kept question'),
    msg('a3', 'u3', 'assistant', 'Kept answer'),
    msg('x', 'a3', 'user', 'ABANDONED_BRANCH'),
    { type: 'compaction', id: 'c', parentId: 'a3', timestamp, protectedHeadEntryId: 'a1', firstKeptEntryId: 'u3', summary: 'Verified summary' },
    msg('u4', 'c', 'user', 'New question'),
    msg('call', 'u4', 'assistant', [{ type: 'thinking', thinking: 'PRIVATE_REASON' },
      { type: 'toolCall', id: 'call-id', name: 'read_file', arguments: { path: 'README.md' } }]),
    msg('result', 'call', 'toolResult', [{ type: 'text', text: 'Not found' }], { toolCallId: 'call-id', isError: true }),
    msg('a4', 'result', 'assistant', 'New answer'),
    { type: 'session_info', id: 'meta', parentId: 'a4', timestamp, name: 'Native name' },
    { type: 'queue_state', items: [{ text: 'PRIVATE_QUEUE' }] },
  );
  const before = await readFile(f.sourcePath), { a, discover } = adapter();
  assert.deepEqual((await a.detect([f.sourcePath])).roots, [f.sourcePath]);
  const { sessions, warning } = await discover([f.dir, f.store, f.sourcePath]);
  assert.equal(warning, undefined);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]?.title, 'Native name');
  assert.equal(sessions[0]?.project?.path, cwd);
  assert.equal(sessions[0]?.relation, 'fork');
  const source = await adapter().read(sessions[0]!);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Protected goal', 'Old question', 'Kept question', 'New question']);
  assert.equal(source.turns[3]?.steps[0]?.toolCalls[0]?.resultText, 'Not found');
  assert.equal(source.turns[3]?.steps[0]?.toolCalls[0]?.isError, true);
  assert.equal(source.droppedThinkingCount, 1);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_|ABANDONED_BRANCH|\/private\/parent/);
  const output = compileToDshV4(source, { sessionId: 'target', cwd, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(output.header, output.events);
  assert.equal(output.manifest.coverage.observedTurns, 4);
  assert.equal(output.manifest.activeContext.kind, 'native-resume');
  if (process.env.DSH_SESSION_MODULE) {
    const { Session } = await import(process.env.DSH_SESSION_MODULE);
    const restored = JSON.stringify(new Session(output.header.id, output.events, output.header, 'restore').deriveMessages());
    assert.match(restored, /Protected goal.*Verified summary.*Kept question.*New question.*Not found.*New answer/);
    assert.doesNotMatch(restored, /ARCHIVE_ONLY/);
  }
  assert.deepEqual(await readFile(f.sourcePath), before);
});

test('Auggie refuses missing anchors, unknown model inputs and backwards parent references', async t => {
  const f = await setup(t), { read } = adapter();
  const user = msg('u1', null, 'user', 'Initial task'), assistant = msg('a1', 'u1', 'assistant', 'Answer');
  const marker = { type: 'compaction', id: 'c', parentId: 'a1', timestamp, firstKeptEntryId: 'missing', summary: 'Partial summary' };
  await put(f.sourcePath, header, user, assistant, marker);
  assert.equal((await read(f.ref)).activeContext, undefined);
  await put(f.sourcePath, header, user, assistant, msg('runtime', 'a1', 'ruleReference', 'PRIVATE_RULE'));
  const result = await read(f.ref);
  assert.equal(result.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_RULE/);
  await put(f.sourcePath, header, assistant, user);
  await assert.rejects(read(f.ref), /parent chain/i);
});

test('Auggie over-budget continuation draws from the saved window, not the archive', async t => {
  const f = await setup(t);
  await put(f.sourcePath, header, msg('old', null, 'user', 'OLD_ARCHIVE_ONLY'),
    msg('keep', 'old', 'user', 'Recent goal'),
    { type: 'compaction', id: 'cut', parentId: 'keep', timestamp, firstKeptEntryId: 'keep', summary: 'Saved summary' },
    msg('answer', 'cut', 'assistant', 'RECENT_ANSWER '.repeat(4000)));
  const source = await adapter().read(f.ref);
  const output = compileToDshV4(source, { sessionId: 'target', cwd, mode: 'full-fidelity',
    budget: { nativeMaxTokens: 512, maxTokens: 512 } });
  validateDshV4Events(output.header, output.events);
  assert.equal(output.manifest.coverage.retainedRanges[0]?.end, 2);
  assert.equal(output.manifest.activeContext.kind, 'bounded-history');
  assert.equal(output.manifest.activeContext.excerptFrom, 'source-window');
  assert.ok(output.manifest.activeContext.estimatedTokens <= 512);
  if (process.env.DSH_SESSION_MODULE) {
    const { Session } = await import(process.env.DSH_SESSION_MODULE);
    const restored = JSON.stringify(new Session(output.header.id, output.events, output.header, 'restore').deriveMessages());
    assert.match(restored, /Recent goal.*RECENT_ANSWER/);
    assert.doesNotMatch(restored, /OLD_ARCHIVE_ONLY/);
  }
});

test('Auggie accepts explicitly exported v2 files by header ID, without coalescing another profile', async t => {
  const f = await setup(t), { read, discover } = adapter(), exported = join(f.dir, 'my-copy.jsonl');
  await put(exported, { ...header, version: 2 }, msg('u', null, 'user', 'Exported prompt'));
  await put(f.sourcePath, header, msg('u', null, 'user', 'Native prompt'));
  const { sessions } = await discover([f.store, exported]);
  assert.equal(new Set(sessions.map(s => s.project?.id)).size, 2);
  const copy = sessions.find(s => s.sourcePath === exported)!;
  assert.equal((await read(copy)).turns[0]?.userText, 'Exported prompt');
  await assert.rejects(read({ ...copy, workspacePath: '/other' }), /workspace changed/i);
  await put(f.sourcePath, { ...header, id: 'different' }, msg('u', null, 'user', 'Foreign prompt'));
  await assert.rejects(read(f.ref), /identity/i);
});

test('Auggie legacy JSON keeps native names, project and visible exchanges separate from v3 and from runtime fields', async t => {
  const f = await setup(t), { a, discover, read } = adapter(), legacy = join(f.dir, 'sessions');
  const path = join(legacy, `${sessionId}.json`);
  await mkdir(legacy);
  await put(f.sourcePath, header, msg('u', null, 'user', 'Modern prompt'));
  const snapshot = { sessionId, workspaceId: 'native-workspace', title: 'Auto title', customTitle: 'Legacy native name',
    parentConversationId: 'parent-session', created: timestamp, modified: timestamp,
    agentState: { userGuidelines: 'PRIVATE_INSTRUCTIONS' }, chatHistory: [
      { exchange: { request_message: 'First task', response_text: 'Visible reply', request_nodes: [
        { type: 0, text_node: { content: 'DUPLICATE_OR_INJECTED' } },
        { type: 4, ide_state_node: { workspace_folders: [{ repository_root: cwd, folder_root: '/source' }], secret: 'PRIVATE_IDE' } },
      ], response_nodes: [
        { type: 0, content: 'DUPLICATE_OR_INJECTED' }, { type: 8, thinking: { content: 'PRIVATE_THOUGHT' } },
        { type: 5, tool_use: { tool_use_id: 't1', tool_name: 'read_file', input_json: '{"path":"README.md"}' } },
      ] } },
      { exchange: { request_nodes: [
        { type: 1, tool_result_node: { tool_use_id: 't1', is_error: true, content_nodes: [{ type: 1, text_content: 'Not found' }] } },
        { type: 1, tool_result_node: { tool_use_id: 'stray', content: 'PRIVATE_UNMATCHED' } },
      ], response_text: 'Observed after tool' } },
      { isHistorySummary: true, exchange: { request_message: 'NOT_A_USER_TURN',
        request_nodes: [{ type: 10, history_summary_node: { summary_text: 'Saved legacy summary' } }] } },
      { exchange: { silent: true, request_message: 'PRIVATE_SILENT' } },
      { exchange: { request_nodes: [{ type: 0, text_node: { content: 'Next task' } }], response_nodes: [{ type: 0, content: 'Next reply' }] } },
    ] };
  await writeFile(path, JSON.stringify(snapshot));
  await writeFile(join(legacy, `${sessionId}-backup1.json`), JSON.stringify(snapshot));
  await writeFile(join(legacy, 'remote.json'), JSON.stringify({ ...snapshot, sessionId: 'remote', remoteCreatedAt: timestamp }));
  const before = await readFile(path);
  assert.ok((await a.detect([f.dir])).roots.includes(f.dir));
  const { sessions } = await discover([f.dir]);
  assert.equal(sessions.length, 2);
  assert.equal(new Set(sessions.map(s => s.project?.id)).size, 2);
  const row = sessions.find(s => s.sourcePath === path)!;
  assert.equal(row.title, 'Legacy native name');
  assert.equal(row.parentSessionId, 'parent-session');
  assert.equal(row.project?.path, cwd);
  assert.equal(row.projectSource, 'native');
  const result = await read(row);
  assert.deepEqual(result.turns.map(turn => turn.userText), ['First task', 'Next task']);
  assert.equal(result.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Not found');
  assert.equal(result.turns[0]?.steps[0]?.toolCalls[0]?.isError, true);
  assert.equal(result.turns[0]?.steps[1]?.assistantText, 'Observed after tool');
  assert.equal(result.compactions[0]?.summaryText, 'Saved legacy summary');
  assert.equal(result.compactions[0]?.kind, 'source-boundary');
  assert.equal(result.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_|DUPLICATE_OR_INJECTED|NOT_A_USER_TURN/);
  const output = compileToDshV4(result, { sessionId: 'target', cwd, mode: 'full-fidelity' });
  validateDshV4Events(output.header, output.events);
  assert.equal(output.manifest.coverage.originalCompleteness, 'unknown');
  assert.deepEqual(await readFile(path), before);
  await assert.rejects(read({ ...row, sessionId: 'unrelated' }), /identity/i);
  await writeFile(path, JSON.stringify({ ...snapshot, customTitle: 'Renamed' }));
  assert.notEqual((await read(row)).sourceHash, result.sourceHash);
});

test('Auggie legacy explicit JSON previews metadata and bounds DSH model context without truncating its archive', async t => {
  const f = await setup(t), path = join(f.dir, `${sessionId}.json`);
  const old = 'LONG_REPLY '.repeat(15000) + 'ARCHIVE_END_MARKER';
  await writeFile(path, JSON.stringify({ sessionId, customTitle: 'Legacy demo', created: timestamp, modified: timestamp, chatHistory: [
    { exchange: { request_message: 'Early question', response_text: old } },
    { exchange: { request_message: 'PRIVATE_PREVIEW', response_text: 'Latest answer' } },
  ] }));
  const ref = { ...f.ref, sourcePath: path };
  const source = await adapter().read(ref);
  const output = compileToDshV4(source, { sessionId: 'target', cwd, mode: 'full-fidelity',
    budget: { nativeMaxTokens: 512, maxTokens: 512 } });
  validateDshV4Events(output.header, output.events);
  assert.equal(output.manifest.coverage.observedTurns, 2);
  assert.equal(output.manifest.activeContext.kind, 'bounded-history');
  assert.equal(output.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(output.manifest.activeContext.estimatedTokens <= 512);
  assert.match(JSON.stringify(output.events), /ARCHIVE_END_MARKER/);
  if (process.env.DSH_SESSION_MODULE) {
    const { Session } = await import(process.env.DSH_SESSION_MODULE);
    const restored = JSON.stringify(new Session(output.header.id, output.events, output.header, 'restore').deriveMessages());
    assert.match(restored, /Latest answer/);
    assert.doesNotMatch(restored, /ARCHIVE_END_MARKER/);
  }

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
  assert.equal((await post('custom-roots', { agentId, path })).status, 200);
  const preview = await post('preview', { ref });
  assert.equal(preview.status, 200);
  const body = await preview.json();
  assert.equal(body.manifest.coverage.observedTurns, 2);
  assert.doesNotMatch(JSON.stringify(body), /PRIVATE_PREVIEW|ARCHIVE_END_MARKER/);
});
