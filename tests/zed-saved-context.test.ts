import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const contextId = '0ec4a64f-3333-4444-9999-444855555555';
const byteLength = Buffer.byteLength;
const lamport = (value: number) => ({ replica_id: 0, value });

test('Zed saved contexts preserve native identity and reconstruct UTF-8 message ranges without importing command output', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-zed-context-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'conversations');
  await mkdir(directory);
  const path = join(directory, 'Saved session - 1.zed.json');
  const segments = [
    ['system', 'PRIVATE_SYSTEM\n', 'Done'],
    ['user', 'Finish caf\u00e9 \u{1f680}\nPRIVATE_SLASH_OUTPUT\nsecond line\n', 'Done'],
    ['assistant', 'Public \u4f60\u597d reply\n', 'Done'],
    ['user', 'Follow up '.repeat(1_000), 'Done'],
    ['assistant', 'Latest public reply\n', 'Done'],
    ['assistant', 'PRIVATE_PENDING\n', 'Pending'],
  ] as const;
  let start = 0;
  const messages = segments.map(([role, content, status], index) => {
    const entry = { id: lamport(index), start, metadata: { role, status, timestamp: lamport(index) } };
    start += byteLength(content);
    return entry;
  });
  const text = segments.map(v => v[1]).join('');
  const before = byteLength(text.slice(0, text.indexOf('PRIVATE_SLASH_OUTPUT')));
  const data = { id: contextId, zed: 'context', version: '0.4.0', text, messages, summary: 'Native saved title',
    slash_command_output_sections: [
      { range: { start: before, end: before + byteLength('PRIVATE_SLASH_OUTPUT\n') }, label: 'Ignored command' },
    ],
  };
  const serialized = JSON.stringify(data);
  await writeFile(path, serialized);
  const adapter = new AdapterRegistry().get('zed')!;
  assert.ok((await adapter.detect([root, path])).roots.includes(path));
  const { sessions } = await adapter.discoverLocal!([root, path]);
  assert.equal(sessions.length, 1);
  const ref = sessions[0]!;
  assert.equal(ref.sessionId, contextId);
  assert.equal(ref.title, 'Native saved title');
  assert.equal(ref.project?.path, null);
  assert.equal(ref.bodyAvailable, true);
  const canonical = await new AdapterRegistry().get('zed')!.readSession(ref);
  assert.equal(canonical.originalCwd, undefined);
  assert.equal(canonical.activeContext, undefined);
  assert.equal(canonical.turns.length, 2);
  assert.match(canonical.turns[0]!.userText, /^Finish caf\u00e9 \u{1f680}\s+second line$/u);
  assert.equal(canonical.turns[0]?.steps[0]?.assistantText, 'Public \u4f60\u597d reply');
  assert.doesNotMatch(JSON.stringify(canonical), /PRIVATE_/);
  const output = compileToDshV4(canonical, { sessionId: 'zed-saved', cwd: root, mode: 'full-fidelity',
    budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(output.header, output.events);
  assert.equal(output.manifest.coverage.observedTurns, 2);
  assert.equal(output.manifest.coverage.originalCompleteness, 'unknown');
  assert.equal(output.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(output.manifest.activeContext.estimatedTokens <= 512);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(output.header, JSON.parse(JSON.stringify(output.events)));
    sdk.assertReleasedV4Relationships({ header: output.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const active = JSON.stringify(new sdk.Session(output.header.id, stored, output.header, 'restore').deriveMessages());
    assert.match(active, /Follow up/);
    assert.doesNotMatch(active, /PRIVATE_/);
  }
  assert.equal(await readFile(path, 'utf8'), serialized);
  await writeFile(path, JSON.stringify({ ...data, id: 'other-context' }));
  await assert.rejects(adapter.readSession(ref), /identity changed/);
});

test('Zed saved contexts validate legacy metadata, scope missing IDs to their file, and reject bad byte boundaries', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-zed-legacy-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const adapter = new AdapterRegistry().get('zed')!;
  const text = 'caf\u00e9\nReply';
  const data = {
    version: '0.2.0', zed: 'context', summary: '', text,
    messages: [{ id: 0, start: 0 }, { id: 1, start: byteLength('caf\u00e9\n') }],
    message_metadata: { 0: { role: 'user', status: 'Done' }, 1: { role: 'assistant', status: 'Done' } },
  };
  const path = join(root, 'Legacy.zed.json'), copy = join(root, 'Copy.zed.json');
  await Promise.all([writeFile(path, JSON.stringify(data)), writeFile(copy, JSON.stringify(data))]);
  const { sessions } = await adapter.discoverLocal!([root]);
  assert.equal(sessions.length, 2);
  assert.notEqual(sessions[0]?.sessionId, sessions[1]?.sessionId);
  const ref = sessions.find(s => s.sourcePath === path)!;
  assert.equal(ref.title, 'caf\u00e9');
  assert.equal((await adapter.readSession(ref)).turns[0]?.steps[0]?.assistantText, 'Reply');
  await writeFile(path, JSON.stringify({ ...data, messages: [{ id: 0, start: 0 }, { id: 1, start: 4 }] }));
  await assert.rejects(adapter.readSession(ref), /message offsets/);
  await writeFile(path, JSON.stringify({ ...data, message_metadata: { 0: data.message_metadata[0] } }));
  await assert.rejects(adapter.readSession(ref), /message role/);
});

test('the workbench accepts a Zed context file and previews coverage without returning its messages', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-zed-context-host-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'Saved context.zed.json');
  const prompt = 'Saved request\n';
  await writeFile(path, JSON.stringify({ id: contextId, version: '0.3.0', zed: 'context', summary: 'Saved title',
    text: `${prompt}PRIVATE_REPLY`, messages: [{ id: 0, start: 0 }, { id: 1, start: byteLength(prompt) }],
    message_metadata: { 0: { role: 'user', status: 'Done' }, 1: { role: 'assistant', status: 'Done' } },
    slash_command_output_sections: [] }));
  const adapter = new AdapterRegistry().get('zed')!;
  t.mock.method(AdapterRegistry.prototype, 'list', () => [adapter]);
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const disposers: Array<() => void | Promise<void>> = [];
  apply({
    connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    workspaceRegistry: { list: async () => [], create: async () => { throw Error('Not part of preview'); } },
    sessionPersistence: {
      create: async () => { throw Error('Not part of preview'); },
      open: async () => { throw Error('Not part of preview'); },
    },
    effect(fn) { const dispose = fn(); if (dispose) disposers.push(dispose); },
  }, { directory: join(root, 'host') });
  t.after(async () => { for (const dispose of disposers) await dispose(); });
  async function api(endpoint: string, body?: object) {
    const url = new URL(`http://local/api/session-importer/${endpoint}`);
    const route = routes.get(url.pathname);
    assert.ok(route);
    const response = await route.fetch(new Request(url, body && { method: 'POST', body: JSON.stringify(body) }));
    assert.equal(response.status, 200);
    return response.json();
  }
  await api('custom-roots', { agentId: 'zed', path });
  const index = await api('local-index?agent=zed');
  const ref = index.sessions.find((s: { sourcePath: string }) => s.sourcePath === path);
  assert.ok(ref?.bodyAvailable);
  const preview = await api('preview', { ref });
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.equal(preview.manifest.coverage.originalCompleteness, 'unknown');
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_REPLY|previewTurns/);
});
