import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CopilotCliAdapter } from '../src/adapters/copilot-cli.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const event = (id: string, type: string, data: object) => ({ id, type, data, timestamp: '2026-11-25T08:00:00Z' });
const start = (sessionId: string) => event('start', 'session.start', { sessionId, context: { cwd: '/project' } });
const prompt = (content: string) => event('prompt', 'user.message', { content });
const put = (path: string, ...rows: object[]) => writeFile(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');

test('Copilot CLI discovers flat histories and prefers the directory representation only within the same profile', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'copilot-layouts-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const one = join(root, 'one', 'session-state'), two = join(root, 'two', 'session-state');
  await mkdir(join(one, 'shared'), { recursive: true });
  await mkdir(two, { recursive: true });
  const current = join(one, 'shared', 'events.jsonl');
  const other = join(two, 'shared.jsonl');
  await put(join(one, 'shared.jsonl'), start('shared'), prompt('Legacy duplicate'));
  await put(current, start('shared'), prompt('Directory history'));
  await put(other, start('shared'), prompt('Independent profile history'));
  await put(join(one, 'foreign.jsonl'), start('other'), prompt('Mismatched scope'));
  const adapter = new CopilotCliAdapter();
  const { sessions } = await adapter.discoverLocal([join(root, 'one'), two]);
  assert.deepEqual(sessions.map(s => s.sourcePath).sort(), [current, other].sort());
  const selected = sessions.find(s => s.sourcePath === other)!;
  assert.equal(selected.sourceProfile, join(root, 'two'));
  const cold = new CopilotCliAdapter();
  assert.deepEqual((await cold.readSession(selected)).turns.map(t => t.userText), ['Independent profile history']);
  await assert.rejects(cold.readSession({ ...selected, sourcePath: current }), /profile/i);
  await assert.rejects(cold.readSession({ ...selected, sourcePath: join(one, 'foreign.jsonl'), sessionId: 'other', sourceProfile: undefined }), /identity/i);
});

test('Copilot CLI uses verified workspace YAML names in catalog and cold read, and fingerprints renames', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'copilot-name-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'session-state', 'named'), path = join(dir, 'events.jsonl'), workspace = join(dir, 'workspace.yaml');
  await mkdir(dir, { recursive: true });
  const recorded = event('title', 'session.title_changed', { title: 'Recorded event name' });
  await put(path, start('named'), prompt('First question'), recorded);
  await writeFile(workspace, 'id: named\nname: "Renamed: review #1"\nuser_named: true\n');
  const adapter = new CopilotCliAdapter();
  const [ref] = (await adapter.discoverLocal([root])).sessions;
  assert.equal(ref?.title, 'Renamed: review #1');
  const cold = new CopilotCliAdapter(), initial = await cold.readSession(ref!);
  assert.equal(initial.title, ref?.title);
  await writeFile(workspace, 'id: named\nname: "Renamed again"\n');
  const renamed = await cold.readSession(ref!);
  assert.equal(renamed.title, 'Renamed again');
  assert.notEqual(renamed.sourceHash, initial.sourceHash);
  assert.deepEqual(renamed.turns, initial.turns);
  const link = event('link', 'session.journal_link', { previousFile: 'events.1.jsonl', sessionId: 'named', version: 1 });
  await put(join(dir, 'events.1.jsonl'), start('named'), event('old-prompt', 'user.message', { content: 'Previous segment' }));
  await put(path, link, prompt('First question'), recorded);
  const [linked] = (await adapter.discoverLocal([root])).sessions;
  assert.equal(linked?.title, 'Renamed again');
  assert.equal((await cold.readSession(linked!)).title, linked?.title);
  await put(path, start('named'), prompt('First question'), recorded);
  await writeFile(workspace, 'id: another-session\nname: Wrong name\n');
  assert.equal((await cold.readSession(ref!)).title, 'Recorded event name');
  await writeFile(workspace, 'id: named\nname: One\nname: Two\n');
  assert.equal((await cold.readSession(ref!)).title, 'Recorded event name');
  await rm(workspace);
  const foreign = join(root, 'foreign.yaml');
  await writeFile(foreign, 'id: named\nname: Linked title\n');
  await symlink(foreign, workspace);
  assert.equal((await cold.readSession(ref!)).title, 'Recorded event name');
});

test('Copilot CLI archives the pinned public flat event fixture',
  { skip: !process.env.COPILOT_CLI_PUBLIC_FIXTURE }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'copilot-public-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const dir = join(root, 'session-state'), path = join(dir, 'tool-test.jsonl');
    await mkdir(dir);
    await copyFile(process.env.COPILOT_CLI_PUBLIC_FIXTURE!, path);
    const adapter = new CopilotCliAdapter();
    const [ref] = (await adapter.discoverLocal([root])).sessions;
    assert.equal(ref?.sessionId, 'tool-test');
    const source = await new CopilotCliAdapter().readSession(ref!);
    const calls = source.turns.flatMap(turn => turn.steps.flatMap(step => step.toolCalls));
    assert.ok(calls.some(call => call.resultText));
    const { header, events, manifest } = compileToDshV4(source, {
      mode: 'full-fidelity', sessionId: 'copilot-public', cwd: root, budget: { nativeMaxTokens: 512 },
    });
    validateDshV4Events(header, events);
    assert.equal(manifest.coverage.observedTurns, source.turns.length);
    assert.ok(manifest.activeContext.estimatedTokens <= 512);
  });
