import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const agentId = 'amazon-q-ide', sessionId = 'f03411e3-c981-4c35-8bb5-fc42bcc5d181';
const first = '2026-12-03T01:00:00.000Z';
const prompt = (body: string, fields = {}) => ({ type: 'prompt', body, timestamp: first, ...fields });
const answer = (body: string, fields = {}) => ({ type: 'answer', body, ...fields });
const conversation = (conversationId: string, ...messages: object[]) => ({ conversationId, clientType: 'IDE-VSCode', messages });
const tab = (...conversations: object[]) => ({ historyId: sessionId, updatedAt: Date.parse('2026-12-04T01:00:00.000Z'),
  title: 'Stored tab title', tabType: 'cwc', isOpen: false, conversations });
const put = (path: string, ...tabs: object[]) => writeFile(path, JSON.stringify({ collections: [
  { name: 'settings', data: [{ content: 'PRIVATE_SETTINGS' }] }, { name: 'tabs', data: tabs },
] }));
const registry = () => {
  const a = new AdapterRegistry().get(agentId);
  assert.ok(a?.discoverLocal);
  return { a, discover: a.discoverLocal.bind(a), read: a.readSession.bind(a) };
};

async function setup(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-amazon-q-ide-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const history = join(dir, 'history'), copy = join(dir, 'copy');
  await Promise.all([mkdir(history), mkdir(copy)]);
  const sourcePath = join(history, `chat-history-${'a'.repeat(64)}.json`);
  const copiedPath = join(copy, `chat-history-${'a'.repeat(64)}.json`);
  return { dir, history, copy, sourcePath, copiedPath, ref: { agentId, sessionId, sourcePath } };
}

test('Amazon Q IDE preserves the native tab identity, workspace bucket, segment order, and keyed tools', async t => {
  const f = await setup(t);
  await put(f.sourcePath, tab(
    conversation('', prompt('First question', { userInputMessageContext: { editorState: 'PRIVATE_EDITOR_STATE' } }),
      prompt('PRIVATE_HIDDEN_PROMPT', { shouldDisplayMessage: false }),
      answer('First answer', { toolUses: [{ toolUseId: 'call-1', name: 'fsRead', input: { path: 'README.md' } }] }),
      prompt('PRIVATE_TOOL_PROMPT', { shouldDisplayMessage: false, userInputMessageContext: { toolResults: [
        { toolUseId: 'call-1', status: 'error', content: [{ text: 'File not found' }] },
        { toolUseId: 'foreign', content: [{ text: 'PRIVATE_UNMATCHED' }] },
      ] } }), answer('Working...', { shouldDisplayMessage: false })),
    conversation('next-segment', answer('Continuation of first answer'),
      prompt('Second question', { timestamp: '2026-12-02T00:00:00.000Z' }), answer('Second answer')),
  ));
  await put(f.copiedPath, { ...tab(conversation('other', prompt('Copied data'))), title: 'Copied title' });
  const before = await readFile(f.sourcePath);
  const { a, discover } = registry();
  assert.ok((await a.detect([f.history])).roots.includes(f.history));
  const { sessions, warning } = await discover([f.history, f.sourcePath, f.copy]);
  assert.equal(warning, undefined);
  assert.equal(sessions.length, 2);
  assert.deepEqual(sessions.map(s => s.sessionId), [sessionId, sessionId]);
  assert.equal(new Set(sessions.map(s => s.project?.id)).size, 2);
  assert.ok(sessions.every(s => s.project?.path === null && s.workspacePath === undefined));
  const workspaces = await a.listWorkspaces([f.history, f.copy]);
  assert.equal((await a.listSessions(workspaces.find(w => w.sourceRoot === f.sourcePath)!))[0]?.title, 'Stored tab title');
  const source = await registry().read(sessions[0]!);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['First question', 'Second question']);
  assert.equal(source.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'File not found');
  assert.equal(source.turns[0]?.steps[0]?.toolCalls[0]?.isError, true);
  assert.equal(source.turns[0]?.steps[1]?.assistantText, 'Continuation of first answer');
  assert.equal(source.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_|Working/);
  assert.deepEqual(await readFile(f.sourcePath), before);
});

test('Amazon Q IDE archives long text and independently budgets DSH model history', async t => {
  const f = await setup(t);
  await put(f.sourcePath, tab(conversation('current', prompt('First prompt'), answer('OLD_BODY '.repeat(15000) + 'ARCHIVE_END'),
    prompt('Last prompt'), answer('Last answer'))));
  const source = await registry().read(f.ref);
  const result = compileToDshV4(source, { sessionId: 'target', cwd: f.dir, mode: 'full-fidelity', budget: { nativeMaxTokens: 512, maxTokens: 512 } });
  validateDshV4Events(result.header, result.events);
  assert.equal(result.manifest.coverage.observedTurns, 2);
  assert.equal(result.manifest.coverage.originalCompleteness, 'unknown');
  assert.equal(result.manifest.activeContext.kind, 'bounded-history');
  assert.equal(result.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(result.manifest.activeContext.estimatedTokens <= 512);
  assert.match(JSON.stringify(result.events), /ARCHIVE_END/);
  if (process.env.DSH_SESSION_MODULE) {
    const { Session } = await import(process.env.DSH_SESSION_MODULE);
    const active = JSON.stringify(new Session(result.header.id, result.events, result.header, 'restore').deriveMessages());
    assert.match(active, /Last prompt.*Last answer/);
    assert.doesNotMatch(active, /ARCHIVE_END/);
  }
});

test('Amazon Q IDE refuses duplicate tab identities, linked stores, and ambiguous segment order', async t => {
  const f = await setup(t), { read, discover } = registry();
  const valid = tab(conversation('session', prompt('Visible')));
  await put(f.sourcePath, valid, valid);
  assert.equal((await discover([f.history])).sessions.length, 0);
  await assert.rejects(read(f.ref), /duplicate.*tab/i);
  await put(f.sourcePath, tab(conversation('same', prompt('One')), conversation('same', prompt('Two'))));
  await assert.rejects(read(f.ref), /sequence/i);
  const collection = JSON.stringify({ name: 'tabs', data: [valid] });
  await writeFile(f.sourcePath, `{"collections":[${collection},${collection}]}`);
  await assert.rejects(read(f.ref), /duplicate.*tabs/i);
  await writeFile(f.sourcePath, `{"collections":[${collection}],"truncated":`);
  await assert.rejects(read(f.ref), /invalid.*json/i);
  await put(f.sourcePath, valid);
  const reviewed = await read(f.ref);
  await put(f.sourcePath, tab(conversation('session', prompt('Visible'), answer('Later response'))));
  assert.notEqual((await read(f.ref)).sourceHash, reviewed.sourceHash);
  await rm(f.sourcePath);
  await put(f.copiedPath, valid);
  await symlink(f.copiedPath, f.sourcePath);
  await assert.rejects(read(f.ref), /regular file/i);
});

test('Amazon Q IDE scans a 200 MiB workspace store without retaining other tabs', { timeout: 30000 }, async t => {
  const f = await setup(t), file = await open(f.sourcePath, 'w');
  try {
    await file.writeFile('{"collections":[{"name":"tabs","data":[');
    const hidden = answer('x'.repeat(1024 * 1024), { shouldDisplayMessage: false });
    for (let i = 0; i < 200; i++) {
      await file.writeFile(`${JSON.stringify({ ...tab(conversation('id', prompt('Other tab'), hidden)),
        historyId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}` })},`);
    }
    await file.writeFile(`${JSON.stringify(tab(conversation('id', prompt('Selected prompt'))))}]}]}`);
  } finally { await file.close(); }
  const module = new URL('../src/adapters/amazon-q-ide.ts', import.meta.url).href;
  const { stdout } = await promisify(execFile)(process.execPath, ['--max-old-space-size=96', '--input-type=module', '-e', `
    import { AmazonQIdeAdapter } from ${JSON.stringify(module)};
    const a = new AmazonQIdeAdapter();
    const found = await a.discoverLocal([process.argv[1]]);
    const selected = await a.readSession({ ...found.sessions.at(-1), sourcePath: process.argv[1] });
    process.stdout.write(JSON.stringify([found.sessions.length, selected.turns[0].userText]));
  `, f.sourcePath], { timeout: 25000 });
  assert.deepEqual(JSON.parse(stdout), [201, 'Selected prompt']);
});

test('Amazon Q IDE source file is manually selectable and host preview contains no history excerpts', async t => {
  const f = await setup(t);
  await put(f.sourcePath, tab(conversation('session', prompt('PRIVATE_PREVIEW'))));
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const no = async () => { throw new Error('Unexpected DSH write'); };
  apply({
    connection: { fetch: { register(r) { routes.set(r.path, r); } } },
    workspaceRegistry: { list: async () => [], create: no },
    sessionPersistence: { create: no, open: no },
    effect(fn) { const dispose = fn(); if (dispose) t.after(dispose); },
  }, { directory: join(f.dir, 'index') });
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
