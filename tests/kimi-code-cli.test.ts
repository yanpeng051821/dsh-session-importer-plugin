import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { KimiCliAdapter } from '../src/adapters/kimi-cli.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const id = 'session_6bc111a2-dccf-4142-9f0d-60edb9bce532';
const bucket = 'wd_example_a85097989a5d';
const cwd = '/example/project/worktree';
const writeRows = (path: string, rows: object[]) => writeFile(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
const header = { type: 'metadata', protocol_version: '1.5', min_protocol_version: '1.5' };
const prompt = (text: string) => ({ type: 'turn.prompt', input: [{ type: 'text', text }], origin: { kind: 'user' } });
const wire = (dir: string, agent = 'main') => join(dir, 'agents', agent, 'wire.jsonl');

async function temp(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kimi-code-cli-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('Kimi CLI discovers native projects and reads the selected agent wire without injecting model messages', async t => {
  const root = await temp(t), dir = join(root, 'sessions', bucket, id), index = join(root, 'session_index.jsonl');
  const state = join(dir, 'state.json');
  for (const agent of ['main', 'agent-0']) await mkdir(dirname(wire(dir, agent)), { recursive: true });
  await symlink(dirname(wire(dir, 'agent-0')), dirname(wire(dir, 'agent-1')));
  await writeFile(state, JSON.stringify({ version: 2, id, cwd, title: 'Native title', clientKind: 'cli',
    agents: { main: { type: 'main' }, 'agent-0': { type: 'sub' } } }));
  const entry = { sessionId: id, sessionDir: dir, workDir: cwd, projectRoot: '/example/project', clientKind: 'cli' };
  await writeRows(index, [entry]);
  await writeRows(wire(dir), [header, prompt('Initial request'), prompt(`ARCHIVE_ONLY ${'prior content '.repeat(2000)}`), prompt('Newest request'),
    { type: 'context.append_message', message: { role: 'system', content: 'PRIVATE_MODEL_INPUT' } },
    { type: 'context.append_loop_event', event: { type: 'content.part', part: { type: 'text', text: 'Public answer' } } }]);
  await writeRows(wire(dir, 'agent-0'), [header, prompt('Delegated task')]);
  const adapter = new KimiCliAdapter();
  const { sessions } = await adapter.discoverLocal([root, dirname(dir)]);
  assert.equal(sessions.length, 2);
  const main = sessions.find(row => row.sessionId === id)!;
  const child = sessions.find(row => row.relation === 'subagent')!;
  assert.equal(main.title, 'Native title');
  assert.equal(main.workspacePath, cwd);
  assert.equal(main.project?.path, '/example/project');
  assert.equal(child.parentSessionId, id);
  assert.equal(child.project?.id, main.project?.id);
  const cold = new KimiCliAdapter(), source = await cold.readSession(main);
  assert.equal(source.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_MODEL_INPUT|Delegated task/);
  assert.equal(source.turns.at(-1)?.steps[0]?.assistantText, 'Public answer');
  assert.deepEqual((await cold.readSession(child)).turns.map(turn => turn.userText), ['Delegated task']);
  assert.equal((await cold.readSession(child)).parentSessionId, id);
  const { header: dsh, events, manifest } = compileToDshV4(source, {
    mode: 'full-fidelity', sessionId: 'kimi-code', cwd, budget: { nativeMaxTokens: 512 },
  });
  validateDshV4Events(dsh, events);
  assert.equal(manifest.coverage.observedTurns, 3);
  assert.equal(manifest.activeContext.kind, 'bounded-history');
  assert.ok(manifest.activeContext.estimatedTokens <= 512);
  const { DSH_CONTRACT_MODULE, DSH_SESSION_MODULE, DSH_FORMAT_MODULE } = process.env;
  if (DSH_CONTRACT_MODULE && DSH_SESSION_MODULE && DSH_FORMAT_MODULE) {
    const sdk = { ...await import(DSH_CONTRACT_MODULE), ...await import(DSH_SESSION_MODULE), ...await import(DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(dsh, JSON.parse(JSON.stringify(events)));
    sdk.assertReleasedV4Relationships({ header: dsh, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const input = JSON.stringify(new sdk.Session(dsh.id, stored, dsh, 'restore').deriveMessages());
    assert.match(input, /Newest request/);
    assert.doesNotMatch(input, /PRIVATE_MODEL_INPUT|ARCHIVE_ONLY/);
  }
  await writeRows(index, [entry, { sessionId: id, deleted: true }]);
  assert.equal((await adapter.discoverLocal([root])).sessions.length, 0);
  await assert.rejects(cold.readSession(main), /deleted/i);
  await writeRows(index, [entry, { ...entry, sessionDir: join(root, 'elsewhere') }]);
  await assert.rejects(cold.readSession(main), /index location/i);
  await writeRows(index, [entry]);
  await writeRows(wire(dir), [header, prompt('Current'), { type: 'context.undo' }]);
  await assert.rejects(cold.readSession(main), /undo/i);
  await writeRows(wire(dir), [header, prompt('Current'), { type: 'agent.switched' }]);
  await assert.rejects(cold.readSession(main), /unverified history edit/i);
  await writeRows(wire(dir), [header, { ...prompt('Not from main'), agentId: 'agent-0' }]);
  await assert.rejects(cold.readSession(main), /different agent/i);
});

test('Kimi CLI workbench accepts an explicit current wire and previews metadata only', async t => {
  const root = await temp(t), dir = join(root, 'sessions', bucket, id), path = wire(dir);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(join(dir, 'state.json'), JSON.stringify({ version: 2, id, title: 'Native fixture' }));
  await writeRows(path, [header, prompt('PRIVATE_PROMPT')]);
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
  await request('custom-roots', { agentId: 'kimi-cli', path });
  const catalog = await request('local-index?agent=kimi-cli');
  const ref = catalog.sessions.find((row: { sourcePath: string }) => row.sourcePath === path);
  assert.equal(ref.title, 'Native fixture');
  const preview = await request('preview', { ref });
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.equal(preview.manifest.coverage.originalCompleteness, 'unknown');
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_PROMPT|previewTurns/);

  const legacy = join(root, 'legacy', 'sessions', 'old-project', 'old-session.jsonl');
  await mkdir(dirname(legacy), { recursive: true });
  await writeRows(legacy, [{ role: 'user', content: 'LEGACY_PROMPT_BODY' }]);
  await request('custom-roots', { agentId: 'kimi-cli', path: legacy });
  const updated = await request('local-index?agent=kimi-cli&refresh=1');
  const oldRef = updated.sessions.find((row: { sourcePath: string }) => row.sourcePath === legacy);
  assert.ok(oldRef);
  const oldPreview = await request('preview', { ref: oldRef });
  assert.equal(oldPreview.manifest.coverage.observedTurns, 1);
  assert.equal(oldPreview.manifest.activeContext.kind, 'native-snapshot');
  assert.doesNotMatch(JSON.stringify(oldPreview), /LEGACY_PROMPT_BODY|previewTurns/);
});

test('Kimi CLI reads the released 2.6.3 writer fixture without the old context file',
  { skip: !process.env.KIMI_CODE_PUBLIC_ROOT }, async t => {
    const root = await temp(t);
    await cp(process.env.KIMI_CODE_PUBLIC_ROOT!, root, { recursive: true });
    const dir = join(root, 'sessions', 'wd_old-workspace_a85097989a5d', id);
    for (const path of [join(root, 'session_index.jsonl'), join(dir, 'state.json')]) {
      const raw = await readFile(path, 'utf8');
      await writeFile(path, raw.replaceAll('{{DATA_DIR}}', root).replaceAll('{{WORKSPACE}}', cwd));
    }
    const adapter = new KimiCliAdapter();
    const { sessions } = await adapter.discoverLocal([root]);
    assert.equal(sessions.length, 1);
    const source = await adapter.readSession(sessions[0]!);
    assert.deepEqual(source.turns.map(turn => turn.userText), ['Remember this greeting.']);
    assert.equal(source.turns[0]?.steps[0]?.assistantText, 'Hello from the released writer.');
    assert.equal(source.originalCwd, cwd);
  });
