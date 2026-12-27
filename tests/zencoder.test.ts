import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { ZencoderAdapter } from '../src/adapters/zencoder.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const agentId = 'zencoder', id = 'example', cwd = '/work/repo', stamp = '2026-01-01T00:00:00Z';
const text = (text: string, tag?: string) => ({ type: 'text', text, tag });
const row = (role: string, ...content: object[]) => ({ role, content });
const ref = (sourcePath: string) => ({ agentId, sessionId: id, sourcePath });
const header = { id, version: '1', createdAt: stamp, updatedAt: stamp };
const lines = (rows: object[]) => rows.map(value => JSON.stringify(value)).join('\n') + '\n';
const pathOf = (root: string, sourceId = id) => join(root, `${sourceId}.jsonl`);
async function temp(t: { after(fn: () => Promise<void>): void }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'zencoder-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function put(path: string, rows: object[]) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, lines(rows));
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

test('Zencoder keeps native titles, recorded cwd and explicit continuation lineage separate across profiles', async t => {
  const root = await temp(t), a = new ZencoderAdapter(), one = join(root, 'p1'), two = join(root, 'p2');
  const path = pathOf(one);
  await put(path, [{ ...header, parentId: 'previous', creationReason: 'summarizedContinuation', title: 'Saved title' },
    { role: 'system', content: `PRIVATE_SYSTEM\nWorking directory: ${cwd}\nOS: macos` },
    row('user', text('First prompt')), row('assistant', text('First answer'))]);
  await put(pathOf(two), [{ ...header, parentId: 'unrelated', creationReason: 'newChat', cwd }, row('user', text('Other profile'))]);
  await put(join(one, 'backup', `${id}.jsonl`), [header, row('user', text('PRIVATE_BACKUP'))]);
  await put(pathOf(one, 'other-project'), [{ ...header, id: 'other-project', cwd: '/other/repo' }, row('user', text('Other project'))]);
  const found = (await a.discoverLocal([one, two, path])).sessions;
  assert.equal(found.length, 3);
  const groups = await a.listWorkspaces([one, two]);
  assert.equal(groups.length, 3);
  const file = found.find(s => s.sourcePath === path)!;
  assert.equal(file.title, 'Saved title');
  assert.equal(file.workspacePath, cwd);
  assert.equal(file.parentSessionId, 'previous');
  assert.equal(file.relation, 'child');
  assert.equal(found.find(s => s.sourcePath === pathOf(two))?.parentSessionId, undefined);
  const archive = await a.readSession(file);
  assert.equal(archive.parentSessionId, 'previous');
  assert.deepEqual(archive.turns.map(s => s.userText), ['First prompt']);
  assert.doesNotMatch(JSON.stringify(archive), /PRIVATE_/);
  await assert.rejects(a.readSession({ ...file, sourceProfile: two }), /Invalid Zencoder/);
});

test('Zencoder filters host tags, retains matched tool data, and closes pairing at the next user turn', async t => {
  const root = await temp(t), path = pathOf(root);
  const call = (toolCallId: string) => ({ type: 'tool-call', toolCallId, toolName: 'Edit', input: { path: 'a.ts' } });
  const result = (toolCallId: string, toolName: string, value: string) => ({ type: 'tool-result', toolCallId, toolName,
    content: [text(value), text('PRIVATE_TOOL_TAG', 'todo-reminder')], isError: true });
  await put(path, [header, row('user', text('PRIVATE_ONLY', 'instructions')),
    row('user', text('Real request', 'user-input'), text('PRIVATE_TODO', 'todo-reminder'), { type: 'skill', content: 'PRIVATE_SKILL' }),
    row('assistant', { type: 'reasoning', text: 'PRIVATE_THINK' }, call('tool-a'), call('tool-b')),
    row('tool', result('tool-b', 'WrongName', 'PRIVATE_MISMATCH'), result('tool-a', 'Edit', 'Recorded failure')),
    { role: 'finish', reason: 'endTurn' }, row('user', text('Next question')),
    row('tool', result('tool-b', 'Edit', 'PRIVATE_LATE')), row('assistant', text('Latest answer'))]);
  const before = await readFile(path), s = await new ZencoderAdapter().readSession(ref(path));
  assert.deepEqual(s.turns.map(t => t.userText), ['Real request', 'Next question']);
  assert.equal(s.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Recorded failure');
  assert.equal(s.turns[0]?.steps[0]?.toolCalls[0]?.isError, true);
  assert.equal(s.turns[0]?.steps[0]?.toolCalls[1]?.resultText, undefined);
  assert.deepEqual(s.changedFiles, ['a.ts']);
  assert.equal(s.droppedThinkingCount, 1);
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE_/);
  assert.deepEqual(await readFile(path), before);
  await restore(compileToDshV4(s, { sessionId: 'zencoder-tools', cwd, mode: 'full-fidelity' }));
  await appendFile(path, lines([row('assistant', text('Updated answer'))]));
  assert.notEqual((await new ZencoderAdapter().readSession(ref(path))).sourceHash, s.sourceHash);
});

test('Zencoder budgets DSH continuation without trimming the observed archive', async t => {
  const root = await temp(t), path = pathOf(root);
  await put(path, [header, row('user', text('First prompt')), row('assistant', text('Long old reply. '.repeat(12_000))),
    row('user', text('Latest prompt')), row('assistant', text('Latest reply'))]);
  const s = await new ZencoderAdapter().readSession(ref(path));
  assert.equal(s.activeContext, undefined);
  const full = compileToDshV4(s, { sessionId: 'zencoder-budget', cwd, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  assert.equal(full.manifest.coverage.observedTurns, 2);
  assert.equal(full.manifest.activeContext.kind, 'bounded-history');
  assert.equal(full.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(full.manifest.activeContext.estimatedTokens <= 512);
  assert.match(JSON.stringify(full.events), /(Long old reply\. ){400}/);
  const messages = await restore(full);
  if (messages !== undefined) {
    assert.match(messages, /Latest prompt.*Latest reply/);
    assert.doesNotMatch(messages, /(Long old reply\. ){400}/);
  }
});

test('Zencoder rejects unreadable, malformed, unknown and linked sessions', async t => {
  const root = await temp(t), path = pathOf(root), a = new ZencoderAdapter();
  await put(path, [header, row('user', text('Hidden', 'instructions')), row('assistant', text('No user prompt'))]);
  assert.equal((await a.discoverLocal([root])).sessions[0]?.bodyAvailable, false);
  await assert.rejects(a.readSession(ref(path)), /No readable public user turns/);
  await put(path, [{ ...header, id: 'other' }, row('user', text('Wrong identity'))]);
  await assert.rejects(a.readSession(ref(path)), /identities disagree/);
  await put(path, [{ ...header, version: '2' }]);
  await assert.rejects(a.readSession(ref(path)), /Unsupported Zencoder/);
  await put(path, [header, row('user', text('Valid prefix'))]);
  await appendFile(path, '{invalid\n');
  await assert.rejects(a.readSession(ref(path)), /Malformed Zencoder transcript/);
  const external = join(root, 'source.txt');
  await rm(path);
  await put(external, [header, row('user', text('Linked'))]);
  await symlink(external, path);
  await assert.rejects(a.readSession(ref(path)), /regular, non-linked/);
  assert.equal((await a.discoverLocal([root])).sessions.length, 0);
});

test('Zencoder streams private diagnostic-heavy JSONL under a 64 MiB JS heap', async t => {
  const root = await temp(t), path = pathOf(root);
  await put(path, [header, row('user', text('Early prompt'))]);
  const block = Buffer.from(lines([{ role: 'system', content: 'PRIVATE_DIAGNOSTIC'.repeat(200) }]).repeat(256));
  const fd = await open(path, 'a');
  try { for (let i = 0; i < 125; i++) await fd.writeFile(block); }
  finally { await fd.close(); }
  await appendFile(path, lines([row('assistant', text('Late public reply'))]));
  const url = new URL('../src/adapters/zencoder.ts', import.meta.url).href;
  const run = `import { ZencoderAdapter } from ${JSON.stringify(url)};
    console.log(JSON.stringify((await new ZencoderAdapter().readSession(${JSON.stringify(ref(path))})).turns));`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--max-old-space-size=64', '--input-type=module', '-e', run]);
  assert.match(stdout, /Early prompt.*Late public reply/);
  assert.doesNotMatch(stdout, /PRIVATE_DIAGNOSTIC/);
});

test('Zencoder is selectable in the workbench and preview does not return transcript excerpts', async t => {
  const root = await temp(t), path = pathOf(root);
  await put(path, [{ ...header, title: 'Saved title' }, row('user', text('PRIVATE_PROMPT'))]);
  assert.ok(new AdapterRegistry().get(agentId) instanceof ZencoderAdapter);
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
  const { sessions } = await request('local-index?agent=zencoder');
  const selected = sessions.find((r: { sourcePath: string }) => r.sourcePath === path);
  assert.equal(selected.title, 'Saved title');
  const preview = await request('preview', { ref: selected });
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.equal(preview.manifest.coverage.originalCompleteness, 'unknown');
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_PROMPT|previewTurns/);
});

test('Zencoder reads all three public fixtures without replaying their reasoning',
  { skip: !process.env.ZENCODER_PUBLIC_ROOT }, async () => {
    const base = process.env.ZENCODER_PUBLIC_ROOT!, a = new ZencoderAdapter();
    const fixtures = [
      ['zencoder/session_basic.jsonl', 'abc-123', 'Fix the off-by-one error in pagination.'],
      ['zencoder/session_tools.jsonl', 'tc-123', 'Read the pagination helper.'],
      ['data-version-corpus/zencoder/abc-def-123.jsonl', 'tc-123', 'Read the file.'],
    ];
    for (const [i, [input, sourceId, title]] of fixtures.entries()) {
      const path = join(base, input!);
      const selected = (await a.discoverLocal([path])).sessions[0]!;
      assert.equal(selected.sessionId, sourceId);
      assert.equal(selected.title, title);
      const s = await a.readSession(selected);
      assert.equal(s.turns.length, 1);
      assert.doesNotMatch(JSON.stringify(s), /Open the helper first|Let me think about this/);
      if (i === 1) assert.match(s.turns[0]?.steps[0]?.toolCalls[0]?.resultText ?? '', /def paginate/);
      await restore(compileToDshV4(s, { sessionId: `zencoder-public-${i}`, cwd, mode: 'full-fidelity' }));
    }
  });
