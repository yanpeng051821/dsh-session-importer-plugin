import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const agentId = 'aider-desk', id = 'task-1', time = '2026-12-03T00:00:00Z';
const adapter = () => {
  const a = new AdapterRegistry().get(agentId);
  assert.ok(a?.discoverLocal);
  return { discover: a.discoverLocal.bind(a), detect: a.detect.bind(a), read: a.readSession.bind(a) };
};
async function setup(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-aider-desk-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const project = join(dir, 'project'), task = join(project, '.aider-desk', 'tasks', id);
  const sourcePath = join(task, 'context.json'), settings = join(task, 'settings.json');
  await mkdir(task, { recursive: true });
  await put(settings, { id, name: 'Native task name', baseDir: project, createdAt: time, updatedAt: time, archived: true,
    worktree: { path: join(task, 'worktree') }, parentId: 'parent-task' });
  return { dir, project, task, sourcePath, settings };
}
const msg = (id: string, role: string, content: unknown) => ({ id, role, content, timestamp: Date.parse(time) });
const log = (checkpointId: string) => ({ ...msg('compact-log', 'log', 'PRIVATE_LOG'),
  level: 'info', actions: [{ id: 'undoContextChange', data: { checkpointId } }] });
const context = (...contextMessages: object[]) => ({ version: 2, contextMessages, contextFiles: [{ path: '/PRIVATE_FILE' }] });
async function put(path: string, value: unknown) { await writeFile(path, JSON.stringify(value)); }

test('AiderDesk restores a referenced pre-compaction archive independently of its durable continuation', async t => {
  const { dir, project, task, sourcePath } = await setup(t);
  const first = msg('u1', 'user', 'First request'), large = 'ARCHIVED_REPLY '.repeat(14000);
  const original = msg('a1', 'assistant', large), question = msg('u2', 'user', 'Follow-up request');
  const tool = msg('a2', 'assistant', [{ type: 'tool-call', toolCallId: 'c1', toolName: 'read_file', input: { path: 'index.ts' } },
    { type: 'reasoning', text: 'PRIVATE_REASONING' }]);
  const result = msg('r2', 'tool', [{ type: 'tool-result', toolCallId: 'c1', toolName: 'read_file', output: { type: 'error-text', value: 'File not found' } }]);
  const checkpoint = join(task, 'context.pre-compaction.001.json');
  await put(checkpoint, context(first, original));
  await put(join(task, 'context.pre-compaction.002.json'), context(msg('u3', 'user', 'UNREFERENCED_BACKUP')));
  await put(sourcePath, context(first, msg('summary', 'assistant', 'Compact summary'), log(basename(checkpoint)),
    question, tool, result, msg('a3', 'assistant', 'Final answer')));
  const before = await readFile(sourcePath), a = adapter();
  assert.ok((await a.detect([project])).roots.includes(project));
  const { sessions } = await a.discover([project, sourcePath]);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]?.title, 'Native task name');
  assert.equal(sessions[0]?.project?.path, project);
  assert.equal(sessions[0]?.workspacePath, join(task, 'worktree'));
  assert.equal(sessions[0]?.parentSessionId, 'parent-task');
  assert.equal(sessions[0]?.archived, true);
  const source = await adapter().read(sessions[0]!);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['First request', 'Follow-up request']);
  assert.equal(source.turns[0]?.steps[0]?.assistantText, large);
  assert.equal(source.turns[1]?.steps[0]?.toolCalls[0]?.resultText, 'File not found');
  assert.equal(source.turns[1]?.steps[0]?.toolCalls[0]?.isError, true);
  assert.doesNotMatch(JSON.stringify(source.turns), /Compact summary/);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_|UNREFERENCED_BACKUP/);
  assert.match(JSON.stringify(source.activeContext), /Compact summary.*Follow-up request.*File not found/);
  const compiled = compileToDshV4(source, { sessionId: 'target', cwd: dir, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.activeContext.kind, 'native-resume');
  assert.equal(compiled.manifest.coverage.observedTurns, 2);
  if (process.env.DSH_SESSION_MODULE) {
    const { Session } = await import(process.env.DSH_SESSION_MODULE);
    const restored = JSON.stringify(new Session(compiled.header.id, compiled.events, compiled.header, 'restore').deriveMessages());
    assert.match(restored, /Compact summary.*Final answer/);
    assert.doesNotMatch(restored, /ARCHIVED_REPLY/);
  }
  assert.deepEqual(await readFile(sourcePath), before);
  await put(checkpoint, context(first, msg('a1', 'assistant', 'Revised old reply')));
  assert.notEqual((await a.read(sessions[0]!)).sourceHash, source.sourceHash);
});

test('AiderDesk does not use foreign or unanchored backups and refuses non-matching task identity', async t => {
  const { project, task, sourcePath, settings } = await setup(t), a = adapter();
  const ref = { agentId, sessionId: id, sourcePath };
  const backup = 'context.pre-compaction.004.json';
  await put(join(task, backup), context(msg('wrong', 'user', 'UNANCHORED_BACKUP')));
  await put(sourcePath, context(msg('u1', 'user', 'Current text'), msg('a1', 'assistant', 'Current reply'), log(backup)));
  const source = await a.read(ref);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Current text']);
  assert.doesNotMatch(JSON.stringify(source), /UNANCHORED_BACKUP/);
  assert.match(source.warnings.join(' '), /checkpoint/i);
  await put(sourcePath, context(msg('u1', 'user', 'Current text'), log('../context.json')));
  assert.doesNotMatch(JSON.stringify(await a.read(ref)), /PRIVATE_LOG/);
  await put(settings, { id: 'not-this-task', baseDir: project, name: 'Foreign' });
  await assert.rejects(a.read(ref), /identity/i);
});

test('AiderDesk finds registered projects and previews an explicit context without transcript excerpts', async t => {
  const { dir, project, sourcePath } = await setup(t);
  const dataDir = join(dir, 'data');
  await mkdir(dataDir);
  await put(join(dataDir, 'config.json'), { openProjects: [{ baseDir: project, active: true }] });
  const oldDataDir = process.env.AIDER_DESK_DATA_DIR;
  process.env.AIDER_DESK_DATA_DIR = dataDir;
  t.after(() => {
    if (oldDataDir === undefined) delete process.env.AIDER_DESK_DATA_DIR;
    else process.env.AIDER_DESK_DATA_DIR = oldDataDir;
  });
  await put(sourcePath, context(msg('u1', 'user', 'PRIVATE_AIDERDESK_PREVIEW')));
  assert.deepEqual((await adapter().detect([])).roots, [project]);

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
  const preview = await post('preview', { ref: { agentId, sessionId: id, sourcePath } });
  assert.equal(preview.status, 200);
  const result = await preview.json();
  assert.equal(result.manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_AIDERDESK_PREVIEW/);
});
