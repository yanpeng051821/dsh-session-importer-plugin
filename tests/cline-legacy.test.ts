import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { ClineAdapter } from '../src/adapters/cline.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';
import type { CanonicalSession } from '../src/ir/types.ts';

const extension = 'saoudrizwan.claude-dev';
const history = 'api_conversation_history.json';
const json = (path: string, value: unknown) => writeFile(path, JSON.stringify(value));
const text = (value: string) => ({ type: 'text', text: value });
const user = (content: unknown) => ({ role: 'user', content });
const assistant = (content: unknown) => ({ role: 'assistant', content });

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cline-legacy-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const task = async (profile: string, id: string) => {
    const folder = join(profile, 'tasks', id);
    await mkdir(folder, { recursive: true });
    return join(folder, history);
  };
  return { root, task };
}

async function restore(source: CanonicalSession, cwd: string, nativeMaxTokens = 512) {
  const out = compileToDshV4(source, { mode: 'full-fidelity', cwd, sessionId: 'cline-test', budget: { nativeMaxTokens } });
  validateDshV4Events(out.header, out.events);
  assert.ok(out.manifest.activeContext.estimatedTokens <= nativeMaxTokens);
  let active: string | undefined;
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const events = sdk.validateStoredEvents(out.header, JSON.parse(JSON.stringify(out.events)));
    sdk.assertReleasedV4Relationships({ header: out.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    active = JSON.stringify(new sdk.Session(out.header.id, events, out.header, 'restore').deriveMessages());
  }
  return { out, active };
}

test('Cline IDE discovers separate editor profiles and prefers taskHistory.json to its older WAL-backed catalog', async t => {
  const { root, task } = await fixture(t);
  const userDir = join(root, 'Code', 'User');
  const a = join(userDir, 'globalStorage', extension);
  const b = join(userDir, 'profiles', 'second', 'globalStorage', extension);
  const aPath = await task(a, 'same'), bPath = await task(b, 'same');
  const missing = await task(a, 'missing');
  await json(join(dirname(missing), 'claude_messages.json'), [user('UI-only history')]);
  const rows = [user('<task>\nOriginal task\n</task>')];
  await Promise.all([json(aPath, rows), json(bPath, rows)]);
  const beforeEnv = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = root;
  t.after(() => { if (beforeEnv === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = beforeEnv; });
  const location = join(dirname(a), 'state.vscdb');
  const otherLocation = join(dirname(b), 'state.vscdb');
  const firstDb = new DatabaseSync(location), other = new DatabaseSync(otherLocation);
  try {
    const meta = { id: 'same', cwdOnTaskInitialization: root, ts: 1796280000000 };
    for (const db of [firstDb, other]) db.exec('CREATE TABLE ItemTable(key TEXT PRIMARY KEY, value BLOB)');
    other.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE);');
    firstDb.prepare('INSERT INTO ItemTable VALUES (?,?)').run(extension, JSON.stringify({ taskHistory: [{ ...meta, task: 'Stale DB title' }] }));
    other.prepare('INSERT INTO ItemTable VALUES (?,?)').run(extension, Buffer.from(JSON.stringify({ taskHistory: [{ ...meta, task: 'WAL title' }] })));
    await mkdir(join(a, 'state'));
    const index = join(a, 'state', 'taskHistory.json');
    await json(index, [{ ...meta, task: 'Native file title' }, { ...meta, id: 'missing', task: 'UI only' }]);
    const before = await Promise.all([location, otherLocation, `${otherLocation}-wal`, index, aPath, bPath].map(p => readFile(p)));
    const reader = new ClineAdapter(), detected = await reader.detect();
    assert.ok(detected.roots.includes(a) && detected.roots.includes(b));
    const { sessions } = await reader.discoverLocal([a, b, aPath]);
    assert.equal(sessions.length, 3);
    const first = sessions.find(s => s.sourcePath === aPath)!;
    const second = sessions.find(s => s.sourcePath === bPath)!;
    assert.equal(first.title, 'Native file title');
    assert.equal(second.title, 'WAL title');
    assert.equal(first.workspacePath, root);
    assert.notEqual(first.project?.id, second.project?.id);
    assert.equal(sessions.find(s => s.sourcePath === missing)?.bodyAvailable, false);
    const source = await new ClineAdapter().readSession(first);
    assert.equal(source.title, first.title);
    assert.equal(source.turns[0]?.userText, 'Original task');
    await assert.rejects(reader.readSession({ ...first, sourcePath: bPath }), /source identity/);
    await assert.rejects(reader.readSession({ ...first, workspacePath: '/wrong' }), /source changed/);
    await assert.rejects(reader.readSession(sessions.find(s => s.sourcePath === missing)!), /no readable public prompts/);
    assert.deepEqual(await Promise.all([location, otherLocation, `${otherLocation}-wal`, index, aPath, bPath].map(p => readFile(p))), before);
    await writeFile(index, '{');
    const broken = await reader.discoverLocal([a]);
    assert.ok(broken.warning);
    assert.equal(broken.sessions[0]?.title, 'Original task');
  } finally { firstDb.close(); other.close(); }
});

test('Cline IDE applies block edits at original indexes without replaying host text or rewriting the archive', async t => {
  const { root, task } = await fixture(t);
  const path = await task(root, 'compact'), indexDir = join(root, 'state');
  await mkdir(indexDir);
  const index = join(indexDir, 'taskHistory.json'), edits = join(dirname(path), 'context_history.json');
  const rows = [user([text('<task>Initial goal</task>'), text('<hook_context source="TaskStart">INTERNAL_HOOK</hook_context>')]),
    assistant('First reply'), user(`ARCHIVED_PREFIX ${'old detail '.repeat(1500)}`), assistant('Old answer'),
    user([text('<environment_details>INTERNAL_ENV</environment_details>'), text('Original follow-up')]),
    assistant([text('Final answer'), { ...text('INTERNAL_REASONING'), thought: true }]),
    user('[TASK RESUMPTION] INTERNAL_RESUME'),
    user('New instructions for task continuation:\n<user_message>\nContinue the test\n</user_message>')];
  await json(path, rows);
  const metadata = { id: 'compact', task: 'Native task title', conversationHistoryDeletedRange: [2, 3] };
  await json(index, [metadata]);
  await json(edits, [[4, [0, [[1, [[1700000000000, 'text', ['Edited follow-up'], []]]]]]]]);
  const reader = new ClineAdapter(), [ref] = (await reader.discoverLocal([path])).sessions;
  assert.equal(ref?.estimatedTurns, 4);
  const source = await reader.readSession(ref!);
  assert.equal(source.turns.length, 4);
  assert.match(source.turns[1]?.userText ?? '', /^ARCHIVED_PREFIX/);
  assert.deepEqual(source.turns.slice(2).map(turn => turn.userText), ['Original follow-up', 'Continue the test']);
  assert.doesNotMatch(JSON.stringify(source), /INTERNAL_/);
  const { out, active } = await restore(source, root);
  assert.equal(out.manifest.coverage.observedTurns, 4);
  assert.equal(out.manifest.activeContext.kind, 'native-snapshot');
  assert.match(active ?? JSON.stringify(source.activeContext), /Initial goal.*Edited follow-up.*Final answer.*Continue the test/);
  assert.doesNotMatch(active ?? JSON.stringify(source.activeContext), /ARCHIVED_PREFIX|INTERNAL_|Original follow-up/);
  assert.equal(await readFile(path, 'utf8'), JSON.stringify(rows));
  await json(index, [{ id: 'compact' }]);
  const editOnly = await reader.readSession(ref!);
  assert.match(JSON.stringify(editOnly.activeContext), /ARCHIVED_PREFIX.*Edited follow-up/);
  assert.notEqual(editOnly.sourceHash, source.sourceHash);
  const bounded = await restore(editOnly, root, 256);
  assert.equal(bounded.out.manifest.activeContext.excerptFrom, 'source-window');
  await json(edits, [[4, [0, [[2, [[1700000000000, 'text', ['Out of range'], []]]]]]]]);
  assert.equal((await reader.readSession(ref!)).activeContext, undefined);
  await json(path, [...rows.slice(0, 2), null, ...rows.slice(2)]);
  await assert.rejects(reader.readSession(ref!), /Unexpected null/);
});

test('Cline IDE explicit API files preview coverage without transcript excerpts and linked paths are not read', async t => {
  const { root, task } = await fixture(t);
  const path = await task(root, 'explicit');
  await json(path, [user('PRIVATE_PREVIEW')]);
  const link = await task(root, 'link');
  await symlink(path, link);
  const reader = new ClineAdapter(), { sessions } = await reader.discoverLocal([root]);
  assert.deepEqual(sessions.map(s => s.sessionId), ['explicit']);
  await assert.rejects(reader.readSession({ agentId: 'cline', sessionId: 'link', sourcePath: link }), /regular file/);
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const no = async () => { throw new Error('Unexpected DSH write'); };
  apply({
    connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    workspaceRegistry: { list: async () => [], create: no },
    sessionPersistence: { create: no, open: no },
    effect(fn) { const dispose = fn(); if (dispose) t.after(dispose); },
  }, { directory: join(root, 'index') });
  const request = (endpoint: string, body?: unknown) => {
    const url = new URL(`/api/session-importer/${endpoint}`, 'http://localhost');
    return routes.get(url.pathname)!.fetch(new Request(url, body === undefined ? undefined : { method: 'POST', body: JSON.stringify(body) }));
  };
  assert.equal((await request('custom-roots', { agentId: 'cline', path })).status, 200);
  const list = await request('local-index?agent=cline');
  const ref = (await list.json()).sessions.find((s: { sourcePath: string }) => s.sourcePath === path);
  assert.ok(ref);
  const response = await request('preview', { ref });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(result), /previewTurns/);
  assert.doesNotMatch(JSON.stringify(result.manifest), /PRIVATE_PREVIEW/);
});

test('Cline IDE scans a 72 MiB API file under a 64 MiB heap without retaining images as prompt text', async t => {
  const { root, task } = await fixture(t);
  const path = await task(root, 'long');
  const fd = await open(path, 'w');
  try {
    const image = JSON.stringify(user([{ type: 'image', source: { type: 'base64', data: 'x'.repeat(1024 * 1024) } }]));
    await fd.writeFile(`[${JSON.stringify(user('First request'))},`);
    for (let n = 0; n < 72; n++) await fd.writeFile(`${image},`);
    await fd.writeFile(`${JSON.stringify(user('Latest request'))}]`);
  } finally { await fd.close(); }
  const script = `
    import assert from 'node:assert/strict';
    import {ClineAdapter} from ${JSON.stringify(new URL('../src/adapters/cline.ts', import.meta.url).href)};
    const a = new ClineAdapter(), {sessions:[ref]} = await a.discoverLocal([process.argv[1]]);
    assert.ok(ref.sizeBytes > 72 * 1024 * 1024);
    assert.equal(ref.estimatedTurns, 2);
    assert.deepEqual((await a.readSession(ref)).turns.map(t => t.userText), ['First request', 'Latest request']);
  `;
  await promisify(execFile)(process.execPath, ['--max-old-space-size=64', '--input-type=module', '-e', script, path]);
});
