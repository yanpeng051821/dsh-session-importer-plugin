import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { GptmeAdapter } from '../src/adapters/gptme.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const row = (role: string, content: string, second: number, fields = {}) =>
  ({ role, content, timestamp: `2026-11-30T12:00:${String(second).padStart(2, '0')}Z`, ...fields });
const jsonl = (rows: object[]) => rows.map(value => JSON.stringify(value)).join('\n') + '\n';

async function restored(result: ReturnType<typeof compileToDshV4>) {
  validateDshV4Events(result.header, result.events);
  if (!process.env.DSH_CONTRACT_MODULE || !process.env.DSH_SESSION_MODULE || !process.env.DSH_FORMAT_MODULE) return;
  const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
    ...await import(process.env.DSH_FORMAT_MODULE) };
  const events = sdk.validateStoredEvents(result.header, JSON.parse(JSON.stringify(result.events)));
  sdk.assertReleasedV4Relationships({ header: result.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
  return JSON.stringify(new sdk.Session(result.header.id, events, result.header, 'restore').deriveMessages());
}

test('gptme uses native identity and title, archives lossless history, and restores the verified compacted view', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gptme-import-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, '2026-11-30-original-name'), views = join(dir, 'views');
  const path = join(dir, 'conversation.jsonl'), archivePath = join(dir, 'lossless.jsonl'), viewPath = join(views, 'compacted-001.jsonl');
  await mkdir(views, { recursive: true });
  const cwd = join(root, 'project');
  await mkdir(cwd);
  await symlink('../project', join(dir, 'workspace'));
  await writeFile(join(dir, 'config.toml'), '[chat]\nname = "Native renamed conversation"\nworkspace = "@log"\n');
  const prompt = row('user', 'Confirm final result', 5);
  const tool = row('assistant', '<think redacted>PRIVATE_THOUGHT</think>\nChecking\n@read_file(exec:1): {"path":"fixture.txt"}', 6);
  const result = row('system', 'Observed result', 7, { call_id: 'exec:1' });
  const done = row('assistant', 'Verified', 8);
  const summary = [
    row('system', 'PRIVATE_COMPACTION_INTRO', 4, { metadata: { compaction_artifact: 'intro' } }),
    row('assistant', 'Checkpoint with useful facts', 4),
  ];
  const main = [row('system', 'PRIVATE_INSTRUCTIONS', 0), ...summary, prompt, tool, result, done];
  const archive = [row('user', `ARCHIVE_ONLY ${'prior information '.repeat(400)}`, 1), row('assistant', 'Original evidence', 2),
    row('user', 'PRIVATE_AUTO_SKILL', 3, { metadata: { skill_invocation_id: '1' } }),
    row('assistant', 'PRIVATE_PROGRESS', 4, { ui_only: true }), prompt, tool, result, done];
  const view = [...summary, prompt, tool, result, done];
  await writeFile(path, jsonl(main));
  await writeFile(archivePath, jsonl(archive));
  await writeFile(viewPath, jsonl(view));
  await writeFile(join(views, '.branches.json'), JSON.stringify({ 'compacted-001': 'main' }));
  const marker = join(views, '.current');
  await writeFile(marker, 'compacted-001\n');
  const a = new GptmeAdapter();
  assert.ok(new AdapterRegistry().get('gptme') instanceof GptmeAdapter);
  const { sessions } = await a.discoverLocal([root, dir, path]);
  assert.equal(sessions.length, 1);
  const ref = sessions[0]!;
  assert.equal(ref.title, 'Native renamed conversation');
  assert.equal(ref.sessionId, '2026-11-30-original-name');
  assert.equal(ref.project?.path, cwd);
  assert.equal(ref.estimatedTurns, 2);
  const source = await new GptmeAdapter().readSession(ref);
  assert.equal(source.turns.length, 2);
  assert.equal(source.turns[1]?.steps[0]?.toolCalls[0]?.resultText, 'Observed result');
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  const compiled = compileToDshV4(source, { sessionId: 'gptme-test', cwd, mode: 'full-fidelity', budget: { nativeMaxTokens: 256 } });
  assert.equal(compiled.manifest.activeContext.kind, 'native-resume');
  assert.equal(compiled.manifest.coverage.observedTurns, 2);
  assert.match(JSON.stringify(compiled.events), /ARCHIVE_ONLY/);
  const replay = await restored(compiled);
  if (replay) {
    assert.match(replay, /Checkpoint with useful facts.*Confirm final result.*Observed result.*Verified/);
    assert.doesNotMatch(replay, /ARCHIVE_ONLY|Original evidence|PRIVATE_/);
  }
  assert.equal(await readFile(archivePath, 'utf8'), jsonl(archive));
  assert.equal(await readFile(viewPath, 'utf8'), jsonl(view));

  const largeDone = row('assistant', `Verified ${'public evidence '.repeat(450)}`, 8);
  await writeFile(path, jsonl([...main.slice(0, -1), largeDone]));
  await writeFile(archivePath, jsonl([...archive.slice(0, -1), largeDone]));
  await writeFile(viewPath, jsonl([...view.slice(0, -1), largeDone]));
  const large = await a.readSession(ref);
  const bounded = compileToDshV4(large, { sessionId: 'gptme-bounded', cwd, mode: 'full-fidelity', budget: { nativeMaxTokens: 256 } });
  assert.equal(bounded.manifest.activeContext.kind, 'bounded-history');
  assert.equal(bounded.manifest.activeContext.excerptFrom, 'source-window');
  assert.doesNotMatch(await restored(bounded) ?? '', /ARCHIVE_ONLY|Original evidence|PRIVATE_/);
  await writeFile(path, jsonl(main));
  await writeFile(archivePath, jsonl(archive));

  await writeFile(viewPath, jsonl([...view.slice(0, 3), row('assistant', 'FOREIGN_VIEW_ANSWER', 6), done]));
  const divergent = await a.readSession(ref);
  assert.equal(divergent.activeContext, undefined);
  assert.notEqual(divergent.sourceHash, source.sourceHash);
  assert.doesNotMatch(JSON.stringify(divergent), /FOREIGN_VIEW_ANSWER/);
  assert.equal(divergent.turns.length, 2);
  const fallback = await restored(compileToDshV4(divergent, { sessionId: 'gptme-fallback', cwd, mode: 'full-fidelity',
    budget: { nativeMaxTokens: 256 } }));
  assert.doesNotMatch(fallback ?? '', /FOREIGN_VIEW_ANSWER|PRIVATE_/);

  await writeFile(marker, '../wrong\n');
  assert.equal((await a.readSession(ref)).activeContext, undefined);
  await rm(marker);
  assert.match(JSON.stringify((await a.readSession(ref)).activeContext), /Checkpoint with useful facts/);
  await assert.rejects(a.readSession({ ...ref, sourceProfile: cwd }), /Invalid gptme conversation reference/);
});

test('gptme validates native settings, filters private or generated messages, and bounds opaque tool history', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gptme-loose-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'id'), path = join(dir, 'conversation.jsonl');
  await mkdir(dir);
  await writeFile(join(dir, 'config.toml'), `[chat]\nname = 'A display # name'\nworkspace = ${JSON.stringify(root)}\n`);
  const rows = [row('user', 'Request', 0), row('assistant', 'PRIVATE_HIDDEN', 1, { hide: true }),
    row('assistant', 'Visible answer\n```text\n@sample(not-a-call): {}\n```', 2),
    row('assistant', 'PUBLIC\n<thinking>PRIVATE_UNENDED', 3),
    row('tool', 'Known visible tool transcript', 4)];
  await writeFile(path, jsonl(rows));
  const a = new GptmeAdapter(), { sessions } = await a.discoverLocal([path]);
  assert.equal(sessions[0]?.title, 'A display # name');
  const session = await a.readSession(sessions[0]!);
  assert.equal(session.originalCwd, root);
  assert.equal(session.activeContext, undefined);
  assert.match(JSON.stringify(session.turns), /Visible answer.*not-a-call.*PUBLIC.*Known visible tool transcript/);
  assert.doesNotMatch(JSON.stringify(session), /PRIVATE_/);
  assert.equal(session.turns[0]?.steps.flatMap(step => step.toolCalls).length, 0);
});

test('gptme workbench finds an explicit file and keeps preview metadata-only', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gptme-host-')));
  const dir = join(root, 'unique-gptme-id'), path = join(dir, 'conversation.jsonl');
  await mkdir(dir);
  await writeFile(path, jsonl([row('user', 'PRIVATE_PREVIEW_PROMPT', 0), row('assistant', 'PRIVATE_PREVIEW_ANSWER', 1)]));
  const adapter = new GptmeAdapter(), routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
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
  await request('custom-roots', { agentId: 'gptme', path });
  const { sessions } = await request('local-index?agent=gptme');
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].title, 'unique-gptme-id');
  const preview = await request('preview', { ref: sessions[0] });
  assert.equal(preview.manifest.coverage.mode, 'full-fidelity');
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_PREVIEW/);
});

test('gptme reads a public transcript without inventing tool associations',
  { skip: !process.env.GPTME_PUBLIC_FIXTURE }, async () => {
    const a = new GptmeAdapter(), { sessions } = await a.discoverLocal([process.env.GPTME_PUBLIC_FIXTURE!]);
    assert.equal(sessions.length, 1);
    const source = await a.readSession(sessions[0]!);
    assert.equal(source.turns.length, 2);
    assert.equal(source.activeContext, undefined);
    assert.match(JSON.stringify(source.turns), /Write a hello world program.*Saved file: hello.py.*Run it.*Hello, World!/);
    await restored(compileToDshV4(source, { sessionId: 'gptme-public', cwd: '/tmp', mode: 'full-fidelity' }));
  });
