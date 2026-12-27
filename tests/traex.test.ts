import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { TraeXAdapter } from '../src/adapters/traex.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const id = '019fcf70-1111-7000-8000-000000000001';
const name = `rollout-2026-09-01T10-00-00-${id}.jsonl`;
const row = (type: string, payload: object) => ({ type, timestamp: '2026-09-01T10:00:00Z', payload });
const item = (role: string, text: string) => ({ type: 'message', role, content: [{ type: 'text', text }] });
const log = (...rows: object[]) => rows.map(value => JSON.stringify(value)).join('\n') + '\n';

test('TraeX reads both rollout forms, deduplicates archive copies, and budgets continuation from the public archive', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'traex-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const current = join(root, 'sessions', '2026', '09', '01'), archive = join(root, 'archived_sessions');
  const path = join(current, name), copy = join(archive, name), project = join(root, 'project');
  await Promise.all([mkdir(current, { recursive: true }), mkdir(archive)]);
  const saved = log(
    row('session_meta', { id, cwd: project, thread_name: 'Native title', parent_thread_id: 'parent', agent_nickname: 'Explorer' }),
    row('turn_context', { turn_id: 't1' }),
    row('event_msg', { type: 'user_message', message: 'First prompt' }),
    row('history_mutation', { operation: 'append', items: [
      item('user', 'First prompt'), item('developer', 'PRIVATE_INSTRUCTION'), { type: 'reasoning', content: 'PRIVATE_REASONING' },
      { type: 'custom_tool_call', name: 'exec', call_id: 'call1', input: '{"cmd":"printf hello"}' },
      { type: 'trae_extra_info', extra_info: { text: 'PRIVATE_UI' } },
      { type: 'function_call_output', call_id: 'call1', output: 'PRIVATE_WRONG_TOOL_KIND' },
      { type: 'custom_tool_call_output', call_id: 'call1', output: [{ type: 'input_text', text: 'Public output' }] },
      item('assistant', 'First answer'),
    ] }),
    row('event_msg', { type: 'agent_message', message: 'First answer' }),
    row('turn_context', { turn_id: 't2' }),
    row('response_item', { role: 'user', content: 'Second prompt' }),
    row('response_item', item('assistant', 'Last answer '.repeat(3000))),
  );
  await Promise.all([writeFile(path, saved), writeFile(copy, saved)]);
  const adapter = new TraeXAdapter();
  assert.ok(new AdapterRegistry().get('traex') instanceof TraeXAdapter);
  const { sessions } = await adapter.discoverLocal([root, join(root, 'sessions'), archive]);
  assert.equal(sessions.length, 1);
  const ref = sessions[0]!;
  assert.equal(ref.sourcePath, path);
  assert.equal(ref.project?.path, project);
  assert.equal(ref.title, 'Native title');
  assert.equal(ref.parentSessionId, 'parent');
  assert.equal(ref.relation, 'subagent');
  const source = await new TraeXAdapter().readSession(ref);
  assert.equal(source.sourceAgent, 'traex');
  assert.deepEqual(source.turns.map(turn => turn.userText), ['First prompt', 'Second prompt']);
  assert.equal(source.turns[0]?.steps.flatMap(step => step.toolCalls)[0]?.resultText, 'Public output');
  assert.equal(source.turns[0]?.steps.filter(step => step.assistantText === 'First answer').length, 1);
  assert.equal(source.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  const compiled = compileToDshV4(source, { sessionId: 'imported-traex', cwd: project, mode: 'full-fidelity',
    budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.coverage.observedTurns, 2);
  assert.equal(compiled.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
    sdk.assertReleasedV4Relationships({ header: compiled.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const restored = JSON.stringify(new sdk.Session(compiled.header.id, stored, compiled.header, 'restore').deriveMessages());
    assert.match(restored, /Second prompt/);
    assert.doesNotMatch(restored, /PRIVATE_/);
  }
  assert.equal(await readFile(path, 'utf8'), saved);
  assert.equal(await readFile(copy, 'utf8'), saved);
  assert.equal((await adapter.readSession({ ...ref, sourcePath: copy })).sourceHash, source.sourceHash);
  await writeFile(copy, saved + log(row('response_item', item('user', 'Separate revision'))));
  assert.equal((await adapter.discoverLocal([root])).sessions.length, 2);
  assert.deepEqual((await adapter.readSession(ref)).turns.map(turn => turn.userText), ['First prompt', 'Second prompt']);
});

test('TraeX refuses unsupported mutations, mixed identities, and truncated records', async t => {
  const root = await mkdtemp(join(tmpdir(), 'traex-invalid-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, name), adapter = new TraeXAdapter();
  const ref = { agentId: 'traex', sessionId: id, sourcePath: path };
  const prefix = log(row('session_meta', { id }), row('response_item', item('user', 'Previously readable')));
  for (const [suffix, error] of [
    [log(row('history_mutation', { operation: 'replace', items: [] })), /Unsupported TraeX history mutation/],
    [log(row('history_mutation', { version: 2, operation: 'append', items: [] })), /Unsupported TraeX history mutation/],
    [log(row('session_meta', { id: 'foreign' })), /different session identity/],
    [log(row('event_msg', { type: 'thread_rolled_back', num_turns: 1 })), /rollback is not verified/],
    ['{"type":', /Incomplete or malformed/],
  ] as const) {
    await writeFile(path, prefix + suffix);
    await assert.rejects(adapter.readSession(ref), error);
  }
});
