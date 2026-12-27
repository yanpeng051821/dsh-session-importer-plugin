import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { OpenClaudeAdapter } from '../src/adapters/openclaude.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const entry = (type: string, uuid: string, parentUuid: string | null, n: number, fields = {}) =>
  ({ type, uuid, parentUuid, timestamp: new Date(Date.UTC(2026, 10, 30) + n * 1000).toISOString(), ...fields });
const msg = (type: string, uuid: string, parent: string | null, n: number, content: unknown, fields = {}) =>
  entry(type, uuid, parent, n, { message: { role: type, content }, ...fields });
const jsonl = (rows: object[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';

async function restored(compiled: ReturnType<typeof compileToDshV4>) {
  validateDshV4Events(compiled.header, compiled.events);
  if (!process.env.DSH_CONTRACT_MODULE || !process.env.DSH_SESSION_MODULE || !process.env.DSH_FORMAT_MODULE) return;
  const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
    ...await import(process.env.DSH_FORMAT_MODULE) };
  const events = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
  sdk.assertReleasedV4Relationships({ header: compiled.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
  return JSON.stringify(new sdk.Session(compiled.header.id, events, compiled.header, 'restore').deriveMessages());
}

test('OpenClaude preserves logical archive history and reconstructs the verified retained segment after summary', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'openclaude-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'projects', 'persisted-project');
  const children = join(project, 'main', 'subagents');
  await mkdir(children, { recursive: true });
  const path = join(project, 'main.jsonl'), cwd = join(root, 'cwd');
  const summary = 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nCheckpoint evidence\n\nIf you need specific details from before compaction (like exact code snippets, error messages, or content you generated), read the full transcript at: PRIVATE_SOURCE_PATH';
  const boundary = entry('system', 'c', null, 6, { subtype: 'compact_boundary', logicalParentUuid: 'kept-a',
    compactMetadata: { preservedSegment: { headUuid: 'kept-u', tailUuid: 'kept-a', anchorUuid: 's' } } });
  const rows = [
    msg('user', 'u0', null, 1, `ARCHIVE_ONLY ${'old data '.repeat(600)}`, { cwd }),
    msg('assistant', 'a0', 'u0', 2, 'Old evidence'),
    msg('user', 'kept-u', 'a0', 3, 'Kept question'),
    msg('assistant', 'kept-a', 'kept-u', 4, 'Kept response'),
    msg('assistant', 'side', 'kept-u', 5, 'PRIVATE_SIDECHAIN', { isSidechain: true }),
    boundary, msg('user', 's', 'c', 7, summary, { isCompactSummary: true, isVisibleInTranscriptOnly: true }),
    msg('user', 'u1', 's', 8, 'Recent request'),
    msg('assistant', 'a1', 'u1', 9, [{ type: 'thinking', thinking: 'PRIVATE_THOUGHT' }, { type: 'text', text: 'Checking' }]),
    msg('assistant', 'a2', 'a1', 10, [{ type: 'tool_use', name: 'Read', id: 'call', input: { file_path: 'fixture' } }]),
    msg('user', 'r1', 'a2', 11, [{ type: 'tool_result', tool_use_id: 'call', content: 'Saved evidence' }]),
    msg('assistant', 'a3', 'r1', 12, 'Recent answer'),
    { type: 'custom-title', sessionId: 'main', customTitle: 'Renamed by user' },
    { type: 'ai-title', sessionId: 'main', aiTitle: 'Auto name' },
    { type: 'custom-title', sessionId: 'unrelated', customTitle: 'PRIVATE_FOREIGN_TITLE' },
  ];
  await writeFile(path, jsonl(rows));
  await writeFile(join(children, 'agent-one.jsonl'), jsonl([msg('user', 'child', null, 9, 'Child request', { sessionId: 'main', isSidechain: true })]));
  const a = new OpenClaudeAdapter();
  assert.ok(new AdapterRegistry().get('openclaude') instanceof OpenClaudeAdapter);
  const { sessions } = await a.discoverLocal([root, project, path]);
  assert.equal(sessions.length, 2);
  const ref = sessions.find(session => session.sessionId === 'main')!;
  assert.equal(ref.title, 'Renamed by user');
  assert.equal(ref.workspacePath, cwd);
  assert.equal(ref.project?.projectSource, 'native');
  assert.equal(sessions.find(s => s.sessionId === 'agent-one')?.parentSessionId, 'main');
  const s = await new OpenClaudeAdapter().readSession(ref);
  assert.equal(s.turns.length, 3);
  assert.equal(s.turns[2]?.steps[0]?.toolCalls[0]?.resultText, 'Saved evidence');
  assert.deepEqual(s.compactions.map(c => [c.beforeTurnIndex, c.summaryText]), [[2, 'Checkpoint evidence']]);
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE_|Child request/);
  assert.equal(await readFile(path, 'utf8'), jsonl(rows));
  const compiled = compileToDshV4(s, { sessionId: 'openclaude-test', cwd, mode: 'full-fidelity', budget: { nativeMaxTokens: 256 } });
  assert.equal(compiled.manifest.activeContext.kind, 'native-resume');
  assert.equal(compiled.manifest.coverage.observedTurns, 3);
  assert.match(JSON.stringify(compiled.events), /ARCHIVE_ONLY.*Old evidence/);
  const replay = await restored(compiled);
  if (replay) {
    assert.match(replay, /Checkpoint evidence.*Kept question.*Kept response.*Recent request.*Saved evidence.*Recent answer/);
    assert.doesNotMatch(replay, /ARCHIVE_ONLY|Old evidence|PRIVATE_/);
  }
  const huge = [...rows, msg('assistant', 'long', 'a3', 13, `EXTENDED ${'recent detail '.repeat(1100)}`)];
  await writeFile(path, jsonl(huge));
  const bounded = compileToDshV4(await a.readSession(ref), { sessionId: 'openclaude-bounded', cwd, mode: 'full-fidelity',
    budget: { nativeMaxTokens: 256 } });
  assert.equal(bounded.manifest.activeContext.excerptFrom, 'source-window');
  assert.ok(bounded.manifest.activeContext.estimatedTokens <= 256);
  assert.doesNotMatch(await restored(bounded) ?? '', /ARCHIVE_ONLY|Old evidence|PRIVATE_/);
  const stale = { ...boundary, compactMetadata: { preservedSegment: { headUuid: 'missing', tailUuid: 'kept-a', anchorUuid: 's' } } };
  await writeFile(path, jsonl(rows.map(r => r === boundary ? stale : r)));
  assert.equal((await a.readSession(ref)).activeContext, undefined);
  await writeFile(path, jsonl([...rows, { type: 'content-replacement', sessionId: 'main', replacements: [{}] }]));
  assert.equal((await a.readSession(ref)).activeContext, undefined);
  await writeFile(path, jsonl([...rows, msg('user', 'other-leaf', 'u0', 2, 'Separate branch')]));
  const ambiguous = await a.readSession(ref);
  assert.equal(ambiguous.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(ambiguous.turns), /Separate branch/);
  await writeFile(path, jsonl([...rows, msg('user', 'foreign', 'a3', 15, 'Different session', { sessionId: 'other' })]));
  await assert.rejects(a.readSession(ref), /conflicting session identities/);
});

test('OpenClaude groups by native project and keeps an explicitly identified branch separate', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'openclaude-fork-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'projects', 'native-project');
  await mkdir(project, { recursive: true });
  const parent = msg('user', 'base', null, 1, 'Shared premise', { sessionId: 'parent', cwd: '/work/a' });
  await writeFile(join(project, 'parent.jsonl'), jsonl([parent]));
  await writeFile(join(project, 'fork.jsonl'), jsonl([{ type: 'session-branch', sessionId: 'fork', parentSessionId: 'parent',
    rootSessionId: 'parent', branchedFromSessionId: 'parent' }, { ...parent, cwd: '/work/b' },
  msg('assistant', 'forked', 'base', 2, 'Branch reply', { sessionId: 'fork', cwd: '/work/b' })]));
  const a = new OpenClaudeAdapter();
  const { sessions } = await a.discoverLocal([root]);
  const main = sessions.find(row => row.sessionId === 'parent')!, fork = sessions.find(row => row.sessionId === 'fork')!;
  assert.equal(main.project?.id, fork.project?.id);
  assert.notEqual(main.workspacePath, fork.workspacePath);
  const s = await a.readSession(fork);
  assert.equal(s.relation, 'fork');
  assert.equal(s.parentSessionId, 'parent');
  assert.match(JSON.stringify(s.turns), /Shared premise.*Branch reply/);
});

test('OpenClaude workbench accepts an explicit legacy transcript and previews metadata only', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'openclaude-host-')));
  const path = join(root, 'legacy.jsonl');
  await writeFile(path, jsonl([{ type: 'user', message: { content: 'PRIVATE_PROMPT' } },
    { type: 'assistant', message: { content: 'PRIVATE_ANSWER' } }]));
  const adapter = new OpenClaudeAdapter(), routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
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
  t.after(async () => {
    for (const dispose of cleanup.reverse()) await dispose();
    await rm(root, { recursive: true, force: true });
  });
  async function request(endpoint: string, body?: object) {
    const url = new URL(`http://local/api/session-importer/${endpoint}`);
    const response = await routes.get(url.pathname)!.fetch(new Request(url, body && { method: 'POST', body: JSON.stringify(body) }));
    assert.equal(response.status, 200);
    return response.json();
  }
  await request('custom-roots', { agentId: 'openclaude', path });
  const { sessions } = await request('local-index?agent=openclaude');
  assert.equal(sessions.length, 1);
  const preview = await request('preview', { ref: sessions[0] });
  assert.equal(preview.manifest.coverage.mode, 'full-fidelity');
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.equal(preview.manifest.activeContext.kind, 'unverified-history');
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_PROMPT|PRIVATE_ANSWER/);
});

test('OpenClaude reads the public legacy transcript without assuming a native window',
  { skip: !process.env.OPENCLAUDE_PUBLIC_FIXTURE }, async () => {
    const a = new OpenClaudeAdapter(), { sessions } = await a.discoverLocal([process.env.OPENCLAUDE_PUBLIC_FIXTURE!]);
    assert.equal(sessions.length, 1);
    const source = await a.readSession(sessions[0]!);
    assert.equal(source.turns.length, 2);
    assert.equal(source.activeContext, undefined);
    assert.match(JSON.stringify(source.turns), /Fix the login bug.*Looking at the auth module.*That looks right.*Applied the fix/);
    await restored(compileToDshV4(source, { sessionId: 'openclaude-public', cwd: '/tmp', mode: 'full-fidelity' }));
  });
