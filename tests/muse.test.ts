import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const agentId = 'muse', mainId = '0199a1b2-6c3d-7e4f-8a5b-000000000001', childId = '0199a1b2-6c3d-7e4f-8a5b-000000000002';
const fixtureId = '74747474-7474-4747-8747-747474747474', cwd = '/work/demo';
const dir = (root: string, id = mainId) => join(root, '2026', '09', '10', id);
const log = (root: string, id = mainId) => join(dir(root, id), 'session.jsonl');
const record = (sequence: number, payload_type: string, payload: object, id = mainId) => ({
  schema_version: 1, id: `${id}-${sequence}`, stream: { kind: 'session', id }, sequence,
  recorded_at: 1789000000000000 + sequence * 1000, record_type: 'event', durability: 'durable', payload_type, payload_schema_version: 1, payload,
});
const run = (seq: number, run_id: string, event: object, id = mainId) => record(seq, 'runtime.session', { kind: 'run', run_id, event }, id);
const jsonl = (...values: object[]) => values.map(v => JSON.stringify(v)).join('\n') + '\n';
function adapter() {
  const a = new AdapterRegistry().get(agentId);
  assert.ok(a?.discoverLocal, 'Muse Code must be independently registered');
  return { discover: a.discoverLocal.bind(a), read: a.readSession.bind(a), workspaces: a.listWorkspaces.bind(a) };
}
async function temp(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-muse-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function put(path: string, data: string | Buffer) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data);
}

test('Muse Code binds committed messages to runs and matches results by batch and call', async t => {
  const root = await temp(t), path = log(root);
  const saved = jsonl(record(1, 'runtime.session.metadata', { record: { workspace_root: cwd } }),
    record(2, 'session.name.changed', { source: 'automatic', new_name: 'quiet-lyra' }),
    record(3, 'runtime.user_intent.accepted', { intent: { prompt: 'PRIVATE_INTENT_SNAPSHOT' } }),
    run(4, 'one', { kind: 'started', prompt: 'First prompt' }),
    run(5, 'one', { kind: 'reasoning_summary_committed', text: 'PRIVATE_REASONING' }),
    run(6, 'one', { kind: 'assistant_tool_calls_committed', message_id: 'batch-one',
      tool_calls: [{ call_id: 'same', name: 'read', args: '{"path":"demo.txt"}' }] }),
    run(7, 'two', { kind: 'started', prompt: 'Second prompt' }),
    run(8, 'two', { kind: 'assistant_tool_calls_committed', message_id: 'batch-two',
      tool_calls: [{ call_id: 'same', name: 'read', args: {} }] }),
    run(9, 'two', { kind: 'tool_result_batch_committed', batch_id: 'batch-two', results: [{ tool_call_id: 'same', text: 'Second result' }] }),
    run(10, 'one', { kind: 'tool_result_batch_committed', batch_id: 'foreign', results: [{ tool_call_id: 'same', text: 'PRIVATE_WRONG_BATCH' }] }),
    run(11, 'one', { kind: 'tool_result_batch_committed', batch_id: 'batch-one', results: [{ tool_call_id: 'same', text: 'tool failed: missing' }] }),
    run(12, 'one', { kind: 'assistant_message_committed', message_id: 'answer-one', text: 'First answer' }),
    run(13, 'two', { kind: 'assistant_message_committed', message_id: 'answer-two', text: 'Long answer '.repeat(6500) }),
    run(60, 'child', { kind: 'assistant_message_committed', message_id: 'mirror', text: 'PRIVATE_MIRROR' }, childId),
    record(14, 'session.name.changed', { source: 'user', new_name: 'Native name' }));
  await put(path, saved);
  await put(join(dir(root), 'subagent', childId, 'session.jsonl'),
    jsonl(run(1, 'child', { kind: 'started', prompt: 'Delegated task' }, childId)));
  await put(join(dir(root), 'approval-review', 'session.jsonl'), saved);
  const a = adapter(), { sessions } = await a.discover([root, path]);
  assert.equal(sessions.length, 2);
  assert.equal((await a.workspaces([root])).length, 1);
  const ref = sessions.find(s => s.sessionId === mainId)!, child = sessions.find(s => s.sessionId === childId)!;
  assert.equal(ref.title, 'Native name');
  assert.equal(ref.project?.path, cwd);
  assert.equal(child.parentSessionId, mainId);
  assert.equal(child.workspacePath, cwd);
  assert.equal((await adapter().read(child)).originalCwd, cwd);
  const s = await adapter().read(ref);
  assert.deepEqual(s.turns.map(t => t.userText), ['First prompt', 'Second prompt']);
  assert.deepEqual(s.turns[0]?.steps.map(step => step.assistantText), ['', 'First answer']);
  assert.equal(s.turns[0]?.steps[0]?.toolCalls[0]?.isError, true);
  assert.equal(s.turns[1]?.steps[0]?.toolCalls[0]?.resultText, 'Second result');
  assert.equal(s.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE_/);
  assert.equal(await readFile(path, 'utf8'), saved);
  const c = compileToDshV4(s, { sessionId: 'muse-dsh', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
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
    assert.match(restored, /Second prompt/);
    assert.doesNotMatch(restored, /PRIVATE_/);
    assert.ok(Buffer.byteLength(restored) < 6000);
  }
});

test('Muse Code retains a valid prefix only for an unterminated final record', async t => {
  const root = await temp(t), path = log(root), a = adapter();
  const ref = { agentId, sourcePath: path, sessionId: mainId };
  const head = jsonl(run(1, 'one', { kind: 'started', prompt: 'Prompt' }));
  await put(path, head + '{"incomplete":');
  const s = await a.read(ref);
  assert.deepEqual(s.turns.map(t => t.userText), ['Prompt']);
  assert.match(s.warnings.join(' '), /unterminated/);
  await put(path, head + '{"incomplete":\n' + jsonl(run(2, 'one', { kind: 'terminal' })));
  await assert.rejects(a.read(ref), /Malformed/);
  await put(path, head + '{"incomplete":\n  ');
  await assert.rejects(a.read(ref), /Malformed/);
  await put(path, head + jsonl(run(1, 'two', { kind: 'started', prompt: 'Duplicate sequence' })));
  await assert.rejects(a.read(ref), /sequence/);
  await put(path, jsonl(run(1, 'child', { kind: 'started', prompt: 'Foreign' }, childId)));
  await assert.rejects(a.read(ref), /own readable/);
});

test('Muse Code reads the public native capture and the parent/child retained-log fixture',
  { skip: !process.env.MUSE_PUBLIC_CAPTURE || !process.env.MUSE_PUBLIC_ROOT }, async t => {
    const root = await temp(t), a = adapter();
    await put(log(root, fixtureId), await readFile(process.env.MUSE_PUBLIC_CAPTURE!));
    const native = await a.read((await a.discover([root])).sessions[0]!);
    assert.equal(native.originalCwd, '/fixture/work');
    assert.equal(native.turns.length, 3);
    assert.equal(native.turns[0]?.steps.flatMap(s => s.toolCalls).length, 3);
    assert.equal(native.turns[0]?.steps.flatMap(s => s.toolCalls).filter(c => c.isError).length, 1);
    const { sessions } = await a.discover([process.env.MUSE_PUBLIC_ROOT!]);
    const parent = sessions.find(s => s.sessionId === mainId)!, child = sessions.find(s => s.sessionId === childId)!;
    assert.equal(parent.title, 'Login test fix');
    assert.equal(child.parentSessionId, mainId);
    const parsed = await a.read(parent);
    assert.equal(parsed.turns.length, 1);
    assert.match(parsed.warnings.join(' '), /unterminated/);
    assert.doesNotMatch(JSON.stringify(parsed), /mirrored child output|Read the test before/);
  });
