import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { IFlowCliAdapter } from '../src/adapters/iflow-cli.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const adapter = new IFlowCliAdapter();
const id = 'session-demo';
const item = (uuid: string, parentUuid: string | null, ms: number, role: string, content: unknown) => ({
  uuid, parentUuid, timestamp: new Date(ms).toISOString(), sessionId: id, type: role,
  ...(role === 'user' ? { version: '1.0.0' } : {}),
  message: { role, content },
});
const call = (id: string, input = {}) => ({ type: 'tool_use', name: 'Read', id, input });
const result = (tool_use_id: string, content: string) => ({ type: 'tool_result', tool_use_id, content });
const read = (sourcePath: string, sessionId = id) => adapter.readSession({ agentId: adapter.id, sessionId, sourcePath });

test('iFlow streaming snapshots preserve early text and keyed tool pairs without duplicating calls', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'iflow-streaming-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, `${id}.jsonl`);
  const rows = [
    item('u', null, 0, 'user', 'Main request'),
    item('a', 'u', 10, 'assistant', [{ type: 'text', text: 'Early visible text' }, call('one')]),
    item('b', 'u', 11, 'assistant', [call('one'), call('two')]),
    item('r1', 'b', 12, 'user', [result('one', 'First result')]),
    item('r2', 'b', 13, 'user', [result('two', 'Second result')]),
    item('c', 'u', 2_000, 'assistant', [call('two'), { type: 'text', text: 'Final reply' }]),
  ];
  const put = (entries: object[]) => writeFile(path, entries.map(row => JSON.stringify(row)).join('\n') + '\n');
  await put(rows);
  const source = await read(path);
  assert.equal(source.activeContext, undefined);
  assert.deepEqual(source.turns.map(t => t.userText), ['Main request']);
  assert.deepEqual(source.turns[0]?.steps.map(s => s.assistantText).filter(Boolean), ['Early visible text', 'Final reply']);
  assert.deepEqual(source.turns[0]?.steps.flatMap(s => s.toolCalls.map(c => [c.callId, c.resultText])),
    [['one', 'First result'], ['two', 'Second result']]);

  await put(rows.map(row => row.uuid === 'b' ? item('b', 'u', 11, 'assistant', [call('one', { changed: true }), call('two')]) : row));
  await assert.rejects(read(path), /conflicting.*tool call/i);
  await put([...rows, item('u2', null, 3_000, 'user', 'Ambiguous alternate root')]);
  await assert.rejects(read(path), /ambiguous.*prompt/i);
  await put([...rows, { ...item('u2', 'c', 3_000, 'user', 'Foreign continuation'), sessionId: 'foreign' }]);
  await assert.rejects(read(path), /mixed.*session identities/i);
  await put([...rows, item('u2', 'c', 3_000, 'user', 'Linked next prompt')]);
  assert.deepEqual((await read(path)).turns.map(t => t.userText), ['Main request', 'Linked next prompt']);
});

test('iFlow reads all six tool pairs from the pinned AgentsView streaming fixture',
  { skip: !process.env.IFLOW_PUBLIC_FIXTURE }, async () => {
    const path = await realpath(process.env.IFLOW_PUBLIC_FIXTURE!);
    const source = await read(path, 'session-5de701fc-7454-4858-a249-95cac4fd3b51');
    const [selected] = (await adapter.discoverLocal([path])).sessions;
    assert.equal(selected?.bodyAvailable, true);
    if (process.platform !== 'win32') {
      assert.equal(selected?.workspacePath, undefined);
      assert.equal(selected?.project?.displayName, 'docker-image-retagger');
    }
    assert.equal(source.turns.length, 1);
    const calls = source.turns.flatMap(turn => turn.steps.flatMap(step => step.toolCalls));
    assert.equal(calls.length, 6);
    assert.ok(calls.every(c => c.resultText));
    assert.equal(source.activeContext, undefined);
    const { header, events, manifest } = compileToDshV4(source, {
      mode: 'full-fidelity', cwd: '/tmp', sessionId: 'iflow-public', budget: { nativeMaxTokens: 512 },
    });
    validateDshV4Events(header, events);
    assert.equal(manifest.coverage.observedTurns, 1);
    assert.ok(manifest.activeContext.estimatedTokens <= 512);
    if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
      const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
        ...await import(process.env.DSH_FORMAT_MODULE) };
      const stored = sdk.validateStoredEvents(header, JSON.parse(JSON.stringify(events)));
      sdk.assertReleasedV4Relationships({ header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
      new sdk.Session(header.id, stored, header, 'restore').deriveMessages();
    }
  });

const lines = (rows: object[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';

test('iFlow binds project and session identity to the source and reports metadata-only histories', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'iflow-projects-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = join(root, 'p1', 'projects', 'project');
  const second = join(root, 'p2', 'projects', 'project');
  await Promise.all([first, second].map(path => mkdir(path, { recursive: true })));
  const file = join(first, `${id}.jsonl`), copy = join(second, `${id}.jsonl`);
  const header = { type: 'session', id, cwd: root, title: 'Saved session title' };
  const rows = [header, { ...item('u', null, 1_000, 'user', 'First question'), cwd: root }];
  await Promise.all([
    writeFile(file, lines(rows)), writeFile(copy, lines(rows)),
    writeFile(join(first, 'metadata.jsonl'), lines([{ type: 'session', id: 'metadata', cwd: root, title: 'No transcript' }])),
    writeFile(join(first, 'misnamed.jsonl'), lines(rows)),
  ]);
  const { sessions, warning } = await adapter.discoverLocal([dirname(dirname(first)), second, file]);
  assert.ok(warning);
  assert.equal(sessions.length, 3);
  const ref = sessions.find(s => s.sourcePath === file)!;
  const other = sessions.find(s => s.sourcePath === copy)!;
  assert.equal(ref.title, header.title);
  assert.equal(ref.workspacePath, root);
  assert.notEqual(ref.project?.id, other.project?.id);
  assert.equal(sessions.find(s => s.sessionId === 'metadata')?.bodyAvailable, false);
  const source = await adapter.readSession(ref);
  assert.equal(source.title, ref.title);
  assert.equal(source.turns[0]?.userText, 'First question');
  assert.equal(await readFile(file, 'utf8'), lines(rows));
  await assert.rejects(adapter.readSession({ ...ref, sourcePath: copy }), /source reference/);
  await assert.rejects(adapter.readSession({ ...ref, workspacePath: '/wrong' }), /identity changed/);
  await assert.rejects(adapter.readSession(sessions.find(s => s.sessionId === 'metadata')!), /no readable public prompts/);
  const linked = join(first, 'linked.jsonl');
  await symlink(file, linked);
  await assert.rejects(read(linked), /non-linked journal/);
});

test('iFlow preserves typed tool output and rejects corruption or mismatched result IDs', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'iflow-evidence-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, `${id}.jsonl`);
  const rows = [item('u', null, 1_000, 'user', 'Question'),
    item('a', 'u', 2_000, 'assistant', [{ type: 'text', text: 'PRIVATE_THOUGHT', thought: true }, call('one')]),
    item('r', 'a', 3_000, 'user', [{ type: 'tool_result', tool_use_id: 'one', content: {
      callId: 'one', responseParts: { functionResponse: { response: { output: 'Visible result', state: 'PRIVATE_STATE' } } },
      resultDisplay: { cached: 'PRIVATE_DISPLAY' },
    } }])];
  await writeFile(path, lines(rows) + '{"incomplete":');
  const source = await read(path);
  assert.equal(source.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Visible result');
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  assert.match(source.warnings.join(' '), /unfinished final record/);
  assert.equal(source.activeContext, undefined);
  await writeFile(path, lines(rows.slice(0, 1)) + '{\n' + lines(rows.slice(1)));
  await assert.rejects(read(path), /Malformed iFlow record before the end/);
  await writeFile(path, lines(rows).replace('"callId":"one"', '"callId":"foreign"'));
  await assert.rejects(read(path), /result identity differs/);
  await writeFile(path, lines(rows).replace('"sessionId":"session-demo"', '"sessionId":"foreign"'));
  await assert.rejects(read(path), /Mixed iFlow session identities/);
});

test('iFlow workbench accepts an explicit JSONL and previews only coverage', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'iflow-host-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'chosen.jsonl');
  await writeFile(path, lines([{ type: 'session', id, title: 'Native title' }, item('u', null, 1_000, 'user', 'PRIVATE_PROMPT')]));
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const no = async () => { throw Error('Unexpected DSH write'); };
  apply({ connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    workspaceRegistry: { list: async () => [], create: no }, sessionPersistence: { create: no, open: no },
    effect(fn) { const dispose = fn(); if (dispose) t.after(dispose); },
  }, { directory: join(root, 'index') });
  const request = (endpoint: string, body?: unknown) => {
    const url = new URL(`/api/session-importer/${endpoint}`, 'http://local');
    return routes.get(url.pathname)!.fetch(new Request(url, body === undefined ? undefined : { method: 'POST', body: JSON.stringify(body) }));
  };
  assert.equal((await request('custom-roots', { agentId: adapter.id, path })).status, 200);
  const listing = await request(`local-index?agent=${adapter.id}`);
  const ref = (await listing.json()).sessions.find((r: { sourcePath: string }) => r.sourcePath === path);
  assert.equal(ref?.title, 'Native title');
  const preview = await request('preview', { ref });
  assert.equal(preview.status, 200);
  const result = await preview.json();
  assert.equal(result.manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_PROMPT|previewTurns/);
});

test('iFlow scans an attachment-heavy transcript beyond the heap limit', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'iflow-large-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, `${id}.jsonl`), fd = await open(path, 'w');
  try {
    await fd.writeFile(lines([item('u', null, 1_000, 'user', 'First question')]));
    const data = 'x'.repeat(1024 * 1024);
    for (let i = 0; i < 72; i++) await fd.writeFile(lines([item(`a${i}`, 'u', 2_000 + i, 'assistant', [{ type: 'image', data }])]));
    await fd.writeFile(lines([item('last', 'u', 3_000, 'assistant', 'Visible answer')]));
  } finally { await fd.close(); }
  const script = `
    import assert from 'node:assert/strict';
    import {IFlowCliAdapter} from ${JSON.stringify(new URL('../src/adapters/iflow-cli.ts', import.meta.url).href)};
    const adapter = new IFlowCliAdapter(), {sessions:[ref]} = await adapter.discoverLocal([process.argv[1]]);
    assert.ok(ref.sizeBytes > 72 * 1024 * 1024);
    const source = await adapter.readSession(ref);
    assert.deepEqual(source.turns.map(t => t.userText), ['First question']);
    assert.deepEqual(source.turns[0].steps.map(s => s.assistantText), ['Visible answer']);
  `;
  await promisify(execFile)(process.execPath, ['--max-old-space-size=64', '--input-type=module', '-e', script, path]);
});
