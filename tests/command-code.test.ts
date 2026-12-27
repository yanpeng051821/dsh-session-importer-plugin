import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { CommandCodeAdapter } from '../src/adapters/command-code.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const time = '2026-10-14T21:00:00Z';
const text = (text: string) => ({ type: 'text', text });
const row = (type: string, id: string, parentId: string | null, data = {}) => ({ type, id, parentId, timestamp: time, ...data });
const header = { type: 'session', version: 3, id: 'root', cwd: '/work/repo/subdir', timestamp: time };
const message = (id: string, parentId: string | null, role: string, content: unknown, meta = {}) =>
  row('message', id, parentId, { message: { role, content, meta } });
const serialize = (rows: object[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';

async function readBack(compiled: ReturnType<typeof compileToDshV4>) {
  validateDshV4Events(compiled.header, compiled.events);
  if (!process.env.DSH_CONTRACT_MODULE || !process.env.DSH_SESSION_MODULE || !process.env.DSH_FORMAT_MODULE) return;
  const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
    ...await import(process.env.DSH_FORMAT_MODULE) };
  const events = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
  sdk.assertReleasedV4Relationships({ header: compiled.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
  return JSON.stringify(new sdk.Session(compiled.header.id, events, compiled.header, 'restore').deriveMessages());
}

test('Command Code v3 separates archive, compaction, project and sidecar metadata', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'command-code-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'projects', 'slug');
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'renamed.jsonl'), sidecar = join(dir, 'renamed.meta.json');
  const side = { title: 'Older sidecar name', projectPath: '/work/repo', cwd: '/wrong', parentSessionId: 'parent' };
  await writeFile(sidecar, JSON.stringify(side));
  await writeFile(join(dir, 'renamed.checkpoints.jsonl'), serialize([header, message('private', null, 'user', 'PRIVATE_CHECKPOINT')]));
  await writeFile(join(dir, 'renamed.prompts.jsonl'), serialize([header, message('private', null, 'user', 'PRIVATE_PROMPT_LOG')]));
  const rows = [header,
    message('early', null, 'user', `ARCHIVE_ONLY ${'older details '.repeat(2200)}`),
    message('old', 'early', 'assistant', [text('Earlier response')]),
    message('abandoned', 'old', 'user', 'PRIVATE_WRONG_BRANCH'),
    message('kept', 'old', 'user', 'Inspect fixture'),
    message('meta', 'kept', 'user', 'PRIVATE_HOST', { isAutomated: true }),
    message('call', 'meta', 'assistant', [{ type: 'thinking', thinking: 'PRIVATE_REASONING' }, {
      type: 'tool_use', id: 'tool', name: 'Read', input: { path: 'example.txt' },
    }]),
    message('result', 'call', 'user', [{ type: 'tool_result', tool_use_id: 'tool', content: [text('File contents')] }]),
    row('session_info', 'name', 'result', { name: 'Native renamed title' }),
  ];
  const compact = (firstKeptEntryId: string) => row('compaction', 'checkpoint', 'name', {
    firstKeptEntryId, summary: 'Portable summary\n\n---\nPreserved skill content (kept verbatim, not summarized):\n\nPRIVATE_SKILL',
  });
  const last = message('tail', 'checkpoint', 'assistant', [text('Final answer')]);
  const bytes = serialize([...rows, compact('kept'), last]);
  await writeFile(path, bytes);
  const a = new CommandCodeAdapter();
  assert.ok(new AdapterRegistry().get('commandcode') instanceof CommandCodeAdapter);
  const { sessions } = await a.discoverLocal([root, path]);
  assert.equal(sessions.length, 1);
  const ref = sessions[0]!;
  assert.equal(ref.sessionId, 'root');
  assert.equal(ref.title, 'Native renamed title');
  assert.equal(ref.workspacePath, '/work/repo/subdir');
  assert.equal(ref.project?.path, '/work/repo');
  assert.equal(ref.parentSessionId, 'parent');
  const source = await new CommandCodeAdapter().readSession(ref);
  assert.equal(source.turns.length, 2);
  assert.equal(source.turns[1]?.steps[0]?.toolCalls[0]?.resultText, 'File contents');
  assert.equal(source.activeContext?.kind, 'native-resume');
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  assert.equal(await readFile(path, 'utf8'), bytes);
  const compiled = compileToDshV4(source, { sessionId: 'cc-compiled', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 256 } });
  assert.equal(compiled.manifest.activeContext.kind, 'native-resume');
  assert.equal(compiled.manifest.coverage.observedTurns, 2);
  assert.match(JSON.stringify(compiled.events), /ARCHIVE_ONLY/);
  const restored = await readBack(compiled);
  if (restored) {
    assert.match(restored, /Portable summary.*Inspect fixture.*File contents.*Final answer/);
    assert.doesNotMatch(restored, /ARCHIVE_ONLY|PRIVATE_/);
  }

  await writeFile(sidecar, JSON.stringify({ ...side, title: 'Only sidecar bytes changed' }));
  assert.notEqual((await a.readSession(ref)).sourceHash, source.sourceHash);
  await writeFile(path, serialize([...rows, compact('abandoned'), last]));
  const ambiguous = await a.readSession(ref);
  assert.equal(ambiguous.activeContext, undefined);
  const fallback = compileToDshV4(ambiguous, { sessionId: 'cc-fallback', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 256 } });
  assert.equal(fallback.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(fallback.manifest.activeContext.estimatedTokens <= 256);
  await writeFile(path, serialize([...rows, message('broken', 'missing', 'user', 'No parent')]));
  await assert.rejects(a.readSession(ref), /parent chain/);
});

test('Command Code legacy records migrate in physical order without turning tool responses into prompts', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'command-code-v2-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'fork.jsonl'), a = new CommandCodeAdapter();
  const stored = (id: string, sessionId: string, role: string, content: unknown) => ({
    id, sessionId, role, content, timestamp: time, metadata: { version: 2, cwd: '/work/project' },
  });
  const rows = [stored('u', 'fork', 'user', 'Legacy prompt'),
    { ...stored('a', 'fork', 'assistant', [{ type: 'tool-call', toolCallId: 'call', toolName: 'Read' }]), parentId: null },
    stored('r', 'fork', 'tool', [{ type: 'tool-result', toolCallId: 'call', output: { type: 'error-text', value: 'Recorded failure' } }]),
    stored('final', 'fork', 'assistant', [text('Legacy answer')])];
  await writeFile(path, serialize(rows));
  const ref = (await a.discoverLocal([path])).sessions[0]!;
  const source = await a.readSession(ref);
  assert.equal(source.turns.length, 1);
  assert.equal(source.activeContext?.kind, 'native-resume');
  assert.deepEqual(source.turns[0]?.steps[0]?.toolCalls[0], {
    callId: 'call', name: 'Read', argumentsJson: '{}', resultText: 'Recorded failure', isError: true,
  });
  await writeFile(path, serialize([...rows, stored('other', 'unrelated', 'user', 'Separate session')]));
  await assert.rejects(a.readSession(ref), /multiple session IDs/);
});

test('Command Code workbench allows explicit legacy files but excludes their checkpoint companions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'command-code-host-'));
  const path = join(root, 'legacy.jsonl'), checkpoint = join(root, 'legacy.checkpoints.jsonl');
  await writeFile(path, serialize([{ role: 'user', content: 'PRIVATE_USER_BODY', timestamp: time }]));
  await writeFile(join(root, 'legacy.meta.json'), JSON.stringify({ title: 'Saved legacy title', projectPath: '/work/project' }));
  await writeFile(checkpoint, '{}\n');
  const adapter = new CommandCodeAdapter(), detect = adapter.detect.bind(adapter);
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
  async function request(endpoint: string, body?: object, expected = 200) {
    const url = new URL(`http://local/api/session-importer/${endpoint}`);
    const route = routes.get(url.pathname);
    assert.ok(route);
    const response = await route.fetch(new Request(url, body && { method: 'POST', body: JSON.stringify(body) }));
    assert.equal(response.status, expected);
    return response.json();
  }
  await request('custom-roots', { agentId: 'commandcode', path: checkpoint }, 400);
  await request('custom-roots', { agentId: 'commandcode', path });
  const { sessions } = await request('local-index?agent=commandcode');
  assert.deepEqual(sessions.map((s: { sessionId: string; title: string }) => [s.sessionId, s.title]), [['legacy', 'Saved legacy title']]);
  const result = await request('preview', { ref: sessions[0] });
  assert.equal(result.manifest.coverage.mode, 'full-fidelity');
  assert.equal(result.manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_USER_BODY/);
});

test('Command Code public v2 and unindexed v3 fixtures preserve readable dialogue without overstating v3 recovery',
  { skip: !process.env.COMMANDCODE_PUBLIC_FIXTURES }, async () => {
    const a = new CommandCodeAdapter();
    const refs = (await a.discoverLocal(process.env.COMMANDCODE_PUBLIC_FIXTURES!.split('\n'))).sessions;
    assert.equal(refs.length, 3);
    for (const ref of refs) {
      const source = await a.readSession(ref), v3 = basename(ref.sourcePath) === 'v3_session.jsonl';
      assert.equal(source.turns.length, 1);
      assert.equal(source.activeContext?.kind, v3 ? undefined : 'native-resume');
      assert.equal(source.droppedThinkingCount, 1);
      assert.ok(source.turns[0]?.steps[0]?.toolCalls[0]?.resultText);
      await readBack(compileToDshV4(source, { sessionId: 'cc-public', cwd: '/tmp', mode: 'full-fidelity' }));
    }
  });
