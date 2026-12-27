import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { JunieAdapter } from '../src/adapters/junie.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const rows = (...events: object[]) => events.map(row => JSON.stringify(row)).join('\n') + '\n';
const prompt = (requestId: string, presentablePrompt: string) => ({
  kind: 'UserPromptEvent', requestId, presentablePrompt, prompt: 'PRIVATE_MODEL_PROMPT',
});
const result = (stepId: string, result: string, opts: { requestId?: string; taskId?: string; cancelled?: boolean; state?: string } = {}) => ({
  kind: 'SessionA2uxEvent', requestId: opts.requestId, taskId: opts.taskId,
  event: { state: opts.state ?? 'COMPLETED', agentEvent: { kind: 'ResultBlockUpdatedEvent', stepId, result, cancelled: opts.cancelled ?? false } },
});

test('Junie projects visible input and committed answer blocks without replaying excluded history', async t => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'junie-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'sessions'), dir = join(root, 'session-one');
  await mkdir(dir, { recursive: true });
  const index = join(root, 'index.jsonl'), path = join(dir, 'events.jsonl'), cwd = join(temp, 'project');
  const item = { sessionId: 'session-one', taskName: 'Index title', projectDir: cwd, createdAt: 1796280000000 };
  const other = { sessionId: 'index-only', taskName: 'Indexed without body', projectDir: cwd };
  await writeFile(index, rows({ ...item, projectDir: join(temp, 'old') }, item, other));
  const bytes = rows(
    prompt('a', 'First prompt'),
    result('one', 'PRIVATE_DRAFT', { state: 'IN_PROGRESS' }),
    prompt('dead', 'PRIVATE_DROPPED'),
    result('dead-step', 'PRIVATE_DROPPED_ANSWER'),
    { kind: 'UserMessagesDroppedFromHistory', userMessageIds: ['dead'] },
    { kind: 'UserPromptEvent', requestId: 'discard', presentablePrompt: '', prompt: 'PRIVATE_NO_DISPLAY' },
    prompt('b', 'Temporary prompt'),
    { kind: 'UserMessagesFailedInHistory', userMessageIds: ['b'] },
    prompt('b', 'Second prompt'),
    { kind: 'UserMessagesCommittedToHistory', userMessageIds: ['b'] },
    result('one', 'Earlier answer eventually completed', { requestId: 'a' }),
    result('one', '<!-- ANSWER -->Earlier answer amended', { requestId: 'a' }),
    result('one', 'Next answer', { requestId: 'b' }),
    result('two', 'PRIVATE_CANCELLED', { requestId: 'b', cancelled: true }),
    { kind: 'SessionTitleSetEvent', name: 'New title', timestampMs: 1796280005000 },
    { kind: 'UserAsyncResponseEvent', entries: [{ question: 'PRIVATE_QUESTION', answer: 'A real follow-up' }] },
    result('three', 'Later answer '.repeat(4000)),
  );
  await writeFile(path, bytes);
  const adapter = new JunieAdapter();
  assert.ok(new AdapterRegistry().get('junie') instanceof JunieAdapter);
  const { sessions, warning } = await adapter.discoverLocal([temp, root, dir]);
  assert.equal(warning, undefined);
  assert.equal(sessions.length, 2);
  assert.equal(sessions.find(s => s.sessionId === 'index-only')?.bodyAvailable, false);
  const ref = sessions.find(s => s.sessionId === 'session-one')!;
  assert.equal(ref.workspacePath, cwd);
  assert.equal(ref.title, 'New title');
  const source = await new JunieAdapter().readSession(ref);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['First prompt', 'Second prompt', 'A real follow-up']);
  assert.equal(source.turns[0]?.steps[0]?.assistantText, 'Earlier answer amended');
  assert.equal(source.turns[1]?.steps[0]?.assistantText, 'Next answer');
  assert.equal(source.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_|Temporary prompt|eventually completed/);
  const compiled = compileToDshV4(source, { sessionId: 'imported-junie', cwd, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.coverage.observedTurns, 3);
  assert.equal(compiled.manifest.coverage.originalCompleteness, 'unknown');
  assert.equal(compiled.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
    sdk.assertReleasedV4Relationships({ header: compiled.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const restored = JSON.stringify(new sdk.Session(compiled.header.id, stored, compiled.header, 'restore').deriveMessages());
    assert.match(restored, /A real follow-up/);
    assert.doesNotMatch(restored, /PRIVATE_/);
  }
  assert.equal(await readFile(path, 'utf8'), bytes);
  await writeFile(index, rows(item, { ...other, taskName: 'Unrelated rename' }));
  assert.equal((await adapter.readSession(ref)).sourceHash, source.sourceHash);
  await writeFile(index, rows({ ...item, updatedAt: 1796280100000 }, other));
  assert.notEqual((await adapter.readSession(ref)).sourceHash, source.sourceHash);
  await writeFile(index, rows({ ...item, projectDir: join(temp, 'moved') }));
  await assert.rejects(adapter.readSession(ref), /project changed/);
});

test('Junie rejects ambiguous snapshots and does not follow symlinked session directories', async t => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'junie-bad-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'sessions'), dir = join(root, 'good'), outside = join(temp, 'outside');
  await Promise.all([mkdir(dir, { recursive: true }), mkdir(outside)]);
  const path = join(dir, 'events.jsonl');
  await writeFile(path, rows(prompt('p', 'Visible')));
  await writeFile(join(outside, 'events.jsonl'), rows(prompt('p', 'Unrelated')));
  await symlink(outside, join(root, 'link'), 'dir');
  const adapter = new JunieAdapter();
  const { sessions } = await adapter.discoverLocal([root]);
  assert.deepEqual(sessions.map(s => s.sessionId), ['good']);
  await assert.rejects(adapter.readSession({ agentId: 'junie', sessionId: 'link', sourcePath: join(root, 'link', 'events.jsonl') }),
    /Invalid Junie session reference/);
  await writeFile(path, rows(prompt('p', 'Visible')) + '{"kind":');
  await assert.rejects(adapter.readSession(sessions[0]!), /Malformed Junie JSONL/);
  const fresh = await adapter.discoverLocal([root]);
  assert.deepEqual(fresh.sessions, []);
  assert.ok(fresh.warning);
});
