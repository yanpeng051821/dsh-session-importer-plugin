import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { CodeBuddyAdapter } from '../src/adapters/codebuddy.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

test('CodeBuddy discovers scoped CBC children independently of the parent transcript', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cbc-child-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projects = join(root, 'projects'), project = join(projects, 'example');
  const parent = join(project, 'parent'), subagents = join(parent, 'subagents');
  const direct = join(subagents, 'agent-review.jsonl'), current = join(subagents, 'agent-edit.jsonl');
  const other = join(projects, 'another', 'parent', 'subagents', 'agent-review.jsonl');
  const user = (sessionId: string, content: string) => ({ type: 'message', role: 'user', sessionId, content });
  const uuid = '147f384e-39d7-43a1-8137-50c5e0cb74e3';
  const put = async (path: string, ...rows: object[]) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  };
  await put(direct, user('agent-review', 'Delegated review'));
  await put(other, user('agent-review', 'Unrelated project'));
  const currentRows = [
    user(uuid, 'Delegated edit'), { type: 'session-meta', sessionId: uuid, meta: { teamContext: { memberName: 'Editor' } } },
    { type: 'message', role: 'assistant', content: 'Local edit result', providerData: { isSubAgent: true } },
    { type: 'custom-title', customTitle: 'Edit task' },
  ];
  await put(current, ...currentRows);
  await put(join(subagents, 'agent-wrong.jsonl'), user('parent', 'Do not treat as the parent'));
  await put(join(subagents, 'agent-no-proof.jsonl'), user(uuid, 'Missing subagent evidence'), { type: 'session-meta', sessionId: uuid });
  await symlink(direct, join(subagents, 'agent-link.jsonl'));
  const a = new CodeBuddyAdapter();
  const { sessions } = await a.discoverLocal([projects, root]);
  assert.equal(sessions.length, 3);
  const ref = sessions.find(s => s.sourcePath === current)!;
  assert.equal(ref.sessionId, 'parent:subagent:agent-edit');
  assert.equal(ref.title, 'Edit task');
  assert.equal(ref.parentSessionId, 'parent');
  assert.equal(ref.agentLabel, 'Editor');
  assert.equal(ref.project?.displayName, 'example');
  assert.equal(ref.sourceProfile, project);
  const cold = new CodeBuddyAdapter(), source = await cold.readSession(ref);
  assert.equal(source.sourceSessionId, ref.sessionId);
  assert.equal(source.parentSessionId, 'parent');
  assert.equal(source.activeContext, undefined);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Delegated edit']);
  const compiled = compileToDshV4(source, { mode: 'full-fidelity', sessionId: 'cbc-child', cwd: root, budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.coverage.observedTurns, 1);
  const review = sessions.find(s => s.sourcePath === direct)!;
  await assert.rejects(cold.readSession({ ...review, sourcePath: other }), /subagent selection identity/);
  await assert.rejects(cold.readSession({ ...review, sourcePath: join(subagents, 'agent-link.jsonl'), sessionId: 'parent:subagent:agent-link' }), /regular transcript/);
  const mode = { type: 'session-meta', sessionId: 'agent-edit', meta: { 'codebuddy.ai/toolMode': 'review' } };
  await put(current, ...currentRows, mode);
  assert.deepEqual((await cold.readSession(ref)).turns.map(turn => turn.userText), ['Delegated edit']);
  await put(current, ...currentRows, mode, user('agent-edit', 'Foreign body'));
  await assert.rejects(cold.readSession(ref), /mixed identities/i);
  await put(current, ...currentRows, mode, user('foreign', 'Foreign body'));
  await assert.rejects(cold.readSession(ref), /mixed identities/i);
});
