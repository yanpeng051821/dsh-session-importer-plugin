import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const agentId = 'prime-agent', cwd = '/workspace/project', time = '2026-08-06T12:00:00Z';
const head = { type: 'session', id: 'header-id', version: 3, cwd, timestamp: time };
const row = (id: string, parentId: string | null, type: string, data = {}) => ({ id, parentId, type, timestamp: time, ...data });
const msg = (id: string, parentId: string | null, role: string, content: unknown, extra = {}) =>
  row(id, parentId, 'message', { message: { role, content, ...extra } });
const text = (text: string) => ({ type: 'text', text });
const ref = (sourcePath: string) => ({ agentId, sessionId: 'header-id', sourcePath });
const adapter = () => {
  const a = new AdapterRegistry().get(agentId);
  assert.ok(a?.discoverLocal, 'Prime Agent must be registered');
  return a as typeof a & { discoverLocal: NonNullable<typeof a.discoverLocal> };
};
async function temp(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'prime-agent-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function put(path: string, rows: object[]) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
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

test('Prime Agent uses header IDs, native titles and verified same-directory parent identities', async t => {
  const root = await temp(t), one = join(root, 'one'), two = join(root, 'two'), path = join(one, 'file-id.jsonl');
  await put(join(one, 'parent-file.jsonl'), [{ ...head, id: 'parent-header' }, msg('a', null, 'user', 'Parent question')]);
  await put(path, [{ ...head, parentSession: 'C:\\on-another-machine\\parent-file.jsonl', rlmDepth: 1 },
    msg('u', null, 'user', 'Child question'), row('name', 'u', 'session_info', { name: 'Actual title' }),
    row('usage', 'name', 'child_usage_attributed', { targetId: 'name', aggregateUsage: { input: 600 } })]);
  await put(join(two, 'file-id.jsonl'), [head, msg('other', null, 'user', 'Other profile')]);
  const a = adapter(), { sessions } = await a.discoverLocal([one, two, path]);
  assert.equal(sessions.length, 3);
  assert.equal(new Set(sessions.map(s => s.project?.id)).size, 2);
  const selected = sessions.find(s => s.sourcePath === path)!;
  assert.equal(selected.title, 'Actual title');
  assert.equal(selected.sessionId, 'header-id');
  assert.equal(selected.parentSessionId, 'parent-header');
  assert.equal(selected.relation, 'subagent');
  const before = await readFile(path), s = await adapter().readSession(selected);
  assert.deepEqual(s.turns.map(turn => turn.userText), ['Child question']);
  assert.equal(s.parentSessionId, 'parent-header');
  assert.deepEqual(await readFile(path), before);
  await assert.rejects(a.readSession({ ...selected, sessionId: 'file-id' }), /Prime Agent.*identity/);
});

test('Prime Agent keeps only the active parent path and restores a budgeted compacted context independently', async t => {
  const path = join(await temp(t), 'history.jsonl');
  await put(path, [head, msg('u', null, 'user', 'Old question'), msg('a', 'u', 'assistant', 'ARCHIVE_ONLY '.repeat(800)),
    msg('abandoned', 'a', 'user', 'PRIVATE_ABANDONED'),
    msg('kept', 'a', 'user', 'Retained question'), msg('kept-reply', 'kept', 'assistant', 'Retained answer. '.repeat(400)),
    row('compact', 'kept-reply', 'compaction', { summary: 'Verified summary', firstKeptEntryId: 'kept',
      harnessDigest: 'PRIVATE_DIGEST', customInstructions: 'PRIVATE_INSTRUCTIONS' }),
    row('inject', 'compact', 'custom_message', { content: 'PRIVATE_CUSTOM', customType: 'harness' }),
    msg('latest', 'inject', 'user', 'Latest question'), msg('call', 'latest', 'assistant', [
      { type: 'thinking', thinking: 'PRIVATE_THINK' }, { type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'README' } },
    ]), msg('result', 'call', 'toolResult', [text('Recorded output')], { toolCallId: 'call-1', toolName: 'read' }),
    msg('end', 'result', 'assistant', [text('Latest answer')])]);
  const s = await adapter().readSession(ref(path));
  assert.deepEqual(s.turns.map(turn => turn.userText), ['Old question', 'Retained question', 'Latest question']);
  assert.equal(s.activeContext?.kind, 'native-resume');
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE_/);
  const full = compileToDshV4(s, { mode: 'full-fidelity', cwd, sessionId: 'prime-context' });
  assert.match(JSON.stringify(full.events), /ARCHIVE_ONLY/);
  const messages = await restore(full);
  if (messages !== undefined) {
    assert.match(messages, /Verified summary.*Retained question.*Latest question.*Recorded output.*Latest answer/);
    assert.doesNotMatch(messages, /ARCHIVE_ONLY/);
  }
  const bounded = compileToDshV4(s, { mode: 'full-fidelity', cwd, sessionId: 'prime-budget', budget: { nativeMaxTokens: 256 } });
  assert.equal(bounded.manifest.activeContext.excerptFrom, 'source-window');
  assert.ok(bounded.manifest.activeContext.estimatedTokens <= 256);
  assert.equal(bounded.manifest.coverage.observedTurns, 3);
});

test('Prime Agent rejects broken parent links, and an unresolved compression boundary stays archival', async t => {
  const path = join(await temp(t), 'broken.jsonl'), a = adapter();
  await put(path, [head, msg('u', 'missing', 'user', 'No definite branch')]);
  await assert.rejects(a.readSession(ref(path)), /Prime Agent.*parent/);
  await put(path, [head, msg('u', null, 'user', 'Visible question'),
    row('c', 'u', 'compaction', { summary: 'Unknown summary', firstKeptEntryId: 'missing' })]);
  const s = await a.readSession(ref(path));
  assert.equal(s.activeContext, undefined);
  assert.equal(s.turns.length, 1);
  await put(path, [{ ...head, version: undefined },
    { type: 'message', message: { role: 'user', content: 'Original v1 question' } },
    { type: 'message', message: { role: 'assistant', content: [text('Original v1 reply')] } }]);
  assert.equal((await a.readSession(ref(path))).turns[0]?.steps[0]?.assistantText, 'Original v1 reply');
});

test('Prime Agent is available in workbench preview without disclosing reply text', async t => {
  const root = await temp(t), path = join(root, 'preview.jsonl');
  await put(path, [head, msg('u', null, 'user', 'Preview prompt'), msg('a', 'u', 'assistant', [text('PRIVATE_PREVIEW')])]);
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
  const { sessions } = await request('local-index?agent=prime-agent');
  const selected = sessions.find((r: { sourcePath: string }) => r.sourcePath === path);
  const preview = await request('preview', { ref: selected });
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_PREVIEW|previewTurns/);
});

test('Prime Agent preserves the public legacy fixture without claiming an unverified context',
  { skip: !process.env.PRIME_PUBLIC_FIXTURE }, async () => {
    const path = process.env.PRIME_PUBLIC_FIXTURE!, a = adapter();
    const [selected] = (await a.discoverLocal([path])).sessions;
    const s = await a.readSession(selected!);
    assert.equal(s.sourceSessionId, 'pi-test-session-uuid');
    assert.deepEqual(s.turns.map(t => t.userText), ['Fix the login bug', 'Look good to you?']);
    assert.match(s.turns[0]?.steps[0]?.toolCalls[0]?.resultText ?? '', /package auth/);
    assert.equal(s.activeContext, undefined);
    assert.match(s.warnings.join(' '), /malformed/);
    await restore(compileToDshV4(s, { mode: 'full-fidelity', cwd, sessionId: 'prime-public' }));
  });
