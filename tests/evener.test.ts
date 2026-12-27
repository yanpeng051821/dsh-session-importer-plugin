import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { EvenerAdapter } from '../src/adapters/evener.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const agentId = 'evener', sessionId = 'case', cwd = '/workspace/repo', stamp = '2026-01-01T00:00:00Z';
const text = (text: string, machinery?: boolean) => ({ kind: 'text', text, machinery });
const turn = (kind: string, content: object[], extra?: object, role = kind === 'ASSISTANT' ? 'assistant' : 'user') =>
  ({ kind, timestamp: stamp, ...extra, message: { role, content } });
const toolCall = (id: string) => ({ kind: 'tool_call', tool_call: { id, name: 'read_file', arguments: { path: '/tmp/example' } } });
const toolResult = (id: string, extra?: object) =>
  ({ kind: 'tool_result', tool_result: { tool_call_id: id, name: 'read_file', content: { output: 'sample' }, ...extra } });
const tagged = '<system-notification>USER_PASTE</system-notification>';
const entry = (turn: object, index: number) => ({ kind: 'entry', seq: 2 * index, turn, machinery_flagged: true });
const ref = (sourcePath: string) => ({ agentId, sessionId, sourcePath });
const header = (extra?: object) => ({ kind: 'header', format_version: 2, session_id: sessionId, working_dir: cwd,
  created_at: stamp, system_prompt: 'PRIVATE_HEADER', ...extra });
const nativeTurn = turn('USER_INPUT', [text('Retained user input'), text(tagged)]);
const summary = turn('SUMMARY', [text('Verified summary')]);
const current = [
  turn('USER_INPUT', [text('Archive-only prompt'), text('PRIVATE_MACHINERY', true)]),
  turn('ASSISTANT', [text('Long earlier reply. '.repeat(10_000))], undefined, 'user'),
  nativeTurn,
  summary,
  { ...nativeTurn, original_ordinal: 2 },
  turn('ASSISTANT', [text('Reading two files'), toolCall('a'), toolCall('b'),
    { kind: 'thinking', thinking: { text: 'PRIVATE_REASONING' } }]),
  turn('TOOL_RESULTS', [toolResult('b'), toolResult('a')]),
  turn('ASSISTANT', [text('Current result')]),
];

async function temp(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'evener-import-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function write(path: string, rows: object[], options: { extra?: object; tail?: string; meta?: object } = {}) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, [header(options.extra), ...rows].map(row => JSON.stringify(row)).join('\n') + '\n' + (options.tail ?? ''));
  if (options.meta) await writeFile(join(dirname(path), `${sessionId}.meta.json`), JSON.stringify({ id: sessionId, ...options.meta }));
}

async function restore(result: ReturnType<typeof compileToDshV4>) {
  validateDshV4Events(result.header, result.events);
  if (!process.env.DSH_CONTRACT_MODULE || !process.env.DSH_SESSION_MODULE || !process.env.DSH_FORMAT_MODULE) return;
  const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
    ...await import(process.env.DSH_FORMAT_MODULE) };
  const events = sdk.validateStoredEvents(result.header, JSON.parse(JSON.stringify(result.events)));
  sdk.assertReleasedV4Relationships({ header: result.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
  return JSON.stringify(new sdk.Session(result.header.id, events, result.header, 'restore').deriveMessages());
}

test('Evener deduplicates compaction replay in the archive but restores it from the last marker', async t => {
  const root = await temp(t), path = join(root, 'projects', 'native-a', 'sessions', 'case.transcript.jsonl');
  await write(path, current.map(entry), { meta: { name: 'Native name', original_prompt: 'Original label', config: 'PRIVATE_CONFIG' } });
  const sourceBefore = await readFile(path), a = new EvenerAdapter(), found = (await a.discoverLocal([root])).sessions[0]!;
  assert.equal(found.title, 'Native name');
  assert.equal(found.projectSource, 'native');
  const s = await a.readSession(found);
  assert.equal(s.title, found.title);
  assert.deepEqual(s.turns.map(t => t.userText), ['Archive-only prompt', `Retained user input\n${tagged}`]);
  assert.equal(s.compactions[0]?.beforeTurnIndex, 2);
  assert.deepEqual(s.turns[1]?.steps[0]?.toolCalls.map(c => [c.callId, c.resultText]), [['a', '{"output":"sample"}'], ['b', '{"output":"sample"}']]);
  assert.equal(s.droppedThinkingCount, 1);
  assert.equal(s.activeContext?.kind, 'native-resume');
  const window = JSON.stringify(s.activeContext);
  assert.equal(window.match(/Retained user input/g)?.length, 1);
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE_/);
  assert.doesNotMatch(window, /Archive-only prompt|Long earlier reply/);
  const full = compileToDshV4(s, { sessionId: 'evener-full', cwd, mode: 'full-fidelity', budget: { nativeMaxTokens: 1000 } });
  assert.equal(full.manifest.activeContext.kind, 'native-resume');
  assert.equal(full.manifest.coverage.observedTurns, 2);
  assert.match(JSON.stringify(full.events), /Archive-only prompt/);
  const messages = await restore(full);
  if (messages !== undefined) {
    assert.match(messages, /Verified summary.*Retained user input.*Current result/);
    assert.doesNotMatch(messages, /Archive-only prompt|Long earlier reply|PRIVATE_/);
  }
  assert.deepEqual(await readFile(path), sourceBefore);
  const unchanged = await a.readSession(ref(path));
  assert.equal(unchanged.sourceHash, s.sourceHash);
  await writeFile(join(dirname(path), 'case.meta.json'), JSON.stringify({ id: sessionId, name: 'Renamed' }));
  const changed = await a.readSession(found);
  assert.equal(changed.title, 'Renamed');
  assert.notEqual(changed.sourceHash, s.sourceHash);
});

test('Evener isolates same-ID projects and profiles and preserves observed fork prefixes', async t => {
  const root = await temp(t), a = new EvenerAdapter(), inputs = [['p1', 'one'], ['p1', 'two'], ['p2', 'one']];
  for (const [profile, project] of inputs) {
    const path = join(root, profile!, 'projects', project!, 'sessions', 'case.transcript.jsonl');
    await write(path, [turn('USER_INPUT', [text('Inherited prompt')], { authorship: { author: { kind: 'human' }, inherited: true } }),
      turn('USER_INPUT', [text('My prompt')])].map(entry),
    { meta: { original_prompt: 'Fallback title', parent_session_id: 'unavailable-parent', divergence_turn: 1 } });
  }
  const roots = [join(root, 'p1'), join(root, 'p2')];
  const workspaces = await a.listWorkspaces(roots);
  assert.equal(workspaces.length, 3);
  const ids = new Set<string>();
  for (const workspace of workspaces) {
    const [row, ...others] = await a.listSessions(workspace);
    assert.equal(others.length, 0);
    assert.ok(row);
    assert.equal(row.sessionId, sessionId);
    assert.equal(row.title, 'Fallback title');
    ids.add(workspace.id);
    const s = await a.readSession(row);
    assert.equal(s.originalCwd, cwd);
    assert.equal(s.relation, 'fork');
    assert.deepEqual(s.turns.map(t => t.userText), ['Inherited prompt', 'My prompt']);
    await assert.rejects(a.readSession({ ...row, sourceProfile: root }), /Invalid Evener session reference/);
  }
  assert.equal(ids.size, 3);
});

test('Evener follows semantic kinds and user authorship, and excludes uncommitted or injected content', async t => {
  const root = await temp(t), path = join(root, 'sessions', 'case.transcript.jsonl'), a = new EvenerAdapter();
  const rows = [
    turn('USER_INPUT', [text('PRIVATE_AGENT_SPOOF')], { authorship: { author: { kind: 'agent' } } }),
    turn('USER_INPUT', [text('<system-notification>PRIVATE_LEGACY</system-notification>')]),
    turn('STEERING', [text('PRIVATE_DAEMON')]),
    turn('STEERING', [text('PRIVATE_GOAL')], { steering_source: 'user', goal_continuation: {} }),
    turn('ENVIRONMENT', [text('PRIVATE_ENVIRONMENT')]),
    turn('STEERING', [text('Human steering')], { steering_source: 'user', authorship: { author: { kind: 'human' } } }),
    turn('ASSISTANT', [text('Assistant with a misleading nested role'), toolCall('pending')], undefined, 'user'),
    turn('TOOL', [toolResult('pending', { name: 'wrong-name', content: 'PRIVATE_MISMATCH' }),
      toolResult('orphan', { content: 'PRIVATE_ORPHAN' })]),
    turn('ASSISTANT', [text('PRIVATE_QUIET')], { quiet_companion: true }),
  ].map((t, i) => ({ ...entry(t, i), machinery_flagged: i !== 1 }));
  await write(path, rows, { tail: JSON.stringify(entry(turn('USER_INPUT', [text('PRIVATE_TORN')]), 100)),
    extra: { parent_session_id: 'parent', parent_tool_call_id: 'delegated' } });
  const s = await a.readSession(ref(path));
  assert.equal(s.relation, 'subagent');
  assert.equal(s.title, 'Human steering');
  assert.deepEqual(s.turns.map(t => t.userText), ['Human steering']);
  assert.equal(s.turns[0]?.steps[0]?.assistantText, 'Assistant with a misleading nested role');
  assert.equal(s.turns[0]?.steps[0]?.toolCalls.length, 0);
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE_/);
  assert.match(s.warnings.join(' '), /uncommitted/);
});

test('Evener falls back to bounded DSH context on unverified replay, torn tail, or unclosed tools', async t => {
  const root = await temp(t), path = join(root, 'sessions', 'case.transcript.jsonl'), a = new EvenerAdapter();
  for (const [rows, tail] of [
    [[...current.slice(0,4), { ...turn('USER_INPUT', [text('Changed copy')]), original_ordinal: 2 }, ...current.slice(5)], ''],
    [current.slice(0,6), ''],
    [current, '{"kind":"entry"'],
    [[...current, turn('FUTURE_PRIVATE_EVENT', [text('PRIVATE_FUTURE')])], ''],
  ] as const) {
    await write(path, rows.map(entry), { tail });
    const s = await a.readSession(ref(path));
    assert.equal(s.activeContext, undefined);
    const full = compileToDshV4(s, { sessionId: 'evener-bounded', cwd, mode: 'full-fidelity', budget: { nativeMaxTokens: 600 } });
    assert.equal(full.manifest.activeContext.kind, 'bounded-history');
    assert.equal(full.manifest.activeContext.excerptFrom, 'archive');
    assert.equal(full.manifest.coverage.observedTurns, 2);
    assert.ok(full.manifest.activeContext.estimatedTokens <= 600);
    await restore(full);
  }
});

test('Evener budgets an oversized native window without pulling the shadowed archive back into context', async t => {
  const root = await temp(t), path = join(root, 'sessions', 'case.transcript.jsonl');
  const rows = [...current, turn('USER_INPUT', [text('Recent question')]),
    turn('ASSISTANT', [text('Detailed active answer. '.repeat(3000))])];
  await write(path, rows.map(entry));
  const s = await new EvenerAdapter().readSession(ref(path));
  assert.equal(s.activeContext?.kind, 'native-resume');
  const full = compileToDshV4(s, { sessionId: 'evener-small-window', cwd, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  assert.equal(full.manifest.activeContext.kind, 'bounded-history');
  assert.equal(full.manifest.activeContext.excerptFrom, 'source-window');
  assert.ok(full.manifest.activeContext.estimatedTokens <= 512);
  assert.equal(full.manifest.coverage.observedTurns, 3);
  const messages = await restore(full);
  if (messages !== undefined) {
    assert.match(messages, /Recent question/);
    assert.doesNotMatch(messages, /Archive-only prompt|Long earlier reply/);
  }
});

test('Evener rejects complete corruption, identity mismatches, and linked sources', async t => {
  const root = await temp(t), path = join(root, 'sessions', 'case.transcript.jsonl'), a = new EvenerAdapter();
  await write(path, current.slice(0, 1).map(entry), { tail: 'not JSON\n' });
  await assert.rejects(a.readSession(ref(path)), /Malformed Evener transcript/);
  await write(path, [entry(current[0]!, 1), entry(current[1]!, 1)]);
  await assert.rejects(a.readSession(ref(path)), /entry or sequence/);
  await write(path, [], { extra: { session_id: 'other' } });
  await assert.rejects(a.readSession(ref(path)), /filename and transcript identity/);
  await write(path, current.slice(0, 1).map(entry), { meta: { id: 'other' } });
  await assert.rejects(a.readSession(ref(path)), /metadata identity/);
  assert.equal((await a.discoverLocal([root])).sessions.length, 0);
  const linked = join(root, 'linked.transcript.jsonl');
  await symlink(path, linked);
  await assert.rejects(a.readSession({ ...ref(linked), sessionId: 'linked' }), /non-linked/);
  assert.deepEqual((await a.detect([linked])).roots.filter(p => p === linked), []);
});

test('Evener is discoverable through the default registry and the host accepts an explicit transcript', async t => {
  const root = await temp(t), path = join(root, 'case.transcript.jsonl');
  await write(path, current.slice(0, 1).map(entry), { meta: { name: 'Catalog label' } });
  assert.ok(new AdapterRegistry().get(agentId) instanceof EvenerAdapter);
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
  const index = await request('local-index?agent=evener');
  const selected = index.sessions.find((s: { sourcePath: string }) => s.sourcePath === path);
  assert.equal(selected.title, 'Catalog label');
  const preview = await request('preview', { ref: selected });
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.equal(preview.manifest.coverage.originalCompleteness, 'unknown');
  assert.doesNotMatch(JSON.stringify(preview), /Archive-only prompt|PRIVATE_|previewTurns/);
});

test('Evener reads public tool, title and compaction fixtures without fabricating user input',
  { skip: !process.env.EVENER_PUBLIC_FIXTURES }, async () => {
    const a = new EvenerAdapter(), roots = process.env.EVENER_PUBLIC_FIXTURES!.split('\n');
    const { sessions } = await a.discoverLocal(roots);
    assert.equal(sessions.length, 4);
    assert.equal(sessions.find(s => s.title === 'Title')?.sessionId, 'session');
    for (const row of sessions) {
      if (row.sessionId !== 'session') {
        assert.equal(row.bodyAvailable, false);
        await assert.rejects(a.readSession(row), /No readable user turns/);
        continue;
      }
      const s = await a.readSession(row);
      assert.equal(s.activeContext, undefined);
      assert.equal(s.turns.length, 1);
      if (row.title !== 'Title') assert.equal(s.turns[0]?.steps[0]?.toolCalls[0]?.callId, 'call-1');
      else assert.equal(s.turns[0]?.steps[0]?.assistantText, 'Hello');
      await restore(compileToDshV4(s, { sessionId: 'evener-public', cwd, mode: 'full-fidelity' }));
    }
  });
