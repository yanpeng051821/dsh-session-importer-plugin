import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import { compileToDshV4, previewDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

test('Claude Code lists validated local subagents as separate sessions and never folds their turns into the parent', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-subagents-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projects = join(root, 'projects'), project = join(projects, '-fixture');
  const parent = 'parent', agent = 'worker';
  const path = join(project, parent, 'subagents', `agent-${agent}.jsonl`);
  const mainPath = join(project, `${parent}.jsonl`);
  const put = async (file: string, ...rows: object[]) => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  };
  const user = (content: string, extra = {}) => ({ type: 'user', sessionId: parent, cwd: root, message: { content }, ...extra });
  const side = { agentId: agent, isSidechain: true };
  await put(mainPath, user('Main question'), user('EMBEDDED_CHILD_COPY', side));
  await put(path, user('Delegated task', side), {
    type: 'assistant', sessionId: parent, ...side, message: { content: 'Delegated reply' },
  });
  await writeFile(path.replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ description: 'Inspect the project', agentType: 'Explore' }));
  await put(join(dirname(path), 'agent-other.jsonl'), user('Foreign file', side));
  await symlink(path, join(dirname(path), 'agent-linked.jsonl'));
  const adapter = new ClaudeCodeAdapter(), { sessions } = await adapter.discoverLocal([projects]);
  assert.equal(sessions.length, 2);
  const selected = sessions.find(s => s.relation === 'subagent')!;
  assert.equal(selected.parentSessionId, parent);
  assert.equal(selected.sourcePath, path);
  assert.equal(selected.title, 'Inspect the project');
  const [workspace] = await adapter.listWorkspaces([projects]);
  assert.equal(workspace?.sessionCount, 2);
  assert.equal((await adapter.listSessions(workspace!)).find(s => s.sourcePath === path)?.sessionId, selected.sessionId);
  const before = await readFile(path);
  const source = await new ClaudeCodeAdapter().readSession(selected);
  assert.equal(source.sourceSessionId, selected.sessionId);
  assert.equal(source.parentSessionId, parent);
  assert.equal(source.activeContext, undefined);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Delegated task']);
  assert.equal(source.turns[0]?.steps[0]?.assistantText, 'Delegated reply');
  const options = { sessionId: 'offline-child', mode: 'full-fidelity', cwd: root, budget: { nativeMaxTokens: 512 } } as const;
  const { header, events, manifest } = compileToDshV4(source, options);
  validateDshV4Events(header, events);
  assert.deepEqual(manifest, previewDshV4(source, options));
  assert.equal(manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(events), /Main question|EMBEDDED_CHILD_COPY/);
  assert.deepEqual(await readFile(path), before);
  assert.deepEqual((await adapter.readSession(sessions.find(s => s.sessionId === parent)!)).turns.map(turn => turn.userText), ['Main question']);
  await put(path, user('Delegated task', side), user('Unrelated record', { ...side, sessionId: 'other' }));
  await assert.rejects(adapter.readSession(selected), /Claude.*subagent.*identity/i);
});

test('Claude Code discovers retained subagent transcripts without borrowing a parent from another project', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-retained-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projects = join(root, 'projects');
  const retained = join(projects, 'retained');
  const indexed = join(projects, 'indexed');
  const other = join(projects, 'other');
  const put = async (path: string, rows: object[]) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  };
  const childId = 'parent:agent-worker';
  const child = (project: string) => join(project, 'parent', 'subagents', 'agent-worker.jsonl');
  const user = (content: string, extras = {}) => ({ type: 'user', sessionId: 'parent', message: { content }, ...extras });
  const worker = { agentId: 'worker', isSidechain: true };
  await put(child(retained), [user('Retained task', worker)]);
  await put(child(indexed), [user('Indexed task', worker)]);
  await put(join(other, 'parent.jsonl'), [user('Main task', { cwd: join(root, 'different-project') })]);
  await put(child(other), [user('Other project task', worker)]);
  const indexedPath = join(root, 'indexed-project');
  await writeFile(join(indexed, 'sessions-index.json'), JSON.stringify({
    entries: [{ sessionId: 'parent', projectPath: indexedPath, summary: 'Index only' }],
  }));

  const adapter = new ClaudeCodeAdapter();
  const { sessions } = await adapter.discoverLocal([projects]);
  const children = sessions.filter(s => s.sessionId === childId);
  assert.equal(children.length, 3);
  const orphan = children.find(s => s.sourcePath === child(retained))!;
  assert.equal(orphan.relation, 'subagent');
  assert.equal(orphan.parentSessionId, 'parent');
  assert.equal(orphan.sourceProfile, retained);
  assert.equal(orphan.project?.displayName, 'retained');
  assert.equal(orphan.bodyAvailable, true);
  assert.equal(sessions.filter(s => s.sessionId === 'parent').length, 2);
  const metadata = sessions.find(s => s.title === 'Index only')!;
  assert.equal(metadata.bodyAvailable, false);
  assert.equal(metadata.sourcePath, '');
  assert.equal(children.find(s => s.sourcePath === child(indexed))?.project?.id, metadata.project?.id);
  assert.equal(children.find(s => s.sourcePath === child(indexed))?.project?.path, indexedPath);
  const workspace = (await adapter.listWorkspaces([projects])).find(ws => ws.sourceRoot === retained)!;
  assert.equal(workspace.sessionCount, 1);
  assert.deepEqual((await adapter.listSessions(workspace)).map(s => s.sessionId), [childId]);
  const cold = new ClaudeCodeAdapter();
  assert.deepEqual((await cold.readSession(orphan)).turns.map(turn => turn.userText), ['Retained task']);
  await assert.rejects(cold.readSession({ ...orphan, sourcePath: child(other) }), /selection identity changed/);
});

test('Claude Code cold read does not treat unsupported nested subagent layouts as main sessions', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-nested-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const path = join(project, 'parent', 'subagents', 'workflows', 'job', 'unknown', 'agent-worker.jsonl');
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ type: 'user', sessionId: 'parent', message: { content: 'Not a main session' } }) + '\n');
  const adapter = new ClaudeCodeAdapter();
  assert.deepEqual((await adapter.discoverLocal([root])).sessions, []);
  await assert.rejects(adapter.readSession({ agentId: adapter.id, sessionId: 'parent', sourcePath: path }), /unsupported.*subagent/i);
});

test('Claude Code keeps workflow dispatches separate from direct children and from one another', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-workflow-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const dir = join(project, 'parent', 'subagents');
  const workflows = join(dir, 'workflows');
  const write = async (directory: string, text: string, agentId = 'worker') => {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'agent-worker.jsonl'), JSON.stringify({
      type: 'user', sessionId: 'parent', agentId, isSidechain: true, message: { content: text },
    }) + '\n');
  };
  await write(dir, 'Direct child');
  await write(join(workflows, 'review'), 'Review task');
  await write(join(workflows, 'verify'), 'Verify task');
  await write(join(workflows, 'invalid'), 'Foreign identity', 'foreign');
  await symlink(join(workflows, 'review'), join(workflows, 'linked'));
  await writeFile(join(workflows, 'review', 'agent-worker.meta.json'), JSON.stringify({ description: 'Review output' }));

  const adapter = new ClaudeCodeAdapter();
  const { sessions } = await adapter.discoverLocal([root]);
  assert.deepEqual(sessions.map(s => s.sessionId).sort(),
    ['parent:agent-worker', 'parent:workflow-review:agent-worker', 'parent:workflow-verify:agent-worker']);
  assert.ok(sessions.every(s => s.parentSessionId === 'parent' && s.sourceProfile === project && s.bodyAvailable));
  const cold = new ClaudeCodeAdapter();
  const review = sessions.find(s => s.sessionId === 'parent:workflow-review:agent-worker')!;
  assert.equal(review.title, 'Review output');
  const source = await cold.readSession(review);
  assert.equal(source.activeContext, undefined);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Review task']);
  await assert.rejects(cold.readSession({
    ...review, sourcePath: join(workflows, 'verify', 'agent-worker.jsonl'),
  }), /selection identity changed/);
  await assert.rejects(cold.readSession({
    ...review, sessionId: 'parent:workflow-linked:agent-worker', sourcePath: join(workflows, 'linked', 'agent-worker.jsonl'),
  }), /regular transcript inside its project/);
});

test('Claude Code cold read refuses a symlinked subagent project', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-project-link-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'project'), link = join(root, 'alias');
  const path = join(project, 'parent', 'subagents', 'agent-worker.jsonl');
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({
    type: 'user', sessionId: 'parent', agentId: 'worker', isSidechain: true, message: { content: 'Delegated task' },
  }) + '\n');
  await symlink(project, link);
  const adapter = new ClaudeCodeAdapter();
  await assert.rejects(adapter.readSession({
    agentId: adapter.id, sessionId: 'parent:agent-worker', sourceProfile: link,
    sourcePath: join(link, 'parent', 'subagents', 'agent-worker.jsonl'),
  }), /regular transcript inside its project/);
});

test('Claude Code subagent full-fidelity archive keeps distant turns outside the bounded DSH continuation', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-child-budget-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'project', 'parent', 'subagents', 'agent-worker.jsonl');
  const id = { sessionId: 'parent', agentId: 'worker', isSidechain: true };
  const question = (content: string) => ({ ...id, type: 'user', message: { content } });
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, [question('Initial delegated goal'), question(`ARCHIVE_EVIDENCE ${'old detail '.repeat(5_000)}`),
    question('Latest delegated question')].map(row => JSON.stringify(row)).join('\n') + '\n');
  const adapter = new ClaudeCodeAdapter();
  const source = await adapter.readSession({ agentId: adapter.id, sessionId: 'parent:agent-worker', sourcePath: path });
  assert.equal(source.activeContext, undefined);
  const { header, events, manifest } = compileToDshV4(source, {
    sessionId: 'budgeted-child', mode: 'full-fidelity', cwd: root, budget: { nativeMaxTokens: 512 },
  });
  validateDshV4Events(header, events);
  assert.equal(manifest.coverage.observedTurns, 3);
  assert.equal(manifest.coverage.importedSpan, 'all-observed');
  assert.equal(manifest.activeContext.kind, 'bounded-history');
  assert.equal(manifest.activeContext.excerptFrom, 'archive');
  assert.ok(manifest.activeContext.estimatedTokens <= 512);
  assert.match(JSON.stringify(events), /ARCHIVE_EVIDENCE/);

  const { DSH_CONTRACT_MODULE, DSH_SESSION_MODULE, DSH_FORMAT_MODULE } = process.env;
  if (DSH_CONTRACT_MODULE && DSH_SESSION_MODULE && DSH_FORMAT_MODULE) {
    const sdk = { ...await import(DSH_CONTRACT_MODULE), ...await import(DSH_SESSION_MODULE), ...await import(DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(header, JSON.parse(JSON.stringify(events)));
    sdk.assertReleasedV4Relationships({ header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const input = JSON.stringify(new sdk.Session(header.id, stored, header, 'restore').deriveMessages());
    assert.match(input, /Latest delegated question/);
    assert.doesNotMatch(input, /ARCHIVE_EVIDENCE/);
  }
});

test('Claude Code reads the pinned public subagent transcript and uses its sidecar title',
  { skip: !process.env.CLAUDE_SUBAGENT_PUBLIC_ROOT }, async () => {
    const root = process.env.CLAUDE_SUBAGENT_PUBLIC_ROOT!;
    const adapter = new ClaudeCodeAdapter();
    const { sessions } = await adapter.discoverLocal([root]);
    const child = sessions.find(session => session.sessionId === 'valid_session:agent-meta')!;
    assert.ok(child);
    assert.equal(child.parentSessionId, 'valid_session');
    assert.equal(child.title, 'Audit auth handler');
    assert.equal(child.agentLabel, 'general-purpose');
    const canonical = await new ClaudeCodeAdapter().readSession(child);
    assert.equal(canonical.activeContext, undefined);
    assert.deepEqual(canonical.turns.map(turn => turn.userText), ['Audit the auth handler']);
    assert.equal(canonical.turns[0]?.steps[0]?.assistantText, 'Checked auth.ts.');
  });
