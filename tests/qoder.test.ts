import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { QoderAdapter } from '../src/adapters/qoder.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const time = '2026-06-04T09:47:27.966Z';
const log = (...records: object[]) => records.map(row => JSON.stringify(row)).join('\n') + '\n';
const user = (uuid: string, content: unknown, fields: object = {}) => ({ type: 'user', uuid, timestamp: time,
  message: { role: 'user', content }, ...fields });
const assistant = (uuid: string, parentUuid: string, content: unknown, fields: object = {}) => ({
  type: 'assistant', uuid, parentUuid, timestamp: time, message: { role: 'assistant', content }, ...fields });
async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'qoder-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (relative: string, text: string) => {
    const path = join(root, relative);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
    return path;
  };
  return { root, put };
}

test('Qoder discovers independent project buckets, flat sessions and subagent files, and cold reads keep their identities', async t => {
  const { root, put } = await fixture(t);
  const id = 'same-id', cwd = '/work/shared';
  const a = await put(`projects/alpha/${id}.jsonl`, log(
    { type: 'agent-setting', sessionId: id },
    user('u1', 'Root prompt', { sessionId: id, cwd }),
    assistant('a1', 'u1', [{ type: 'text', text: 'Searching' }, { type: 'tool_use', id: 'call1', name: 'Read', input: { file_path: 'a.ts' } }]),
    user('tr', [{ type: 'tool_result', tool_use_id: 'call1', content: 'Evidence' }], { parentUuid: 'a1' }),
    assistant('a2', 'tr', [{ type: 'thinking', text: 'PRIVATE_REASONING' }, { type: 'text', text: 'Answer' }]),
    user('sibling', 'PRIVATE_SIDECHAIN', { parentUuid: 'a2', isSidechain: true, sessionId: 'foreign' }),
  ));
  const side = await put(`projects/alpha/${id}-session.json`, JSON.stringify({
    title: 'Saved title', session_id: id, working_dir: '/outdated', fork_from: 'ancestor-id',
  }));
  const b = await put(`projects/beta/${id}.jsonl`, log(user('u1', 'Second project', { sessionId: id, cwd })));
  const child = await put(`projects/alpha/${id}/subagents/agent-123.jsonl`,
    log(user('s1', 'Child prompt', { agentId: '123', sessionId: 'child-session' })));
  const flat = await put('projects/task-42.session.execution.jsonl', log(user('f1', 'Flat prompt')));
  await put('projects/alpha/state.jsonl', log({ state: 'not a transcript' }));
  const adapter = new QoderAdapter();
  assert.ok(new AdapterRegistry().get('qoder') instanceof QoderAdapter);
  assert.equal((await adapter.detect([root])).detected, true);
  const { sessions, warning } = await adapter.discoverLocal([root, join(root, 'projects'), dirname(a)]);
  assert.equal(warning, undefined);
  assert.equal(sessions.length, 4);
  const find = (path: string) => sessions.find(s => s.sourcePath === path)!;
  assert.equal(find(a).title, 'Saved title');
  assert.equal(find(a).workspacePath, cwd);
  assert.equal(find(a).parentSessionId, 'ancestor-id');
  assert.equal(find(a).relation, 'fork');
  assert.notEqual(find(a).project?.id, find(b).project?.id);
  assert.equal(find(child).project?.id, find(a).project?.id);
  assert.equal(find(child).project?.path, cwd);
  assert.equal(find(child).workspacePath, undefined);
  assert.equal(find(child).sessionId, `${id}:subagent:agent-123`);
  assert.equal(find(child).parentSessionId, id);
  assert.equal(find(flat).workspacePath, undefined);
  const before = await Promise.all([readFile(a), readFile(side)]);
  const cold = new QoderAdapter(), body = await cold.readSession(find(a));
  assert.equal(body.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Evidence');
  assert.equal(body.turns[0]?.steps[1]?.assistantText, 'Answer');
  assert.equal(body.turns.length, 1);
  assert.doesNotMatch(JSON.stringify(body), /PRIVATE_/);
  assert.equal((await cold.readSession(find(child))).relation, 'subagent');
  await assert.rejects(cold.readSession({ ...find(a), sourcePath: b }), /Invalid Qoder session reference/);
  assert.deepEqual(await Promise.all([readFile(a), readFile(side)]), before);
  await writeFile(side, JSON.stringify({ title: 'Renamed', session_id: id, fork_from: 'ancestor-id' }));
  const renamed = await cold.readSession(find(a));
  assert.equal(renamed.title, 'Renamed');
  assert.notEqual(renamed.sourceHash, body.sourceHash);
});

test('Qoder uses WAL-backed desktop titles only for the canonical owning root', async t => {
  const { root, put } = await fixture(t);
  const env = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const appEnv = process.platform === 'win32' ? 'APPDATA' : 'XDG_CONFIG_HOME';
  const oldHome = process.env[env], oldApp = process.env[appEnv];
  process.env[env] = root;
  process.env[appEnv] = join(root, 'config');
  t.after(() => {
    if (oldHome === undefined) delete process.env[env]; else process.env[env] = oldHome;
    if (oldApp === undefined) delete process.env[appEnv]; else process.env[appEnv] = oldApp;
  });
  const id = 'rename-id';
  const paths = await Promise.all(['.qoder', '.qoder-cn', 'copied/.qoder'].map(dir =>
    put(`${dir}/projects/project/${id}.jsonl`, log(user('u', 'Initial title', { sessionId: id })))));
  const app = process.platform === 'darwin' ? join(root, 'Library/Application Support') : process.env[appEnv]!;
  const dbPath = join(app, 'com.qoder.app.stable/main.sqlite');
  await mkdir(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  t.after(() => db.close());
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE chat_sessions (session_id TEXT, title TEXT)');
  db.prepare('INSERT INTO chat_sessions VALUES (?, ?)').run(id, 'Current native title');
  const before = await readFile(`${dbPath}-wal`);
  const adapter = new QoderAdapter();
  const { roots } = await adapter.detect([join(root, 'copied/.qoder')]);
  const { sessions } = await adapter.discoverLocal(roots);
  assert.equal(sessions.length, 3);
  const refs = paths.map(path => sessions.find(s => s.sourcePath === path)!);
  assert.deepEqual(refs.map(s => s.title), ['Current native title', 'Initial title', 'Initial title']);
  const opened = await new QoderAdapter().readSession(refs[0]!);
  assert.equal(opened.title, refs[0]!.title);
  assert.deepEqual(await readFile(`${dbPath}-wal`), before);
  db.prepare('UPDATE chat_sessions SET title=? WHERE session_id=?').run('Renamed in desktop', id);
  assert.notEqual((await adapter.readSession(refs[0]!)).sourceHash, opened.sourceHash);
  assert.equal((await new QoderAdapter().readSession(refs[2]!)).title, 'Initial title');
});

test('Qoder IDE groups nested transcripts with their project, scopes UI titles, and selects one copy', async t => {
  const { root, put } = await fixture(t);
  const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const previousHome = process.env[homeKey], previousUi = process.env.QODER_USER_DATA_HOME;
  process.env[homeKey] = root;
  const ui = join(root, 'ui');
  process.env.QODER_USER_DATA_HOME = ui;
  t.after(() => {
    if (previousHome === undefined) delete process.env[homeKey]; else process.env[homeKey] = previousHome;
    if (previousUi === undefined) delete process.env.QODER_USER_DATA_HOME; else process.env.QODER_USER_DATA_HOME = previousUi;
  });
  const id = 'ide-session', bucket = '.qoder/projects/alpha', cwd = '/work/alpha';
  const path = await put(`${bucket}/transcript/${id}.jsonl`, log(
    user('u', 'IDE prompt', { sessionId: id, cwd }), assistant('a', 'u', 'IDE answer')));
  await put(`${bucket}/${id}.jsonl`, log(user('u', 'Stale SDK copy', { sessionId: id, cwd })));
  const sdk = await put(`${bucket}/sdk-only.jsonl`, log(user('u', 'SDK prompt', { cwd })));
  const copied = await put(`copy/projects/alpha/transcript/${id}.jsonl`, log(user('u', 'Copied project prompt', { session_id: id, cwd })));
  const tools = await put(`${bucket}/transcript/tools-only.jsonl`, log(
    { type: 'assistant', uuid: 'a', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'x', name: 'Read', input: {} }] } },
    user('r', [{ type: 'tool_result', tool_use_id: 'x', content: 'Result only' }])));
  const dbPath = join(ui, 'globalStorage', 'state.vscdb');
  await mkdir(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  t.after(() => db.close());
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)');
  const history = db.prepare('INSERT OR REPLACE INTO ItemTable VALUES (?, ?)');
  history.run('lingma.chat.localHistory.first', JSON.stringify([{ sessionId: id, title: 'Older title', timestamp: 1780566447000 }]));
  history.run('lingma.chat.localHistory.second', Buffer.from(JSON.stringify([{ sessionId: id, title: 'Current IDE title', timestamp: 1780566448000 }])));
  const adapter = new QoderAdapter();
  const { sessions, warning } = await adapter.discoverLocal([join(root, '.qoder'), join(root, 'copy'), dirname(path)]);
  assert.equal(warning, undefined);
  assert.deepEqual(new Set(sessions.map(s => s.sourcePath)), new Set([path, sdk, copied, tools]));
  const select = (p: string) => sessions.find(s => s.sourcePath === p)!;
  const ref = select(path);
  assert.equal(ref.title, 'Current IDE title');
  assert.equal(ref.project?.id, select(sdk).project?.id);
  assert.equal(ref.sourceProfile, join(root, bucket));
  assert.notEqual(ref.project?.id, select(copied).project?.id);
  assert.equal(select(copied).title, 'Copied project prompt');
  assert.equal(select(tools).bodyAvailable, false);
  await assert.rejects(new QoderAdapter().readSession(select(tools)), /no readable public user messages/);
  const cold = await new QoderAdapter().readSession(ref);
  assert.equal(cold.title, ref.title);
  assert.deepEqual(cold.turns.map(turn => turn.userText), ['IDE prompt']);
  history.run('lingma.chat.localHistory.third', JSON.stringify([{ sessionId: id, title: 'New IDE title', timestamp: 1780566449000 }]));
  const updated = await new QoderAdapter().readSession(ref);
  assert.equal(updated.title, 'New IDE title');
  assert.notEqual(updated.sourceHash, cold.sourceHash);
  const snapshot = (tasks: unknown[]) => history.run('aicoding.questTaskListSnapshot', JSON.stringify({ folders: [{ tasks }] }));
  const quest = { id: 'quest-id', executionSessionId: id, designSessionId: 'tools-only', name: 'Quest title' };
  snapshot([quest]);
  history.run('aicoding.questArchivedTaskList', JSON.stringify(['quest-id']));
  const scoped = async () => (await adapter.discoverLocal([join(root, '.qoder'), join(root, 'copy')])).sessions;
  const archived = await scoped();
  assert.equal(archived.find(s => s.sourcePath === path)?.title, 'Quest title');
  assert.equal(archived.find(s => s.sourcePath === path)?.archived, true);
  assert.equal(archived.find(s => s.sourcePath === tools)?.archived, false);
  assert.equal(archived.find(s => s.sourcePath === copied)?.archived, false);
  assert.equal((await new QoderAdapter().readSession(ref)).title, 'Quest title');
  snapshot([quest, { ...quest, id: 'different-task' }]);
  const ambiguous = (await scoped()).find(s => s.sourcePath === path);
  assert.equal(ambiguous?.title, 'New IDE title');
  assert.equal(ambiguous?.archived, false);
});

test('Qoder explicit stale SDK selections resolve to the IDE layout without scanning siblings or reviving corrupt history', async t => {
  const { root, put } = await fixture(t), bucket = 'projects/alpha', id = 'selected';
  const sdk = await put(`${bucket}/${id}.jsonl`, log(user('u', 'Older prompt', { sessionId: id })));
  const adapter = new QoderAdapter();
  const [stale] = (await adapter.discoverLocal([sdk])).sessions;
  assert.equal(stale?.sourcePath, sdk);
  await put(`${bucket}/sibling.jsonl`, log(user('u', 'Another session')));
  const ide = await put(`${bucket}/transcript/${id}.jsonl`, log(user('u', 'Current prompt', { sessionId: id })));
  const sdkChild = await put(`${bucket}/${id}/subagents/agent-one.jsonl`, log(user('u', 'Older child', { agentId: 'one' })));
  const ideChild = await put(`${bucket}/transcript/${id}/subagents/agent-one.jsonl`, log(user('u', 'Current child', { agentId: 'one' })));
  assert.ok((await adapter.detect([sdk])).roots.includes(sdk));
  const direct = (await adapter.discoverLocal([sdk, sdkChild])).sessions;
  assert.deepEqual(new Set(direct.map(s => s.sourcePath)), new Set([ide, ideChild]));
  await assert.rejects(adapter.readSession(stale!), /current IDE transcript/);
  assert.equal((await new QoderAdapter().readSession(direct.find(s => s.sourcePath === ideChild)!)).turns[0]?.userText, 'Current child');
  await writeFile(ide, '{"type":');
  const { sessions, warning } = await adapter.discoverLocal([root]);
  assert.ok(warning);
  assert.ok(!sessions.some(s => s.sourcePath === sdk || s.sourcePath === ide));
  assert.ok(sessions.some(s => /sibling\.jsonl$/.test(s.sourcePath)));
});

test('Qoder opens the pinned public SDK fixture as an explicit file', { skip: !process.env.QODER_SDK_PUBLIC_FIXTURE }, async () => {
  const selected = await realpath(process.env.QODER_SDK_PUBLIC_FIXTURE!);
  const adapter = new QoderAdapter();
  const { sessions, warning } = await adapter.discoverLocal([selected]);
  assert.equal(warning, undefined);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]?.sessionId, '11111111-1111-4111-8111-111111111111');
  const source = await adapter.readSession(sessions[0]!);
  assert.equal(source.turns.length, 1);
  assert.equal(source.turns[0]?.steps[0]?.assistantText, 'done');
  assert.deepEqual(source.turns[0]?.steps[0]?.toolCalls, []);
  assert.equal(source.activeContext, undefined);
});

test('Qoder streams a diagnostic-heavy file under a 96 MiB heap and refuses an unbounded public projection', async t => {
  const { root, put } = await fixture(t), path = await put('large.jsonl', log(user('u', 'Start')));
  const fd = await open(path, 'a');
  try {
    const privateLine = log({ type: 'diagnostic', buffer: 'x'.repeat(1024 * 1024) });
    for (let i = 0; i < 257; i++) await fd.write(privateLine);
    await fd.write(log(assistant('a', 'u', 'Final reply')));
  } finally { await fd.close(); }
  const module = new URL('../src/adapters/qoder.ts', import.meta.url).href;
  const code = `
    import assert from 'node:assert/strict';
    import { QoderAdapter } from ${JSON.stringify(module)};
    const adapter = new QoderAdapter(), path = process.argv[1];
    const [ref] = (await adapter.discoverLocal([path])).sessions;
    const s = await adapter.readSession(ref);
    assert.equal(s.turns[0].userText, 'Start');
    assert.equal(s.turns[0].steps[0].assistantText, 'Final reply');
  `;
  await promisify(execFile)(process.execPath, ['--max-old-space-size=96', '--input-type=module', '-e', code, path], { timeout: 60_000 });

  const big = await put('over-budget.jsonl', log(user('u', 'Start'))), out = await open(big, 'a');
  try {
    const text = 'y'.repeat(4 * 1024 * 1024);
    for (let i = 0; i < 17; i++) await out.write(log(assistant(`a${i}`, i ? `a${i - 1}` : 'u', text)));
  } finally { await out.close(); }
  const { sessions: [selected], warning } = await new QoderAdapter().discoverLocal([big]);
  assert.equal(selected?.sourcePath, big);
  assert.equal(selected?.bodyAvailable, false);
  assert.match(warning ?? '', /projection limit/);
  await assert.rejects(new QoderAdapter().readSession(selected!), /projection limit/);
  assert.equal(dirname(path), root);
});

test('Qoder exposes a single transcript through the workbench without returning its text in preview', async t => {
  const { root, put } = await fixture(t), path = await put('projects/alpha/transcript/selected.jsonl',
    log(user('u', 'PRIVATE_PREVIEW_BODY', { sessionId: 'selected' }), assistant('a', 'u', 'PRIVATE_PREVIEW_ANSWER')));
  await put('projects/alpha/transcript/selected-session.json', JSON.stringify({ sessionId: 'selected', title: 'Saved title' }));
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const cleanup: (() => void | Promise<void>)[] = [];
  apply({
    connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    workspaceRegistry: { list: async () => [], create: async () => { throw Error('Unexpected workspace creation'); } },
    sessionPersistence: { create: async () => { throw Error('Unexpected session creation'); }, open: async () => { throw Error('Unexpected session access'); } },
    effect(fn) { const dispose = fn(); if (dispose) cleanup.push(dispose); },
  }, { directory: join(root, 'host') });
  t.after(async () => { for (const dispose of cleanup.reverse()) await dispose(); });
  async function request(endpoint: string, body?: object) {
    const url = new URL(`http://local/api/session-importer/${endpoint}`);
    const res = await routes.get(url.pathname)!.fetch(new Request(url, body && { method: 'POST', body: JSON.stringify(body) }));
    assert.equal(res.status, 200);
    return res.json();
  }
  await request('custom-roots', { agentId: 'qoder', path });
  const { sessions } = await request('local-index?agent=qoder');
  const ref = sessions.find((s: { sourcePath: string }) => s.sourcePath === path);
  assert.equal(ref?.title, 'Saved title');
  const preview = await request('preview', { ref });
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.equal(preview.manifest.activeContext.kind, 'unverified-history');
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_PREVIEW|previewTurns/);
});

test('Qoder reads the QwenPaw public IDE project without importing tool-only history',
  { skip: !process.env.QODER_IDE_PUBLIC_ROOT }, async () => {
    const { sessions, warning } = await new QoderAdapter().discoverLocal([process.env.QODER_IDE_PUBLIC_ROOT!]);
    assert.equal(warning, undefined);
    assert.equal(sessions.length, 2);
    assert.equal(new Set(sessions.map(item => item.project?.id)).size, 1);
    const selected = sessions.filter(item => item.bodyAvailable);
    assert.equal(selected.length, 1);
    const source = await new QoderAdapter().readSession(selected[0]!);
    assert.equal(source.originalCwd, '/fixture/qoder-project');
    assert.deepEqual(source.turns.map(turn => turn.userText), ['Continue the Qoder fixture']);
    assert.equal(source.activeContext, undefined);
    const { header, events, manifest } = compileToDshV4(source, { sessionId: 'qoder-public-ide', cwd: '/tmp',
      mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
    validateDshV4Events(header, events);
    assert.equal(manifest.coverage.observedTurns, 1);
    if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
      const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
        ...await import(process.env.DSH_FORMAT_MODULE) };
      const stored = sdk.validateStoredEvents(header, JSON.parse(JSON.stringify(events)));
      sdk.assertReleasedV4Relationships({ header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
      assert.match(JSON.stringify(new sdk.Session(header.id, stored, header, 'restore').deriveMessages()), /Qoder fixture complete/);
    }
  });

test('Qoder preserves Qwen-style public parts while giving DSH only bounded archive continuation', async t => {
  const { put } = await fixture(t);
  const id = 'parts-id', early = `EARLY_ARCHIVE ${'archive only text '.repeat(1500)}`;
  const path = await put(`${id}.jsonl`, log(
    user('u', [{ type: 'text', text: early }, { type: 'text', text: '<system-reminder>PRIVATE_INSTRUCTIONS</system-reminder>' }]),
    assistant('a', 'u', undefined, { message: { role: 'model', parts: [
      { text: 'PRIVATE_THOUGHT', thought: true }, { text: 'PRIVATE_SIGNATURE', signature: '' }, { text: 'Looking' },
      { functionCall: { id: 'f', name: 'Lookup', args: { q: 'sample' } } },
    ] } }),
    user('r', undefined, { parentUuid: 'a', message: { role: 'user', parts: [
      { functionResponse: { id: 'f', response: { result: 'Visible result' } } },
    ] } }),
    { type: 'system', uuid: 'summary', parentUuid: 'r', subtype: 'chat_compression',
      systemPayload: { compressedHistory: [{ role: 'user', parts: [{ text: 'PRIVATE_MODEL_STATE' }] }] } },
    user('tail', 'RECENT_PUBLIC_PROMPT', { parentUuid: 'summary' }),
    assistant('end', 'tail', 'Recent answer'),
  ));
  const source = await new QoderAdapter().readSession({ agentId: 'qoder', sessionId: id, sourcePath: path });
  assert.equal(source.turns[0]?.userText, early);
  assert.equal(source.turns[0]?.steps[0]?.toolCalls[0]?.resultText, '{"result":"Visible result"}');
  assert.equal(source.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  const compiled = compileToDshV4(source, { sessionId: 'imported-qoder', cwd: '/tmp', mode: 'full-fidelity',
    budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.coverage.observedTurns, 2);
  assert.equal(compiled.manifest.coverage.importedSpan, 'all-observed');
  assert.equal(compiled.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
  assert.match(JSON.stringify(compiled.events), /EARLY_ARCHIVE/);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const events = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
    sdk.assertReleasedV4Relationships({ header: compiled.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const restored = JSON.stringify(new sdk.Session(compiled.header.id, events, compiled.header, 'restore').deriveMessages());
    assert.match(restored, /RECENT_PUBLIC_PROMPT/);
    assert.ok(restored.length < early.length / 2);
    assert.doesNotMatch(restored, /PRIVATE_/);
  }
});

test('Qoder refuses mixed identities, unverifiable branches, bad JSONL and cross-session metadata', async t => {
  const { root, put } = await fixture(t);
  const id = 'rejected', path = await put(`${id}.jsonl`, log(
    user('u', 'Root question'), assistant('a', 'u', 'Main answer'), assistant('b', 'u', 'Sibling answer')));
  const ref = { agentId: 'qoder', sessionId: id, sourcePath: path };
  const adapter = new QoderAdapter();
  assert.equal((await adapter.discoverLocal([root])).sessions[0]?.bodyAvailable, false);
  await assert.rejects(adapter.readSession(ref), /unverified branch/);
  await writeFile(path, log(user('u', 'Question', { sessionId: id }), { type: 'system', subtype: 'rewind' }));
  await assert.rejects(adapter.readSession(ref), /unverified branch or rewind/);
  await writeFile(path, log(user('u', 'Wrong conversation', { sessionId: 'foreign' })));
  await assert.rejects(adapter.readSession(ref), /different session identity/);
  await writeFile(path, log(user('u', 'Conflicting conversation', { sessionId: id, session_id: 'foreign' })));
  await assert.rejects(adapter.readSession(ref), /conflicting session identities/);
  await writeFile(path, log(user('u', 'Question')) + '{"type":');
  await assert.rejects(adapter.readSession(ref), /Malformed Qoder transcript/);
  await writeFile(path, log(user('u', 'Question')));
  await put(`${id}-session.json`, JSON.stringify({ sessionId: 'foreign' }));
  await assert.rejects(adapter.readSession(ref), /metadata belongs to a different session/);
});
