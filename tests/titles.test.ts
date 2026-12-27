import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import { CodeBuddyAdapter } from '../src/adapters/codebuddy.ts';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { LocalSessionIndex } from '../src/local-index.ts';
import { readTitleIndex } from '../src/adapters/titles.ts';
import {
  cleanTitleText,
  titleCandidateFromUserText,
  truncateTitle,
} from '../src/ir/normalize.ts';

const jsonl = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';

test('CodeBuddy keeps hand-written and automatic native titles ahead of prompts in the catalog and import', async t => {
  const root = await mkdtemp(join(tmpdir(), 'codebuddy-titles-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root,'project');
  await mkdir(project);
  const cases = [
    { id:'auto', records:[{type:'ai-title',aiTitle:'Native automatic title'}], expected:'Native automatic title' },
    { id:'manual', records:[{type:'custom-title',customTitle:'Explicit name'}, {type:'assistant',content:'x'.repeat(80_000)},
      {type:'ai-title',aiTitle:'Later automatic title'}], expected:'Explicit name' },
    { id:'fallback', records:[], expected:'SSH connection' },
    { id:'unsafe-native', records:[{type:'ai-title',aiTitle:'ssh user@example.test sample-secret'}], expected:'SSH connection' },
  ];
  for (const c of cases) await writeFile(join(project,`${c.id}.jsonl`),jsonl([
    { role:'user',content:'ssh user@example.test sample-secret',sessionId:c.id,cwd:'/tmp/project' },
    ...c.records,
  ]));
  const adapter = new CodeBuddyAdapter();
  const snapshot = await new LocalSessionIndex(new AdapterRegistry([adapter]), () => ({codebuddy:[root]})).snapshot();
  for (const { id,expected } of cases) {
    const row = snapshot.sessions.find(s=>s.sessionId===id)!;
    assert.equal(row.title,expected);
    if (id !== 'unsafe-native') assert.equal((await adapter.readSession(row)).title, expected);
  }
  assert.ok(!JSON.stringify(snapshot).includes('sample-secret'));
});

test('CodeBuddy reads current conversation titles and activity ahead of old transcript and IDE metadata', async t => {
  const root = await mkdtemp(join(tmpdir(), 'codebuddy-current-catalog-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'projects', 'example');
  await mkdir(project, { recursive: true });
  const id = 'native-rename';
  const sourcePath = join(project, `${id}.jsonl`);
  await writeFile(sourcePath, jsonl([
    { role: 'user', content: 'Setup prompt', sessionId: id, cwd: '/tmp/example' },
    { type: 'ai-title', aiTitle: 'Original setup topic' },
  ]));
  const path = join(root, 'codebuddy.db');
  const updatedAt = 1796289721624;
  const db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY, workspace TEXT, title TEXT, custom_title TEXT,
      created_at INTEGER, last_message_at INTEGER, deleted_at INTEGER, is_playground INTEGER, archived_at INTEGER)`);
    const insert = db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    insert.run(id, '/tmp/example', 'Earlier catalog title', 'Current work title', updatedAt - 10000, updatedAt, null, 0, null);
    insert.run('metadata', '/tmp/example', 'Metadata only', null, updatedAt, updatedAt, null, 0, updatedAt);
    insert.run('deleted', '/tmp/example', 'Deleted', null, updatedAt, updatedAt, updatedAt, 0, null);
    insert.run('playground', '/tmp/example', 'Playground', null, updatedAt, updatedAt, null, 1, null);
  } finally { db.close(); }
  const legacy = join(root, 'codebuddy-sessions.vscdb');
  const old = new DatabaseSync(legacy);
  try {
    old.exec('CREATE TABLE ItemTable (key TEXT, value TEXT)');
    old.prepare('INSERT INTO ItemTable VALUES (?, ?)').run(`session:${id}`,
      JSON.stringify({ conversationId: id, cwd: '/tmp/example', customTitle: 'Old IDE title' }));
  } finally { old.close(); }
  const adapter = new CodeBuddyAdapter();
  const { sessions } = await adapter.discoverLocal([project, legacy, path]);
  assert.deepEqual(sessions.map(row => row.sessionId).sort(), ['metadata', id]);
  const row = sessions.find(item => item.sessionId === id)!;
  assert.equal(row.title, 'Current work title');
  assert.equal(row.updatedAt, updatedAt);
  assert.equal(row.sourcePath, sourcePath);
  assert.equal(sessions.find(item => item.sessionId === 'metadata')?.bodyAvailable, false);
  assert.equal(sessions.find(item => item.sessionId === 'metadata')?.archived, true);
  assert.equal((await new CodeBuddyAdapter().readSession({ agentId: adapter.id, sessionId: id, sourcePath })).title, row.title);
});

test('harness wrappers never leak into a session title', () => {
  assert.equal(
    cleanTitleText('<user_info>env</user_info><user_query>帮我修一下重试逻辑</user_query>'),
    '帮我修一下重试逻辑',
  );
  assert.equal(
    cleanTitleText('<in-app-browser-context source="ambient-ui-state">This block is automatically generated.</in-app-browser-context>为什么构建失败'),
    '为什么构建失败',
  );
  assert.equal(
    cleanTitleText('<in-app-browser-context source="ambient-ui-state">This block is automatically generated without a closing tag'),
    '',
  );
  assert.equal(
    cleanTitleText('@image:C:/tmp/shot.png 这个界面为什么错位'),
    '这个界面为什么错位',
  );
  assert.equal(
    titleCandidateFromUserText('<additional_data>机器可读上下文</additional_data>'),
    undefined,
  );
  assert.equal(
    titleCandidateFromUserText('[系统指令：你是小智，一个桌面语音助手。规则：回答简洁自然1-3句话'),
    undefined,
  );
  assert.equal(titleCandidateFromUserText('检查 mcp 配置'), '检查 mcp 配置');
});

test('truncateTitle keeps whole words and appends an ellipsis', () => {
  const long = 'Refactor the session importer so that every adapter reports a stable title for the list';
  const cut = truncateTitle(long, 40);
  assert.ok(cut.length <= 40);
  assert.ok(cut.endsWith('…'));
  assert.ok(!cut.includes('  '));
  assert.ok(long.startsWith(cut.slice(0, -1)));
  assert.equal(truncateTitle('短标题', 40), '短标题');
});

test('Codex thread names from session_index.jsonl are used instead of the first prompt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-title-codex-'));
  try {
    const sessionId = '00000000-0000-7000-8000-000000000011';
    const dated = join(root, 'sessions', '2024', '01', '10');
    await mkdir(dated, { recursive: true });
    await writeFile(join(dated, `rollout-${sessionId}.jsonl`), jsonl([
      { timestamp: '2024-01-10T13:00:00.000Z', type: 'session_meta', payload: { id: sessionId, cwd: '/tmp/proj' } },
      { timestamp: '2024-01-10T13:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '请帮我设计书目表格' }] } },
    ]));
    await writeFile(join(root, 'session_index.jsonl'), jsonl([
      { id: sessionId, thread_name: '整理周末书单', updated_at: '2024-01-10T13:30:00.000Z' },
    ]));

    assert.equal((await readTitleIndex(join(root, 'session_index.jsonl'))).get(sessionId), '整理周末书单');

    const adapter = new CodexAdapter();
    const workspaces = await adapter.listWorkspaces([join(root, 'sessions')]);
    assert.equal(workspaces.length, 1);
    const sessions = await adapter.listSessions(workspaces[0]!);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]!.title, '整理周末书单');

    const canonical = await adapter.readSession({
      agentId: adapter.id,
      sessionId: sessions[0]!.sessionId,
      sourcePath: sessions[0]!.sourcePath,
      workspacePath: workspaces[0]!.path,
    });
    assert.equal(canonical.title, '整理周末书单');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Codex catalog and cold import prefer the same profile database title over an index or prompt', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-title-codex-db-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionId = 'native-title';
  const adapter = new CodexAdapter();
  for (const [profile, name, indexName] of [
    ['one', 'Database-only name', undefined],
    ['two', 'Other profile name', 'Older index name'],
  ] as const) {
    const home = join(root, profile);
    await mkdir(join(home, 'sessions'), { recursive: true });
    const sourcePath = join(home, 'sessions/session.jsonl');
    await writeFile(sourcePath, jsonl([
      { type: 'session_meta', payload: { id: sessionId, cwd: '/tmp/project' } },
      { type: 'event_msg', payload: { type: 'user_message', message: 'Initial prompt' } },
    ]));
    if (indexName) await writeFile(join(home, 'session_index.jsonl'), jsonl([{ id: sessionId, thread_name: indexName }]));
    const db = new DatabaseSync(join(home, 'state_5.sqlite'));
    try {
      db.exec('CREATE TABLE threads (id TEXT, title TEXT, updated_at INTEGER)');
      db.prepare('INSERT INTO threads VALUES (?, ?, ?)').run(sessionId, name, 1);
    } finally { db.close(); }
    const { sessions } = await adapter.discoverLocal([home]);
    assert.equal(sessions[0]?.title, name);
    assert.equal((await adapter.readSession(sessions[0]!)).title, name);
    assert.equal((await new CodexAdapter().readSession({ agentId: 'codex', sessionId, sourcePath })).title, name);
  }
});

test('index rename history keeps the newest thread_name per session', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-title-rename-'));
  try {
    const threadId = '00000000-0000-7000-8000-000000000011';
    await writeFile(join(root, 'session_index.jsonl'), jsonl([
      { id: threadId, thread_name: '整理周末书单', updated_at: '2024-01-01T09:00:00.000Z' },
      { id: threadId, thread_name: '读书会选书计划', updated_at: '2024-01-02T09:00:00.000Z' },
    ]));
    const titles = await readTitleIndex(join(root, 'session_index.jsonl'));
    assert.equal(titles.get(threadId), '读书会选书计划');

    // Appended rename without a timestamp still wins because order is append order.
    await writeFile(join(root, 'session_index.jsonl'), jsonl([
      { id: threadId, thread_name: '初版书单' },
      { id: threadId, thread_name: '六月书单' },
    ]));
    const rewritten = await readTitleIndex(join(root, 'session_index.jsonl'));
    assert.equal(rewritten.get(threadId), '六月书单');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Codex continuation segments collapse into one thread while import merges them in order', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-title-thread-'));
  try {
    const threadId = '00000000-0000-7000-8000-000000000011';
    const meta = (at: string) => ({ timestamp: at, type: 'session_meta', payload: { id: threadId, cwd: '/tmp/thread' } });
    const user = (at: string, text: string) => ({ timestamp: at, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
    const first = join(root, '2024', '01', '10', `rollout-2024-01-10T10-00-00-${threadId}.jsonl`);
    const second = join(root, '2024', '01', '11', `rollout-2024-01-11T10-00-00-${threadId}_00000000-0000-7000-8000-000000000012.jsonl`);
    await mkdir(join(root, '2024', '01', '10'), { recursive: true });
    await mkdir(join(root, '2024', '01', '11'), { recursive: true });
    await writeFile(first, jsonl([meta('2024-01-10T10:00:00.000Z'), user('2024-01-10T10:00:01.000Z', '列出本周候选书目')]));
    await writeFile(second, jsonl([meta('2024-01-11T10:00:00.000Z'), user('2024-01-11T10:00:01.000Z', '补上作者和页数')]));

    const adapter = new CodexAdapter();
    const workspaces = await adapter.listWorkspaces([root]);
    assert.equal(workspaces.length, 1);
    assert.equal(workspaces[0]!.sessionCount, 1);

    const sessions = await adapter.listSessions(workspaces[0]!);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]!.title, '列出本周候选书目');
    assert.equal(sessions[0]!.sourcePath, second);

    const canonical = await adapter.readSession({
      agentId: adapter.id,
      sessionId: threadId,
      sourcePath: sessions[0]!.sourcePath,
      workspacePath: workspaces[0]!.path,
    });
    assert.deepEqual(canonical.turns.map(t => t.userText), ['列出本周候选书目', '补上作者和页数']);
    assert.equal(canonical.title, '列出本周候选书目');
    assert.ok(canonical.warnings.some(w => w.includes('continuation segments')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Claude Code title records win over injected first prompts and fall back to the first real one', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-title-claude-'));
  try {
    const titled = join(root, 'titled');
    const untitled = join(root, 'untitled');
    await mkdir(titled, { recursive: true });
    await mkdir(untitled, { recursive: true });

    await writeFile(join(titled, 's1.jsonl'), jsonl([
      { type: 'user', sessionId: 's1', cwd: '/tmp/titled', timestamp: '2024-01-10T10:00:00.000Z', message: { role: 'user', content: '<in-app-browser-context source="ambient-ui-state">automatically generated' } },
      { type: 'user', sessionId: 's1', message: { role: 'user', content: '真实的第一句话' } },
      { type: 'ai-title', aiTitle: '修复重试退避', sessionId: 's1' },
    ]));

    await writeFile(join(untitled, 's2.jsonl'), jsonl([
      { type: 'user', sessionId: 's2', cwd: '/tmp/untitled', timestamp: '2024-01-10T11:00:00.000Z', message: { role: 'user', content: '<system-reminder>环境信息</system-reminder>' } },
      { type: 'user', sessionId: 's2', message: { role: 'user', content: '把上传目录改成可配置的' } },
    ]));

    const adapter = new ClaudeCodeAdapter();
    const sessions = (await adapter.listSessions({
      agentId: adapter.id,
      id: 'titled',
      path: '/tmp/titled',
      displayName: 'titled',
      sourceRoot: titled,
      existsOnDisk: true,
      sessionCount: 1,
      lastActiveAt: 0,
    }))!;
    assert.equal(sessions[0]!.title, '修复重试退避');

    const other = await adapter.listSessions({
      agentId: adapter.id,
      id: 'untitled',
      path: '/tmp/untitled',
      displayName: 'untitled',
      sourceRoot: untitled,
      existsOnDisk: true,
      sessionCount: 1,
      lastActiveAt: 0,
    });
    assert.equal(other[0]!.title, '把上传目录改成可配置的');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
