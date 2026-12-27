import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const agentId = 'chatgpt', sessionId = 'chat-fixture';
const create_time = 1760000000.125, update_time = create_time + 30;
const adapter = () => {
  const a = new AdapterRegistry().get(agentId);
  assert.ok(a?.discoverLocal, 'ChatGPT exports need a separate offline adapter');
  return { detect: a.detect.bind(a), discover: a.discoverLocal.bind(a), read: a.readSession.bind(a) };
};
async function temp(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-chatgpt-export-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const text = (...parts: unknown[]) => ({ content_type: 'text', parts });
const node = (id: string, parent: string | null, role: string, content: object, extra: object = {}) => ({
  id, parent, message: { id: `msg-${id}`, author: { role }, content, create_time, ...extra },
});
function fixture(id = sessionId) {
  return { conversation_id: id, title: 'Native ChatGPT Title', create_time, update_time, is_archived: true, current_node: 'answer', mapping: {
    root: { id: 'root', parent: null, message: null },
    system: node('system', 'root', 'system', text('PRIVATE_SYSTEM')),
    first: node('first', 'system', 'user', text('Old user question')),
    old: node('old', 'first', 'assistant', text('Older archived reply '.repeat(8000))),
    user: node('user', 'old', 'user', text('Current question', { content_type: 'image_asset_pointer', asset_pointer: 'PRIVATE_ASSET' })),
    abandoned: node('abandoned', 'user', 'assistant', text('PRIVATE_STALE_REGENERATION')),
    thought: node('thought', 'user', 'assistant', { content_type: 'thoughts', thoughts: [{ content: 'PRIVATE_THOUGHT' }] }),
    hidden: node('hidden', 'thought', 'user', text('PRIVATE_HIDDEN_PROMPT'), { metadata: { is_visually_hidden_from_conversation: true } }),
    internal: node('internal', 'hidden', 'assistant', text('PRIVATE_TOOL_INPUT'), { recipient: 'search' }),
    tool: node('tool', 'internal', 'tool', text('PRIVATE_TOOL_OUTPUT')),
    answer: node('answer', 'tool', 'assistant', text('Selected answer'), { recipient: 'all' }),
  } };
}

test('ChatGPT streams numbered exports and cold reads only the selected visible branch', async t => {
  const dir = await temp(t), sourcePath = join(dir, 'conversations-000.json');
  await writeFile(join(dir, 'conversations.json'), JSON.stringify([fixture('stale-unsharded')]));
  const before = JSON.stringify([fixture()]);
  await writeFile(sourcePath, before);
  await writeFile(join(dir, 'conversations-001.json'), JSON.stringify([{ ...fixture('second'), id: 'second', conversation_id: undefined }]));
  const a = adapter();
  assert.deepEqual((await a.detect([dir])).roots, [dir]);
  const { sessions } = await a.discover([dir, sourcePath]);
  assert.deepEqual(sessions.map(s => s.sessionId), [sessionId, 'second']);
  assert.equal(sessions[0]?.title, 'Native ChatGPT Title');
  assert.equal(sessions[0]?.archived, true);
  assert.equal(sessions[0]?.estimatedTurns, 2);
  assert.equal(sessions[0]?.workspacePath, undefined);
  const conversation = await adapter().read(sessions[0]!);
  assert.deepEqual(conversation.turns.map(turn => turn.userText), ['Old user question', 'Current question']);
  assert.equal(conversation.turns[1]?.steps[0]?.assistantText, 'Selected answer');
  assert.doesNotMatch(JSON.stringify(conversation), /PRIVATE_/);
  assert.equal(conversation.activeContext, undefined);
  const compiled = compileToDshV4(conversation, { sessionId: 'destination', cwd: dir, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.coverage.originalCompleteness, 'unknown');
  assert.equal(compiled.manifest.activeContext.kind, 'bounded-history');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
  assert.match(JSON.stringify(compiled.events), /Older archived reply/);
  if (process.env.DSH_SESSION_MODULE) {
    const { Session } = await import(process.env.DSH_SESSION_MODULE);
    const restored = JSON.stringify(new Session(compiled.header.id, compiled.events, compiled.header, 'restore').deriveMessages());
    assert.match(restored, /Current question.*Selected answer/);
    assert.ok(Buffer.byteLength(restored) < 4096);
  }
  assert.equal(await readFile(sourcePath, 'utf8'), before);
  await writeFile(sourcePath, JSON.stringify([fixture('new-unrelated'), fixture()]));
  assert.equal((await a.read(sessions[0]!)).sourceHash, conversation.sourceHash);
  const revised = fixture();
  revised.mapping.answer.message.content = text('Updated answer');
  await writeFile(sourcePath, JSON.stringify([fixture('new-unrelated'), revised]));
  assert.notEqual((await a.read(sessions[0]!)).sourceHash, conversation.sourceHash);
});

test('ChatGPT refuses a broken selected branch and duplicate identity without falling back to another conversation', async t => {
  const dir = await temp(t), sourcePath = join(dir, 'conversations.json'), a = adapter();
  const broken = fixture();
  broken.mapping.answer.parent = 'answer';
  await writeFile(sourcePath, JSON.stringify([broken, fixture('healthy')]));
  const { sessions, warning } = await a.discover([dir]);
  assert.ok(warning);
  assert.equal(sessions.find(s => s.sessionId === sessionId)?.bodyAvailable, false);
  assert.equal(sessions.find(s => s.sessionId === 'healthy')?.bodyAvailable, true);
  const ref = { agentId, sourcePath, sessionId };
  await assert.rejects(a.read(ref), /branch/i);
  await writeFile(sourcePath, JSON.stringify([fixture(), fixture()]));
  assert.equal((await a.discover([dir])).sessions.length, 0);
  await assert.rejects(a.read(ref), /duplicate/i);
  await writeFile(sourcePath, JSON.stringify([fixture()]).slice(0, -1));
  await assert.rejects(a.read(ref), /export JSON/i);
});

test('ChatGPT exposes coverage without transcript excerpts through the workbench', async t => {
  const dir = await temp(t), sourcePath = join(dir, 'conversations.json');
  await writeFile(sourcePath, JSON.stringify([fixture()]));
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const no = async () => { throw new Error('Unexpected DSH write'); };
  apply({
    connection: { fetch: { register(r) { routes.set(r.path, r); } } },
    workspaceRegistry: { list: async () => [], create: no },
    sessionPersistence: { create: no, open: no },
    effect(fn) { const dispose = fn(); if (dispose) t.after(dispose); },
  }, { directory: join(dir, 'index') });
  const post = async (path: string, body: unknown) => {
    const url = new URL(`/api/session-importer/${path}`, 'http://localhost');
    return routes.get(url.pathname)!.fetch(new Request(url, { method: 'POST', body: JSON.stringify(body) }));
  };
  assert.equal((await post('custom-roots', { agentId, path: sourcePath })).status, 200);
  const res = await post('preview', { ref: { agentId, sourcePath, sessionId } });
  assert.equal(res.status, 200);
  const result = await res.json();
  assert.equal(result.manifest.coverage.observedTurns, 2);
  assert.doesNotMatch(JSON.stringify(result), /Current question|Selected answer|PRIVATE_/);
});

test('ChatGPT cold reads a large export under a small heap', { timeout: 45_000 }, async t => {
  const dir = await temp(t), sourcePath = join(dir, 'conversations-001.json');
  const fh = await open(sourcePath, 'w');
  try {
    await fh.write('[');
    const payload = 'Unrelated answer '.repeat(15000);
    for (let i = 0; i < 360; i++) await fh.write(JSON.stringify({ ...fixture(`other-${i}`), mapping: {
      u: node('u', null, 'user', text('Unrelated prompt')),
      answer: node('answer', 'u', 'assistant', text(payload)),
    } }) + ',');
    await fh.write(JSON.stringify(fixture()) + ']');
  } finally { await fh.close(); }
  const adapterUrl = new URL('../src/adapters/chatgpt-export.ts', import.meta.url).href;
  const script = `import { ChatGptExportAdapter } from ${JSON.stringify(adapterUrl)};
    const result = await new ChatGptExportAdapter().readSession({agentId:'chatgpt',sessionId:'chat-fixture',sourcePath:process.argv[1]});
    console.log(result.turns.length);`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--max-old-space-size=72', '--input-type=module',
    '-e', script, sourcePath], { timeout: 35_000, cwd: dir });
  assert.equal(stdout.trim(), '2');
});

test('ChatGPT reads the public AgentsView parser fixture', { skip: !process.env.CHATGPT_PUBLIC_FIXTURE_SOURCE }, async t => {
  const dir = await temp(t), sourcePath = join(dir, 'conversations-001.json');
  const upstream = await readFile(process.env.CHATGPT_PUBLIC_FIXTURE_SOURCE!, 'utf8');
  const json = /func TestParseChatGPTExport\(t \*testing\.T\) \{[\s\S]*?"conversations-001\.json", `([\s\S]*?)`\)/.exec(upstream)?.[1];
  assert.ok(json, 'Pinned fixture was not found');
  await writeFile(sourcePath, json);
  const a = adapter(), { sessions } = await a.discover([dir]);
  assert.equal(sessions[0]?.sessionId, 'abc-123');
  assert.equal(sessions[0]?.title, 'Hello Chat');
  const result = await a.read(sessions[0]!);
  assert.deepEqual(result.turns.map(t => t.userText), ['What is Go?', 'Thanks!']);
  assert.equal(result.turns[0]?.steps[0]?.assistantText, 'Go is a programming language.');
});
