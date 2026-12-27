import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AiderAdapter } from '../src/adapters/aider.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

test('Aider separates launches, preserves public Markdown and budgets DSH continuation', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'aider-project-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'project'), otherProject = join(root, 'other');
  await Promise.all([mkdir(project), mkdir(otherProject)]);
  const path = join(project, '.aider.chat.history.md'), other = join(otherProject, '.aider.chat.history.md');
  const header = '# aider chat started at 2025-01-02 03:04:05';
  const first = [
    '', header, '', '> Aider v0.86.0  ', '> PRIVATE_TERMINAL_OUTPUT', 'private tool continuation  ', '',
    '#### Old prompt  ', '#### second line  ', '', '# Public heading', '', '```markdown',
    '#### This is not a prompt  ', header, '> This is quoted code', '```', '',
  ].join('\r\n');
  const second = ['', header, '', '#### New prompt  ', '', 'New answer '.repeat(3000), ''].join('\r\n');
  await Promise.all([writeFile(path, first + second), writeFile(other, `${header}\n\n> Startup only  \n`)]);
  const adapter = new AiderAdapter();
  const roots = (await adapter.detect([project, path, otherProject])).roots;
  const sessions = (await adapter.discoverLocal(roots.filter(p => p.startsWith(root)))).sessions;
  assert.equal(sessions.length, 2);
  assert.notEqual(sessions[0]!.sessionId, sessions[1]!.sessionId);
  assert.equal(sessions[0]!.project?.path, project);
  assert.equal(sessions[0]!.projectSource, 'fallback');
  assert.equal(sessions[0]!.workspacePath, undefined);
  const [workspace] = await adapter.listWorkspaces([project, otherProject]);
  assert.equal(workspace?.sessionCount, 2);
  assert.deepEqual(new Set((await adapter.listSessions(workspace!)).map(row => row.sessionId)),
    new Set(sessions.map(row => row.sessionId)));
  assert.equal(new AdapterRegistry().get('aider')?.storageKind, 'markdown');

  const older = await new AiderAdapter().readSession(sessions[0]!);
  assert.deepEqual(older.turns.map(turn => turn.userText), ['Old prompt\nsecond line']);
  assert.match(older.turns[0]!.steps[0]!.assistantText!, /# Public heading\n\n```markdown\n#### This is not a prompt/);
  assert.doesNotMatch(JSON.stringify(older.turns), /PRIVATE_TERMINAL_OUTPUT|private tool continuation|New prompt/);
  const source = await new AiderAdapter().readSession(sessions[1]!);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['New prompt']);
  assert.equal(source.activeContext, undefined);
  const compiled = compileToDshV4(source, { sessionId: 'imported-aider-launch', cwd: project, mode: 'full-fidelity',
    budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.coverage.originalCompleteness, 'unknown');
  assert.equal(compiled.manifest.coverage.observedTurns, 1);
  assert.equal(compiled.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
    sdk.assertReleasedV4Relationships({ header: compiled.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const messages = new sdk.Session(compiled.header.id, stored, compiled.header, 'restore').deriveMessages();
    assert.match(JSON.stringify(messages), /New prompt/);
    assert.doesNotMatch(JSON.stringify(messages), /Old prompt|PRIVATE_TERMINAL_OUTPUT/);
  }
  assert.equal(await readFile(path, 'utf8'), first + second);
  const third = `\r\n${header}\r\n\r\n#### Another launch  \r\n`;
  await writeFile(path, first + second + third);
  assert.equal((await adapter.readSession(sessions[1]!)).sourceHash, source.sourceHash);
  assert.equal((await adapter.discoverLocal([project])).sessions.length, 3);
  await writeFile(path, first + second.replace('New answer', 'Updated answer'));
  assert.equal((await adapter.readSession(sessions[0]!)).sourceHash, older.sourceHash);
  assert.notEqual((await adapter.readSession(sessions[1]!)).sourceHash, source.sourceHash);
  await assert.rejects(adapter.readSession({ ...sessions[0]!, sessionId: 'nonexistent' }), /identity changed/);
});

test('workbench accepts an Aider project history file without exposing the transcript in preview', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'aider-workbench-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'archive.md');
  await writeFile(path, '# aider chat started at 2025-01-02 03:04:05\n\n#### PRIVATE_AIDER_PROMPT  \n\nPRIVATE_AIDER_ANSWER\n');
  t.mock.method(AdapterRegistry.prototype, 'list', () => [new AiderAdapter()]);
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const disposers: Array<() => void | Promise<void>> = [];
  apply({ connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    workspaceRegistry: { list: async () => [], create: async () => { throw Error('Not part of preview'); } },
    sessionPersistence: { create: async () => { throw Error('Not part of preview'); }, open: async () => { throw Error('Not part of preview'); } },
    effect(fn) { const dispose = fn(); if (dispose) disposers.push(dispose); } }, { directory: join(root, 'host') });
  t.after(async () => { for (const dispose of disposers) await dispose(); });
  async function request(endpoint: string, body?: object) {
    const url = new URL(`http://local/api/session-importer/${endpoint}`);
    const response = await routes.get(url.pathname)!.fetch(new Request(url, body && { method: 'POST', body: JSON.stringify(body) }));
    assert.equal(response.status, 200);
    return response.json();
  }
  await request('custom-roots', { agentId: 'aider', path });
  const { sessions } = await request('local-index?agent=aider');
  const ref = sessions.find((row: { sourcePath: string }) => row.sourcePath === path);
  assert.ok(ref);
  const preview = await request('preview', { ref });
  assert.equal(preview.manifest.coverage.mode, 'full-fidelity');
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_AIDER_/);
});

test('Aider only discovers default project logs and explicit Markdown archives', async t => {
  const root = await mkdtemp(join(tmpdir(), 'aider-export-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const backup = join(root, 'history-export.md'), notes = join(root, 'notes.md');
  await Promise.all([writeFile(backup, '#### Legacy prompt  \n\nLegacy answer.\n'),
    writeFile(notes, '#### Just a Markdown heading\n\nNot chat history.\n')]);
  const adapter = new AiderAdapter();
  assert.deepEqual((await adapter.discoverLocal([root])).sessions, []);
  const { sessions } = await adapter.discoverLocal([notes, backup]);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]!.sourcePath, backup);
  assert.deepEqual((await adapter.readSession(sessions[0]!)).turns.map(turn => turn.userText), ['Legacy prompt']);
});
