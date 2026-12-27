import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { PositAssistantAdapter } from '../src/adapters/posit-assistant.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const agentId = 'posit-assistant', cwd = '/work/report', id = 'chat-1', time = 1_760_000_000_000;
const node = (id: string, parentId: string, lmMessageIds: number[], isActive = true) => ({ id, parentId, lmMessageIds, isActive });
const tree = (messages: object[], title?: string) => ({ schemaVersion: '3', root: { id, title, timestamp: time, metadata: { kind: 'main' } }, messages });
const msg = (id: number, role: string, content: unknown) => ({ id, message: { role, content } });
const pathOf = (root: string) => join(root, 'workspace-1', id, 'conversation.json');
const ref = (sourcePath: string) => ({ agentId, sessionId: id, sourcePath });
const text = (text: string) => ({ type: 'text', text });
async function temp(t: { after(fn: () => Promise<void>): void }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'posit-assistant-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function put(path: string, data: object) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(data));
}
async function putMessages(path: string, rows: object[]) {
  await writeFile(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
}
async function restore(compiled: ReturnType<typeof compileToDshV4>) {
  validateDshV4Events(compiled.header, compiled.events);
  const { DSH_CONTRACT_MODULE: contract, DSH_SESSION_MODULE: session, DSH_FORMAT_MODULE: format } = process.env;
  if (!contract || !session || !format) return;
  const sdk = { ...await import(contract), ...await import(session), ...await import(format) };
  const events = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
  sdk.assertReleasedV4Relationships({ header: compiled.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
  return JSON.stringify(new sdk.Session(compiled.header.id, events, compiled.header, 'restore').deriveMessages());
}

test('Posit Assistant follows selected tree order, not journal order, and independently budgets continuation', async t => {
  const root = await temp(t), path = pathOf(root), lm = join(dirname(path), 'lm-messages.jsonl'), adapter = new PositAssistantAdapter();
  const workspace = join(root, 'workspace-1', 'workspace.json');
  await put(workspace, { path: cwd });
  await put(path, tree([node('a2', 'u2', [5]), node('u1', id, [0]), node('unused', 'u1', [999], false),
    node('a1', 'u1', [1, 2, 3]), node('u2', 'a1', [4])], 'Native title'));
  const rows = [msg(5, 'assistant', [text('Recent reply')]), msg(4, 'user', 'Recent prompt'),
    msg(2, 'tool', [{ type: 'tool-result', toolCallId: 'tool-1', toolName: 'read', output: { type: 'error-text', value: 'File not present' } }]),
    msg(3, 'assistant', [text('Old reply. '.repeat(16_000))]), msg(0, 'user', 'Early prompt'),
    msg(1, 'assistant', [{ type: 'reasoning', text: 'PRIVATE_THINK' },
      text('Inspecting.\n<MESSAGESUMMARY>PRIVATE_SUMMARY</MESSAGESUMMARY>'),
      { type: 'tool-call', toolCallId: 'tool-1', toolName: 'read', input: { path: 'sales.csv' } }]),
    msg(999, 'user', 'PRIVATE_OTHER_BRANCH')];
  await putMessages(lm, rows);
  const before = await readFile(lm), selected = (await adapter.discoverLocal([root])).sessions[0]!;
  assert.equal(selected.title, 'Native title');
  const source = await adapter.readSession(selected);
  assert.equal(source.originalCwd, cwd);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Early prompt', 'Recent prompt']);
  assert.equal(source.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'File not present');
  assert.equal(source.turns[0]?.steps[0]?.toolCalls[0]?.isError, true);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  assert.deepEqual(await readFile(lm), before);
  const compiled = compileToDshV4(source, { sessionId: 'posit-budget', cwd, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  assert.equal(compiled.manifest.coverage.observedTurns, 2);
  assert.equal(compiled.manifest.activeContext.kind, 'bounded-history');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
  const live = await restore(compiled);
  if (live !== undefined) {
    assert.match(live, /Recent prompt.*Recent reply/);
    assert.doesNotMatch(live, /(Old reply\. ){400}/);
  }
  await putMessages(lm, rows.map(row => row.id === 5 ? msg(5, 'assistant', 'Revised reply') : row));
  assert.notEqual((await adapter.readSession(selected)).sourceHash, source.sourceHash);
});

test('Posit Assistant fails closed on ambiguous branches, missing LM records, and linked transcripts', async t => {
  const root = await temp(t), path = pathOf(root), a = new PositAssistantAdapter(), lm = join(dirname(path), 'lm-messages.jsonl');
  await put(path, tree([node('a', id, [0]), node('b', id, [1])]));
  await putMessages(lm, [msg(0, 'user', 'Hello')]);
  await assert.rejects(a.readSession(ref(path)), /single verified branch/);
  await put(path, tree([node('a', id, [0, 1])]));
  await assert.rejects(a.readSession(ref(path)), /incomplete/);
  await put(path, tree([node('a', id, [0])]));
  await putMessages(lm, [msg(0, 'user', 'Hello'), msg(0, 'user', 'Ambiguous')]);
  await assert.rejects(a.readSession(ref(path)), /duplicate/);
  await rm(lm);
  assert.equal((await a.discoverLocal([root])).sessions[0]?.bodyAvailable, false);
  const external = join(root, 'external.txt');
  await putMessages(external, [msg(0, 'user', 'Linked')]);
  await symlink(external, lm);
  await assert.rejects(a.readSession(ref(path)), /non-linked/);
});

test('Posit Assistant keeps profiles independent and can import the public main and subagent fixtures',
  { skip: !process.env.POSIT_ASSISTANT_PUBLIC_ROOT }, async t => {
    const root = await temp(t), a = new PositAssistantAdapter();
    const target = pathOf(root);
    await put(target, tree([]));
    const ws = await a.listWorkspaces([root, process.env.POSIT_ASSISTANT_PUBLIC_ROOT!]);
    assert.deepEqual(ws.map(p => p.sessionCount).sort(), [1, 1, 2]);
    const group = await a.listSessions(ws.find(p => p.sessionCount === 2)!);
    const main = group.find(s => !s.parentSessionId)!;
    const child = group.find(s => s.relation === 'subagent')!;
    assert.equal(main.title, 'Sales data loading');
    assert.equal(child.parentSessionId, main.sessionId);
    const s = await a.readSession(main), sub = await a.readSession(child);
    assert.equal(s.turns.length, 2);
    assert.equal(sub.turns.length, 1);
    assert.equal(s.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'region,amount\nwest,100\n');
    assert.doesNotMatch(JSON.stringify(s), /The user wants|MESSAGESUMMARY/);
    const fallback = (await a.discoverLocal([process.env.POSIT_ASSISTANT_PUBLIC_ROOT!])).sessions.find(s => s.sessionId === '33333333')!;
    const unassigned = await a.readSession(fallback);
    assert.equal(unassigned.originalCwd, undefined);
    assert.equal(fallback.title, 'hello');
    assert.equal(unassigned.title, 'hello');
    for (const source of [s, sub, unassigned]) await restore(compileToDshV4(source, { sessionId: 'posit-public', cwd, mode: 'full-fidelity' }));
  });

test('Posit Assistant workbench accepts a manifest and uses the matching native index title', async t => {
  const root = await temp(t), path = pathOf(root);
  await put(path, tree([node('a', id, [0])]));
  await putMessages(join(dirname(path), 'lm-messages.jsonl'), [msg(0, 'user', 'PRIVATE_PROMPT')]);
  await put(join(root, 'workspace-1', 'index.json'), { schemaVersion: '1', conversations: [{ id, title: 'Indexed title' }] });
  assert.ok(new AdapterRegistry().get(agentId) instanceof PositAssistantAdapter);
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
  const { sessions } = await request('local-index?agent=posit-assistant');
  const selected = sessions.find((r: { sourcePath: string }) => r.sourcePath === path);
  assert.equal(selected.title, 'Indexed title');
  const preview = await request('preview', { ref: selected });
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.equal(preview.manifest.coverage.originalCompleteness, 'unknown');
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_PROMPT|previewTurns/);
});

test('Posit Assistant streams a large LM transcript without retaining messages outside the selected tree', async t => {
  const root = await temp(t), path = pathOf(root), lm = join(dirname(path), 'lm-messages.jsonl');
  await put(path, tree([node('a', id, [0, 32_001])]));
  await putMessages(lm, [msg(0, 'user', 'Selected prompt')]);
  const fd = await open(lm, 'a'), ignored = 'UNSELECTED_TEXT'.repeat(240);
  try {
    for (let i = 0; i < 125; i++) {
      const rows = Array.from({ length: 256 }, (_, j) => msg(1 + i * 256 + j, 'assistant', ignored));
      await fd.writeFile(rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    }
  } finally { await fd.close(); }
  await appendFile(lm, JSON.stringify(msg(32_001, 'assistant', 'Selected reply')) + '\n');
  const url = new URL('../src/adapters/posit-assistant.ts', import.meta.url).href;
  const code = `import { PositAssistantAdapter } from ${JSON.stringify(url)};
    console.log(JSON.stringify((await new PositAssistantAdapter().readSession(${JSON.stringify(ref(path))})).turns));`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--max-old-space-size=64', '--input-type=module', '-e', code]);
  assert.match(stdout, /Selected prompt.*Selected reply/);
  assert.doesNotMatch(stdout, /UNSELECTED_TEXT/);
});
