import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';
import type { CanonicalSession } from '../src/ir/types.ts';

const agent = 'kilo-code-legacy', extension = 'kilocode.kilo-code';
const modern = 'api_conversation_history.json', legacy = 'claude_messages.json';
const adapter = () => new AdapterRegistry().get(agent)!;
const json = (path: string, data: unknown) => writeFile(path, JSON.stringify(data));
const user = (content: unknown, extra = {}) => ({ role: 'user', content, ...extra });

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-kilo-ide-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const task = async (id: string, profile = join(root, extension)) => {
    const dir = join(profile, 'tasks', id);
    await mkdir(dir, { recursive: true });
    return dir;
  };
  return { root, task };
}

async function restore(source: CanonicalSession, cwd: string) {
  const result = compileToDshV4(source, { sessionId: 'kilo-test', cwd, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(result.header, result.events);
  assert.ok(result.manifest.activeContext.estimatedTokens <= 512);
  assert.equal(result.manifest.coverage.originalCompleteness, 'unknown');
  let active = JSON.stringify(source.activeContext ?? {});
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const events = sdk.validateStoredEvents(result.header, JSON.parse(JSON.stringify(result.events)));
    sdk.assertReleasedV4Relationships({ header: result.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    active = JSON.stringify(new sdk.Session(result.header.id, events, result.header, 'restore').deriveMessages());
  }
  return { result, active };
}

test('Kilo Legacy IDE reads native task titles, projects and lineage from the same editor profile and committed WAL', async t => {
  const { root, task } = await fixture(t);
  const a = join(root, extension), b = join(root, 'other', 'globalStorage', extension);
  const taskA = await task('child', a), taskB = await task('child', b);
  await task('metadata-only', a);
  const epoch = 1796280000000;
  const body = [user('Prompt, not the title', { ts: epoch - 10 }), user('Second prompt', { ts: epoch - 5 })];
  const entry = { id: 'child', task: 'Native name', workspace: root, parentTaskId: 'parent', rootTaskId: 'root-task', ts: epoch };
  await Promise.all([json(join(taskA, modern), body), json(join(taskB, modern), body)]);
  const catalogPath = join(root, 'state.vscdb');
  const db = new DatabaseSync(catalogPath);
  const other = new DatabaseSync(join(dirname(b), 'state.vscdb'));
  try {
    for (const handle of [db, other]) handle.exec('CREATE TABLE ItemTable(key TEXT PRIMARY KEY, value BLOB)');
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE);');
    db.prepare('INSERT INTO ItemTable VALUES (?,?)').run('KiloCode.kilo-code', Buffer.from(JSON.stringify({
      taskHistory: [entry, { ...entry, id: 'metadata-only', task: 'No body' }, { ...entry, id: 'missing-dir' }],
    })));
    other.prepare('INSERT INTO ItemTable VALUES (?,?)').run(extension, JSON.stringify({ taskHistory: [
      { ...entry, task: 'Independent name', parentTaskId: 'different-parent' },
    ] }));
    const before = await readFile(catalogPath), wal = await readFile(catalogPath + '-wal');
    const reader = adapter();
    const { sessions } = await reader.discoverLocal!([a, b, taskA, join(taskA, modern)]);
    assert.equal(sessions.length, 3);
    const child = sessions.find(s => s.sessionId === 'child' && s.sourceProfile === a)!;
    const independent = sessions.find(s => s.sessionId === 'child' && s.sourceProfile === b)!;
    assert.equal(child.title, 'Native name');
    assert.equal(independent.title, 'Independent name');
    assert.notEqual(child.project?.id, independent.project?.id);
    assert.equal(child.workspacePath, root);
    assert.equal(child.parentSessionId, 'parent');
    assert.equal(child.rootSessionId, 'root-task');
    assert.equal(child.createdAt, epoch - 10);
    assert.equal(child.updatedAt, epoch);
    assert.equal(sessions.find(s => s.sessionId === 'metadata-only')?.bodyAvailable, false);
    const source = await adapter().readSession(child);
    assert.equal(source.title, child.title);
    assert.equal(source.parentSessionId, child.parentSessionId);
    assert.equal(source.rootSessionId, child.rootSessionId);
    assert.deepEqual(source.turns.map(t => t.timestamp), [epoch - 10, epoch - 5]);
    await assert.rejects(reader.readSession({ ...child, sourcePath: independent.sourcePath }), /source identity/);
    await assert.rejects(reader.readSession({ ...child, workspacePath: '/wrong' }), /task changed/);
    assert.deepEqual(await readFile(catalogPath), before);
    assert.deepEqual(await readFile(catalogPath + '-wal'), wal);
  } finally { other.close(); db.close(); }
});

test('Kilo Legacy IDE supports explicit old API files but does not fall back when a current file exists', async t => {
  const { root, task } = await fixture(t);
  const folder = await task('migration'), path = join(folder, legacy), next = join(folder, modern);
  await json(path, [user('PRIVATE_OLD_PROMPT')]);
  const db = new DatabaseSync(join(root, 'state.vscdb'));
  try {
    db.exec('CREATE TABLE ItemTable(key TEXT PRIMARY KEY, value BLOB)');
    db.prepare('INSERT INTO ItemTable VALUES (?,?)').run(extension, JSON.stringify({ taskHistory: [
      { id: 'migration', task: 'Native title' },
    ] }));
  } finally { db.close(); }
  const reader = adapter();
  const [old] = (await reader.discoverLocal!([path])).sessions;
  assert.equal(old?.sourcePath, path);
  assert.equal(old?.title, 'Native title');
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
  assert.equal((await request('custom-roots', { agentId: agent, path })).status, 200);
  const listing = await request(`local-index?agent=${agent}`);
  assert.ok((await listing.json()).sessions.some((s: { sourcePath: string }) => s.sourcePath === path));
  const preview = await request('preview', { ref: old });
  assert.equal(preview.status, 200);
  const result = await preview.json();
  assert.equal(result.manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_OLD_PROMPT/);
  await writeFile(next, '[');
  await assert.rejects(reader.readSession(old!), /layout changed/);
  const broken = await reader.discoverLocal!([path]);
  assert.equal(broken.sessions[0]?.bodyAvailable, false);
  assert.ok(broken.warning);
  await json(next, [user('Modern prompt')]);
  const [current] = (await reader.discoverLocal!([path])).sessions;
  assert.equal(current?.sourcePath, next);
  assert.equal((await reader.readSession(current!)).turns[0]?.userText, 'Modern prompt');
  assert.equal(await readFile(path, 'utf8'), JSON.stringify([user('PRIVATE_OLD_PROMPT')]));
});

test('Kilo Legacy IDE streams an image-heavy history under a small heap without loading private payloads', async t => {
  const { root, task } = await fixture(t);
  const path = join(await task('large'), modern);
  const fd = await open(path, 'w');
  try {
    const privateRow = JSON.stringify({ role: 'user', content: [{ type: 'image',
      source: { type: 'base64', data: 'x'.repeat(1024 * 1024) } }] });
    await fd.writeFile(`[${JSON.stringify(user('First prompt'))},`);
    for (let i = 0; i < 72; i++) await fd.writeFile(`${privateRow},`);
    await fd.writeFile(`${JSON.stringify(user('Last prompt'))}]`);
  } finally { await fd.close(); }
  const code = `
    import assert from 'node:assert/strict';
    import {KiloCodeLegacyAdapter} from ${JSON.stringify(new URL('../src/adapters/kilo-code-legacy.ts', import.meta.url).href)};
    const a = new KiloCodeLegacyAdapter(), {sessions:[ref]} = await a.discoverLocal([process.argv[1]]);
    assert.equal(ref.estimatedTurns, 2);
    assert.ok(ref.sizeBytes > 72 * 1024 * 1024);
    assert.deepEqual((await a.readSession(ref)).turns.map(t => t.userText), ['First prompt', 'Last prompt']);
  `;
  await promisify(execFile)(process.execPath, ['--max-old-space-size=64', '--input-type=module', '-e', code, path]);
});

test('Kilo Legacy IDE excludes host and private blocks from its archive and keeps a budgeted native window', async t => {
  const { root, task } = await fixture(t);
  const path = join(await task('context'), modern);
  await json(path, [user('Initial goal'), user('<environment_details>PRIVATE_ENV</environment_details>'),
    user(`EARLY_ARCHIVE ${'older details '.repeat(1800)}`, { condenseParent: 'summary' }),
    { role: 'assistant', isSummary: true, condenseId: 'summary', content: 'Active Kilo summary' },
    { role: 'assistant', type: 'reasoning', text: 'PRIVATE_ROW' },
    user([{ type: 'text', text: 'Latest request' }, { type: 'text', text: 'PRIVATE_BLOCK', thought: true },
      { type: 'text', text: '<system-reminder>PRIVATE_REMINDER</system-reminder>' }]),
    { role: 'assistant', content: 'Latest reply' }]);
  const reader = adapter(), [ref] = (await reader.discoverLocal!([path])).sessions;
  assert.equal(ref?.estimatedTurns, 3);
  const source = await reader.readSession(ref!);
  assert.equal(source.turns.length, 3);
  assert.match(source.turns[1]?.userText ?? '', /^EARLY_ARCHIVE/);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  assert.equal(source.activeContext?.kind, 'native-resume');
  const { result, active } = await restore(source, root);
  assert.equal(result.manifest.activeContext.kind, 'native-resume');
  assert.equal(result.manifest.coverage.observedTurns, 3);
  assert.match(active, /Initial goal.*Active Kilo summary.*Latest request.*Latest reply/);
  assert.doesNotMatch(active, /PRIVATE_|EARLY_ARCHIVE/);
});

test('Kilo Legacy IDE reads the pinned public API history without guessing the missing workspace', {
  skip: !process.env.KILO_IDE_LEGACY_PUBLIC_ROOT,
}, async () => {
  const root = await realpath(process.env.KILO_IDE_LEGACY_PUBLIC_ROOT!), reader = adapter();
  const { sessions } = await reader.discoverLocal!([root]);
  assert.equal(sessions.length, 1);
  const ref = sessions[0]!;
  assert.equal(ref.sessionId, 'session');
  assert.equal(ref.title, 'Hello');
  assert.equal(ref.workspacePath, undefined);
  assert.equal(ref.project?.projectSource, 'fallback');
  const source = await reader.readSession(ref);
  assert.equal(source.turns[0]?.userText, 'Hello');
  assert.equal(source.activeContext, undefined);
  const { result, active } = await restore(source, root);
  assert.equal(result.manifest.coverage.observedTurns, 1);
  assert.ok(!['native-resume', 'native-snapshot'].includes(result.manifest.activeContext.kind));
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) assert.match(active, /Hello/);
});
