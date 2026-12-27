import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const agentId = 'opencodereview', id = 'review-run', cwd = '/workspace/project';
const header = { type: 'session_start', sessionId: id, cwd, timestamp: '2026-08-13T07:53:19Z',
  reviewMode: 'commit', diffCommit: 'aabbccd', resumedFrom: 'previous-run' };
const jsonl = (...rows: object[]) => rows.map(row => JSON.stringify({ sessionId: id, ...row })).join('\n') + '\n';
const request = (filePath: string, taskType = 'main_task', request_no = 1) => ({
  type: 'llm_request', filePath, taskType, request_no, messages: [{ role: 'system', content: 'PRIVATE_SYSTEM' },
    { role: 'user', content: 'PRIVATE_GENERATED_PROMPT' }],
});
const response = (filePath: string, content: string, tool_calls: object[] = [], taskType = 'main_task') =>
  ({ type: 'llm_response', filePath, taskType, content, tool_calls, reasoning_content: 'PRIVATE_REASONING' });
const result = (filePath: string, result: string, file: string) => ({
  type: 'tool_call', filePath, taskType: 'main_task', tool_name: 'file_read', arguments: JSON.stringify({ file }), result, ok: true,
});
const call = (id: string, file: string) => ({ id, name: 'file_read', arguments: JSON.stringify({ file }) });

function adapter() {
  const a = new AdapterRegistry().get(agentId);
  assert.ok(a?.discoverLocal, 'Open Code Review must be independently registered');
  return { discover: a.discoverLocal.bind(a), read: a.readSession.bind(a), workspaces: a.listWorkspaces.bind(a) };
}
async function temp(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-ocr-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function put(path: string, data: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data);
}

test('Open Code Review keeps concurrent files separate and omits repeated request snapshots', async t => {
  const root = await temp(t), a = adapter(), path = join(root, 'sessions', 'project', `${id}.jsonl`);
  const saved = jsonl(header, request('a.ts'), request('b.ts'),
    response('a.ts', 'A response', [call('same', 'a.ts')]), response('b.ts', 'B response', [call('same', 'b.ts')]),
    result('b.ts', 'B tool result', 'b.ts'), result('a.ts', 'PRIVATE_WRONG_RESULT', 'wrong.ts'), result('a.ts', 'A tool result', 'a.ts'),
    request('a.ts', 'main_task', 2), response('a.ts', 'A final answer', [{ id: 'end', name: 'task_done', arguments: '{"state":"DONE"}' }]),
    request('a.ts', 'memory_compression_task'), response('a.ts', 'PRIVATE_COMPRESSION', [], 'memory_compression_task'),
    { type: 'review_item_done', filePath: 'a.ts', comments: [{ content: 'Persisted review finding', start_line: 7, end_line: 9 }] },
    { type: 'session_end' });
  await put(path, saved);
  const { sessions } = await a.discover([root, path]);
  assert.equal(sessions.length, 1);
  const ref = sessions[0]!;
  assert.equal(ref.title, 'Review commit aabbccd');
  assert.equal(ref.project?.path, cwd);
  assert.equal(ref.parentSessionId, 'previous-run');
  assert.equal((await a.workspaces([root])).length, 1);
  const s = await adapter().read(ref);
  assert.deepEqual(s.turns.map(turn => turn.userText), ['[Open Code Review] Review a.ts', '[Open Code Review] Review b.ts']);
  assert.equal(s.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'A tool result');
  assert.equal(s.turns[1]?.steps[0]?.toolCalls[0]?.resultText, 'B tool result');
  assert.match(JSON.stringify(s.turns[0]?.steps), /A final answer.*Lines 7-9: Persisted review finding/);
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE_|task_done/);
  assert.equal(s.activeContext, undefined);
  assert.equal(await readFile(path, 'utf8'), saved);
  await assert.rejects(a.read({ ...ref, sessionId: 'other' }), /identity/);
  await writeFile(path, saved + '{"type":');
  await assert.rejects(a.read(ref), /Malformed/);
});

test('Open Code Review does not confuse a run header or reused checkpoint with an observed prompt', async t => {
  const root = await temp(t), a = adapter(), path = join(root, `${id}.jsonl`);
  await put(path, jsonl(header, { type: 'review_item_reused', filePath: 'old.ts', comments: [{ content: 'PRIVATE_OLD_FINDING' }] }));
  const { sessions } = await a.discover([path]);
  assert.equal(sessions[0]?.bodyAvailable, false);
  await assert.rejects(a.read(sessions[0]!), /no readable review tasks/);
});

test('Open Code Review archives long answers independently of the DSH input budget', async t => {
  const root = await temp(t), a = adapter(), path = join(root, `${id}.jsonl`);
  await put(path, jsonl(header, request('a.ts'), response('a.ts', 'Long answer '.repeat(6500))));
  const s = await a.read({ agentId, sourcePath: path, sessionId: id });
  const c = compileToDshV4(s, { sessionId: 'ocr-dsh', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(c.header, c.events);
  assert.equal(c.manifest.coverage.observedTurns, 1);
  assert.equal(c.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(c.manifest.activeContext.estimatedTokens <= 512);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(c.header, JSON.parse(JSON.stringify(c.events)));
    sdk.assertReleasedV4Relationships({ header: c.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const restored = JSON.stringify(new sdk.Session(c.header.id, stored, c.header, 'restore').deriveMessages());
    assert.match(restored, /Review a\.ts/);
    assert.ok(Buffer.byteLength(restored) < 6000);
  }
});

test('Open Code Review reads public v1.9.2 output without copying provider request snapshots',
  { skip: !process.env.OPENCODEREVIEW_PUBLIC_FILE }, async t => {
    const original = process.env.OPENCODEREVIEW_PUBLIC_FILE!, root = await temp(t), a = adapter();
    const path = join(root, basename(original));
    await put(path, await readFile(original, 'utf8'));
    const { sessions } = await a.discover([root]);
    const s = await a.read(sessions[0]!);
    assert.equal(s.title, 'Review commit eceeedd4e4');
    assert.equal(s.turns.length, 1);
    assert.match(s.turns[0]!.userText, /^\[Open Code Review\] Review wagtail\/test\/testapp\/models\.py\n\nRequirement background:\nFollow-up to wagtail PR/);
    const calls = s.turns.flatMap(t => t.steps.flatMap(step => step.toolCalls));
    assert.deepEqual(calls.map(call => call.name), ['file_read', 'code_search']);
    assert.ok(calls.every(call => call.resultText?.length));
    assert.doesNotMatch(JSON.stringify(s), /<user_task>|## Strict Focus Rules/);
  });
