import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, open, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { CodebuffAdapter } from '../src/adapters/codebuff.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const id = '2026-07-15T20-01-32.065Z';
const stamp = '2026-07-15T20:01:32.065Z';
const agent = 'codebuff';
const transcript = (root: string, project: string) =>
  join(root, 'projects', project, 'chats', id, 'chat-messages.json');
const user = (content: string) => ({ id: 'user-1', variant: 'user', content, timestamp: stamp });
const reply = (content: string) => ({ id: 'ai-1', variant: 'ai', content: '', timestamp: stamp,
  blocks: [{ type: 'text', textType: 'text', content }] });
async function temp(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codebuff-import-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function put(path: string, rows: unknown[]) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(rows));
}
async function restored(result: ReturnType<typeof compileToDshV4>) {
  validateDshV4Events(result.header, result.events);
  if (!process.env.DSH_CONTRACT_MODULE || !process.env.DSH_SESSION_MODULE || !process.env.DSH_FORMAT_MODULE) return;
  const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
    ...await import(process.env.DSH_FORMAT_MODULE) };
  const events = sdk.validateStoredEvents(result.header, JSON.parse(JSON.stringify(result.events)));
  sdk.assertReleasedV4Relationships({ header: result.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
  return JSON.stringify(new sdk.Session(result.header.id, events, result.header, 'restore').deriveMessages());
}

test('Codebuff/Freebuff discovers native projects and imports public dialogue in block order', async t => {
  const root = await temp(t), mirror = join(root, 'other-profile');
  const path = transcript(root, 'one'), second = transcript(root, 'two'), other = transcript(mirror, 'one');
  await put(second, [user('Second project prompt')]);
  await put(other, [user('Other profile prompt')]);
  const rows = [user(`ARCHIVE_ONLY ${'early context '.repeat(1400)}`), reply('Earlier answer'), user('Current question'), {
    ...reply('Reading now'), content: 'PRIVATE_DUPLICATE', metadata: { runState: { notes: 'PRIVATE_SNAPSHOT' } },
    blocks: [...reply('Reading now').blocks,
      { type: 'tool', toolCallId: 'read', toolName: 'read_files', input: { paths: ['src/main.ts'] }, output: 'Evidence',
        outputRaw: { extra: 'PRIVATE_RAW' }, agentId: 'root-agent-id', includeToolCall: false },
      { type: 'text', textType: 'reasoning', content: 'PRIVATE_REASONING' },
      { type: 'agent', content: 'PRIVATE_CHILD', blocks: [{ type: 'text', content: 'PRIVATE_NESTED' }] },
      { type: 'tool', toolCallId: 'hidden', toolName: 'set_messages', includeToolCall: false, input: { text: 'PRIVATE_TOOL' } },
      { type: 'text', textType: 'text', content: 'Current answer' }],
  }, { ...reply('PRIVATE_SYSTEM'), id: 'sys-1' }];
  await put(path, rows);
  const title = join(dirname(path), 'chat-title.txt');
  await writeFile(title, 'Native title\n');
  const state = join(dirname(path), 'run-state.json');
  await writeFile(state, JSON.stringify({ sessionState: { fileContext: { cwd: '/different/project' },
    mainAgentState: { messageHistory: [{ role: 'user', content: 'PRIVATE_UNBOUND' }] } } }));
  const wrong = join(root, 'projects', 'other', id, 'chat-messages.json');
  await put(wrong, [user('Not a native path')]);
  const linked = transcript(root, 'symlink');
  await mkdir(dirname(linked), { recursive: true });
  await symlink(second, linked);
  const before = await Promise.all([path, state, title].map(p => readFile(p)));
  const adapter = new CodebuffAdapter();
  assert.ok(new AdapterRegistry().get(agent) instanceof CodebuffAdapter);
  const { sessions } = await adapter.discoverLocal([root, dirname(path), path, mirror]);
  assert.equal(sessions.length, 3);
  assert.equal(new Set(sessions.map(s => s.project?.id)).size, 3);
  const ref = sessions.find(s => s.sourcePath === path)!;
  assert.equal(ref.projectSource, 'native');
  assert.equal(ref.title, 'Native title');
  assert.equal(ref.workspacePath, undefined);
  assert.notEqual(ref.sessionId, sessions.find(s => s.sourcePath === second)!.sessionId);
  assert.equal(sessions.find(s => s.sourcePath === second)!.title, 'Second project prompt');
  assert.equal((await adapter.readSession(sessions.find(s => s.sourcePath === second)!)).turns[0]!.steps.length, 0);
  const [workspace] = (await adapter.listWorkspaces([root])).filter(w => w.id === ref.project?.id);
  assert.deepEqual((await adapter.listSessions(workspace!)).map(s => s.sessionId), [ref.sessionId]);

  const source = await new CodebuffAdapter().readSession(ref);
  assert.equal(source.title, 'Native title');
  assert.equal(source.originalCwd, undefined);
  assert.equal(source.activeContext, undefined);
  assert.equal(source.createdAt, Date.parse(stamp));
  assert.equal(source.turns.length, 2);
  assert.ok(source.turns[0]!.userText === rows[0]!.content, 'Preserves the original prompt without trimming');
  assert.equal(source.turns[1]!.userText, 'Current question');
  const steps = source.turns[1]!.steps;
  assert.deepEqual(steps.map(step => step.assistantText), ['Reading now', '', 'Current answer']);
  assert.equal(steps[1]!.toolCalls[0]!.resultText, 'Evidence');
  assert.equal(source.droppedThinkingCount, 1);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  assert.deepEqual(await Promise.all([path, state, title].map(p => readFile(p))), before);
  await assert.rejects(adapter.readSession({ ...ref, sessionId: `other:${id}` }), /reference/);
  await assert.rejects(adapter.readSession({ ...ref, sourcePath: other }), /reference/);
  await assert.rejects(adapter.readSession({ ...ref, sourcePath: linked }), /reference|regular/);
  await writeFile(title, 'Renamed title');
  assert.notEqual((await adapter.readSession(ref)).sourceHash, source.sourceHash);

  const compiled = compileToDshV4(source, { sessionId: 'codebuff', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 256 } });
  assert.equal(compiled.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 256);
  assert.deepEqual(compiled.manifest.coverage.retainedRanges, [{ start: 1, end: 2 }]);
  assert.equal(compiled.manifest.coverage.originalCompleteness, 'unknown');
  assert.match(JSON.stringify(compiled.events), /ARCHIVE_ONLY/);
  const model = await restored(compiled);
  if (model) {
    assert.match(model, /Current question.*Current answer/);
    assert.doesNotMatch(model, /PRIVATE_|(?:early context ){100}/);
  }
});

test('Codebuff explicit file selection previews metadata and rejects damaged transcripts without changing them', async t => {
  const root = await temp(t), path = transcript(root, 'project');
  await put(path, [user('PRIVATE_PROMPT'), reply('PRIVATE_ANSWER')]);
  const adapter = new CodebuffAdapter(), routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const cleanup: Array<() => void | Promise<void>> = [];
  const detect = adapter.detect.bind(adapter);
  t.mock.method(adapter, 'detect', async (roots: string[]) => ({ ...await detect(roots), roots }));
  t.mock.method(AdapterRegistry.prototype, 'list', () => [adapter]);
  apply({
    connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    workspaceRegistry: { list: async () => [], create: async () => { throw Error('Unexpected workspace creation'); } },
    sessionPersistence: { create: async () => { throw Error('Unexpected session creation'); }, open: async () => { throw Error('Unexpected session access'); } },
    effect(fn) { const dispose = fn(); if (dispose) cleanup.push(dispose); },
  }, { directory: join(root, 'host') });
  t.after(async () => { for (const dispose of cleanup.reverse()) await dispose(); });
  async function request(endpoint: string, body?: object) {
    const url = new URL(`http://local/api/session-importer/${endpoint}`);
    const response = await routes.get(url.pathname)!.fetch(new Request(url, body && { method: 'POST', body: JSON.stringify(body) }));
    assert.equal(response.status, 200);
    return response.json();
  }
  await request('custom-roots', { agentId: agent, path });
  const { sessions } = await request('local-index?agent=codebuff');
  assert.equal(sessions.length, 1);
  const preview = await request('preview', { ref: sessions[0] });
  assert.equal(preview.manifest.coverage.mode, 'full-fidelity');
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_|previewTurns/);
  const broken = '[{"id":"u","variant":"user","content":"No closing bracket"}';
  await writeFile(path, broken);
  await assert.rejects(adapter.readSession(sessions[0]), /Invalid Codebuff transcript JSON/);
  assert.equal(await readFile(path, 'utf8'), broken);
});

test('Codebuff uses only a matching catalog cache and the archive retains native message times', async t => {
  const root = await temp(t), path = transcript(root, 'project'), second = transcript(root, 'empty');
  const time = Date.parse(stamp) + 3000;
  await put(path, [{ ...user('Actual prompt'), id: `user-${time}`, timestamp: '03:04 PM' }]);
  await put(second, []);
  await writeFile(join(dirname(second), 'chat-title.txt'), 'A title is not a transcript');
  const info = await stat(path), meta = join(dirname(path), 'chat-meta.json'), adapter = new CodebuffAdapter();
  const cache = { messagesSize: info.size, messagesMtimeMs: info.mtimeMs, messageCount: 1, firstPrompt: 'Cached prompt' };
  await writeFile(meta, JSON.stringify(cache));
  const roots = [join(root, 'projects', 'project', 'chats'), root];
  const listing = async () => (await adapter.discoverLocal(roots)).sessions;
  const listed = await listing();
  assert.equal(listed.find(row => row.sourcePath === second)?.bodyAvailable, false);
  const ref = listed.find(row => row.sourcePath === path)!;
  assert.equal(ref.title, 'Cached prompt');
  const canonical = await adapter.readSession(ref);
  assert.equal(canonical.title, 'Actual prompt');
  assert.equal(canonical.turns[0]?.timestamp, time);
  await writeFile(meta, JSON.stringify({ ...cache, messagesMtimeMs: cache.messagesMtimeMs - 1000, firstPrompt: 'STALE' }));
  assert.equal((await listing()).find(row => row.sourcePath === path)?.title, 'Actual prompt');
  assert.equal((await adapter.readSession(ref)).sourceHash, canonical.sourceHash);
});

test('Codebuff streams a large old-format private snapshot without allocating it as JS text', async t => {
  const root = await temp(t), path = transcript(root, 'project');
  await put(path, []);
  const f = await open(path, 'w');
  try {
    const start = JSON.stringify([user('Early prompt'), reply('Early answer')]).slice(0, -1);
    await f.write(`${start},{"id":"ai-private","variant":"ai","metadata":{"runState":{"data":"`);
    const chunk = Buffer.alloc(1024 * 1024, 'x');
    for (let i = 0; i < 105; i++) await f.write(chunk);
    await f.write(`"}}},${JSON.stringify(user('Late prompt'))},${JSON.stringify(reply('Late answer'))}]`);
  } finally { await f.close(); }
  const module = new URL('../src/adapters/codebuff.ts', import.meta.url).href;
  const script = `import { CodebuffAdapter } from ${JSON.stringify(module)};
    const adapter = new CodebuffAdapter();
    const result = await adapter.readSession({agentId: 'codebuff', sessionId: 'project:${id}', sourcePath: process.argv[1]});
    console.log(JSON.stringify(result.turns.map(t => [t.userText, ...t.steps.map(s => s.assistantText)])));`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--max-old-space-size=64', '--input-type=module', '-e', script, path],
    { timeout: 60_000 });
  assert.deepEqual(JSON.parse(stdout), [['Early prompt', 'Early answer'], ['Late prompt', 'Late answer']]);
});

test('Codebuff reads public legacy tool blocks and rejects an assistant-only fragment',
  { skip: !process.env.CODEBUFF_PUBLIC_FIXTURES }, async t => {
    const root = await temp(t), fixtures = process.env.CODEBUFF_PUBLIC_FIXTURES!;
    const a = transcript(root, 'tool-sample'), b = transcript(root, 'assistant-only');
    await put(a, JSON.parse(await readFile(join(fixtures, 'codebuff/chat-messages.json'), 'utf8')));
    await put(b, JSON.parse(await readFile(join(fixtures, 'data-version-corpus/codebuff/project/chats', id, 'chat-messages.json'), 'utf8')));
    const adapter = new CodebuffAdapter(), { sessions } = await adapter.discoverLocal([root]);
    assert.equal(sessions.length, 2);
    const source = await adapter.readSession(sessions.find(s => s.sourcePath === a)!);
    assert.deepEqual(source.turns[0]!.steps.map(s => s.assistantText), [
      'Reading the form component first.', '', 'I added required-field checks to the email input.',
    ]);
    assert.equal(source.turns[0]!.steps[1]!.toolCalls[0]!.resultText, 'export function Signup() {}');
    const fragment = sessions.find(s => s.sourcePath === b)!;
    assert.equal(fragment.bodyAvailable, false);
    await assert.rejects(adapter.readSession(fragment), /No readable user turns/);
    await restored(compileToDshV4(source, { sessionId: 'codebuff-fixture', cwd: root, mode: 'full-fidelity' }));
  });
