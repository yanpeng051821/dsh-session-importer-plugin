import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { CodewhaleAdapter } from '../src/adapters/codewhale.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const date = '2026-09-01T12:00:00Z';
const text = (text: string) => ({ type: 'text', text });
const message = (role: string, ...content: object[]) => ({ role, content });
const metadata = (id = 'current', extras = {}) => ({
  id, title: 'Saved Codewhale title', workspace: '/work/example', created_at: date, updated_at: date, ...extras,
});
const entry = (id: string, parent_id: string | null, body: object) =>
  ({ id, parent_id, kind: 'message', message: body, created_at: date });

async function nativeMessages(compiled: ReturnType<typeof compileToDshV4>) {
  validateDshV4Events(compiled.header, compiled.events);
  if (!process.env.DSH_CONTRACT_MODULE || !process.env.DSH_SESSION_MODULE || !process.env.DSH_FORMAT_MODULE) return;
  const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
    ...await import(process.env.DSH_FORMAT_MODULE) };
  const events = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
  sdk.assertReleasedV4Relationships({ header: compiled.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
  return JSON.stringify(new sdk.Session(compiled.header.id, events, compiled.header, 'restore').deriveMessages());
}

test('Codewhale uses the journal leaf, keeps typed summaries in place and never imports its stale mirror', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codewhale-journal-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'current.json');
  const marker = text('<!-- codewhale.compaction-checkpoint.v1 -->');
  const checkpoint = message('user', text('Codewhale handoff note. PRIVATE_HEADER\n\nTrusted shape of summary\n\n' +
    'Sub-agent handles from condensed turns (PRIVATE_HANDLE)\n\nUser-pinned anchors (verbatim):\nPRIVATE_ANCHOR\n\n' +
    'Host instruction for the next turn: PRIVATE_NEXT_INSTRUCTION'), marker);
  const call = (execution_id: string) => ({ type: 'tool_use', id: 'provider-reused', execution_id, name: 'inspect', input: { path: 'notes.md' } });
  const result = (execution_id: string, output: string, is_error = false) => ({
    type: 'tool_result', tool_use_id: 'provider-reused', execution_id, content: output, is_error,
  });
  const data = { schema_version: 2, metadata: metadata('current', { archived: true, parent_session_id: 'parent' }),
    messages: [message('user', text('PRIVATE_STALE_MIRROR'))], leaf_id: 'answer', system_prompt: 'PRIVATE_SYSTEM',
    journal: { schema_version: 1, leaf_id: 'answer', entries: [
      entry('u', null, message('user', text('Before checkpoint'), text('<turn_meta>\nCurrent local date: 2026-09-01\n</turn_meta>'))),
      entry('abandoned', 'u', message('assistant', text('PRIVATE_ABANDONED'))),
      entry('cp', 'u', checkpoint),
      entry('runtime', 'cp', message('user', text('PRIVATE_RUNTIME'),
        text('<turn_meta>\nInput provenance: subagent_handoff (non-authoritative)\n</turn_meta>'))),
      entry('next', 'runtime', message('user', text('Inspect both fixtures'))),
      entry('call', 'next', message('assistant', { type: 'thinking', thinking: 'PRIVATE_REASONING' }, call('exec-a'), call('exec-b'))),
      entry('results', 'call', message('user', text('PRIVATE_TOOL_ENVELOPE'), result('exec-b', 'Second result', true), result('exec-a', 'First result'))),
      entry('answer', 'results', message('assistant', text('Final answer'))),
    ] } };
  const bytes = JSON.stringify(data);
  await writeFile(path, bytes);
  const adapter = new CodewhaleAdapter();
  assert.ok(new AdapterRegistry().get('codewhale') instanceof CodewhaleAdapter);
  const { sessions } = await adapter.discoverLocal([root, path]);
  assert.equal(sessions.length, 1);
  const ref = sessions[0]!;
  assert.equal(ref.title, 'Saved Codewhale title');
  assert.equal(ref.project?.path, '/work/example');
  assert.equal(ref.archived, true);
  assert.equal(ref.parentSessionId, 'parent');
  assert.equal(ref.relation, 'fork');
  const source = await new CodewhaleAdapter().readSession(ref);
  assert.deepEqual(source.turns.map(t => t.userText), ['Before checkpoint', 'Inspect both fixtures']);
  assert.equal(source.activeContext?.kind, 'native-resume');
  assert.equal(source.compactions[0]?.beforeTurnIndex, 1);
  assert.equal(source.compactions[0]?.summaryText, 'Trusted shape of summary');
  const tools = source.turns[1]?.steps[0]?.toolCalls;
  assert.deepEqual(tools?.map(call => [call.resultText, call.isError]), [['First result', false], ['Second result', true]]);
  assert.notEqual(tools?.[0]?.callId, tools?.[1]?.callId);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  assert.equal(await readFile(path, 'utf8'), bytes);
  const compiled = compileToDshV4(source, { sessionId: 'cw-import', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  assert.equal(compiled.manifest.activeContext.kind, 'native-resume');
  assert.equal(compiled.manifest.coverage.originalCompleteness, 'unknown');
  const replay = await nativeMessages(compiled);
  if (replay) {
    assert.match(replay, /Before checkpoint.*Trusted shape of summary.*Inspect both fixtures.*Second result.*First result.*Final answer/);
    assert.doesNotMatch(replay, /PRIVATE_/);
  }

  await writeFile(path, JSON.stringify({ ...data, system_prompt: '<!-- compaction-summary:begin -->\nConflicting summary\n<!-- compaction-summary:end -->' }));
  const stale = await adapter.readSession(ref);
  assert.notEqual(stale.sourceHash, source.sourceHash);
  assert.equal(stale.activeContext, undefined);
  assert.deepEqual(stale.turns, source.turns);
  await writeFile(path, JSON.stringify({ ...data, leaf_id: 'abandoned' }));
  await assert.rejects(adapter.readSession(ref), /inconsistent Codewhale journal/);
  await writeFile(path, JSON.stringify({ ...data, journal: { ...data.journal, entries: [
    ...data.journal.entries, entry('loop', 'loop', message('user', text('cycle'))),
  ] } }));
  await assert.rejects(adapter.readSession(ref), /Cyclic/);
});

test('Codewhale keeps legacy sources isolated and budgets ambiguous or oversized continuations', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codewhale-legacy-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const modern = join(root, 'modern'), legacy = join(root, 'legacy');
  await mkdir(modern);
  await mkdir(legacy);
  const older = `ARCHIVE_FIRST ${'old details '.repeat(3000)}`;
  const data = { metadata: metadata('session_123', { title: '' }), messages: [
    message('user', text(older)),
    message('assistant', text('Original answer')),
    message('user', text('LATEST_REQUEST')),
    message('assistant_interrupted', text('Partial response')),
  ] };
  await writeFile(join(modern, 'session_123.json'), JSON.stringify(data));
  await writeFile(join(legacy, 'session_123.json'), JSON.stringify(data));
  await writeFile(join(legacy, 'session_456.json'), JSON.stringify({ ...data, metadata: metadata('legacy-real-id') }));
  await writeFile(join(legacy, 'latest.json'), JSON.stringify(data));
  await writeFile(join(legacy, 'offline_queue.json'), JSON.stringify(data));
  await writeFile(join(modern, 'foreign.json'), JSON.stringify({ ...data, schema_version: 2 }));
  await symlink(join(modern, 'session_123.json'), join(legacy, 'linked.json'));
  const adapter = new CodewhaleAdapter();
  const { sessions } = await adapter.discoverLocal([modern, legacy]);
  assert.deepEqual(sessions.map(s => s.sessionId).sort(), ['legacy-real-id', 'session_123']);
  const source = await adapter.readSession(sessions.find(s => s.sessionId === 'session_123')!);
  assert.equal(source.activeContext?.kind, 'native-resume');
  assert.match(source.title, /^ARCHIVE_FIRST/);
  const withBudget = compileToDshV4(source, { sessionId: 'cw-budget', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  assert.equal(withBudget.manifest.coverage.observedTurns, 2);
  assert.equal(withBudget.manifest.activeContext.excerptFrom, 'source-window');
  assert.ok(withBudget.manifest.activeContext.estimatedTokens <= 512);
  assert.match(JSON.stringify(withBudget.events), /ARCHIVE_FIRST/);
  const replay = await nativeMessages(withBudget);
  if (replay) assert.match(replay, /LATEST_REQUEST.*Partial response/);

  const ref = sessions.find(s => s.sessionId === 'session_123')!;
  await writeFile(ref.sourcePath, JSON.stringify({ ...data, messages: [...data.messages, message('assistant',
    { type: 'tool_use', id: 'unpaired', name: 'inspect', input: {} })] }));
  const ambiguous = await adapter.readSession(ref);
  assert.equal(ambiguous.activeContext, undefined);
  const fallback = compileToDshV4(ambiguous, { sessionId: 'cw-archive', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  assert.equal(fallback.manifest.activeContext.excerptFrom, 'archive');
  assert.equal(fallback.manifest.coverage.observedTurns, 2);
  await assert.rejects(adapter.readSession({ ...ref, sessionId: 'different' }), /identity changed/);
});

test('Codewhale workbench accepts a selected snapshot and keeps preview metadata-only', async t => {
  const root = await mkdtemp(join(tmpdir(), 'codewhale-host-')), path = join(root, 'renamed.json');
  await writeFile(path, JSON.stringify({ metadata: metadata(), messages: [message('user', text('PRIVATE_PROMPT'))] }));
  const adapter = new CodewhaleAdapter();
  const detect = adapter.detect.bind(adapter);
  t.mock.method(adapter, 'detect', async (roots: string[]) => ({ ...await detect(roots), roots }));
  t.mock.method(AdapterRegistry.prototype, 'list', () => [adapter]);
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const disposers: Array<() => void | Promise<void>> = [];
  apply({ connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    workspaceRegistry: { list: async () => [], create: async () => { throw Error('Unexpected workspace creation'); } },
    sessionPersistence: { create: async () => { throw Error('Unexpected session creation'); }, open: async () => { throw Error('Unexpected session access'); } },
    effect(fn) { const dispose = fn(); if (dispose) disposers.push(dispose); } }, { directory: join(root, 'host') });
  t.after(async () => {
    for (const dispose of disposers.reverse()) await dispose();
    await rm(root, { recursive: true, force: true });
  });
  async function request(endpoint: string, body?: object) {
    const url = new URL(`http://local/api/session-importer/${endpoint}`);
    const route = routes.get(url.pathname);
    assert.ok(route);
    const response = await route.fetch(new Request(url, body && { method: 'POST', body: JSON.stringify(body) }));
    assert.equal(response.status, 200);
    return response.json();
  }
  await request('custom-roots', { agentId: 'codewhale', path });
  const { sessions } = await request('local-index?agent=codewhale');
  assert.deepEqual(sessions.map((s: { sessionId: string; title: string }) => [s.sessionId, s.title]), [['current', 'Saved Codewhale title']]);
  const preview = await request('preview', { ref: sessions[0] });
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.equal(preview.manifest.coverage.mode, 'full-fidelity');
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_PROMPT/);
});

test('Codewhale reads public legacy transcripts and the upstream metadata-only fixture',
  { skip: !process.env.CODEWHALE_PUBLIC_FIXTURES }, async () => {
    const paths = process.env.CODEWHALE_PUBLIC_FIXTURES!.split('\n');
    const adapter = new CodewhaleAdapter();
    const { sessions } = await adapter.discoverLocal(paths);
    assert.equal(sessions.length, paths.length);
    for (const ref of sessions) {
      if (basename(ref.sourcePath) === 'work_graph_session_v1_reader.json') {
        assert.equal(ref.bodyAvailable, false);
        await assert.rejects(adapter.readSession(ref), /no readable user turns/);
        continue;
      }
      const source = await adapter.readSession(ref);
      assert.equal(source.turns.length, 1);
      assert.equal(source.activeContext?.kind, 'native-resume');
      assert.doesNotMatch(JSON.stringify(source), /Need to inspect the target/);
      await nativeMessages(compileToDshV4(source, { sessionId: 'cw-public', cwd: '/tmp', mode: 'full-fidelity' }));
    }
  });
