import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { KiroIdeAdapter } from '../src/adapters/kiro-ide.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const agentId = 'kiro-ide', cwd = '/workspace/book', actionDir = '414d1636299d2b9e4ce7e17fb11f63e9';
const workspaceHash = createHash('sha256').update(cwd).digest('hex').slice(0, 32);
const messages = (role: string, content: unknown, executionId?: string) => ({ message: { role, content }, executionId });
const modern = (profile: string, id = 'session-a') => join(profile, 'workspace-sessions', 'encoded', `${id}.json`);
const selection = (sourcePath: string, sessionId = 'session-a') => ({ agentId, sourcePath, sessionId });
async function put(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value));
}
async function temp(t: { after(fn: () => Promise<void>): void }) {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'kiro-ide-')));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}
async function restore(compiled: ReturnType<typeof compileToDshV4>) {
  validateDshV4Events(compiled.header, compiled.events);
  const { DSH_CONTRACT_MODULE: contract, DSH_SESSION_MODULE: session, DSH_FORMAT_MODULE: format } = process.env;
  if (!contract || !session || !format) return;
  const sdk = { ...await import(contract), ...await import(session), ...await import(format) };
  const events = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
  sdk.assertReleasedV4Relationships({ header: compiled.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
  return JSON.stringify(new sdk.Session(compiled.header.id, events, compiled.header, 'restore').deriveMessages());
}

test('Kiro IDE groups indexed and legacy history by verified workspace, isolated from other profiles and Kiro CLI', async t => {
  const root = await temp(t), a = new KiroIdeAdapter(), p1 = join(root, 'p1'), p2 = join(root, 'p2');
  const first = modern(p1), legacy = join(p1, workspaceHash, 'legacy.chat');
  await put(first, { sessionId: 'session-a', title: 'Renamed live title', workspaceDirectory: cwd,
    history: [messages('user', 'First prompt')] });
  await put(modern(p2), { sessionId: 'session-a', title: 'Other profile', workspaceDirectory: cwd,
    history: [messages('user', 'Other prompt')] });
  await put(join(dirname(first), 'sessions.json'), [
    { sessionId: 'session-a', title: 'Old index title', workspaceDirectory: cwd, dateCreated: '2026-01-01T00:00:00Z' },
    { sessionId: 'missing', title: 'Not on disk', workspaceDirectory: cwd },
  ]);
  await put(legacy, { chat: [{ role: 'human', content: '# System Prompt\nPRIVATE_SYSTEM' },
    { role: 'bot', content: 'I will follow these instructions.' },
    { role: 'human', content: '<kiro-ide-message>Legacy question</kiro-ide-message>' },
    { role: 'bot', content: 'Legacy answer' }] });
  await put(join(p1, 'sessions', 'cli', 'other.jsonl'), { sessionId: 'other', history: [] });
  await put(join(p1, 'dev_data', 'not-history.chat'), { chat: [{ role: 'human', content: 'PRIVATE_TELEMETRY' }] });
  const found = await a.discoverLocal([p1, p2, first, dirname(first)]);
  assert.equal(found.sessions.length, 4);
  const ws = await a.listWorkspaces([p1, p2]);
  assert.equal(ws.length, 2);
  const group = await a.listSessions(ws.find(w => w.sessionCount === 3)!);
  assert.equal(group.length, 3);
  const current = group.find(s => s.sessionId === 'session-a')!;
  assert.equal(current.title, 'Renamed live title');
  assert.equal(current.createdAt, Date.parse('2026-01-01T00:00:00Z'));
  const missing = found.sessions.find(s => s.sessionId === 'missing')!;
  assert.equal(missing.bodyAvailable, false);
  await assert.rejects(a.readSession(missing), /No readable user turns/);
  const old = await a.readSession(group.find(s => s.sourcePath === legacy)!);
  assert.equal(old.sourceSessionId, `${workspaceHash}:legacy`);
  assert.equal(old.originalCwd, cwd);
  assert.equal(old.title, 'Legacy question');
  assert.equal(old.turns[0]?.steps[0]?.assistantText, 'Legacy answer');
});

test('Kiro IDE recovers only matching execution actions and binds their output to the revision', async t => {
  const root = await temp(t), path = modern(root), a = new KiroIdeAdapter();
  await put(path, { sessionId: 'session-a', workspaceDirectory: cwd, history: [
    messages('user', [{ type: 'text', text: 'Real request' }, { type: 'thinking', text: 'PRIVATE_REASONING' },
      { type: 'image', source: 'PRIVATE_IMAGE' }]),
    { ...messages('assistant', 'Fallback reply', 'exec-target'), promptLogs: [{ completion: 'PRIVATE_COMPLETION' }] },
    messages('tool', 'PRIVATE_UNBOUND_RESULT'),
  ] });
  const logDir = join(root, workspaceHash, actionDir), log = join(logDir, 'not-the-execution-id.json');
  const makeLog = (message: string) => ({ executionId: 'exec-target', actions: [
    { actionType: 'say', output: { message: 'Before edit' } },
    { actionId: 'edit-id', actionType: 'replace', input: { file: 'src/repo.ts', originalContent: 'PRIVATE_OLD' },
      output: { message } },
    { actionType: 'say', output: { message: 'After edit' } },
  ] });
  await put(log, makeLog('Saved file'));
  await put(join(logDir, 'different.json'), { executionId: 'wrong', actions: [{ actionType: 'say', output: { message: 'PRIVATE_OTHER' } }] });
  const before = await readFile(log), s = await a.readSession(selection(path));
  assert.equal(s.turns.length, 1);
  assert.deepEqual(s.turns[0]?.steps.map(step => step.assistantText), ['Before edit', '', 'After edit']);
  assert.equal(s.turns[0]?.steps[1]?.toolCalls[0]?.resultText, 'Saved file');
  assert.deepEqual(s.changedFiles, ['src/repo.ts']);
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE_|Fallback reply/);
  assert.deepEqual(await readFile(log), before);
  await restore(compileToDshV4(s, { sessionId: 'kiro-ide-tools', cwd, mode: 'full-fidelity' }));
  await put(log, makeLog('Updated saved evidence'));
  const revised = await a.readSession(selection(path));
  assert.notEqual(revised.sourceHash, s.sourceHash);
  await put(join(logDir, 'duplicate.json'), makeLog('Wrong duplicate'));
  const ambiguous = await a.readSession(selection(path));
  assert.equal(ambiguous.turns[0]?.steps[0]?.assistantText, 'Fallback reply');
  assert.equal(ambiguous.changedFiles.length, 0);
  assert.doesNotMatch(JSON.stringify(ambiguous), /Wrong duplicate|Updated saved evidence/);
});

test('Kiro IDE rejects mismatched metadata, linked storage, and wrong selections', async t => {
  const root = await temp(t), a = new KiroIdeAdapter(), path = modern(root);
  await put(path, { sessionId: 'different', workspaceDirectory: cwd, history: [messages('user', 'Prompt')] });
  const index = join(dirname(path), 'sessions.json');
  await put(index, [{ sessionId: 'session-a', workspaceDirectory: cwd }]);
  await assert.rejects(a.readSession(selection(path)), /Conflicting Kiro IDE session identity/);
  await put(path, { sessionId: 'session-a', workspaceDirectory: '/other', history: [messages('user', 'Prompt')] });
  await assert.rejects(a.readSession(selection(path)), /Conflicting Kiro IDE workspace identity/);
  await rm(index);
  await assert.rejects(a.readSession({ ...selection(path), sourceProfile: dirname(path) }), /Invalid Kiro IDE session reference/);
  const linked = modern(root, 'linked');
  await symlink(path, linked);
  await assert.rejects(a.readSession(selection(linked)), /must not be linked/);
  assert.equal((await a.discoverLocal([root])).sessions.length, 1);
});

test('Kiro IDE preserves separate native workspace buckets even with the same recorded directory', async t => {
  const root = await temp(t), a = new KiroIdeAdapter();
  for (const bucket of ['first', 'second']) {
    const dir = join(root, 'workspace-sessions', bucket);
    await put(join(dir, 'session-a.json'), { sessionId: 'session-a', workspaceDirectory: cwd,
      history: [messages('user', bucket)] });
    await put(join(dir, 'sessions.json'), [{ sessionId: 'session-a', workspaceDirectory: cwd }]);
  }
  await put(join(root, workspaceHash, 'old.chat'), { chat: [{ role: 'human', content: 'Legacy prompt' }] });
  const projects = await a.listWorkspaces([root]);
  assert.equal(projects.length, 3);
  assert.equal(new Set(projects.map(p => p.id)).size, 3);
  assert.ok(projects.every(p => p.sessionCount === 1));
});

test('Kiro IDE keeps the full observed archive while shrinking the continuation to a DSH input budget', async t => {
  const root = await temp(t), path = modern(root), a = new KiroIdeAdapter();
  await put(path, { sessionId: 'session-a', title: 'Named conversation', workspaceDirectory: cwd, history: [
    messages('user', 'Initial request'),
    messages('assistant', 'Older text. '.repeat(12_000)),
    messages('user', 'Latest request'),
    messages('assistant', 'Latest reply'),
  ] });
  const s = await a.readSession(selection(path));
  assert.equal(s.activeContext, undefined);
  const full = compileToDshV4(s, { sessionId: 'kiro-ide-budget', cwd, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  assert.equal(full.manifest.coverage.observedTurns, 2);
  assert.equal(full.manifest.activeContext.kind, 'bounded-history');
  assert.equal(full.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(full.manifest.activeContext.estimatedTokens <= 512);
  assert.match(JSON.stringify(full.events), /Older text/);
  const restored = await restore(full);
  if (restored !== undefined) {
    assert.match(restored, /Latest request.*Latest reply/);
    assert.doesNotMatch(restored, /(Older text\. ){400}/);
  }
});

test('Kiro IDE workbench accepts an explicit session and keeps preview excerpts private', async t => {
  const root = await temp(t), path = modern(root);
  await put(path, { sessionId: 'session-a', title: 'IDE session', history: [messages('user', 'PRIVATE_PROMPT')] });
  assert.ok(new AdapterRegistry().get(agentId) instanceof KiroIdeAdapter);
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const cleanup: (() => void | Promise<void>)[] = [];
  apply({
    connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    workspaceRegistry: { list: async () => [], create: async () => { throw Error('Unexpected workspace creation'); } },
    sessionPersistence: { create: async () => { throw Error('Unexpected session creation'); }, open: async () => { throw Error('Unexpected session access'); } },
    effect(fn) { const dispose = fn(); if (dispose) cleanup.push(dispose); },
  }, { directory: join(root, 'host') });
  t.after(async () => { for (const dispose of cleanup.reverse()) await dispose(); });
  async function request(endpoint: string, data?: object) {
    const url = new URL(`http://local/api/session-importer/${endpoint}`);
    const response = await routes.get(url.pathname)!.fetch(new Request(url, data && { method: 'POST', body: JSON.stringify(data) }));
    assert.equal(response.status, 200);
    return response.json();
  }
  await request('custom-roots', { agentId, path });
  const snapshot = await request('local-index?agent=kiro-ide');
  const ref = snapshot.sessions.find((r: { sourcePath: string }) => r.sourcePath === path);
  assert.equal(ref.title, 'IDE session');
  const view = await request('preview', { ref });
  assert.equal(view.manifest.coverage.observedTurns, 1);
  assert.equal(view.manifest.coverage.originalCompleteness, 'unknown');
  assert.doesNotMatch(JSON.stringify(view), /PRIVATE_PROMPT|previewTurns/);
});

test('Kiro IDE reads the public modern and legacy storage fixtures',
  { skip: !process.env.KIRO_IDE_PUBLIC_ROOT }, async () => {
    const a = new KiroIdeAdapter(), { sessions } = await a.discoverLocal([process.env.KIRO_IDE_PUBLIC_ROOT!]);
    assert.equal(sessions.length, 2);
    assert.equal(sessions.find(s => s.sessionId === 'new-session')?.title, 'New title');
    for (const row of sessions) {
      const s = await a.readSession(row);
      assert.equal(s.turns.length, 1);
      assert.equal(s.turns[0]?.steps[0]?.assistantText, row.sessionId === 'new-session' ? 'New IDE answer' : 'Old IDE answer');
      await restore(compileToDshV4(s, { sessionId: 'kiro-ide-public', cwd, mode: 'full-fidelity' }));
    }
  });
