import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const localId = 'local_50000000-0000-4000-8000-000000000001';
const cli = 'c0000000-0000-4000-8000-000000000001';
const date = '2026-03-01T10:00:00Z', folder = '/work/attached';
const jsonl = (...rows: object[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const msg = (type: string, uuid: string, parentUuid: string | null, content: unknown, extra: object = {}) =>
  ({ type, uuid, parentUuid, sessionId: cli, cwd: '/sessions/vm', timestamp: date, message: { role: type, content }, ...extra });
const adapter = () => {
  const found = new AdapterRegistry().get('cowork');
  assert.ok(found?.discoverLocal, 'Cowork must be independently registered');
  return { discoverLocal: found.discoverLocal.bind(found), listWorkspaces: found.listWorkspaces.bind(found), readSession: found.readSession.bind(found) };
};
async function temp(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-cowork-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function put(path: string, content: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  return path;
}
async function fixture(root: string, title = 'Desktop title', workspace = 'ws') {
  const sessionDir = join(root, 'org', workspace, localId), meta = sessionDir + '.json';
  const project = join(sessionDir, '.claude', 'projects', '-sessions-vm');
  const writeMeta = (value: string) => put(meta, JSON.stringify({ sessionId: localId, cliSessionId: cli,
    title: value, userSelectedFolders: [folder], createdAt: Date.parse(date) }));
  await writeMeta(title);
  return { meta, project, writeMeta, main: join(project, `${cli}.jsonl`),
    child: join(project, cli, 'subagents', 'agent-0000000000000001.jsonl') };
}

test('Cowork uses Desktop identity, title and attached folders, with separate subagent histories', async t => {
  const root = await temp(t), f = await fixture(root), g = await fixture(root, '', 'second');
  await put(f.main, jsonl(msg('user', 'main', null, 'Primary prompt'), msg('assistant', 'reply', 'main', 'Primary reply')));
  await put(f.child, jsonl(msg('user', 'child', null, 'Child task', { isSidechain: true })));
  await put(g.main, jsonl({ type: 'ai-title', sessionId: cli, aiTitle: 'AI title' }, msg('user', 'second', null, 'Second prompt')));
  const a = adapter();
  const { sessions } = await a.discoverLocal([root, f.meta, f.main]);
  assert.equal(sessions.length, 3);
  const main = sessions.find(s => s.sourcePath === f.main)!;
  const child = sessions.find(s => s.sourcePath === f.child)!;
  assert.equal(main.sessionId, localId);
  assert.equal(main.title, 'Desktop title');
  assert.equal(main.project?.path, folder);
  assert.equal(child.parentSessionId, localId);
  assert.equal(child.relation, 'subagent');
  assert.equal(sessions.find(s => s.sourcePath === g.main)?.title, 'AI title');
  assert.equal((await a.listWorkspaces([root])).length, 2);
  const source = await adapter().readSession(main);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Primary prompt']);
  const childSource = await adapter().readSession(child);
  assert.equal(childSource.parentSessionId, localId);
  assert.deepEqual(childSource.turns.map(turn => turn.userText), ['Child task']);
  await f.writeMeta('Renamed Desktop title');
  const renamed = await adapter().readSession(main);
  assert.equal(renamed.title, 'Renamed Desktop title');
  assert.notEqual(renamed.sourceHash, source.sourceHash);
});

test('Cowork archives the public branch and bounds continuation without importing wrapper state', async t => {
  const root = await temp(t), f = await fixture(root), a = adapter();
  const saved = jsonl(msg('user', 'u', null, 'First prompt'),
    msg('assistant', 'abandoned', 'u', 'PRIVATE_ABANDONED'),
    msg('assistant', 'call', 'u', [{ type: 'thinking', thinking: 'PRIVATE_THINKING' },
      { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: '/work/attached/input.txt' } }]),
    msg('user', 'tool', 'call', [{ type: 'tool_result', tool_use_id: 'tool-1', content: [{ type: 'text', text: 'Tool output' }] }]),
    msg('user', 'summary', 'tool', 'PRIVATE_SUMMARY', { isCompactSummary: true }),
    msg('user', 'next', 'summary', [{ type: 'text', text: '<system-reminder>PRIVATE_SYSTEM</system-reminder>' }, { type: 'text', text: 'Final prompt' }]),
    msg('assistant', 'answer', 'next', 'Recent answer '.repeat(6400)),
    msg('assistant', 'sidechain', 'answer', 'PRIVATE_SIDECHAIN', { isSidechain: true }));
  await put(f.main, saved);
  const ref = (await a.discoverLocal([root])).sessions[0]!;
  const s = await a.readSession(ref);
  assert.deepEqual(s.turns.map(turn => turn.userText), ['First prompt', 'Final prompt']);
  assert.equal(s.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Tool output');
  assert.equal(s.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE_/);
  const c = compileToDshV4(s, { sessionId: 'cowork-dsh', cwd: folder, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(c.header, c.events);
  assert.equal(c.manifest.coverage.observedTurns, 2);
  assert.equal(c.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(c.manifest.activeContext.estimatedTokens <= 512);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(c.header, JSON.parse(JSON.stringify(c.events)));
    sdk.assertReleasedV4Relationships({ header: c.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const restored = JSON.stringify(new sdk.Session(c.header.id, stored, c.header, 'restore').deriveMessages());
    assert.match(restored, /Final prompt/);
    assert.doesNotMatch(restored, /PRIVATE_/);
    assert.ok(Buffer.byteLength(restored) < 6000);
  }
  assert.equal(await readFile(f.main, 'utf8'), saved);
});

test('Cowork does not import ambiguous, escaped, or identity-mismatched transcripts', async t => {
  const root = await temp(t), f = await fixture(root), a = adapter();
  const outside = await put(join(root, 'outside.jsonl'), jsonl(msg('user', 'u', null, 'Outside')));
  await mkdir(f.project, { recursive: true });
  await symlink(outside, f.main);
  const ref = { agentId: 'cowork', sourcePath: f.main, sessionId: localId };
  assert.equal((await a.discoverLocal([root])).sessions.some(s => s.bodyAvailable), false);
  await assert.rejects(a.readSession(ref));
  await rm(f.main);
  await put(f.main, jsonl(msg('user', 'u', null, 'Wrong identity', { sessionId: 'other' })));
  await assert.rejects(a.readSession(ref), /identity/);
  await put(f.main, jsonl(msg('user', 'u', null, 'First file')));
  await put(join(dirname(f.project), 'different', `${cli}.jsonl`), jsonl(msg('user', 'u', null, 'Second file')));
  assert.equal((await a.discoverLocal([root])).sessions.some(s => s.bodyAvailable), false);
  await assert.rejects(a.readSession(ref), /ambiguous/);
});

test('Cowork reads the public Desktop main and subagent fixture',
  { skip: !process.env.COWORK_PUBLIC_ROOT }, async () => {
    const a = adapter(), { sessions } = await a.discoverLocal([process.env.COWORK_PUBLIC_ROOT!]);
    assert.equal(sessions.length, 2);
    const main = await a.readSession(sessions.find(s => !s.relation)!);
    const child = await a.readSession(sessions.find(s => s.relation === 'subagent')!);
    assert.equal(main.title, 'Demo');
    assert.equal(main.originalCwd, undefined);
    assert.deepEqual(main.turns.map(turn => turn.userText), ['hello there']);
    assert.deepEqual(child.turns.map(turn => turn.userText), ['sub task']);
    assert.equal(child.parentSessionId, main.sourceSessionId);
  });
