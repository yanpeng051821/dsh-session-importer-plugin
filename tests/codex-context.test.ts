import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { compileToDshV4, previewDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { sanitizeSessionForRelay } from '../src/relay/format.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { IndexDb } from '../src/index-db.ts';
import { SessionImporterService } from '../src/importer.ts';

const response = (payload: object) => ({ type: 'response_item', payload });
const message = (role: string, text: string) => ({
  type: 'message', role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }],
});
const event = (type: string, data = {}) => ({ type: 'event_msg', payload: { type, ...data } });
const snapshot = (...replacement_history: object[]) => ({
  type: 'compacted', payload: { message: '', replacement_history },
});
const call = (call_id: string) => ({ type: 'function_call', call_id, name: 'inspect', arguments: '{}' });
const result = (call_id: string) => ({ type: 'function_call_output', call_id, output: `result-${call_id}` });
const user = (text: string) => response(message('user', text));
const assistant = (text: string) => response(message('assistant', text));
const start = (turn_id: string) => event('task_started', { turn_id });
const end = (turn_id: string) => event('task_complete', { turn_id });
const opts = { sessionId: 'test-import', cwd: tmpdir(), mode: 'full-fidelity', budget: { nativeMaxTokens: 4096 } } as const;

async function read(rows: object[]) {
  const dir = await mkdtemp(join(tmpdir(), 'codex-context-'));
  const path = join(dir, 'session.jsonl');
  try {
    await writeFile(path, [{ type: 'session_meta', payload: { id: 'source' } }, ...rows].map(r => JSON.stringify(r)).join('\n'));
    return await new CodexAdapter().readSession({ agentId: 'codex', sessionId: 'source', sourcePath: path });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const fixture = [
  user('ARCHIVE_ONLY '.repeat(4000)), assistant('Early archive response'),
  snapshot(message('user', 'SUPERSEDED_SNAPSHOT')),
  user('Later archive question'),
  snapshot({ item: message('user', 'Retained goal. api_key=secretvalue'), metadata: { ignored: 'ENVELOPE' } },
    message('developer', 'SOURCE_RUNTIME'), { type: 'reasoning', encrypted_content: 'PRIVATE_REASONING' },
    message('assistant', 'Retained answer'), { ...call('a'), arguments: '{"password":"privatevalue"}' },
    call('b'), result('b'), result('a')),
  assistant('Tail in the same source turn'),
  user('Tail question'), event('user_message', { message: 'Tail question' }), assistant('Tail answer'),
];

test('Codex full import keeps archive coverage separate from the recovered ordered snapshot and tail', async () => {
  const source = await read(fixture);
  assert.equal(source.activeContext?.kind, 'native-snapshot');
  const compiled = compileToDshV4(source, opts);
  validateDshV4Events(compiled.header, compiled.events);
  assert.deepEqual(previewDshV4(source, opts), compiled.manifest);
  assert.equal(compiled.manifest.coverage.importedSpan, 'all-observed');
  assert.equal(compiled.manifest.retainedTurns, 3);
  assert.ok(compiled.manifest.activeContext.estimatedTokens < compiled.manifest.estimatedTokens / 10);
  assert.equal(compiled.manifest.tokenWarning, undefined);
  const physical = JSON.stringify(compiled.events);
  assert.ok(physical.includes('ARCHIVE_ONLY'));
  for (const excluded of ['SUPERSEDED_SNAPSHOT', 'secretvalue', 'privatevalue', 'SOURCE_RUNTIME', 'PRIVATE_REASONING', 'ENVELOPE']) {
    assert.equal(physical.includes(excluded), false, excluded);
  }
  const lite = compileToDshV4(source, { ...opts, mode: 'resume-lite' });
  assert.equal(lite.manifest.activeContext.kind, 'resume-lite');
  assert.equal(lite.events.some(e => typeof e.surfaceOp === 'object'), false);
  const { document } = sanitizeSessionForRelay(source, { maxToolResultChars: 3 });
  assert.doesNotMatch(JSON.stringify(document), /privatevalue|secretvalue|result-[ab]/);
  assert.notEqual(source.sourceHash, document.session.sourceHash);
  assert.equal(compileToDshV4(document.session, opts).manifest.activeContext.kind, 'native-snapshot');
});

test('a rollback discards a snapshot in the removed turn without deleting archive evidence', async () => {
  const source = await read([
    start('1'), user('Archived first'), snapshot(message('user', 'SURVIVING')), end('1'),
    start('2'), user('Archived rolled-back turn'), snapshot(message('user', 'INVALIDATED')), end('2'),
    event('thread_rolled_back', { num_turns: 1 }),
    start('3'), user('Current tail'), assistant('Current reply'), end('3'),
  ]);
  assert.equal(source.activeContext?.kind, 'native-snapshot');
  const { events } = compileToDshV4(source, opts);
  const at = events.findIndex(e => typeof e.surfaceOp === 'object');
  assert.ok(at > 0);
  assert.match(JSON.stringify(events.slice(0, at)), /Archived rolled-back turn/);
  const overlay = JSON.stringify(events.slice(at));
  assert.match(overlay, /SURVIVING/);
  assert.match(overlay, /Current tail/);
  assert.doesNotMatch(overlay, /INVALIDATED|Archived rolled-back turn/);
});

test('unproven replacement structures never claim native recovery', async () => {
  for (const rows of [
    [...fixture, { type: 'compacted', payload: { message: 'Legacy summary' } }],
    [...fixture, snapshot(message('user', 'Goal'), { type: 'unrecognized-item' })],
    [...fixture, response(call('missing'))],
    [...fixture, event('thread_rolled_back', { num_turns: 1 })],
    [...fixture, start('3'), event('item_completed', { item: { type: 'ContextCompaction' } })],
  ]) {
    const source = await read(rows);
    assert.equal(source.activeContext, undefined);
    assert.equal(previewDshV4(source, opts).activeContext.kind, 'bounded-history');
    const roomy = previewDshV4(source, { ...opts, budget: { nativeMaxTokens: 100_000 } }).activeContext;
    assert.equal(roomy.kind, 'unverified-history');
    assert.equal(roomy.budgetTokens, 38_400);
  }
});

test('resolved active/archived Codex segments preserve the snapshot across formats', async t => {
  const profile = await mkdtemp(join(tmpdir(), 'codex-context-segments-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const archive = join(profile, 'archived_sessions'), active = join(profile, 'sessions');
  await mkdir(archive); await mkdir(active);
  const a = join(archive, 'rollout-2026-01-01T00-00-00-source.jsonl');
  const b = join(active, 'rollout-2026-01-02T00-00-00-source.jsonl.zst');
  const serialize = (rows: object[]) => [{ type: 'session_meta', payload: { id: 'source' } }, ...rows]
    .map(r => JSON.stringify(r)).join('\n');
  await writeFile(a, serialize([user('Archived'), snapshot(message('user', 'Retained'))]));
  await writeFile(b, zstdCompressSync(Buffer.from(serialize([
    event('user_message', { message: 'Tail' }), response({ item: message('user', 'Tail') }), assistant('Reply'),
  ]))));
  const load = (sourcePath: string) => new CodexAdapter().readSession({ agentId: 'codex', sessionId: 'source', sourcePath });
  const loaded = await load(a);
  assert.deepEqual(loaded.activeContext, (await load(b)).activeContext);
  assert.deepEqual(loaded.turns.map(t => t.userText), ['Archived', 'Tail']);
  assert.ok(loaded.activeContext?.kind === 'native-snapshot');
  assert.deepEqual(loaded.activeContext.messages.map(m => m.text), ['Retained', 'Tail', 'Reply']);
});

test('a same-revision import without the snapshot is not silently reused', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-context-reimport-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sourcePath = join(dir, 'conversation.jsonl');
  await writeFile(sourcePath, [{ type: 'session_meta', payload: { id: 'source' } }, ...fixture].map(r => JSON.stringify(r)).join('\n'));
  const idx = new IndexDb(':memory:');
  t.after(() => idx.close());
  const ref = { agentId: 'codex', sessionId: 'source', sourcePath };
  const canonical = await new CodexAdapter().readSession(ref);
  idx.recordImport({
    ...canonical, dshSessionId: 'old-import', workspaceId: 'test', workspacePath: dir, mode: 'full-fidelity',
    manifest: previewDshV4({ ...canonical, activeContext: undefined }, opts),
  });
  const service = new SessionImporterService(new AdapterRegistry(), idx, {
    workspaceRegistry: { list: async () => [], create: async () => assert.fail('existing import must not create a workspace') },
    sessionPersistence: {
      create: async () => assert.fail('existing import must not write a session'),
      open: async () => assert.fail('existing import must not open a session'),
    },
  });
  await assert.rejects(service.importSession({ ref, target: { kind: 'existing-workspace', workspaceId: 'test' } }),
    /continuation settings; choose Fork/);
});

test('DSH native lifecycle and model history accept the encoded ordered projection', {
  skip: !process.env.DSH_CONTRACT_MODULE || !process.env.DSH_SESSION_MODULE || !process.env.DSH_FORMAT_MODULE,
}, async () => {
  const { validateStoredEvents } = await import(process.env.DSH_CONTRACT_MODULE!);
  const { Session, KNOWN_SESSION_EVENT_TYPES } = await import(process.env.DSH_SESSION_MODULE!);
  const { assertReleasedV4Relationships } = await import(process.env.DSH_FORMAT_MODULE!);
  const { header, events } = compileToDshV4(await read(fixture), opts);
  const persisted = validateStoredEvents(header, JSON.parse(JSON.stringify(events)));
  assertReleasedV4Relationships({ header, events: persisted, inheritedEventCount: 0 }, KNOWN_SESSION_EVENT_TYPES);
  const session = new Session(header.id, persisted, header, 'restore');
  const messages = session.deriveMessages();
  assert.deepEqual(messages.map((m: { role: string }) => m.role),
    ['user', 'assistant', 'assistant', 'tool', 'tool', 'assistant', 'user', 'assistant']);
  assert.deepEqual(messages.filter((m: { role: string }) => m.role === 'tool').map((m: { toolCallId: string }) => m.toolCallId), ['b', 'a']);
  assert.deepEqual(JSON.parse(messages[2].content[0].arguments), { password: '[REDACTED]' });
  const context = JSON.stringify(messages);
  assert.doesNotMatch(context, /ARCHIVE_ONLY|Later archive question/);
  assert.equal(context.split('Tail question').length, 2);
});
