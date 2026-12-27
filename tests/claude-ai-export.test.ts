import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const agentId = 'claude-ai', sessionId = 'conv-native';
const time = '2026-01-15T10:00:00.000000Z', later = '2026-01-15T10:30:00.000000Z';
const rootId = '00000000-0000-4000-8000-000000000000';
const conversation = (chat_messages: object[], extra: object = {}) => ({
  uuid: sessionId, name: 'Native Claude title', created_at: time, updated_at: later, chat_messages, ...extra,
});
const text = (value: string) => ({ type: 'text', text: value });
const msg = (uuid: string, sender: string, content: object[], extra: object = {}) => ({
  uuid, sender, content, created_at: time, ...extra,
});

function adapter() {
  const value = new AdapterRegistry().get(agentId);
  assert.ok(value?.discoverLocal, 'Claude.ai exports must be separately registered');
  return { detect: value.detect.bind(value), discover: value.discoverLocal.bind(value), read: value.readSession.bind(value) };
}
async function temp(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-claude-ai-export-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('Claude.ai preserves native names and export order without importing private or attached content', async t => {
  const dir = await temp(t), sourcePath = join(dir, 'conversations.json');
  const archived = 'Long Claude archive '.repeat(8000);
  const before = JSON.stringify([conversation([
    msg('u1', 'human', [], { text: 'First request', created_at: later }),
    msg('a1', 'assistant', [text(archived), { type: 'thinking', thinking: 'PRIVATE_REASONING' }], { text: 'PRIVATE_FALLBACK' }),
    msg('u2', 'human', [text('Next request')], { attachments: [{ extracted_content: 'PRIVATE_ATTACHMENT' }] }),
    msg('a2', 'assistant', [{ type: 'tool_use', text: 'PRIVATE_TOOL' }], { text: 'PRIVATE_TOOL_FALLBACK' }),
    msg('a3', 'assistant', [text('Final answer')]),
  ]), conversation([], { uuid: 'empty', name: '' })]);
  await writeFile(sourcePath, before);
  const a = adapter();
  assert.ok((await a.detect([dir])).roots.includes(dir));
  const { sessions } = await a.discover([dir, sourcePath]);
  assert.deepEqual(sessions.map(row => [row.sessionId, row.bodyAvailable]), [[sessionId, true], ['empty', false]]);
  assert.equal(sessions[0]?.title, 'Native Claude title');
  assert.equal(sessions[0]?.workspacePath, undefined);
  const source = await adapter().read(sessions[0]!);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['First request', 'Next request']);
  assert.equal(source.turns[1]?.steps[0]?.assistantText, 'Final answer');
  assert.equal(source.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  const compiled = compileToDshV4(source, { sessionId: 'destination', cwd: dir, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.coverage.originalCompleteness, 'unknown');
  assert.equal(compiled.manifest.coverage.observedTurns, 2);
  assert.equal(compiled.manifest.activeContext.kind, 'bounded-history');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
  assert.match(JSON.stringify(compiled.events), /Long Claude archive/);
  if (process.env.DSH_SESSION_MODULE) {
    const { Session } = await import(process.env.DSH_SESSION_MODULE);
    const restored = JSON.stringify(new Session(compiled.header.id, compiled.events, compiled.header, 'restore').deriveMessages());
    assert.match(restored, /Next request.*Final answer/);
    assert.ok(!restored.includes(archived));
  }
  assert.equal(await readFile(sourcePath, 'utf8'), before);
});

test('Claude.ai handles selected branches and refuses ambiguous forks or duplicate conversations', async t => {
  const dir = await temp(t), sourcePath = join(dir, 'conversations.json'), a = adapter();
  const q = msg('question', 'human', [text('Question')], { parent_message_uuid: rootId });
  const stale = msg('stale', 'assistant', [text('Abandoned reply')], { parent_message_uuid: 'question' });
  const active = msg('active', 'assistant', [text('Selected reply')], { parent_message_uuid: 'question' });
  const ref = { agentId, sessionId, sourcePath };
  await writeFile(sourcePath, JSON.stringify([conversation([stale, active, q], { current_leaf_message_uuid: 'active' })]));
  const selected = await a.read(ref);
  assert.equal(selected.turns[0]?.steps[0]?.assistantText, 'Selected reply');
  assert.doesNotMatch(JSON.stringify(selected), /Abandoned reply/);
  await writeFile(sourcePath, JSON.stringify([conversation([q, stale, active])]));
  assert.equal((await a.discover([sourcePath])).sessions[0]?.bodyAvailable, false);
  await assert.rejects(a.read(ref), /branch/i);
  await writeFile(sourcePath, JSON.stringify([conversation([active, q], { current_leaf_message_uuid: 'missing' })]));
  await assert.rejects(a.read(ref), /branch/i);
  await writeFile(sourcePath, JSON.stringify([conversation([q]), conversation([q])]));
  assert.equal((await a.discover([sourcePath])).sessions.length, 0);
  await assert.rejects(a.read(ref), /duplicate/i);
  await writeFile(sourcePath, JSON.stringify([null, conversation([q, active])]));
  assert.equal((await a.read(ref)).turns[0]?.steps[0]?.assistantText, 'Selected reply');
  await writeFile(sourcePath, JSON.stringify([conversation([q, active])]).slice(0, -1));
  assert.equal((await a.discover([sourcePath])).sessions.length, 0);
  await assert.rejects(a.read(ref), /export JSON/i);
});

test('Claude.ai workbench previews coverage without returning exported content', async t => {
  const dir = await temp(t), sourcePath = join(dir, 'conversations.json');
  await writeFile(sourcePath, JSON.stringify([conversation([msg('user', 'human', [text('PRIVATE_CLAUDE_EXPORT_PROMPT')])])]));
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const no = async () => { throw new Error('Unexpected DSH write'); };
  apply({
    connection: { fetch: { register(r) { routes.set(r.path, r); } } },
    workspaceRegistry: { list: async () => [], create: no },
    sessionPersistence: { create: no, open: no },
    effect(fn) { const dispose = fn(); if (dispose) t.after(dispose); },
  }, { directory: join(dir, 'index') });
  const post = (path: string, body: unknown) => {
    const url = new URL(`/api/session-importer/${path}`, 'http://localhost');
    return routes.get(url.pathname)!.fetch(new Request(url, { method: 'POST', body: JSON.stringify(body) }));
  };
  assert.equal((await post('custom-roots', { agentId, path: sourcePath })).status, 200);
  const res = await post('preview', { ref: { agentId, sessionId, sourcePath } });
  assert.equal(res.status, 200);
  const result = await res.json();
  assert.equal(result.manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_CLAUDE_EXPORT_PROMPT/);
});

test('Claude.ai reads the public AgentsView export fixture', { skip: !process.env.CLAUDE_AI_PUBLIC_FIXTURE_SOURCE }, async t => {
  const dir = await temp(t), sourcePath = join(dir, 'conversations.json');
  const input = await readFile(process.env.CLAUDE_AI_PUBLIC_FIXTURE_SOURCE!, 'utf8');
  const json = /const testExportJSON = `([^`]+)`/.exec(input)?.[1];
  assert.ok(json);
  await writeFile(sourcePath, json);
  const a = adapter(), { sessions } = await a.discover([sourcePath]);
  assert.deepEqual(sessions.filter(s => s.bodyAvailable).map(s => s.sessionId), ['conv-001', 'conv-003']);
  const source = await a.read(sessions[0]!);
  assert.equal(source.title, 'Test Chat');
  assert.equal(source.turns[0]?.userText, 'Hello, how are you?');
  assert.equal(source.turns[0]?.steps[0]?.assistantText, "I'm doing well, thanks!");
});
