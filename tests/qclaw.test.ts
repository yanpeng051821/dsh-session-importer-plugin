import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { QClawAdapter } from '../src/adapters/qclaw.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const when = '2026-02-25T10:00:00Z', cwd = '/workspace/project';
const head = { type: 'session', version: 3, id: 'same', timestamp: when, cwd };
const msg = (id: string, parentId: string | null, role: string, content: object[] | string, extra: object = {}) =>
  ({ type: 'message', id, parentId, timestamp: when, message: { role, content, ...extra } });
const jsonl = (...rows: object[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const session = (base: string, agent: string, file = 'same.jsonl') => join(base, 'agents', agent, 'sessions', file);
async function temp(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-qclaw-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function put(path: string, content: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  return path;
}

test('QClaw keeps native titles, files, agents and projects scoped to the local store', async t => {
  const root = await temp(t), a = new QClawAdapter();
  const saved = jsonl(head, msg('u', null, 'user', '[Wed 2026-02-18 11:21 GMT+1] Public question'));
  const p = await put(session(root, 'main'), saved);
  const other = await put(session(root, 'secondary'), saved);
  const backup = await put(session(root, 'main', 'same.jsonl.reset.2026-02-25T10:00:00Z'), saved);
  const index = join(dirname(p), 'sessions.json');
  const indexed = (label: string) => JSON.stringify({
    'agent:main:default': { sessionId: 'same', sessionFile: p, label, updatedAt: Date.parse(when) },
    unrelated: { sessionId: 'foreign', sessionFile: other, label: 'PRIVATE_WRONG_INDEX' },
  });
  await put(index, indexed('Native label'));
  assert.ok(new AdapterRegistry().get('qclaw') instanceof QClawAdapter);
  const roots = [root, join(root, 'agents'), p, other];
  const { sessions } = await a.discoverLocal(roots);
  assert.equal(sessions.length, 3);
  const current = sessions.find(s => s.sourcePath === p)!;
  assert.equal(current.title, 'Native label');
  assert.equal(sessions.find(s => s.sourcePath === other)?.title, 'Public question');
  assert.equal(sessions.find(s => s.sourcePath === backup)?.archived, true);
  const workspaces = await a.listWorkspaces(roots);
  assert.equal(workspaces.length, 2);
  assert.equal((await a.listSessions(workspaces.find(w => w.id === current.project?.id)!)).length, 2);
  const cold = new QClawAdapter();
  const original = await cold.readSession(current);
  assert.equal(original.title, 'Native label');
  assert.deepEqual(original.turns.map(turn => turn.userText), ['Public question']);
  await writeFile(index, indexed('Renamed label'));
  const renamed = await cold.readSession(current);
  assert.equal(renamed.title, 'Renamed label');
  assert.notEqual(renamed.sourceHash, original.sourceHash);
  await assert.rejects(cold.readSession({ ...current, sessionId: 'other' }), /identity changed/);
  assert.equal(await readFile(p, 'utf8'), saved);
});

test('QClaw selects the active branch, pairs only matching tool results, and bounds DSH continuation', async t => {
  const root = await temp(t), a = new QClawAdapter();
  const envelope = 'System: PRIVATE_DIAGNOSTIC\n\nConversation info (untrusted metadata):\n```json\n{"id":"PRIVATE_CONVERSATION"}\n```\n\n' +
    'Sender (untrusted metadata):\n```json\n{"id":"PRIVATE_SENDER"}\n```\n\n[Wed 2026-02-18 11:21 GMT+1] First prompt';
  const path = await put(session(root, 'main'), jsonl(head,
    msg('u', null, 'user', envelope),
    msg('abandoned', 'u', 'assistant', 'PRIVATE_BRANCH'),
    msg('call', 'u', 'assistant', [{ type: 'thinking', thinking: 'PRIVATE_REASONING' },
      { type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'file' } }]),
    msg('wrong', 'call', 'toolResult', 'PRIVATE_WRONG_TOOL', { toolCallId: 'call-1', toolName: 'different' }),
    msg('result', 'wrong', 'toolResult', [{ type: 'toolResult', text: 'Public output' }], { toolCallId: 'call-1', toolName: 'read' }),
    { type: 'compaction', id: 'cp', parentId: 'result', summary: 'PRIVATE_SUMMARY', firstKeptEntryId: 'u' },
    msg('next', 'cp', 'user', 'Final prompt\n```json\n{"user_authored":true}\n```'),
    msg('answer', 'next', 'assistant', 'Recent answer '.repeat(6000))));
  const ref = { agentId: a.id, sourcePath: path, sessionId: 'same' };
  const s = await a.readSession(ref);
  assert.deepEqual(s.turns.map(turn => turn.userText), ['First prompt', 'Final prompt\n```json\n{"user_authored":true}\n```']);
  assert.equal(s.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Public output');
  assert.equal(s.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE_/);
  const compiled = compileToDshV4(s, { sessionId: 'imported-qclaw', cwd, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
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
    assert.match(restored, /Final prompt/);
    assert.doesNotMatch(restored, /PRIVATE_/);
    assert.ok(Buffer.byteLength(restored) < 6000);
  }
  await writeFile(path, jsonl(head, msg('u', 'missing', 'user', 'Bad branch')));
  await assert.rejects(a.readSession(ref), /parent chain/);
});

test('QClaw reads the two public log shapes, including nested tool result text',
  { skip: !process.env.QCLAW_PUBLIC_FIXTURES }, async t => {
    const a = new QClawAdapter(), root = await temp(t);
    for (const [i, source] of process.env.QCLAW_PUBLIC_FIXTURES!.split('\n').entries()) {
      const path = await put(session(root, `agent-${i}`, `fixture-${i}.jsonl`), await readFile(source, 'utf8'));
      const entry = (await a.discoverLocal([path])).sessions[0]!;
      const canon = await a.readSession(entry);
      assert.equal(canon.turns[0]?.userText, i === 0 ? 'Show me the hosts file' : 'list files');
      assert.equal(canon.turns[0]?.steps[0]?.toolCalls[0]?.resultText, i === 0 ? '127.0.0.1 localhost' : 'file1\nfile2');
    }
  });
