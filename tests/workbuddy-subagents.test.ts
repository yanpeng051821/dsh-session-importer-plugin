import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { WorkBuddyAdapter } from '../src/adapters/workbuddy.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

test('WorkBuddy only exposes children of unique eligible local parents and preserves their native space', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workbuddy-children-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const db = new DatabaseSync(join(root, 'workbuddy.db'));
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE spaces (id TEXT,user_id TEXT,name TEXT,status TEXT,transport TEXT,deleted_at INTEGER,primary_folder_path TEXT);
    CREATE TABLE sessions (id TEXT,user_id TEXT,space_id TEXT,cwd TEXT,transport TEXT,deleted_at INTEGER,is_playground INTEGER,created_at INTEGER,updated_at INTEGER,title TEXT);
    INSERT INTO spaces VALUES ('space','u','My native space','active','local',NULL,'/workspace');
    INSERT INTO sessions VALUES ('parent','u','space','/parent-cwd','local',NULL,0,1,10,'Parent title'),
      ('play','u','space','/parent-cwd','local',NULL,1,1,10,'Playground'),('deleted','u','space','/parent-cwd','local',42,0,1,10,'Deleted');
  `);
  const project = join(root, 'projects', 'example');
  const childPath = (parent: string, name = 'agent-build') => join(project, parent, 'subagents', `${name}.jsonl`);
  const put = async (path: string, ...rows: object[]) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  };
  const uuid = '147f384e-39d7-43a1-8137-50c5e0cb74e3';
  const user = (sessionId: string, content: string, cwd = '/child-cwd') => ({ type: 'message', role: 'user', sessionId, content, cwd });
  const childRows = [
    user(uuid, '<user_query>Delegated build</user_query>'),
    { type: 'session-meta', sessionId: 'agent-build', meta: { 'codebuddy.ai/hostKind': 'ide', 'codebuddy.ai/agentRuntime': 'local' } },
    { type: 'ai-title', sessionId: uuid, aiTitle: 'Build task' },
    { type: 'message', role: 'assistant', sessionId: uuid, content: 'Child output' },
  ];
  for (const id of ['parent', 'play', 'deleted', 'unindexed']) {
    await put(join(project, `${id}.jsonl`), user(id, 'Parent only', '/parent-cwd'));
    await put(childPath(id), ...childRows);
  }
  await put(childPath('parent', 'agent-bad'), user('parent', 'Borrowed parent identity'));
  await symlink(childPath('parent'), childPath('parent', 'agent-link'));

  const adapter = new WorkBuddyAdapter();
  const { sessions } = await adapter.discoverLocal([root]);
  const children = sessions.filter(s => s.relation === 'subagent');
  assert.equal(children.length, 1);
  const ref = children[0]!;
  assert.equal(ref.sessionId, 'parent:subagent:agent-build');
  assert.equal(ref.parentSessionId, 'parent');
  assert.equal(ref.title, 'Build task');
  assert.equal(ref.workspacePath, '/child-cwd');
  assert.equal(ref.project?.displayName, 'My native space');
  assert.equal(ref.bodyAvailable, true);
  const cold = new WorkBuddyAdapter();
  const source = await cold.readSession(ref);
  assert.equal(source.sourceSessionId, ref.sessionId);
  assert.equal(source.parentSessionId, 'parent');
  assert.equal(source.activeContext, undefined);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Delegated build']);
  const { header, events, manifest } = compileToDshV4(source, { mode: 'full-fidelity', sessionId: 'wb-child', cwd: root, budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(header, events);
  assert.equal(manifest.coverage.observedTurns, 1);
  for (const parent of ['play', 'deleted', 'unindexed']) await assert.rejects(cold.readSession({
    ...ref, sessionId: `${parent}:subagent:agent-build`, sourcePath: childPath(parent),
  }), /eligible local/);
  const nested = join(dirname(ref.sourcePath), 'nested', 'unverified.jsonl');
  await put(nested, user('unverified', 'Not a top-level session'));
  await assert.rejects(cold.readSession({ agentId: 'workbuddy', sourcePath: nested, sessionId: 'unverified' }),
    /unsupported WorkBuddy subagent layout/i);
  await put(join(root, 'projects', 'duplicate', 'parent.jsonl'), user('parent', 'Other parent'));
  assert.equal((await adapter.discoverLocal([root])).sessions.filter(s => s.relation === 'subagent').length, 0);
  await assert.rejects(cold.readSession(ref), /unique eligible local/);
  await rm(join(root, 'projects', 'duplicate', 'parent.jsonl'));
  await put(childPath('parent'), ...childRows, user('agent-build', 'Foreign body'));
  await assert.rejects(cold.readSession(ref), /mixed identities/i);
});
