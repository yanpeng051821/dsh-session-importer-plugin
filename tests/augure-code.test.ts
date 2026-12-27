import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AugureCodeAdapter } from '../src/adapters/augure-code.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const id = '3f2b1c9a-7d51-4e0a-9b2f-1c8a4d5e6f70';
const name = `rollout-2026-09-07T14-02-01-${id}.jsonl`;
const cwd = '/workspace/code/api';
const row = (type: string, payload: object) => ({ type, timestamp: '2026-09-07T14:02:01Z', payload });
const meta = (extra: object = {}) => row('session_meta', { id, cwd, originator: 'codex-tui', ...extra });
const event = (type: string, extra: object = {}) => row('event_msg', { type, ...extra });
const item = (type: string, extra: object = {}) => row('response_item', { type, ...extra });
const message = (role: string, text: string) => item('message', { role, content: [{ type: 'input_text', text }] });
const jsonl = (...rows: object[]) => rows.map(r => JSON.stringify(r)).join('\n') + '\n';

async function temp(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-augure-code-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function put(path: string, data: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data);
  return path;
}
const sourceIn = (profile: string) => join(profile, 'sessions', '2026', '09', '07', name);

test('Augure Code catalogs native metadata and keeps Codex, sidecars, and profiles separate', async t => {
  const root = await temp(t), a = new AugureCodeAdapter();
  const one = join(root, 'one'), two = join(root, 'two');
  const path = await put(sourceIn(one), jsonl(meta({ thread_name: 'Native title' }), message('user', 'First prompt')));
  const second = await put(sourceIn(two), jsonl(meta(), message('user', 'Second profile')));
  const foreign = await put(join(one, 'codex-backup', name), jsonl(meta(), message('user', 'Other product')));
  await put(join(one, 'session_index.jsonl'), jsonl({ id, thread_name: 'Foreign index' }));
  await put(join(one, 'sessions', 'bad', name), jsonl(meta({ id: 'other' }), message('user', 'Wrong ID')));
  await symlink(path, join(one, 'sessions', name));
  assert.ok(new AdapterRegistry().get('augure-code') instanceof AugureCodeAdapter);
  const roots = [one, join(one, 'sessions'), path, second];
  const found = (await a.discoverLocal(roots)).sessions;
  assert.equal(found.length, 2);
  assert.deepEqual(found.map(s => [s.agentId, s.title, s.sourceProfile, s.project?.path]), [
    ['augure-code', 'Native title', one, cwd], ['augure-code', 'Second profile', two, cwd],
  ]);
  assert.ok(!found.some(s => s.sourcePath === foreign));
  const projects = await a.listWorkspaces(roots);
  assert.equal(projects.length, 2);
  assert.equal((await a.listSessions(projects.find(p => p.sourceRoot === one)!))[0]?.sourcePath, path);
  assert.equal((await new AugureCodeAdapter().readSession(found[0]!)).title, 'Native title');
  await assert.rejects(a.readSession({ ...found[0]!, agentId: 'codex' }), /Invalid Augure Code session reference/);
  await assert.rejects(a.readSession({ ...found[0]!, sourceProfile: two }), /Invalid Augure Code session reference/);
  await assert.rejects(a.readSession({ ...found[0]!, workspacePath: '/wrong' }), /workspace changed/);
});

test('Augure Code archives public messages and tool results but builds bounded DSH continuation', async t => {
  const root = await temp(t), a = new AugureCodeAdapter();
  const saved = jsonl(meta({ base_instructions: 'PRIVATE_SYSTEM' }),
    event('task_started', { turn_id: 'old' }),
    event('user_message', { message: 'Repeated question' }),
    event('agent_message', { message: 'Repeated answer' }),
    event('task_complete', { turn_id: 'old' }),
    event('task_started', { turn_id: 'new' }),
    message('user', '<environment_context>PRIVATE_CONTEXT</environment_context>'),
    event('user_message', { message: 'Repeated question' }),
    message('user', 'Repeated question'),
    item('reasoning', { content: 'PRIVATE_REASONING' }),
    item('function_call', { call_id: 'one', name: 'read_file', arguments: '{"path":"src/provider.ts"}' }),
    item('custom_tool_call_output', { call_id: 'one', output: 'PRIVATE_WRONG_TYPE' }),
    item('function_call_output', { call_id: 'one', output: 'Public result' }),
    item('function_call_output', { call_id: 'unmatched', output: 'PRIVATE_UNMATCHED' }),
    message('assistant', 'Repeated answer'),
    event('agent_message', { message: 'Repeated answer' }),
    event('task_complete', { turn_id: 'new' }),
    row('compacted', { message: 'PRIVATE_SUMMARY', replacement_history: [message('user', 'PRIVATE_REPLACEMENT')] }),
    message('user', 'Final prompt'),
    message('assistant', 'Recent answer '.repeat(6000)));
  const path = await put(sourceIn(root), saved);
  const source = await a.readSession({ agentId: a.id, sourcePath: path, sessionId: id });
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Repeated question', 'Repeated question', 'Final prompt']);
  assert.equal(source.turns[1]?.steps.filter(s => s.assistantText === 'Repeated answer').length, 1);
  assert.equal(source.turns[1]?.steps.flatMap(s => s.toolCalls)[0]?.resultText, 'Public result');
  assert.equal(source.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  const compiled = compileToDshV4(source, { sessionId: 'imported-augure', cwd, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.coverage.observedTurns, 3);
  assert.equal(compiled.manifest.coverage.status, 'unknown');
  assert.equal(compiled.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
    sdk.assertReleasedV4Relationships({ header: compiled.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const restored = JSON.stringify(new sdk.Session(compiled.header.id, stored, compiled.header, 'restore').deriveMessages());
    assert.match(restored, /Final prompt/);
    assert.doesNotMatch(restored, /PRIVATE_/);
    assert.ok(Buffer.byteLength(restored) < 6000);
    assert.ok(JSON.stringify(stored).includes('Recent answer '.repeat(6000).trimEnd()));
  }
  assert.equal(await readFile(path, 'utf8'), saved);
});

test('Augure Code fails closed on mixed identities, unsupported mutations, and incomplete records', async t => {
  const root = await temp(t), a = new AugureCodeAdapter(), path = sourceIn(root);
  const ref = { agentId: a.id, sessionId: id, sourcePath: path };
  const prefix = jsonl(meta(), message('user', 'Readable'));
  for (const [suffix, error] of [
    [jsonl(meta({ id: 'foreign' })), /identity changed/],
    [jsonl(event('thread_rolled_back', { num_turns: 1 })), /unsupported history mutation/],
    [jsonl(row('history_mutation', { operation: 'replace' })), /unsupported history mutation/],
    ['{"type":', /Malformed Augure Code rollout/],
  ] as const) {
    await put(path, prefix + suffix);
    await assert.rejects(a.readSession(ref), error);
  }
});

test('Augure Code reads the public deidentified CLI 1.0.6 rollout',
  { skip: !process.env.AUGURE_CODE_PUBLIC_FIXTURE }, async t => {
    const root = await temp(t), a = new AugureCodeAdapter(), publicPath = process.env.AUGURE_CODE_PUBLIC_FIXTURE!;
    assert.equal(basename(publicPath), name);
    const path = await put(sourceIn(root), await readFile(publicPath, 'utf8'));
    const { sessions } = await a.discoverLocal([path]);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]?.project?.displayName, 'api');
    const source = await a.readSession(sessions[0]!);
    assert.deepEqual(source.turns.map(turn => turn.userText), ['Summarize the provider facade.']);
    assert.deepEqual(source.turns[0]?.steps.map(s => s.assistantText), ['', 'The provider facade owns discovery and parsing.']);
    assert.equal(source.turns[0]?.steps[0]?.toolCalls[0]?.name, 'exec_command');
    assert.match(source.turns[0]?.steps[0]?.toolCalls[0]?.resultText ?? '', /provider\.go/);
    assert.doesNotMatch(JSON.stringify(source), /You are Augure/);
  });
