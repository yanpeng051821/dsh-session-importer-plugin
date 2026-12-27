import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { KiroCliAdapter } from '../src/adapters/kiro-cli.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';
import { cleanTitleText, truncateTitle } from '../src/ir/normalize.ts';

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kiro-v1-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const envelope = (kind: string, content: unknown[], extra = {}) => ({ version: 'v1', kind, data: { content, ...extra } });
const text = (data: string) => ({ kind: 'text', data });
const prompt = (value: string) => envelope('Prompt', [text(value)]);
const serialize = (rows: unknown[], tail = '') => rows.map(row => JSON.stringify(row)).join('\n') + '\n' + tail;
const metadataPath = (p: string) => p.slice(0, -1);

test('Kiro v1 preserves metadata-only sessions, native parents, titles and separate source projects', async t => {
  const root = await fixture(t), a = new KiroCliAdapter(), cwd = join(root, 'project');
  const p = join(root, 'profile-a'), q = join(root, 'profile-b');
  const dir = join(p, 'sessions', 'cli'), other = join(q, 'sessions', 'cli');
  await Promise.all([mkdir(dir, { recursive: true }), mkdir(other, { recursive: true })]);
  const path = join(dir, 'same.jsonl'), copy = join(other, 'same.jsonl');
  const native = { session_id: 'same', cwd, title: 'Native title', parent_session_id: 'parent',
    session_created_reason: 'subagent', created_at: '2026-11-24T18:00:00Z', updated_at: '2026-11-24T20:00:00Z' };
  await Promise.all([
    writeFile(path, serialize([prompt('First prompt')])), writeFile(copy, serialize([prompt('Other prompt')])),
    writeFile(metadataPath(path), JSON.stringify(native)), writeFile(metadataPath(copy), JSON.stringify({ ...native, title: 'Other title' })),
    writeFile(join(dir, 'metadata-only.json'), JSON.stringify({ ...native, session_id: 'metadata-only', title: 'Metadata only' })),
  ]);
  const { sessions, warning } = await a.discoverLocal([p, q, path, dir]);
  assert.equal(warning, undefined);
  assert.equal(sessions.length, 3);
  const ref = sessions.find(s => s.sourcePath === path)!, independent = sessions.find(s => s.sourcePath === copy)!;
  const missing = sessions.find(s => s.sessionId === 'metadata-only')!;
  assert.equal(ref.title, native.title);
  assert.equal(ref.parentSessionId, 'parent');
  assert.equal(ref.relation, 'subagent');
  assert.equal(ref.updatedAt, Date.parse(native.updated_at));
  assert.equal(ref.workspacePath, cwd);
  assert.notEqual(ref.project?.id, independent.project?.id);
  assert.equal((await a.listWorkspaces([p, q])).length, 2);
  assert.equal(missing.bodyAvailable, false);
  const source = await a.readSession(ref);
  assert.equal(source.parentSessionId, 'parent');
  assert.equal(source.relation, 'subagent');
  assert.equal(source.title, native.title);
  await assert.rejects(a.readSession({ ...ref, sourcePath: copy }), /identity changed/);
  await assert.rejects(a.readSession(missing), /no readable public prompts/);
  await writeFile(metadataPath(path), JSON.stringify({ ...native, title: 'Renamed' }));
  assert.notEqual((await a.readSession(ref)).sourceHash, source.sourceHash);
  await writeFile(metadataPath(path), JSON.stringify({ ...native, cwd: '/different' }));
  await assert.rejects(a.readSession(ref), /source changed/);
});

test('Kiro v1 refuses mid-journal corruption, mixed versions and a linked companion', async t => {
  const root = await fixture(t), path = join(root, 'source.jsonl'), a = new KiroCliAdapter();
  const ref = { agentId: a.id, sourcePath: path, sessionId: 'source' };
  await writeFile(path, serialize([prompt('Observed prompt')], '{"version":'));
  const partial = await a.readSession(ref);
  assert.equal(partial.turns.length, 1);
  assert.match(partial.warnings.join(' '), /unfinished final record/);
  assert.equal(partial.activeContext, undefined);
  await writeFile(path, serialize([prompt('Before')], '{\n' + serialize([prompt('After')])));
  await assert.rejects(a.readSession(ref), /Malformed Kiro v1 record before the end/);
  await writeFile(path, serialize([prompt('Before'), { ...prompt('Unsupported'), version: 'v3' }]));
  await assert.rejects(a.readSession(ref), /Unsupported Kiro journal version/);
  await writeFile(path, serialize([prompt('Before')]));
  const foreign = join(root, 'foreign.json');
  await writeFile(foreign, JSON.stringify({ session_id: 'source', title: 'Foreign title' }));
  await symlink(foreign, metadataPath(path));
  await assert.rejects(a.readSession(ref), /regular file/);
});

test('Kiro v1 workbench accepts explicit journals and previews coverage without exposing messages', async t => {
  const root = await fixture(t), path = join(root, 'selected.jsonl');
  await writeFile(path, serialize([prompt('PRIVATE_PROMPT')]));
  await writeFile(metadataPath(path), JSON.stringify({ session_id: 'selected', title: 'Explicit Kiro title' }));
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const no = async () => { throw Error('Unexpected DSH write'); };
  apply({
    connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    workspaceRegistry: { list: async () => [], create: no },
    sessionPersistence: { create: no, open: no },
    effect(fn) { const dispose = fn(); if (dispose) t.after(dispose); },
  }, { directory: join(root, 'index') });
  const request = (endpoint: string, body?: unknown) => {
    const url = new URL(`/api/session-importer/${endpoint}`, 'http://localhost');
    return routes.get(url.pathname)!.fetch(new Request(url, body === undefined ? undefined : { method: 'POST', body: JSON.stringify(body) }));
  };
  assert.equal((await request('custom-roots', { agentId: 'kiro-cli', path })).status, 200);
  const response = await request('local-index?agent=kiro-cli');
  const ref = (await response.json()).sessions.find((s: { sourcePath: string }) => s.sourcePath === path);
  assert.equal(ref?.title, 'Explicit Kiro title');
  const preview = await request('preview', { ref });
  assert.equal(preview.status, 200);
  const body = await preview.json();
  assert.equal(body.manifest.coverage.observedTurns, 1);
  assert.equal(body.manifest.coverage.originalCompleteness, 'unknown');
  assert.doesNotMatch(JSON.stringify(body), /PRIVATE_PROMPT|previewTurns/);
});

test('Kiro v1 streams an attachment-heavy journal above the V8 heap limit', async t => {
  const root = await fixture(t), path = join(root, 'long.jsonl'), fd = await open(path, 'w');
  try {
    const payload = serialize([envelope('Prompt', [{ kind: 'image', data: 'x'.repeat(1024 * 1024) }])]);
    await fd.writeFile(serialize([prompt('Early question')]));
    for (let i = 0; i < 80; i++) await fd.writeFile(payload);
    await fd.writeFile(serialize([prompt('Recent question')]));
  } finally { await fd.close(); }
  const script = `
    import assert from 'node:assert/strict';
    import {KiroCliAdapter} from ${JSON.stringify(new URL('../src/adapters/kiro-cli.ts', import.meta.url).href)};
    const a = new KiroCliAdapter(), {sessions:[ref]} = await a.discoverLocal([process.argv[1]]);
    assert.ok(ref.sizeBytes > 80 * 1024 * 1024);
    assert.deepEqual((await a.readSession(ref)).turns.map(t => t.userText), ['Early question', 'Recent question']);
  `;
  await promisify(execFile)(process.execPath, ['--max-old-space-size=64', '--input-type=module', '-e', script, path]);
});

test('Kiro v1 imports the pinned public subagent journal and typed tool outputs through DSH', {
  skip: !process.env.KIRO_V1_PUBLIC_JOURNAL,
}, async () => {
  const path = await realpath(process.env.KIRO_V1_PUBLIC_JOURNAL!), a = new KiroCliAdapter();
  const file = metadataPath(path), before = await Promise.all([path, file].map(p => readFile(p)));
  const meta = JSON.parse(before[1]!.toString('utf8'));
  const { sessions, warning } = await a.discoverLocal([path]);
  assert.equal(warning, undefined);
  const selected = sessions[0]!;
  assert.equal(selected.title, truncateTitle(cleanTitleText(meta.title)));
  assert.equal(selected.workspacePath, meta.cwd);
  assert.equal(selected.relation, 'subagent');
  assert.equal(selected.parentSessionId, meta.parent_session_id);
  const source = await a.readSession(selected);
  const calls = source.turns.flatMap(t => t.steps.flatMap(step => step.toolCalls));
  assert.equal(source.turns.length, 1);
  assert.equal(calls.filter(c => c.resultText).length, 2);
  assert.ok(calls.some(c => c.resultText?.includes('origin')));
  assert.equal(source.activeContext, undefined);
  assert.equal(source.droppedThinkingCount, 1);
  const result = compileToDshV4(source, { mode: 'full-fidelity', cwd: dirname(path), sessionId: 'kiro-import', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(result.header, result.events);
  assert.ok(result.manifest.activeContext.estimatedTokens <= 512);
  assert.equal(result.manifest.coverage.originalCompleteness, 'unknown');
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const events = sdk.validateStoredEvents(result.header, JSON.parse(JSON.stringify(result.events)));
    sdk.assertReleasedV4Relationships({ header: result.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    assert.ok(new sdk.Session(result.header.id, events, result.header, 'restore').deriveMessages().length);
  }
  assert.deepEqual(await Promise.all([path, file].map(p => readFile(p))), before);
});
