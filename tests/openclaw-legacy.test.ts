import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { OpenClawAdapter } from '../src/adapters/openclaw.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { apply, type HostContext } from '../src/host.ts';

const hdr = { type: 'session', version: 3, id: 'same', cwd: '/example/work', title: 'Saved OpenClaw title' };
const msg = (id: string, parentId: string | null, role: string, content: unknown, extra = {}) =>
  ({ type: 'message', id, parentId, message: { role, content, ...extra } });
const lines = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';

test('OpenClaw discovers retained plaintext and compressed legacy archives without mixing profiles or runtime artifacts', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'openclaw-legacy-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'agents/main/sessions'), second = join(root, 'agents/other/sessions');
  await mkdir(dir, { recursive: true });
  await mkdir(second, { recursive: true });
  const active = join(dir, 'same.jsonl'), archived = join(dir, 'same.jsonl.reset.2026-02-19T08-59-24.951Z.zst');
  const copy = join(dir, 'same.jsonl.full.bak'), separate = join(second, 'same.jsonl');
  const deleted = join(dir, 'same.jsonl.deleted.2026-02-19T09-00-00.000Z');
  const raw = (text: string) => lines(hdr, msg('u', null, 'user', text));
  const blob = zstdCompressSync(raw('Archived request'));
  await writeFile(active, raw('Live request'));
  await writeFile(archived, blob);
  await writeFile(copy, raw('Backup request'));
  await writeFile(separate, raw('Other profile request'));
  await writeFile(deleted, raw('Explicit archive request'));
  await writeFile(join(dir, 'same.trajectory.jsonl'), raw('Not a conversation'));
  await writeFile(join(dir, 'same.checkpoint.83bce822-9185-47d9-8d15-61df6744b710.jsonl'), raw('Not a primary transcript'));
  await writeFile(join(dir, 'foreign.jsonl'), lines({ type: 'arbitrary' }));
  const a = new OpenClawAdapter();
  const paths = (await a.discoverLocal([root, dir, archived])).sessions;
  assert.deepEqual(paths.map(s => s.sourcePath).sort(), [active, archived, copy, separate].sort());
  assert.deepEqual(paths.filter(s => s.archived).map(s => s.sourcePath).sort(), [archived, copy].sort());
  assert.equal(new Set(paths.map(s => s.project?.id)).size, 2);
  assert.equal((await a.discoverLocal([archived])).sessions.length, 1);
  const [removed] = (await a.discoverLocal([deleted])).sessions;
  assert.equal(removed?.archived, true);
  assert.equal((await a.readSession(removed!)).turns[0]?.userText, 'Explicit archive request');
  const ref = paths.find(row => row.sourcePath === archived)!;
  const archive = await new OpenClawAdapter().readSession(ref);
  assert.equal(archive.title, 'Saved OpenClaw title');
  assert.deepEqual(archive.turns.map(turn => turn.userText), ['Archived request']);
  assert.equal(archive.activeContext, undefined);
  const compiled = compileToDshV4(archive, { mode: 'full-fidelity', cwd: root, sessionId: 'openclaw-archive' });
  validateDshV4Events(compiled.header, compiled.events);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(compiled.header, compiled.events);
    sdk.assertReleasedV4Relationships({ header: compiled.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const context = new sdk.Session(compiled.header.id, stored, compiled.header, 'restore').deriveMessages();
    assert.match(JSON.stringify(context), /Archived request/);
    assert.doesNotMatch(JSON.stringify(context), /Live request|Other profile request|Backup request/);
  }
  assert.deepEqual(await readFile(archived), blob);
  await assert.rejects(a.readSession({ ...ref, sourcePath: separate }), /scope|profile/i);
});

test('OpenClaw verifies legacy journal branches before making any archive available to DSH', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'openclaw-branch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'same.jsonl'), a = new OpenClawAdapter();
  const ref = { agentId: a.id, sourcePath: path, sessionId: 'same' };
  const first = msg('u', null, 'user', 'Kept prompt');
  await writeFile(path, lines(hdr, first,
    msg('a', 'u', 'assistant', [{ type: 'toolCall', id: 't', name: 'inspect', arguments: {} }]),
    msg('r', 'a', 'toolResult', [{ type: 'toolResult', text: 'Public output' }], { toolCallId: 't', toolName: 'inspect' }),
    msg('d', 'r', 'assistant', 'DISPLAY_ONLY', { excludeFromContext: true })));
  const source = await a.readSession(ref);
  assert.equal(source.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Public output');
  assert.doesNotMatch(JSON.stringify(source), /DISPLAY_ONLY/);
  for (const row of [
    { ...msg('rewrite', 'u', 'assistant', 'Change'), supersedesEntryId: 'u' },
    { type: 'reset', id: 'reset', parentId: 'u' },
    { type: 'message', id: 'unlinked', message: { role: 'assistant', content: 'Ambiguous' } },
  ]) {
    await writeFile(path, lines(hdr, first, row));
    await assert.rejects(a.readSession(ref), /OpenClaw.*(?:branch|mutation)/i);
  }
  await writeFile(path, lines(hdr, first) + '{"type":');
  await assert.rejects(a.readSession(ref), /Malformed OpenClaw/i);
});

test('OpenClaw workbench accepts an explicit archive file and previews coverage only', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'openclaw-host-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'same.jsonl.deleted.2026-02-19T09-00-00.000Z.zst');
  await writeFile(path, zstdCompressSync(lines(hdr, msg('u', null, 'user', 'FIXTURE_PRIVATE_PROMPT'))));
  const adapter = new OpenClawAdapter(), detect = adapter.detect.bind(adapter);
  t.mock.method(adapter, 'detect', async (overrides: string[]) => ({ ...await detect(overrides), roots: overrides }));
  t.mock.method(AdapterRegistry.prototype, 'list', () => [adapter]);
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const cleanup: Array<() => void | Promise<void>> = [];
  apply({
    connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    workspaceRegistry: { list: async () => [], create: async () => { throw Error('Unexpected workspace creation'); } },
    sessionPersistence: { create: async () => { throw Error('Unexpected session creation'); }, open: async () => { throw Error('Unexpected session access'); } },
    effect(fn) { const dispose = fn(); if (dispose) cleanup.push(dispose); },
  }, { directory: join(root, 'host') });
  t.after(async () => { for (const dispose of cleanup.reverse()) await dispose(); });
  async function request(endpoint: string, body?: object) {
    const url = new URL(`http://local/api/session-importer/${endpoint}`);
    return routes.get(url.pathname)!.fetch(new Request(url, body && { method: 'POST', body: JSON.stringify(body) }));
  }
  assert.equal((await request('custom-roots', { path, agentId: adapter.id })).status, 200);
  const res = await request('local-index?agent=openclaw');
  assert.equal(res.status, 200);
  const [ref] = (await res.json()).sessions;
  assert.equal(ref.archived, true);
  const preview = await request('preview', { ref });
  assert.equal(preview.status, 200);
  const result = await preview.json();
  assert.equal(result.manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(result), /FIXTURE_PRIVATE_PROMPT/);
});

test('OpenClaw reads the public unlinked legacy journal without claiming native continuation',
  { skip: !process.env.OPENCLAW_PUBLIC_ROOT }, async () => {
    const a = new OpenClawAdapter(), { sessions } = await a.discoverLocal([process.env.OPENCLAW_PUBLIC_ROOT!]);
    assert.equal(sessions.length, 1);
    const source = await a.readSession(sessions[0]!);
    assert.deepEqual(source.turns.map(turn => turn.userText), ['list files']);
    assert.equal(source.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'file1\nfile2');
    assert.equal(source.activeContext, undefined);
  });
