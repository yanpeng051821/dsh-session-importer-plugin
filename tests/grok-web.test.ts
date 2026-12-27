import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const agentId = 'grok-web', sessionId = 'conversation-1';
const now = 1796220000000;
const rsp = (sender: string, message: string, extra: object = {}) =>
  ({ response: { sender, message, create_time: { $date: { $numberLong: String(now) } }, ...extra } });
const chat = (...responses: object[]) => ({
  conversation: { id: sessionId, title: 'Native Grok title', create_time: new Date(now).toISOString() }, responses,
});

test('Grok Web imports visible text from an offline native export and separates continuation', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-grok-web-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sourcePath = join(dir, 'prod-grok-backend.json');
  const archive = 'Long archived Grok answer '.repeat(8000);
  const payload = JSON.stringify({ account: { ignored: 'PRIVATE_ACCOUNT' }, conversations: [
    chat(rsp('human', 'First question'), rsp('assistant', archive),
      rsp('human', 'Current question'), rsp('MODEL', 'Current answer', {
        agent_thinking_traces: [{ thinking_trace: 'PRIVATE_TRACE' }], files: ['PRIVATE_FILE'],
      })),
  ] });
  await writeFile(sourcePath, payload);
  const registry = new AdapterRegistry(), a = registry.get(agentId);
  assert.ok(a?.discoverLocal);
  assert.deepEqual((await a.detect([dir])).roots, [dir]);
  const { sessions } = await a.discoverLocal([dir, sourcePath]);
  assert.equal(sessions.length, 1);
  const ref = sessions[0]!;
  assert.equal(ref.title, 'Native Grok title');
  assert.equal(ref.createdAt, now);
  assert.equal(ref.workspacePath, undefined);
  assert.equal(ref.estimatedTurns, 2);
  const source = await registry.get(agentId)!.readSession(ref);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['First question', 'Current question']);
  assert.equal(source.turns[1]?.steps[0]?.assistantText, 'Current answer');
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  assert.equal(source.activeContext, undefined);
  const compiled = compileToDshV4(source, { sessionId: 'destination', cwd: dir, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.coverage.observedTurns, 2);
  assert.equal(compiled.manifest.coverage.originalCompleteness, 'unknown');
  assert.equal(compiled.manifest.activeContext.kind, 'bounded-history');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
  assert.match(JSON.stringify(compiled.events), /Long archived Grok answer/);
  if (process.env.DSH_SESSION_MODULE) {
    const { Session } = await import(process.env.DSH_SESSION_MODULE);
    const restored = JSON.stringify(new Session(compiled.header.id, compiled.events, compiled.header, 'restore').deriveMessages());
    assert.match(restored, /Current question.*Current answer/);
    assert.ok(!restored.includes(archive));
  }
  assert.equal(await readFile(sourcePath, 'utf8'), payload);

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
  const preview = await post('preview', { ref });
  assert.equal(preview.status, 200);
  assert.doesNotMatch(JSON.stringify(await preview.json()), /Current question|Current answer|PRIVATE_/);
});

test('Grok Web refuses ambiguous replies, duplicate identity, and misleading envelopes', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-grok-web-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sourcePath = join(dir, 'prod-grok-backend.json'), a = new AdapterRegistry().get(agentId);
  assert.ok(a?.discoverLocal);
  const ref = { agentId, sessionId, sourcePath };
  const q = rsp('human', 'Question'), answer = rsp('assistant', 'Answer');
  await writeFile(sourcePath, JSON.stringify({ conversations: [chat(q, answer, rsp('assistant', 'Another reply'))] }));
  assert.equal((await a.discoverLocal([dir])).sessions[0]?.bodyAvailable, false);
  await assert.rejects(a.readSession(ref), /linear|branch/i);
  const linked = [
    rsp('human', 'Linked question', { response_id: 'q', parent_response_id: null }),
    rsp('assistant', 'Linked answer', { response_id: 'a', parent_response_id: 'q' }),
  ];
  await writeFile(sourcePath, JSON.stringify({ conversations: [chat(...linked)] }));
  assert.equal((await a.readSession(ref)).turns[0]?.steps[0]?.assistantText, 'Linked answer');
  await writeFile(sourcePath, JSON.stringify({ conversations: [chat(...linked,
    rsp('human', 'Another root', { response_id: 'q2', parent_response_id: null }),
  )] }));
  await assert.rejects(a.readSession(ref), /linear|branch/i);
  await writeFile(sourcePath, JSON.stringify({ conversations: [chat(q, answer), chat(q, answer)] }));
  assert.equal((await a.discoverLocal([dir])).sessions.length, 0);
  await assert.rejects(a.readSession(ref), /duplicate/i);
  await writeFile(sourcePath, `{"conversations":${JSON.stringify([chat(q, answer)])},"conversations":[]}`);
  await assert.rejects(a.readSession(ref), /duplicate/i);
  await writeFile(sourcePath, JSON.stringify({ nested: { conversations: [chat(q, answer)] } }));
  await assert.rejects(a.readSession(ref), /conversations array/i);
  await writeFile(sourcePath, `{"conversations":${JSON.stringify([chat(q, answer)])},"trailing":`);
  assert.equal((await a.discoverLocal([dir])).sessions.length, 0);
  await assert.rejects(a.readSession(ref), /export JSON/i);
});
