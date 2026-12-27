import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFile, copyFile, mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { KimiWorkAdapter } from '../src/adapters/kimi-work.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const agentId = 'kimi-work', cwd = '/workspace/book', workspace = 'wd_book_a01122334455', conv = 'conv-sample';
const stamp = 1_770_000_000_000;
const header = { type: 'metadata', protocol_version: '1.4', created_at: stamp };
const prompt = (text: string, id = 1, kind = 'user') => ({ type: 'turn.prompt', turnId: id, time: stamp,
  origin: { kind }, input: [{ type: 'text', text }] });
const event = (type: string, payload: object) => ({ type: 'context.append_loop_event', time: stamp, event: { type, ...payload } });
const answer = (text: string, id = 1) => event('content.part', { turnId: id, part: { type: 'text', text } });
const pathOf = (root: string, id = conv, name: string | null = 'main') => join(root, workspace, id,
  ...(name ? ['agents', name] : []), 'wire.jsonl');
const selection = (path: string, name: string | null = 'main') =>
  ({ sourcePath: path, agentId, sessionId: [workspace, name, conv].filter(Boolean).join(':') });
async function put(path: string, rows: object[]) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
}
async function temp(t: { after(fn: () => Promise<void>): void }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kimi-work-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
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

test('Kimi Work keeps project and profile identity separate, skips auxiliary tasks and distinguishes subagents', async t => {
  const root = await temp(t), a = new KimiWorkAdapter();
  const first = join(root, 'p1'), second = join(root, 'p2');
  const path = pathOf(first), sub = pathOf(first, conv, 'agent-1'), old = pathOf(first, conv, null);
  await put(path, [header, prompt('Main prompt'), { type: 'config.update', cwd }]);
  await put(sub, [header, prompt('Child prompt')]);
  await put(old, [header, prompt('OLD_GENERATION')]);
  await put(pathOf(second), [header, prompt('Other profile')]);
  for (const id of ['ctitle-aux', 'sklsum-aux', 'dvlt-aux', 'session-cli']) await put(pathOf(first, id), [header, prompt('PRIVATE_AUX')]);
  const state = join(first, workspace, conv, 'session-meta', 'state.json');
  await mkdir(dirname(state), { recursive: true });
  await writeFile(state, JSON.stringify({ id: conv, title: 'Saved title', archived: true, cwd, createdAt: stamp }));
  assert.ok(new AdapterRegistry().get(agentId) instanceof KimiWorkAdapter);
  const groups = await a.listWorkspaces([first, second]);
  assert.equal(groups.length, 2);
  const indexed = await a.listSessions(groups.find(g => g.sessionCount === 2)!);
  const main = indexed.find(r => r.sourcePath === path)!;
  const child = indexed.find(r => r.sourcePath === sub)!;
  assert.equal(main.title, 'Saved title');
  assert.equal(child.parentSessionId, main.sessionId);
  assert.equal(child.relation, 'subagent');
  assert.notEqual(child.title, main.title);
  const original = await a.readSession(main);
  assert.deepEqual(original.turns.map(r => r.userText), ['Main prompt']);
  assert.equal(original.originalCwd, cwd);
  await assert.rejects(a.readSession(selection(old, null)), /newer main-agent journal/);
  await assert.rejects(a.readSession({ ...main, sourceProfile: second }), /Invalid Kimi Work session reference/);
  await writeFile(state, JSON.stringify({ id: conv, title: 'Renamed', cwd }));
  const renamed = await a.readSession(main);
  assert.equal(renamed.title, 'Renamed');
  assert.notEqual(original.sourceHash, renamed.sourceHash);
});

test('Kimi Work archives public prompt and tool evidence once and budgets DSH context independently', async t => {
  const root = await temp(t), path = pathOf(root), a = new KimiWorkAdapter();
  await put(path, [header, { type: 'config.update', cwd, systemPrompt: 'PRIVATE_SYSTEM' },
    prompt('Earlier request'),
    { type: 'context.append_message', message: { role: 'user', content: [{ type: 'text', text: 'PRIVATE_MIRROR' }] } },
    answer('Old text. '.repeat(20_000)),
    { type: 'turn.ended', turnId: 1 },
    { type: 'context.apply_compaction', summary: 'Source summary', compactedCount: 2 },
    prompt('PRIVATE_GOAL', 2, 'goal_continuation'), answer('PRIVATE_GOAL_ANSWER', 2),
    prompt('Latest request', 3),
    event('step.begin', { uuid: 'step-1', turnId: 3 }),
    event('content.part', { stepUuid: 'step-1', part: { type: 'think', think: 'PRIVATE_THINK' } }),
    event('tool.call', { stepUuid: 'step-1', toolCallId: 'read-1', name: 'ReadFile', args: { path: 'notes.md' } }),
    event('tool.result', { toolCallId: 'read-1', result: { output: 'Read notes', isError: false } }),
    answer('Latest answer', 3), answer('PRIVATE_WRONG_TURN', 2),
  ]);
  const raw = await readFile(path), s = await a.readSession(selection(path));
  assert.deepEqual(s.turns.map(r => r.userText), ['Earlier request', 'Latest request']);
  assert.equal(s.compactions[0]?.summaryText, 'Source summary');
  assert.equal(s.turns[1]?.steps[0]?.toolCalls[0]?.resultText, 'Read notes');
  assert.equal(s.droppedThinkingCount, 1);
  assert.equal(s.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE_/);
  assert.deepEqual(await readFile(path), raw);
  const full = compileToDshV4(s, { sessionId: 'kimi-work-budget', cwd, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  assert.equal(full.manifest.coverage.observedTurns, 2);
  assert.equal(full.manifest.activeContext.kind, 'bounded-history');
  assert.equal(full.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(full.manifest.activeContext.estimatedTokens <= 512);
  assert.match(JSON.stringify(full.events), /Old text/);
  const messages = await restore(full);
  if (messages !== undefined) {
    assert.match(messages, /Latest request.*Latest answer/);
    assert.doesNotMatch(messages, /(Old text\. ){400}|PRIVATE_/);
  }
});

test('Kimi Work refuses corrupt, edited, unknown and linked sources without guessing', async t => {
  const root = await temp(t), path = pathOf(root), a = new KimiWorkAdapter();
  for (const [rows, error] of [
    [[{ ...header, min_protocol_version: '1.9' }, prompt('Hi')], /Unsupported Kimi Work journal version/],
    [[{ ...header, session_id: 'conv-other' }, prompt('Hi')], /different session/],
    [[header, prompt('Hi'), { type: 'context.undo', count: 1 }], /requires an independently verified/],
    [[header, prompt('Hi'), { timestamp: 1760000000, message: { type: 'TurnEnd', payload: {} } }], /Mixed or invalid/],
  ] as const) {
    await put(path, [...rows]);
    await assert.rejects(a.readSession(selection(path)), error);
  }
  await writeFile(path, JSON.stringify(header) + '\n{invalid\n');
  await assert.rejects(a.readSession(selection(path)), /Malformed Kimi Work journal/);
  const outside = join(root, 'outside');
  await writeFile(outside, JSON.stringify(prompt('Other file')) + '\n');
  await rm(path);
  await symlink(outside, path);
  await assert.rejects(a.readSession(selection(path)), /non-linked/);
  assert.equal((await a.discoverLocal([root])).sessions.length, 0);
});

test('Kimi Work reads both public desktop wire formats and the official Kimi Code event fixture',
  { skip: !process.env.KIMI_WORK_PUBLIC_FIXTURES }, async t => {
    const a = new KimiWorkAdapter(), root = await temp(t), cases = process.env.KIMI_WORK_PUBLIC_FIXTURES!.split('\n');
    const prompts = ['Summarize the meeting notes file', 'Hello', 'hi'];
    assert.equal(cases.length, prompts.length, 'Expected both desktop journals and the Kimi Code event fixture');
    for (const [i, path] of cases.entries()) {
      const id = `conv-fixture-${i}`, target = pathOf(root, id, i === 0 ? null : 'main');
      await mkdir(dirname(target), { recursive: true });
      await copyFile(path, target);
      const found = (await a.discoverLocal([target])).sessions[0]!;
      assert.equal(found.title, prompts[i]);
      const s = await a.readSession(found);
      assert.deepEqual(s.turns.map(t => t.userText), [prompts[i]]);
      if (i === 0) assert.equal(s.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Ship v2 on Friday. Owner: release team.');
      if (i === 2) assert.equal(s.originalCwd, '/tmp/work');
      assert.equal(s.activeContext, undefined);
      await restore(compileToDshV4(s, { sessionId: `kimi-work-public-${i}`, cwd, mode: 'full-fidelity' }));
    }
  });

test('Kimi Work streams a diagnostic-heavy source under a small JS heap', async t => {
  const root = await temp(t), path = pathOf(root);
  await put(path, [header, prompt('Early public prompt')]);
  const chunk = Buffer.from((JSON.stringify({ type: 'diagnostic', data: 'PRIVATE_DIAGNOSTIC'.repeat(200) }) + '\n').repeat(256));
  const fd = await open(path, 'a');
  try {
    for (let i = 0; i < 125; i++) await fd.writeFile(chunk);
  } finally { await fd.close(); }
  await appendFile(path, JSON.stringify(answer('Late public reply')) + '\n');
  const module = new URL('../src/adapters/kimi-work.ts', import.meta.url).href;
  const run = `import { KimiWorkAdapter } from ${JSON.stringify(module)};
    const s = await new KimiWorkAdapter().readSession(${JSON.stringify(selection(path))});
    console.log(JSON.stringify(s.turns));`;
  const { stdout } = await promisify(execFile)(process.execPath,
    ['--max-old-space-size=64', '--input-type=module', '-e', run]);
  assert.match(stdout, /Early public prompt.*Late public reply/);
  assert.doesNotMatch(stdout, /PRIVATE_DIAGNOSTIC/);
});

test('Kimi Work workbench accepts a desktop source file but previews no transcript excerpts', async t => {
  const root = await temp(t), path = pathOf(root);
  await put(path, [header, prompt('PRIVATE_BODY')]);
  await writeFile(join(root, workspace, conv, 'state.json'), JSON.stringify({ id: conv, title: 'Workbench title' }));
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
  const catalog = await request('local-index?agent=kimi-work');
  const ref = catalog.sessions.find((r: { sourcePath: string }) => r.sourcePath === path);
  assert.equal(ref.title, 'Workbench title');
  const preview = await request('preview', { ref });
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.equal(preview.manifest.coverage.originalCompleteness, 'unknown');
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_BODY|previewTurns/);
});
