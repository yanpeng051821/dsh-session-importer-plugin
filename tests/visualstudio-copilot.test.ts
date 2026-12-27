import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const agentId = 'visualstudio-copilot';
const id = '4a8f63f6-7626-4416-a874-fc7bd2c3f005';
const other = 'c0aca2e3-d1f2-4d28-bd5e-5dab29e2be28';
const input = (role: string, text: string) => ({ role, parts: [{ type: 'text', content: text }] });
const key = 'copilot_chat.root_request_id';
const trace = (spanId: string, offset: number, name: string, attr: Record<string, string>, session = id) =>
  ({ resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: 'local', spanId, name,
    startTimeUnixNano: String(1781293600000000000n + BigInt(offset) * 1000000n),
    attributes: Object.entries({ 'gen_ai.conversation.id': session, ...attr }).map(([key, stringValue]) => ({ key, value: { stringValue } })),
  }] }] }] });
const chat = (span: string, time: number, prompt: string, request?: string, parts: object[] = [], session?: string) =>
  trace(span, time, 'chat model', {
    ...(request ? { [key]: request } : {}),
    'gen_ai.input.messages': JSON.stringify([input('system', 'PRIVATE_SYSTEM'), input('user', 'PRIVATE_OLD_SNAPSHOT'), input('user', prompt)]),
    'gen_ai.output.messages': JSON.stringify([{ role: 'assistant', parts }]),
  }, session);
const text = (content: string) => ({ type: 'text', content });
async function temp(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-vs-copilot-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function put(path: string, ...rows: object[]) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
}
function adapter() {
  const a = new AdapterRegistry().get(agentId);
  assert.ok(a?.discoverLocal, 'Visual Studio Copilot must be independently registered');
  return { discover: a.discoverLocal.bind(a), read: a.readSession.bind(a) };
}

test('Visual Studio trace rotation keeps repeated real turns, not repeated input snapshots', async t => {
  const root = await temp(t), a = adapter();
  const first = join(root, '01_VSGitHubCopilot_traces.jsonl'), second = join(root, '02_VSGitHubCopilot_traces.jsonl');
  const initial = chat('a', 1, 'Same prompt', 'request-one', [{ type: 'tool_call', id: 'tool-1', name: 'read', arguments: '{}' }]);
  const partial = chat('b', 4, 'Same prompt', 'request-one', [text('Par')]);
  await put(first, initial, partial, chat('another', 3, 'PRIVATE_OTHER_CHAT', 'other', [], other));
  await put(second, initial, chat('b', 4, 'Same prompt', 'request-one', [text('Partial now complete')]),
    trace('execution', 2, 'execute_tool read', { 'gen_ai.tool.name': 'read', 'gen_ai.tool.call.id': 'tool-1',
      'gen_ai.tool.call.result': '{"Value":"Public result"}' }),
    chat('c', 5, 'Same prompt', 'request-two', [text('Last answer '.repeat(6000))]));
  const before = await Promise.all([readFile(first), readFile(second)]);
  const { sessions } = await a.discover([root, first]);
  assert.equal(sessions.length, 2);
  const ref = sessions.find(s => s.sessionId === id)!;
  assert.equal(ref.sourcePath, first);
  assert.equal(ref.title, 'Same prompt');
  assert.equal(ref.workspacePath, undefined);
  const s = await adapter().read(ref);
  assert.deepEqual(s.turns.map(turn => turn.userText), ['Same prompt', 'Same prompt']);
  assert.equal(s.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Public result');
  assert.deepEqual(s.turns[0]?.steps.map(step => step.assistantText), ['', 'Partial now complete']);
  assert.equal(s.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE_/);
  const c = compileToDshV4(s, { sessionId: 'vs-dsh', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(c.header, c.events);
  assert.equal(c.manifest.coverage.observedTurns, 2);
  assert.equal(c.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(c.manifest.activeContext.estimatedTokens <= 512);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(c.header, JSON.parse(JSON.stringify(c.events)));
    sdk.assertReleasedV4Relationships({ header: c.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const restored = JSON.stringify(new sdk.Session(c.header.id, stored, c.header, 'restore').deriveMessages());
    assert.match(restored, /Same prompt/);
    assert.ok(Buffer.byteLength(restored) < 6000);
    assert.doesNotMatch(restored, /PRIVATE_/);
  }
  assert.deepEqual(await Promise.all([readFile(first), readFile(second)]), before);
  await put(join(root, '03_VSGitHubCopilot_traces.jsonl'), chat('d', 6, 'Third prompt', 'request-three'));
  assert.notEqual((await a.read(ref)).sourceHash, s.sourceHash);
});

test('Visual Studio solution files use their filename identity and do not merge siblings', async t => {
  const root = await temp(t), a = adapter(), folder = join(root, '.vs', 'Solution', 'copilot-chat', 'thread', 'sessions');
  const mine = join(folder, id);
  await put(mine, chat('a', 1, 'Mine', 'mine'), chat('b', 2, 'PRIVATE_OTHER_CHAT', 'other', [], other));
  await put(join(folder, other), chat('c', 3, 'Other', 'other', [], other), chat('d', 4, 'PRIVATE_SIBLING', 'mine'));
  const { sessions } = await a.discover([root, mine]);
  assert.equal(sessions.length, 2);
  const mineRef = sessions.find(s => s.sourcePath === mine)!;
  assert.equal(mineRef.project?.path, root);
  assert.equal((await adapter().read(mineRef)).turns[0]?.userText, 'Mine');
  await assert.rejects(a.read({ ...mineRef, sessionId: other }), /identity/);
});

test('Visual Studio attaches late output to its own root request', async t => {
  const root = await temp(t), a = adapter(), path = join(root, '01_VSGitHubCopilot_traces.jsonl');
  await put(path, chat('a', 1, 'First prompt', 'first'), chat('b', 2, 'Second prompt', 'second', [text('Second answer')]),
    chat('c', 3, 'First prompt', 'first', [text('First answer')]));
  const s = await a.read({ agentId, sourcePath: path, sessionId: id });
  assert.deepEqual(s.turns.map(t => [t.userText, t.steps.map(step => step.assistantText)]), [
    ['First prompt', ['First answer']], ['Second prompt', ['Second answer']],
  ]);
});

test('Visual Studio does not invent user turns from tool-only telemetry', async t => {
  const root = await temp(t), a = adapter(), path = join(root, '01_VSGitHubCopilot_traces.jsonl');
  await put(path, trace('t', 1, 'execute_tool read', { 'gen_ai.tool.name': 'read', 'gen_ai.tool.call.result': 'PRIVATE_TOOL' }));
  const { sessions } = await a.discover([path]);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]?.bodyAvailable, false);
  await assert.rejects(a.read(sessions[0]!), /no readable user turns/);
});

test('Visual Studio reads the public chat fixture and keeps redacted execution-only traces unavailable',
  { skip: !process.env.VS_COPILOT_PUBLIC_ROOT }, async t => {
    const fixtures = process.env.VS_COPILOT_PUBLIC_ROOT!, a = adapter(), root = await temp(t);
    const path = join(root, '01_VSGitHubCopilot_traces.jsonl');
    await writeFile(path, await readFile(join(fixtures, 'internal/parser/testdata/visualstudio-copilot/chat_turn.jsonl')));
    const { sessions } = await a.discover([path]);
    const s = await a.read(sessions[0]!);
    assert.deepEqual(s.turns.map(t => t.userText), ['Inspect the project and run tests.']);
    assert.equal(s.turns[0]?.steps[0]?.toolCalls[0]?.name, 'run_command_in_terminal');
    const redacted = (await a.discover([join(fixtures, 'testdata/visualstudio-copilot/redacted')])).sessions;
    assert.equal(redacted.length, 2);
    assert.ok(redacted.every(row => !row.bodyAvailable));
  });
