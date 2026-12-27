import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const id = '1764806400000', created = Number(id), agentId = 'kodu';
const extension = 'kodu-ai.claude-dev-experimental';
const say = (offset: number, say: string, text?: string, extras = {}) => ({ v: 1, type: 'say', ts: created + offset, say, text, ...extras });
const ask = (offset: number, tool: object) => ({ v: 1, type: 'ask', ask: 'tool', ts: created + offset, text: JSON.stringify(tool) });
const put = (p: string, value: unknown) => writeFile(p, JSON.stringify(value));
const adapter = () => {
  const a = new AdapterRegistry().get(agentId);
  assert.ok(a?.discoverLocal);
  return { a, discover: a.discoverLocal.bind(a), read: a.readSession.bind(a) };
};

async function shell(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-kodu-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const makeProfile = async (key: string) => {
    const profile = join(dir, key, 'globalStorage', extension);
    const sourcePath = join(profile, 'tasks', id, 'claude_messages.json');
    const dbPath = join(dirname(profile), 'state.vscdb');
    await mkdir(dirname(sourcePath), { recursive: true });
    const writeCatalog = (rows: unknown[]) => {
      const db = new DatabaseSync(dbPath);
      db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE IF NOT EXISTS ItemTable(key TEXT PRIMARY KEY, value BLOB)');
      db.prepare('INSERT OR REPLACE INTO ItemTable VALUES (?, ?)').run(extension, JSON.stringify({ taskHistory: rows }));
      t.after(() => db.close());
      return db;
    };
    return { sourcePath, profile, dbPath, writeCatalog, ref: { agentId, sessionId: id, sourcePath } };
  };
  return { dir, makeProfile };
}

test('Kodu uses the named task and project from its own editor profile and skips API-only data', async t => {
  const { dir, makeProfile } = await shell(t), left = await makeProfile('left'), right = await makeProfile('right');
  const project = join(dir, 'same-project');
  left.writeCatalog([{ id, name: 'Left native name', task: 'Original task', dirAbsolutePath: project, ts: created + 100 }]);
  right.writeCatalog([{ id, name: 'Right native name', dirAbsolutePath: project, ts: created + 200 }]);
  const shared = [say(0, 'text', 'Original task'), say(1, 'api_req_started', 'PRIVATE_REQUEST', { reasoning: { content: 'PRIVATE_NATIVE_REASON' } }),
    say(2, 'text', 'First answer <thinking>PRIVATE_TAGGED_REASON</thinking>', { isSubMessage: true }),
    ask(3, { tool: 'read_file', content: 'PRIVATE_TOOL_DATA' }),
    ask(4, { tool: 'ask_followup_question', question: 'Which project?' }),
    say(5, 'user_feedback', 'The left project'),
    say(6, 'user_feedback', 'New message', { images: ['PRIVATE_IMAGE'] }),
    ask(7, { tool: 'attempt_completion', result: 'Done', userFeedback: 'PRIVATE_CARD_DATA' })];
  await put(left.sourcePath, shared);
  await put(right.sourcePath, [say(0, 'text', 'Other question')]);
  await put(join(dirname(left.sourcePath), 'api_conversation_history.json'), [{ role: 'user', content: 'PRIVATE_API' }]);
  await mkdir(join(dirname(left.sourcePath), 'child'));
  await put(join(dirname(left.sourcePath), 'child', 'api_conversation_history.json'), [{ role: 'user', content: 'PRIVATE_CHILD' }]);

  const bytes = await Promise.all([readFile(left.sourcePath), readFile(`${left.dbPath}-wal`)]);
  const { a, discover } = adapter();
  assert.ok((await a.detect([left.profile])).roots.includes(left.profile));
  const { sessions, warning } = await discover([left.profile, left.sourcePath, right.profile]);
  assert.equal(warning, undefined);
  assert.equal(sessions.length, 2);
  assert.equal(new Set(sessions.map(s => s.project?.id)).size, 2);
  assert.ok(sessions.every(s => s.project?.path === project));
  assert.deepEqual(sessions.map(s => s.title), ['Left native name', 'Right native name']);
  const source = await adapter().read(sessions[0]!);
  assert.deepEqual(source.turns.map(row => row.userText), ['Original task', 'The left project']);
  assert.deepEqual(source.turns.flatMap(row => row.steps.map(step => step.assistantText.trim())), ['First answer', 'Which project?', 'Done']);
  assert.equal(source.droppedThinkingCount, 2);
  assert.equal(source.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  assert.deepEqual(await Promise.all([readFile(left.sourcePath), readFile(`${left.dbPath}-wal`)]), bytes);
});

test('Kodu budgets the DSH model window without losing the public archive', async t => {
  const f = await (await shell(t)).makeProfile('test');
  await put(f.sourcePath, [say(0, 'text', 'First task'),
    say(1, 'text', 'EARLY_ARCHIVE '.repeat(10000) + 'ARCHIVE_END_MARKER', { isSubMessage: true }),
    say(2, 'user_feedback', 'Last request'), say(3, 'text', 'Last answer', { isSubMessage: true })]);
  const source = await adapter().read(f.ref);
  const result = compileToDshV4(source, { sessionId: 'target', cwd: f.profile, mode: 'full-fidelity',
    budget: { maxTokens: 512, nativeMaxTokens: 512 } });
  validateDshV4Events(result.header, result.events);
  assert.equal(result.manifest.coverage.observedTurns, 2);
  assert.equal(result.manifest.coverage.originalCompleteness, 'unknown');
  assert.equal(result.manifest.coverage.retainedRanges[0]?.end, 2);
  assert.equal(result.manifest.activeContext.kind, 'bounded-history');
  assert.equal(result.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(result.manifest.activeContext.estimatedTokens <= 512);
  assert.match(JSON.stringify(result.events), /ARCHIVE_END_MARKER/);
  if (process.env.DSH_SESSION_MODULE) {
    const { Session } = await import(process.env.DSH_SESSION_MODULE);
    const restored = JSON.stringify(new Session(result.header.id, result.events, result.header, 'restore').deriveMessages());
    assert.match(restored, /Last request.*Last answer/);
    assert.doesNotMatch(restored, /ARCHIVE_END_MARKER/);
  }
});

test('Kodu rejects malformed or linked sources; absent and ambiguous metadata do not invent a project', async t => {
  const { dir, makeProfile } = await shell(t), f = await makeProfile('test');
  const { discover, read } = adapter();
  const db = f.writeCatalog([{ id, name: 'Native title', dirAbsolutePath: dir }]);
  await put(f.sourcePath, [say(0, 'text', 'Readable task')]);
  const reviewed = await read(f.ref);
  db.prepare('UPDATE ItemTable SET value=? WHERE key=?').run(JSON.stringify({ taskHistory: [
    { id, name: 'First catalog candidate', dirAbsolutePath: dir }, { id, name: 'Second catalog candidate' },
  ] }), extension);
  const latest = await read(f.ref);
  assert.notEqual(latest.sourceHash, reviewed.sourceHash);
  assert.equal(latest.title, 'Readable task');
  assert.equal(latest.originalCwd, undefined);
  await assert.rejects(read({ ...f.ref, workspacePath: dir }), /project changed/);
  await put(f.sourcePath, [say(0, 'text', 'Readable task'), { v: 99, role: 'user', content: 'Wrong format' }]);
  assert.equal((await discover([f.profile])).sessions.length, 0);
  await assert.rejects(read(f.ref), /unsupported kodu/i);
  const other = join(dir, 'foreign.json');
  await put(other, [say(0, 'text', 'Wrong source')]);
  await rm(f.sourcePath);
  await symlink(other, f.sourcePath);
  await assert.rejects(read(f.ref), /missing|invalid/i);
});

test('Kodu host accepts explicit transcript files and previews metadata only', async t => {
  const { dir, makeProfile } = await shell(t), f = await makeProfile('test');
  f.writeCatalog([{ id, name: 'Native title' }]);
  await put(f.sourcePath, [say(0, 'text', 'PRIVATE_PREVIEW')]);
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
  assert.equal((await post('custom-roots', { agentId, path: f.sourcePath })).status, 200);
  const preview = await post('preview', { ref: f.ref });
  assert.equal(preview.status, 200);
  const result = await preview.json();
  assert.equal(result.manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_PREVIEW/);
});
