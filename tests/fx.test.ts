import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const agentId = 'fx', cwd = '/work/fx';
const user = (text: string) => ({ user: { text } });
const assistant = (text: string) => ({ assistant: { text, provider_replay: { private: 'PRIVATE_REPLAY' } } });
const end = { turn_completed: {} };
const call = (call_id: string) => ({ tool_call: { call_id, tool_name: 'read', arguments_json: '{"path":"notes.txt"}' } });
const result = (call_id: string) => ({ tool_result: { call_id, tool_name: 'read', status: 'success', preview: 'Recorded result' } });
const checkpoint = (covers_through_seq: number) => ({ context_checkpoint: { covers_through_seq, summary: 'Verified earlier context' } });
const encode = (events: object[]) => events.map((event, i) =>
  JSON.stringify({ schema_version: 3, seq: i + 1, timestamp_ms: 1_700_000_000_000 + i, event })).join('\n') + '\n';
const adapter = () => {
  const a = new AdapterRegistry().get(agentId);
  assert.ok(a?.discoverLocal, 'fx must be registered');
  return a as typeof a & { discoverLocal: NonNullable<typeof a.discoverLocal> };
};
async function temp(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'fx-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function json(path: string, value: object) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value));
}
async function fixture(root: string, id: string, events: object[], meta = {}) {
  const dir = join(root, id);
  await json(join(dir, 'session.json'), { schema_version: 4, id, workspace_root: cwd, created_at_ms: 1_700_000_000_000, ...meta });
  const path = join(dir, 'events.jsonl');
  await writeFile(path, encode(events));
  return path;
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

const lineV2 = (row: object, i: number) => {
  const payload = JSON.stringify({ v: 1, seq: i + 1, ts: 1_700_000_000_000 + i, ...row }).slice(0, -1);
  let crc = 0xffffffff;
  for (const byte of Buffer.from(payload)) {
    crc ^= byte;
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (crc & 1 ? 0x82f63b78 : 0);
  }
  return `${payload},"crc":"${((~crc) >>> 0).toString(16).padStart(8, '0')}"}\n`;
};
const item = (turn: number, type: string, data: object, blobs?: string[]) => ({ kind: 'item', turn, type, data, blobs });
const turnV2 = (turn: number, prompt: string, reply: string) => [
  { kind: 'turn_started', turn }, item(turn, 'user', { text: prompt }), item(turn, 'assistant', { text: reply }),
  item(turn, 'turn_end', {}), { kind: 'turn_committed', turn },
];
const created = (id: string) => ({ kind: 'session_created', id, workspace: cwd, role: 'root', host: 'app' });
async function putV2(root: string, id: string, rows: object[]) {
  const path = join(root, 'v2', id, 'log.jsonl');
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, rows.map(lineV2).join(''));
  return path;
}

test('fx v2 selects the current journal, never treating queued inputs, automatic reports or open turns as user turns', async t => {
  const root = await temp(t);
  await fixture(root, 'current', [user('STALE_V1'), end]);
  const path = await putV2(root, 'current', [
    created('current'), { kind: 'set', key: 'title', value: 'Current v2 title' },
    ...turnV2(1, 'First request', 'First answer'),
    { kind: 'input_accepted', id: 1, text: 'PRIVATE_QUEUED' },
    { kind: 'turn_started', turn: 2 }, item(2, 'user', { text: 'PRIVATE_REPORT' }), item(2, 'author', { by: 'child' }),
    item(2, 'assistant', { text: 'PRIVATE_AUTOMATIC_ANSWER' }), item(2, 'turn_end', {}), { kind: 'turn_committed', turn: 2 },
    ...turnV2(3, 'Latest request', 'Latest answer'),
    { kind: 'turn_started', turn: 4 }, item(4, 'user', { text: 'PRIVATE_NOT_COMMITTED' }),
    item(4, 'assistant_running', { text: 'PRIVATE_STREAM' }),
  ]);
  const a = adapter(), { sessions } = await a.discoverLocal([root, path]);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]?.sourcePath, path);
  assert.equal(sessions[0]?.title, 'Current v2 title');
  const before = await readFile(path);
  const source = await adapter().readSession(sessions[0]!);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['First request', 'Latest request']);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_|STALE_V1/);
  assert.deepEqual(await readFile(path), before);
});

test('fx v2 verifies CRC and content-addressed pieces and restores the compacted window', async t => {
  const root = await temp(t);
  const piece = Buffer.from('{"text":"A verified blob answer"}'), digest = createHash('sha256').update(piece).digest('hex');
  const rows = [created('v2-test'), ...turnV2(1, 'OLD_ARCHIVE', 'Covered answer'), ...turnV2(2, 'Kept prompt', 'Kept answer'),
    { kind: 'compacted', data: { summary: 'Native summary', removed_turn_count: 1, compaction_count: 1, keep_from_turn: 2 } },
    { kind: 'turn_started', turn: 3 }, item(3, 'user', { text: 'Later prompt' }),
    item(3, 'assistant', { $blob: digest }, [digest]), item(3, 'turn_end', {}), { kind: 'turn_committed', turn: 3 }];
  const path = await putV2(root, 'v2-test', rows), blob = join(dirname(path), 'blobs', digest);
  await mkdir(dirname(blob));
  await writeFile(blob, piece);
  const a = adapter(), ref = { agentId, sessionId: 'v2-test', sourcePath: path }, source = await a.readSession(ref);
  assert.equal(source.activeContext?.kind, 'native-resume');
  assert.equal(source.turns[2]?.steps[0]?.assistantText, 'A verified blob answer');
  const full = compileToDshV4(source, { mode: 'full-fidelity', cwd, sessionId: 'fx-v2' });
  assert.match(JSON.stringify(full.events), /OLD_ARCHIVE/);
  const restored = await restore(full);
  if (restored !== undefined) {
    assert.match(restored, /Native summary.*Kept prompt.*Later prompt.*A verified blob answer/);
    assert.doesNotMatch(restored, /OLD_ARCHIVE/);
  }
  await putV2(root, 'v2-test', rows.map(row => row.kind === 'compacted' && 'data' in row
    ? { ...row, data: { ...row.data, keep_tool_steps: 1 } } : row));
  const partial = await a.readSession(ref);
  assert.equal(partial.activeContext, undefined);
  assert.equal(partial.turns.length, 3);
  await putV2(root, 'v2-test', rows);
  await writeFile(blob, '{}');
  await assert.rejects(a.readSession(ref), /fx v2.*blob/);
  const saved = await readFile(path, 'utf8');
  await writeFile(path, saved.replace('Kept prompt', 'Bad checksum'));
  await assert.rejects(a.readSession(ref), /fx v2.*checksum/);
});

test('fx v2 previews an explicitly selected log without returning transcript excerpts', async t => {
  const root = await temp(t), path = await putV2(root, 'preview', [created('preview'), ...turnV2(1, 'Question', 'PRIVATE_PREVIEW')]);
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const cleanups: (() => void | Promise<void>)[] = [];
  apply({
    connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    workspaceRegistry: { list: async () => [], create: async () => { throw Error('Unexpected workspace creation'); } },
    sessionPersistence: { create: async () => { throw Error('Unexpected session creation'); }, open: async () => { throw Error('Unexpected session access'); } },
    effect(fn) { const dispose = fn(); if (dispose) cleanups.push(dispose); },
  }, { directory: join(root, 'host') });
  t.after(async () => { for (const dispose of cleanups.reverse()) await dispose(); });
  async function request(endpoint: string, data?: object) {
    const url = new URL(`http://local/api/session-importer/${endpoint}`);
    const response = await routes.get(url.pathname)!.fetch(new Request(url, data && { method: 'POST', body: JSON.stringify(data) }));
    assert.equal(response.status, 200);
    return response.json();
  }
  await request('custom-roots', { agentId, path });
  const { sessions } = await request('local-index?agent=fx');
  const selected = sessions.find((row: { sourcePath: string }) => row.sourcePath === path);
  const preview = await request('preview', { ref: selected });
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_PREVIEW|previewTurns/);
});

test('fx v2 reads the journals emitted by the official v0.0.18 public fixture conversion',
  { skip: !process.env.FX_V2_PUBLIC_ROOT }, async () => {
    const a = adapter(), { sessions } = await a.discoverLocal([process.env.FX_V2_PUBLIC_ROOT!]);
    assert.equal(sessions.length, 9);
    const children = sessions.filter(s => s.relation === 'subagent');
    assert.equal(children.length, 2);
    assert.ok(children.every(child => !!child.parentSessionId && sessions.some(s => s.sessionId === child.parentSessionId)));
    const root = sessions.find(s => s.title === 'CONV_FAMILY')!;
    const interrupted = sessions.find(s => s.sessionId === 'ckpGrV2Zj6ZA')!;
    assert.equal((await a.readSession(root)).turns.length, 2);
    const incomplete = await a.readSession(interrupted);
    assert.equal(incomplete.turns.length, 2);
    assert.equal(incomplete.compactions.length, 1);
    assert.equal(incomplete.activeContext, undefined);
    for (const selected of sessions) {
      assert.match(selected.sourcePath, /\/v2\/[^/]+\/log\.jsonl$/);
      const s = await a.readSession(selected);
      await restore(compileToDshV4(s, { mode: 'full-fidelity', cwd, sessionId: selected.sessionId }));
    }
  });

test('fx discovers verified children, uses native titles and will not select a stale v1 copy', async t => {
  const root = await temp(t);
  const parent = await fixture(root, 'parent', [user('Parent prompt'), assistant('Parent reply'), end], { title: 'Native title' });
  const child = await fixture(root, 'child', [user('Child prompt'), assistant('Child reply'), end], { subagent_child: true });
  await json(join(dirname(child), 'subagent', 'owner.json'), { schema_version: 1, parent_id: 'parent' });
  const stale = await fixture(root, 'converted', [user('Do not select this old copy'), end]);
  await json(join(root, 'v2', 'converted', 'manifest.json'), { id: 'converted' });
  await writeFile(join(root, 'v2', 'converted', 'log.jsonl'), '{}\n');
  const a = adapter(), discovered = await a.discoverLocal([root, parent]);
  assert.deepEqual(discovered.sessions.map(s => s.sessionId).sort(), ['child', 'parent']);
  assert.match(discovered.warning ?? '', /v2/);
  const selected = discovered.sessions.find(s => s.sourcePath === child)!;
  assert.equal(selected.parentSessionId, 'parent');
  assert.equal(selected.relation, 'subagent');
  assert.equal((await a.readSession(selected)).turns[0]?.userText, 'Child prompt');
  assert.equal(discovered.sessions.find(s => s.sourcePath === parent)?.title, 'Native title');
  await assert.rejects(a.readSession({ agentId, sessionId: 'converted', sourcePath: stale }), /fx.*v2/);
});

test('fx keeps the archive but restores only the verified checkpoint and turns after its coverage', async t => {
  const path = await fixture(await temp(t), 'sample', [user('Original prompt'), assistant('ARCHIVE_ONLY '.repeat(500)), end,
    user('Retained before checkpoint'), assistant('Retained response. '.repeat(450)), end, checkpoint(3),
    user('New prompt'), call('a'), result('a'), assistant('New reply'), end]);
  const before = await readFile(path), s = await adapter().readSession({ agentId, sessionId: 'sample', sourcePath: path });
  assert.deepEqual(s.turns.map(turn => turn.userText), ['Original prompt', 'Retained before checkpoint', 'New prompt']);
  assert.equal(s.activeContext?.kind, 'native-resume');
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE_/);
  assert.deepEqual(await readFile(path), before);
  const full = compileToDshV4(s, { mode: 'full-fidelity', cwd, sessionId: 'fx-checkpoint' });
  assert.match(JSON.stringify(full.events), /ARCHIVE_ONLY/);
  const restored = await restore(full);
  if (restored !== undefined) {
    assert.match(restored, /Verified earlier context.*Retained before checkpoint.*New prompt.*Recorded result.*New reply/);
    assert.doesNotMatch(restored, /ARCHIVE_ONLY/);
  }
  const bounded = compileToDshV4(s, { mode: 'full-fidelity', cwd, sessionId: 'fx-budget', budget: { nativeMaxTokens: 256 } });
  assert.equal(bounded.manifest.activeContext.excerptFrom, 'source-window');
  assert.ok(bounded.manifest.activeContext.estimatedTokens <= 256);
});

test('fx does not mistake steering notices for user prompts or pair tools across source turns', async t => {
  const dir = await temp(t), path = await fixture(dir, 'sample', [user('Ask'), call('a'), result('a'),
    { steering: { text: 'Resuming from unexpected session interruption.' } },
    { steering: { text: 'Please clarify the first result' } }, assistant('Clarified'), end,
    user('Second question'), call('b'), { tool_result: { call_id: 'a', tool_name: 'read', preview: 'PRIVATE_STALE' } },
    { interrupted: { partial_text: 'Partial answer' } }]);
  const a = adapter(), s = await a.readSession({ agentId, sessionId: 'sample', sourcePath: path });
  assert.deepEqual(s.turns.map(turn => turn.userText), ['Ask', 'Please clarify the first result', 'Second question']);
  assert.equal(s.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Recorded result');
  assert.equal(s.turns[2]?.steps[0]?.toolCalls[0]?.resultText, undefined);
  assert.equal(s.turns[2]?.steps.at(-1)?.assistantText, 'Partial answer');
  assert.doesNotMatch(JSON.stringify(s), /unexpected session interruption|PRIVATE_STALE/);
  await writeFile(path, encode([user('One'), assistant('Old'), end, user('Two'), checkpoint(4), assistant('Forward'), end]));
  assert.equal((await a.readSession({ agentId, sessionId: 'sample', sourcePath: path })).activeContext, undefined);
});

test('fx rejects noncontiguous or malformed source frames', async t => {
  const root = await temp(t), path = await fixture(root, 'sample', [user('Prompt')]), a = adapter();
  const ref = { agentId, sessionId: 'sample', sourcePath: path };
  await writeFile(path, encode([user('Prompt'), end]).replace('"seq":2', '"seq":4'));
  await assert.rejects(a.readSession(ref), /fx.*sequence/);
  await writeFile(path, encode([user('Prompt')]) + '{"event"');
  await assert.rejects(a.readSession(ref), /Malformed fx/);
});

test('fx reads verified tool artifacts but never follows links or external path references', async t => {
  const root = await temp(t);
  const stored = (call_id: string, artifact_ref: string, stored_bytes: number) =>
    ({ tool_result: { call_id, tool_name: 'read', status: 'success', preview: 'Preview', artifact_ref, stored_bytes } });
  const body = 'Complete saved output';
  const path = await fixture(root, 'sample', [user('Question'), call('ok'), stored('ok', 'ok.txt', body.length),
    call('outside'), stored('outside', '../elsewhere.txt', 99), call('link'), stored('link', 'linked.txt', 99), end]);
  const base = join(dirname(path), 'tool-results'), external = join(root, 'elsewhere.txt');
  await mkdir(base);
  await writeFile(join(base, 'ok.txt'), body);
  await writeFile(external, 'PRIVATE_OUTSIDE'.repeat(10));
  await symlink(external, join(base, 'linked.txt'));
  const a = adapter(), ref = { agentId, sessionId: 'sample', sourcePath: path }, before = await a.readSession(ref);
  assert.deepEqual(before.turns[0]?.steps.flatMap(step => step.toolCalls.map(tool => tool.resultText)), [body, 'Preview', 'Preview']);
  assert.doesNotMatch(JSON.stringify(before), /PRIVATE_OUTSIDE/);
  await writeFile(join(base, 'ok.txt'), 'X'.repeat(body.length));
  assert.notEqual((await a.readSession(ref)).sourceHash, before.sourceHash);
});

test('fx reads public parent and child transcripts without replaying runtime state',
  { skip: !process.env.FX_PUBLIC_ROOT }, async () => {
    const a = adapter(), result = await a.discoverLocal([process.env.FX_PUBLIC_ROOT!]);
    assert.equal(result.sessions.length, 2);
    for (const selected of result.sessions) {
      const s = await a.readSession(selected);
      assert.equal(s.turns.length, selected.relation === 'subagent' ? 1 : 2);
      assert.ok(s.turns.flatMap(t => t.steps).flatMap(step => step.toolCalls).some(c => c.resultText));
      await restore(compileToDshV4(s, { mode: 'full-fidelity', cwd, sessionId: selected.sessionId }));
    }
  });
