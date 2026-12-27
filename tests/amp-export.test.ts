import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { AmpAdapter } from '../src/adapters/amp.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

test('Amp adds an explicit thread JSON without trusting its file name or inventing a continuation boundary', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'amp-explicit-export-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = 'T-11111111-2222-4333-8444-555555555555', path = join(root, 'research-backup.json');
  const data = { v: 0, id, title: 'Research archive', created: 1796280000000, updatedAt: 1796281000000,
    env: { initial: { cwd: root } },
    messages: [
      { role: 'user', content: 'Earlier observed Amp prompt' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'PRIVATE_REASONING' }, { type: 'text', text: 'Earlier observed Amp answer' }] },
      { role: 'info', content: [{ type: 'summary', summary: { type: 'message', summary: 'Amp saved summary evidence' } }] },
      { role: 'user', content: 'New Amp request' },
      { role: 'assistant', content: 'Later reply '.repeat(2500) },
    ] };
  const bytes = JSON.stringify(data);
  await writeFile(path, bytes);
  const a = new AmpAdapter();
  assert.equal((await a.discoverLocal([root])).sessions.length, 0);
  const detected = await a.detect([path]);
  assert.ok(detected.roots.some(p => p.endsWith('/research-backup.json')));
  const { sessions } = await a.discoverLocal(detected.roots.filter(p => p.endsWith('/research-backup.json')));
  assert.deepEqual(sessions.map(s => [s.sessionId, s.title, s.workspacePath, s.updatedAt, s.bodyAvailable]),
    [[id, data.title, root, data.updatedAt, true]]);
  const ref = sessions[0]!;
  const source = await new AmpAdapter().readSession(ref);
  assert.equal(source.activeContext, undefined);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Earlier observed Amp prompt', 'New Amp request']);
  const compiled = compileToDshV4(source, { sessionId: 'imported-amp-export', cwd: root, mode: 'full-fidelity',
    budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.coverage.observedTurns, 2);
  assert.equal(compiled.manifest.coverage.originalCompleteness, 'unknown');
  assert.equal(compiled.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
  assert.doesNotMatch(JSON.stringify(compiled.events), /PRIVATE_REASONING/);
  assert.ok(compiled.events.some(e => e.type === 'plugin:session-importer/source-checkpoint'));
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
    sdk.assertReleasedV4Relationships({ header: compiled.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const messages = new sdk.Session(compiled.header.id, stored, compiled.header, 'restore').deriveMessages();
    assert.match(JSON.stringify(messages), /New Amp request/);
    assert.doesNotMatch(JSON.stringify(messages), /PRIVATE_REASONING/);
    const finalReply = (messages.at(-1)?.content ?? []).map((part: { text?: string }) => part.text ?? '').join('');
    assert.ok(finalReply.length > 0 && finalReply.length < data.messages.at(-1)!.content.length);
  }
  assert.equal(await readFile(path, 'utf8'), bytes);
  await assert.rejects(a.readSession({ ...ref, sessionId: 'T-other' }), /identity changed/);
  await writeFile(path, JSON.stringify({ ...data, title: 'Renamed export' }));
  assert.notEqual((await a.readSession(ref)).sourceHash, source.sourceHash);
  await writeFile(path, JSON.stringify({ messages: data.messages }));
  assert.equal((await a.discoverLocal([path])).sessions.length, 0);
  await mkdir(join(root, 'threads'));
  const native = join(root, 'threads', `${id}.json`);
  await writeFile(native, JSON.stringify({ ...data, id: 'T-other' }));
  assert.equal((await a.discoverLocal([root])).sessions.length, 0);
  await writeFile(native, JSON.stringify({ ...data, id: undefined, messages: [{ role: 'info', content: [] }] }));
  const [metadataOnly] = (await a.discoverLocal([root])).sessions;
  assert.equal(metadataOnly?.bodyAvailable, false);
  await assert.rejects(a.readSession(metadataOnly!), /no readable user messages/);
});

test('workbench registers a single Amp export and previews only metadata', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'amp-export-host-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'amp-export.json');
  await writeFile(path, JSON.stringify({ id: 'T-test', title: 'Amp archive',
    messages: [{ role: 'user', content: 'PRIVATE_AMP_PROMPT' }, { role: 'assistant', content: 'PRIVATE_AMP_ANSWER' }] }));
  const amp = new AmpAdapter();
  const detect = amp.detect.bind(amp);
  t.mock.method(amp, 'detect', async (roots: string[]) => ({ ...await detect(roots), roots }));
  t.mock.method(AdapterRegistry.prototype, 'list', () => [amp]);
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const disposers: Array<() => void | Promise<void>> = [];
  apply({ connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    workspaceRegistry: { list: async () => [], create: async () => { throw Error('Not part of preview'); } },
    sessionPersistence: { create: async () => { throw Error('Not part of preview'); }, open: async () => { throw Error('Not part of preview'); } },
    effect(fn) { const dispose = fn(); if (dispose) disposers.push(dispose); } }, { directory: join(root, 'host') });
  t.after(async () => { for (const dispose of disposers) await dispose(); });
  async function request(endpoint: string, body?: object) {
    const url = new URL(`http://local/api/session-importer/${endpoint}`);
    const route = routes.get(url.pathname);
    assert.ok(route);
    const response = await route.fetch(new Request(url, body && { method: 'POST', body: JSON.stringify(body) }));
    assert.equal(response.status, 200);
    return response.json();
  }
  await request('custom-roots', { agentId: 'amp', path });
  const { sessions } = await request('local-index?agent=amp');
  assert.equal(sessions.length, 1);
  const preview = await request('preview', { ref: sessions[0] });
  assert.equal(preview.manifest.coverage.mode, 'full-fidelity');
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_AMP_/);
});

test('Amp keeps display-only and multiroot project identity without guessing a cwd', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'amp-projects-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const save = async (name: string, initial: object, profile: string) => {
    const dir = join(root, profile, 'threads3'), path = join(dir, `T-${name}.json`);
    await mkdir(dir, { recursive: true });
    await writeFile(path, JSON.stringify({ messages: [{ role: 'user', content: `${name} prompt` }],
      title: `${name} title`, id: `T-${name}`, v: 1, env: { initial } }));
    return path;
  };
  const one = await save('name', { trees: [{ displayName: 'Project A' }] }, 'profile-a');
  const multi = await save('multi', { trees: [
    { displayName: 'Second', uri: 'file:///workspace/second' }, { displayName: 'First', uri: 'file:///workspace/first' },
  ] }, 'profile-a');
  const explicit = await save('cwd', { cwd: '/workspace/preferred', trees: [
    { displayName: 'Local', uri: 'file:///workspace/first' }, { displayName: 'Remote', uri: 'vscode-remote://ssh-remote+sample/path' },
  ] }, 'profile-a');
  const copy = await save('name', { trees: [{ displayName: 'Project A' }] }, 'profile-b');
  const reader = new AmpAdapter(), { sessions } = await reader.discoverLocal([root, one]);
  const picked = (path: string) => sessions.find(s => s.sourcePath === path)!;
  assert.equal(sessions.length, 4);
  assert.equal(picked(one).project?.displayName, 'Project A');
  assert.equal(picked(one).workspacePath, undefined);
  assert.equal(picked(multi).project?.displayName, 'First + Second');
  assert.equal(picked(multi).workspacePath, undefined);
  assert.equal(picked(explicit).workspacePath, '/workspace/preferred');
  assert.notEqual(picked(one).project?.id, picked(copy).project?.id);
  assert.equal((await reader.listWorkspaces([root])).length, 4);
  await assert.rejects(reader.readSession({ ...picked(one), sourcePath: copy }), /Invalid Amp thread reference/);
  await assert.rejects(reader.readSession({ ...picked(explicit), workspacePath: '/other' }), /identity changed/);
});

test('Amp rejects duplicate envelope fields and does not retain partial tool output or injected blocks', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'amp-stream-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'export.json'), id = 'T-runtime';
  const reader = new AmpAdapter(), ref = { agentId: 'amp', sessionId: id, sourcePath: path };
  await writeFile(path, `{"id":"${id}","id":"T-other","messages":[{"role":"user","content":"Prompt"}]}`);
  await assert.rejects(reader.readSession(ref), /Duplicate Amp thread field/);
  await writeFile(path, `{"id":"${id}","messages":[{"role":"user","content":"Prompt"}],"messages":[]}`);
  await assert.rejects(reader.readSession(ref), /Duplicate Amp thread field/);
  await writeFile(path, JSON.stringify({ id, messages: [
    { role: 'user', content: [{ type: 'text', text: 'Prompt' }, { type: 'text', text: 'PRIVATE_THOUGHT', thought: true }] },
    { role: 'assistant', content: [
      { type: 'tool_use', id: 'a', name: 'read', input: {} },
      { type: 'tool_use', id: 'b', name: 'read', input: {}, complete: false },
    ] },
    { role: 'user', content: [
      { type: 'tool_result', toolUseID: 'a', run: { status: 'running', progress: 'PRIVATE_PROGRESS' } },
      { type: 'tool_result', toolUseID: 'a', run: { status: 'done', result: { success: false } }, content: 'File missing' },
      { type: 'tool_result', toolUseID: 'b', content: 'PRIVATE_PARTIAL' },
      { type: 'tool_result', toolUseID: 'a', run: { progress: 'PRIVATE_NO_STATUS' } },
    ] },
    { role: 'system', content: 'PRIVATE_SYSTEM' },
  ] }));
  const s = await reader.readSession(ref);
  assert.equal(s.turns.length, 1);
  assert.equal(s.droppedThinkingCount, 1);
  assert.equal(s.droppedSystemInjections, 1);
  assert.deepEqual(s.turns.flatMap(t => t.steps).flatMap(step => step.toolCalls).map(c => [c.callId, c.resultText, c.isError]),
    [['a', 'File missing', true]]);
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE_/);
  assert.equal(s.activeContext, undefined);
});

test('Amp streams a thread larger than the JavaScript heap without retaining attachment payloads', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'amp-long-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'long.json'), fd = await open(path, 'w');
  try {
    const image = JSON.stringify({ role: 'user', content: [{ type: 'image', data: 'x'.repeat(1024 * 1024) }] });
    await fd.writeFile('{"messages":[{"role":"user","content":"Early question"},');
    for (let n = 0; n < 80; n++) await fd.writeFile(`${image},`);
    await fd.writeFile('{"role":"user","content":"Latest question"}],"id":"T-long","title":"Native title","v":1}');
  } finally { await fd.close(); }
  const script = `
    import assert from 'node:assert/strict';
    import {AmpAdapter} from ${JSON.stringify(new URL('../src/adapters/amp.ts', import.meta.url).href)};
    const a = new AmpAdapter(), {sessions:[ref]} = await a.discoverLocal([process.argv[1]]);
    assert.ok(ref.sizeBytes > 80 * 1024 * 1024);
    assert.equal(ref.title, 'Native title');
    assert.deepEqual((await a.readSession(ref)).turns.map(t => t.userText), ['Early question', 'Latest question']);
  `;
  await promisify(execFile)(process.execPath, ['--max-old-space-size=64', '--input-type=module', '-e', script, path]);
});

test('Amp reads published v1 thread fixtures without inventing cwd or a native continuation window', {
  skip: !process.env.AMP_PUBLIC_FILES,
}, async () => {
  const paths = await Promise.all(process.env.AMP_PUBLIC_FILES!.split('\n').map(path => realpath(path)));
  const a = new AmpAdapter(), { sessions } = await a.discoverLocal(paths);
  assert.equal(sessions.length, 3);
  const basic = sessions.find(s => s.sourcePath.endsWith('thread_basic.json'))!;
  assert.equal(basic.workspacePath, '/home/user/code/app');
  assert.equal(basic.title, JSON.parse(await readFile(basic.sourcePath, 'utf8')).title);
  const tool = sessions.find(s => s.sourcePath.endsWith('thread_tools.json'))!;
  assert.equal(tool.workspacePath, undefined);
  assert.equal(tool.project?.displayName, 'app');
  for (const s of sessions) {
    const history = await a.readSession(s);
    assert.ok(history.turns.length > 0);
    assert.equal(history.activeContext, undefined);
    const out = compileToDshV4(history, { mode: 'full-fidelity', cwd: '/tmp', sessionId: 'amp-fixture', budget: { nativeMaxTokens: 256 } });
    validateDshV4Events(out.header, out.events);
    assert.ok(out.manifest.activeContext.estimatedTokens <= 256);
    if (s !== basic) assert.ok(history.turns.flatMap(turn => turn.steps).flatMap(step => step.toolCalls)
      .some(call => call.name === 'Read' && call.resultText?.includes('package main')));
    if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
      const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
        ...await import(process.env.DSH_FORMAT_MODULE) };
      const events = sdk.validateStoredEvents(out.header, JSON.parse(JSON.stringify(out.events)));
      sdk.assertReleasedV4Relationships({ header: out.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
      assert.ok(new sdk.Session(out.header.id, events, out.header, 'restore').deriveMessages().length > 0);
    }
  }
});
