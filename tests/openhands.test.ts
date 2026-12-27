import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { OpenHandsAdapter } from '../src/adapters/openhands.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const id = '086c7ecf-6cb7-46b6-9fbc-b900358d1247', folder = id.replace(/-/g, '');
const stamp = '2026-04-02T15:25:40.706887';
const block = (text: string) => ({ type: 'text', text });
const message = (key: string, role: 'user' | 'assistant', text: string, fields: object = {}) => ({
  kind: 'MessageEvent', id: key, timestamp: stamp, source: role === 'user' ? 'user' : 'agent',
  llm_message: { role, content: [block(text)], reasoning_content: 'PRIVATE_REASONING' }, extended_content: [block('PRIVATE_EXTENSION')],
  ...fields,
});
const action = (parent: string) => ({ kind: 'ActionEvent', id: 'a', parent_id: parent, source: 'agent',
  thought: [block('I will inspect the log')], reasoning_content: 'PRIVATE_THOUGHT',
  action: { kind: 'TerminalAction', command: 'printf ok', internal: 'PRIVATE_ACTION_STATE' },
  tool_name: 'terminal', tool_call_id: 'call', tool_call: { id: 'call', name: 'terminal', arguments: '{"command":"printf ok"}' },
});
const observation = (actionId: string) => ({ kind: 'ObservationEvent', id: 'r', parent_id: 'a', source: 'environment',
  action_id: actionId, tool_name: 'terminal', tool_call_id: 'call',
  observation: { kind: 'TerminalObservation', content: [block('Tool output')], is_error: false,
    metadata: { working_dir: '/recorded/project', private: 'PRIVATE_OBSERVATION' } },
});

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'openhands-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'conversations', folder), events = join(dir, 'events'), path = join(dir, 'base_state.json');
  await mkdir(events, { recursive: true });
  const state = (data: object) => writeFile(path, JSON.stringify({ id, ...data }));
  const file = (i: number, suffix = 'fixture') => join(events, `event-${String(i).padStart(5, '0')}-${suffix}.json`);
  const save = (i: number, data: object, suffix?: string) => writeFile(file(i, suffix), JSON.stringify(data));
  const ref = { agentId: 'openhands', sessionId: id, sourcePath: path };
  return { root, events, dir, path, ref, state, file, save };
}

test('OpenHands selects persisted HEAD, archives the pre-condensation branch, and restores the verified portable view', async t => {
  const { root, ref, path, state, save, file } = await fixture(t);
  const old = `EARLY_PUBLIC ${'archive only '.repeat(2000)}`;
  await state({ leaf_event_id: 'end', workspace: { working_dir: '/workspace/source' },
    agent: { secret: 'PRIVATE_AGENT' }, secret_registry: { hidden: 'PRIVATE_REGISTRY' } });
  await save(0, { kind: 'SystemPromptEvent', id: 'system', content: 'PRIVATE_SYSTEM' });
  await save(1, message('u', 'user', old));
  await save(2, message('old-a', 'assistant', 'Former answer', { parent_id: 'u' }));
  await save(3, { id: 'condense', parent_id: 'old-a', source: 'environment', kind: 'Condensation',
    forgotten_event_ids: ['u', 'old-a'], summary: 'Known prior finding', summary_offset: 1 });
  await save(4, message('fresh', 'user', 'NEW_PROMPT', { parent_id: 'condense' }));
  await save(5, action('fresh'));
  await save(6, observation('a'));
  await save(7, message('end', 'assistant', 'Current reply', { parent_id: 'r' }));
  await save(8, message('abandoned', 'user', 'PRIVATE_ABANDONED', { parent_id: 'old-a' }));
  await save(9, { id: 'signal', kind: 'ConversationStateUpdateEvent', value: 'PRIVATE_STATE_UPDATE' });
  const before = await Promise.all([readFile(path), readFile(file(3)), readFile(file(8))]);

  const adapter = new OpenHandsAdapter();
  assert.ok(new AdapterRegistry().get('openhands') instanceof OpenHandsAdapter);
  assert.equal((await adapter.detect([root])).detected, true);
  const { sessions, warning } = await adapter.discoverLocal([root, path]);
  assert.equal(warning, undefined);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]?.project?.path, '/workspace/source');
  assert.equal(sessions[0]?.estimatedTurns, 2);
  const workspaces = await adapter.listWorkspaces([root]);
  assert.equal((await adapter.listSessions(workspaces[0]!))[0]?.sessionId, id);
  const source = await new OpenHandsAdapter().readSession(ref);
  assert.deepEqual(source.turns.map(turn => turn.userText), [old, 'NEW_PROMPT']);
  assert.equal(source.turns[1]?.steps[0]?.toolCalls[0]?.resultText, 'Tool output');
  assert.equal(source.compactions[0]?.summaryText, 'Known prior finding');
  assert.equal(source.compactions[0]?.kind, 'source-boundary');
  assert.equal(source.activeContext?.kind, 'native-resume');
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  assert.deepEqual(await Promise.all([readFile(path), readFile(file(3)), readFile(file(8))]), before);

  const built = compileToDshV4(source, { sessionId: 'imported-openhands', cwd: root, mode: 'full-fidelity',
    budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(built.header, built.events);
  assert.equal(built.manifest.coverage.observedTurns, 2);
  assert.equal(built.manifest.activeContext.kind, 'native-resume');
  assert.ok(built.manifest.activeContext.estimatedTokens <= 512);
  assert.match(JSON.stringify(built.events), /EARLY_PUBLIC/);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const events = sdk.validateStoredEvents(built.header, JSON.parse(JSON.stringify(built.events)));
    sdk.assertReleasedV4Relationships({ header: built.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const restored = JSON.stringify(new sdk.Session(built.header.id, events, built.header, 'restore').deriveMessages());
    assert.match(restored, /Known prior finding.*NEW_PROMPT.*Tool output.*Current reply/);
    assert.doesNotMatch(restored, /EARLY_PUBLIC|PRIVATE_/);
  }

  await state({ leaf_event_id: 'abandoned', workspace: { working_dir: '/workspace/source' } });
  const switched = await new OpenHandsAdapter().readSession(ref);
  assert.deepEqual(switched.turns.map(turn => turn.userText), [old, 'PRIVATE_ABANDONED']);
  assert.notEqual(switched.sourceHash, source.sourceHash);
});

test('OpenHands downgrades broken condensation and mismatched tools without leaking hook or state content', async t => {
  const { ref, state, save } = await fixture(t);
  const adapter = new OpenHandsAdapter();
  await state({ leaf_event_id: 'end' });
  await save(0, message('u', 'user', 'Initial question'));
  await save(1, action('u'));
  await save(2, observation('foreign-action'));
  await save(3, { id: 'condense', parent_id: 'r', kind: 'Condensation', source: 'environment',
    forgotten_event_ids: ['missing'], summary: 'A summary without a valid boundary', summary_offset: 0 });
  await save(4, message('end', 'assistant', 'Actual answer', { parent_id: 'condense' }));
  const source = await adapter.readSession(ref);
  assert.equal(source.activeContext, undefined);
  assert.equal(source.turns[0]?.steps[0]?.toolCalls[0]?.resultText, undefined);
  assert.equal(source.originalCwd, '/recorded/project');
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  await save(2, observation('a'));
  await save(3, { id: 'condense', parent_id: 'r', kind: 'FutureConvertibleEvent', content: 'PRIVATE_UNKNOWN' });
  const unknown = await adapter.readSession(ref);
  assert.equal(unknown.activeContext, undefined);
  assert.equal(unknown.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Tool output');
  assert.doesNotMatch(JSON.stringify(unknown), /PRIVATE_/);
});

test('OpenHands reports empty or corrupt branch sources without assuming legacy trailing state is a prompt', async t => {
  const { root, dir, path, ref, state, save, file } = await fixture(t);
  const adapter = new OpenHandsAdapter();
  await state({});
  await save(0, message('u', 'user', 'Legacy prompt'));
  await save(1, message('a', 'assistant', 'Legacy answer'));
  await save(2, { kind: 'ConversationStateUpdateEvent', id: 'state', parent_id: '__root__', value: 'PRIVATE_STATE' });
  const source = await adapter.readSession(ref);
  assert.equal(source.turns[0]?.userText, 'Legacy prompt');
  assert.equal(source.activeContext, undefined);
  await state({ head_is_empty: true });
  assert.equal((await adapter.discoverLocal([root])).sessions[0]?.bodyAvailable, false);
  await assert.rejects(adapter.readSession(ref), /no readable user messages/);
  await state({ leaf_event_id: 'a' });
  await save(1, message('a', 'assistant', 'Broken', { parent_id: 'missing' }));
  await assert.rejects(adapter.readSession(ref), /missing, cyclic or forward parent/);
  await save(1, message('a', 'assistant', 'Fixed'));
  await save(1, message('another', 'assistant', 'Duplicate ordinal'), 'duplicate');
  await assert.rejects(adapter.readSession(ref), /gap or duplicate/);
  await rm(file(1, 'duplicate'));
  await writeFile(file(1), '{');
  await assert.rejects(adapter.readSession(ref), /Invalid OpenHands event or state JSON/);
  await rm(file(1));
  await symlink(file(0), file(1));
  await assert.rejects(adapter.readSession(ref), /Unsupported OpenHands event filename/);
  await rm(file(1));
  await save(1, message('a', 'assistant', 'Fixed'));
  await writeFile(path, JSON.stringify({ id: '00000000-0000-0000-0000-000000000000' }));
  await assert.rejects(adapter.readSession({ ...ref, sourceProfile: dir }), /ID differs from its directory/);
});

test('OpenHands groups complete parallel actions and does not restore a partly condensed batch', async t => {
  const { ref, state, save } = await fixture(t);
  const adapter = new OpenHandsAdapter();
  await state({ leaf_event_id: 'end' });
  await save(0, message('u', 'user', 'Investigate'));
  await save(1, { ...action('u'), llm_response_id: 'batch', thinking_blocks: [{ thinking: 'PRIVATE_THINKING' }] });
  await save(2, { ...action('a'), id: 'b', thought: [], llm_response_id: 'batch', tool_call_id: 'call2',
    tool_call: { ...action('a').tool_call, id: 'call2' } });
  await save(3, { ...observation('b'), parent_id: 'b', tool_call_id: 'call2' });
  await save(4, { ...observation('a'), id: 'r1', parent_id: 'r' });
  await save(5, message('end', 'assistant', 'Result', { parent_id: 'r1' }));
  const source = await adapter.readSession(ref);
  assert.equal(source.activeContext?.kind, 'native-resume');
  if (source.activeContext?.kind !== 'native-resume') assert.fail('Expected native resume');
  const reply = source.activeContext.messages[1];
  assert.equal(reply?.role, 'assistant');
  assert.deepEqual(reply.calls?.map(call => call.callId), ['call', 'call2']);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  await save(5, { id: 'condense', parent_id: 'r1', kind: 'Condensation', source: 'environment',
    forgotten_event_ids: ['a', 'r1'] });
  await save(6, message('end', 'assistant', 'Result', { parent_id: 'condense' }));
  assert.equal((await adapter.readSession(ref)).activeContext, undefined);
});
