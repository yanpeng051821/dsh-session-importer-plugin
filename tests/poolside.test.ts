import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFile, copyFile, mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { PoolsideAdapter } from '../src/adapters/poolside.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const agentId = 'poolside', sessionId = 'standalone_example', cwd = '/work/repo', timestamp = '2026-01-01T00:00:00Z';
const fileName = `trajectory-${sessionId}.ndjson`;
const ref = (sourcePath: string) => ({ agentId, sessionId, sourcePath });
const start = { type: 'session.start', session_start: { working_directories: [cwd], prompt: 'PRIVATE_START' } };
const user = (prompt: string) => ({ type: 'session.input', session_input: { prompt } });
const begin = { type: 'assistant_message.start' };
const answer = (text: string) => ({ type: 'assistant_message.end', assistant_message_end: { assistant_message: text } });
const call = (id: string) => ({ type: 'tool_call.parsed', step_id: 'same-step',
  tool_call_parsed: { id, name: 'Edit', args: { path: `${id}.ts` } } });
const result = (id: string, observation: string, tool_name = 'Edit', is_error = false) => ({ type: 'tool_call.result', step_id: 'same-step',
  tool_call_result: { id, tool_name, observation, is_error } });
const lines = (rows: object[]) => rows.map(value => JSON.stringify({ timestamp, ...value })).join('\n') + '\n';

async function temp(t: { after(fn: () => Promise<void>): void }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'poolside-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function fixture(path: string, rows: object[]) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, lines(rows));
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

test('Poolside keeps profile and CWD project identities separate and reads a cold file reference', async t => {
  const root = await temp(t), one = join(root, 'one'), two = join(root, 'two', 'trajectories'), a = new PoolsideAdapter();
  const path = join(one, 'trajectories', fileName), other = join(two, fileName);
  await fixture(path, [start, user('First real request'), begin, answer('First reply')]);
  await fixture(other, [start, user('Other profile')]);
  await fixture(join(one, 'trajectories', 'backup', fileName), [start, user('PRIVATE_BACKUP')]);
  await fixture(join(one, fileName), [start, user('PRIVATE_LOOSE')]);
  const { sessions } = await a.discoverLocal([one, two, path]);
  assert.equal(sessions.length, 2);
  assert.equal(new Set(sessions.map(s => s.project?.id)).size, 2);
  const selected = sessions.find(s => s.sourcePath === path)!;
  assert.equal(selected.workspacePath, cwd);
  assert.equal(selected.title, 'First real request');
  assert.equal(selected.sessionId, sessionId);
  assert.deepEqual((await new PoolsideAdapter().readSession(selected)).turns.map(turn => turn.userText), ['First real request']);
  await assert.rejects(a.readSession({ ...selected, sourceProfile: two }), /Invalid Poolside session reference/);
  await assert.rejects(a.readSession({ ...selected, workspacePath: '/foreign' }), /workspace changed/);
});

test('Poolside archives explicit inputs and pairs parallel tool results by payload ID', async t => {
  const root = await temp(t), path = join(root, fileName);
  await fixture(path, [start, user('Investigate files'), begin,
    { type: 'thought.end', thought_end: { thought: 'PRIVATE_THINK' } },
    { type: 'tool_call.inference.start', tool_call_inference_start: { chat_completion_request: { messages: ['PRIVATE_API'] } } },
    call('a'), call('b'), call('c'), result('b', 'Recorded failure', 'Edit', true),
    result('a', 'PRIVATE_WRONG_TOOL', 'Read'), result('a', 'Recorded success'), answer('Files investigated'),
    user(' '), begin, answer('PRIVATE_EMPTY_INPUT_REPLY'),
    user('Follow up'), result('c', 'PRIVATE_LATE'), begin, answer('Follow-up response')]);
  const before = await readFile(path), a = new PoolsideAdapter(), s = await a.readSession(ref(path));
  assert.deepEqual(s.turns.map(turn => turn.userText), ['Investigate files', 'Follow up']);
  const steps = s.turns[0]!.steps, tools = steps.flatMap(step => step.toolCalls);
  assert.deepEqual(tools.map(tool => [tool.callId, tool.resultText, tool.isError]), [
    ['a', 'Recorded success', false], ['b', 'Recorded failure', true], ['c', undefined, undefined],
  ]);
  assert.equal(steps.at(-1)?.assistantText, 'Files investigated');
  assert.deepEqual(s.changedFiles, ['a.ts', 'b.ts', 'c.ts']);
  assert.equal(s.droppedThinkingCount, 1);
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE_/);
  assert.deepEqual(await readFile(path), before);
  await restore(compileToDshV4(s, { sessionId: 'poolside-tools', cwd, mode: 'full-fidelity' }));
  await appendFile(path, lines([{ type: 'session.exit', session_exit: { reason: 'user_exit' } }]));
  assert.notEqual((await a.readSession(ref(path))).sourceHash, s.sourceHash);
});

test('Poolside bounds DSH continuation without deleting its observed archive', async t => {
  const root = await temp(t), path = join(root, fileName);
  await fixture(path, [start, user('Early prompt'), begin, answer('Long old reply. '.repeat(12_000)),
    user('Latest prompt'), begin, answer('Latest reply')]);
  const s = await new PoolsideAdapter().readSession(ref(path));
  assert.equal(s.activeContext, undefined);
  const full = compileToDshV4(s, { sessionId: 'poolside-budget', cwd, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  assert.deepEqual(full.manifest.coverage.retainedRanges, [{ start: 1, end: 2 }]);
  assert.equal(full.manifest.coverage.originalCompleteness, 'unknown');
  assert.equal(full.manifest.activeContext.kind, 'bounded-history');
  assert.equal(full.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(full.manifest.activeContext.estimatedTokens <= 512);
  assert.match(JSON.stringify(full.events), /(Long old reply\. ){400}/);
  const restored = await restore(full);
  if (restored !== undefined) {
    assert.match(restored, /Latest prompt.*Latest reply/);
    assert.doesNotMatch(restored, /(Long old reply\. ){400}/);
  }
});

test('Poolside fails closed on malformed or linked trajectories and does not promote start prompts', async t => {
  const root = await temp(t), path = join(root, fileName), a = new PoolsideAdapter();
  await fixture(path, [start, begin, answer('Not a user turn')]);
  assert.equal((await a.discoverLocal([path])).sessions[0]?.bodyAvailable, false);
  await assert.rejects(a.readSession(ref(path)), /No readable Poolside user turns/);
  await fixture(path, [user('Invalid header')]);
  await assert.rejects(a.readSession(ref(path)), /Missing Poolside session start/);
  await fixture(path, [start, user('Valid prefix')]);
  await appendFile(path, '{"unfinished"');
  await assert.rejects(a.readSession(ref(path)), /Malformed Poolside trajectory/);
  await rm(path);
  const external = join(root, 'elsewhere.txt');
  await fixture(external, [start, user('Linked')]);
  await symlink(external, path);
  await assert.rejects(a.readSession(ref(path)), /regular, non-linked/);
});

test('Poolside streams a large inference journal without retaining request snapshots', async t => {
  const root = await temp(t), path = join(root, fileName);
  await fixture(path, [start, user('Early prompt'), begin]);
  const block = Buffer.from(lines([{ type: 'tool_call.inference.start', tool_call_inference_start: {
    chat_completion_request: { messages: ['PRIVATE_API_CONTEXT'.repeat(240)] },
  } }]).repeat(256));
  const fd = await open(path, 'a');
  try { for (let i = 0; i < 75; i++) await fd.writeFile(block); }
  finally { await fd.close(); }
  await appendFile(path, lines([answer('Late public reply')]));
  const url = new URL('../src/adapters/poolside.ts', import.meta.url).href;
  const run = `import { PoolsideAdapter } from ${JSON.stringify(url)};
    console.log(JSON.stringify((await new PoolsideAdapter().readSession(${JSON.stringify(ref(path))})).turns));`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--max-old-space-size=64', '--input-type=module', '-e', run]);
  assert.match(stdout, /Early prompt.*Late public reply/);
  assert.doesNotMatch(stdout, /PRIVATE_API_CONTEXT/);
});

test('Poolside supports a directly selected file in the workbench without exposing excerpts', async t => {
  const root = await temp(t), path = join(root, fileName);
  await fixture(path, [start, user('Visible title'), begin, answer('PRIVATE_PREVIEW_REPLY')]);
  assert.ok(new AdapterRegistry().get(agentId) instanceof PoolsideAdapter);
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
  const { sessions } = await request('local-index?agent=poolside');
  const selected = sessions.find((r: { sourcePath: string }) => r.sourcePath === path);
  assert.equal(selected.title, 'Visible title');
  const preview = await request('preview', { ref: selected });
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.equal(preview.manifest.coverage.status, 'unknown');
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_PREVIEW_REPLY|previewTurns/);
});

test('Poolside reads four AgentsView public fixtures and preserves their tool results',
  { skip: !process.env.POOLSIDE_PUBLIC_ROOT }, async t => {
    const root = await temp(t), base = process.env.POOLSIDE_PUBLIC_ROOT!, a = new PoolsideAdapter();
    const cases = [
      ['poolside/simple.ndjson', 'Hello, can you help me?', undefined],
      ['poolside/trajectory.ndjson', 'Read the config file', 'port: 8080'],
      ['data-version-corpus/poolside/trajectories/trajectory-standalone_tools.ndjson', 'Read the file', 'file contents here'],
      ['data-version-corpus/poolside/trajectories/trajectory-standalone_usage.ndjson', 'Hello, can you help me?', undefined],
    ] as const;
    for (const [i, [entry, title, output]] of cases.entries()) {
      const path = join(root, `trajectory-standalone_${i}.ndjson`);
      await copyFile(join(base, entry), path);
      const selected = (await a.discoverLocal([path])).sessions[0]!;
      assert.equal(selected.title, title);
      const s = await a.readSession(selected);
      assert.equal(s.turns.length, 1);
      assert.equal(s.turns[0]?.steps.flatMap(step => step.toolCalls)[0]?.resultText, output);
      await restore(compileToDshV4(s, { sessionId: `poolside-public-${i}`, cwd, mode: 'full-fidelity' }));
    }
  });
