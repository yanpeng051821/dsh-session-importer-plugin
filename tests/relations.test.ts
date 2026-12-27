import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { OpenCodeAdapter } from '../src/adapters/opencode.ts';

const jsonl = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';

test('Codex subagent threads keep their parent, tree root and agent nickname', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-rel-codex-'));
  try {
    const parentId = '00000000-0000-7000-8000-000000000021';
    const childId = '00000000-0000-7000-8000-000000000022';
    const dir = join(root, 'sessions', '2024', '01', '15');
    await mkdir(dir, { recursive: true });

    await writeFile(join(dir, `rollout-2024-01-15T09-00-00-${parentId}.jsonl`), jsonl([
      { timestamp: '2024-01-15T01:00:00.000Z', type: 'session_meta', payload: { session_id: parentId, id: parentId, cwd: '/tmp/proj', thread_source: 'user' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '创建演示书单' }] } },
    ]));
    await writeFile(join(dir, `rollout-2024-01-15T09-05-00-${childId}.jsonl`), jsonl([
      {
        timestamp: '2024-01-15T01:05:00.000Z',
        type: 'session_meta',
        payload: {
          session_id: parentId,
          id: childId,
          cwd: '/tmp/proj',
          thread_source: 'subagent',
          parent_thread_id: parentId,
          agent_nickname: 'CatalogBot',
          source: { subagent: { thread_spawn: { parent_thread_id: parentId, depth: 1, agent_nickname: 'CatalogBot', agent_role: null } } },
        },
      },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '列出作者' }] } },
    ]));

    const adapter = new CodexAdapter();
    const workspaces = await adapter.listWorkspaces([join(root, 'sessions')]);
    const sessions = await adapter.listSessions(workspaces[0]!);
    const parent = sessions.find(s => s.sessionId === parentId)!;
    const child = sessions.find(s => s.sessionId === childId)!;

    assert.equal(parent.parentSessionId, undefined);
    assert.equal(child.parentSessionId, parentId);
    assert.equal(child.rootSessionId, parentId);
    assert.equal(child.relation, 'subagent');
    assert.equal(child.agentLabel, 'CatalogBot');

    const canonical = await adapter.readSession({
      agentId: adapter.id,
      sessionId: childId,
      sourcePath: child.sourcePath,
      workspacePath: child.workspacePath,
    });
    assert.equal(canonical.parentSessionId, parentId);
    assert.equal(canonical.relation, 'subagent');
    assert.equal(canonical.agentLabel, 'CatalogBot');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Codex forks expose forked_from_id as a branch relation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-rel-fork-'));
  try {
    const original = '019f0000-0000-7000-8000-000000000001';
    const forked = '019f0000-0000-7000-8000-000000000002';
    const dir = join(root, 'sessions', '2026', '10', '01');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `rollout-2026-10-01T10-00-00-${forked}.jsonl`), jsonl([
      { timestamp: '2026-10-01T02:00:00.000Z', type: 'session_meta', payload: { session_id: forked, id: forked, cwd: '/tmp/proj', forked_from_id: original } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '分支上的问题' }] } },
    ]));

    const adapter = new CodexAdapter();
    const workspaces = await adapter.listWorkspaces([join(root, 'sessions')]);
    const sessions = await adapter.listSessions(workspaces[0]!);
    assert.equal(sessions[0]!.parentSessionId, original);
    assert.equal(sessions[0]!.relation, 'fork');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('OpenCode child sessions report their parent instead of looking like peers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-rel-opencode-'));
  try {
    const db = new DatabaseSync(join(root, 'opencode.db'));
    db.exec(`CREATE TABLE session(id TEXT, project_id TEXT, parent_id TEXT, directory TEXT, title TEXT,
      time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message(id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part(id TEXT, message_id TEXT, time_created INTEGER, data TEXT)`);
    db.prepare('INSERT INTO session VALUES (?,?,?,?,?,?,?)').run('ses_parent', 'p1', null, '/tmp/proj', '主会话', 1, 5);
    db.prepare('INSERT INTO session VALUES (?,?,?,?,?,?,?)').run('ses_child', 'p1', 'ses_parent', '/tmp/proj', 'Background: analyze', 2, 6);
    db.prepare('INSERT INTO message VALUES (?,?,?,?)').run('m1', 'ses_parent', 1, JSON.stringify({ role: 'user' }));
    db.prepare('INSERT INTO message VALUES (?,?,?,?)').run('m2', 'ses_child', 2, JSON.stringify({ role: 'user' }));
    db.prepare('INSERT INTO part VALUES (?,?,?,?)').run('p1', 'm1', 1, JSON.stringify({ type: 'text', text: '主问题' }));
    db.prepare('INSERT INTO part VALUES (?,?,?,?)').run('p2', 'm2', 2, JSON.stringify({ type: 'text', text: '子任务' }));
    db.close();

    const adapter = new OpenCodeAdapter();
    const workspaces = await adapter.listWorkspaces([root]);
    const sessions = await adapter.listSessions(workspaces[0]!);
    const child = sessions.find(s => s.sessionId === 'ses_child')!;
    assert.equal(child.parentSessionId, 'ses_parent');
    assert.equal(child.relation, 'child');

    const parent = sessions.find(s => s.sessionId === 'ses_parent')!;
    assert.equal(parent.parentSessionId, undefined);

    const canonical = await adapter.readSession({
      agentId: adapter.id,
      sessionId: 'ses_child',
      sourcePath: child.sourcePath,
      workspacePath: child.workspacePath,
    });
    assert.equal(canonical.parentSessionId, 'ses_parent');
    assert.equal(canonical.relation, 'child');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
