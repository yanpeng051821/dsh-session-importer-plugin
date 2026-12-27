import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { KiroCliAdapter } from '../src/adapters/kiro-cli.ts';
import { parseKiroV3Transcript } from '../src/adapters/kiro-v3.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4, previewDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

// Kiro CLI 3.8.1 `chat _ export-session` output, from six synthetic source events.
const exported = Buffer.from(
  'UEsDBBQAAAAIAB13g118WcWV7gAAAO0CAAAOAAAAbWVzc2FnZXMuanNvbmyd0b1uwkAQBOA+T4GmNtLZ+SnuASKlICmgSrexl+QU7ke3C8ixePcIHAWIkB1Rn3Tz7UwH18AiGRRQ51mUfIJFZaqHaVlNze2irKwx1phXFEjUriI1sB20TQyLtXBGgToG5aCweFk1E2mDfrC6epJy9Emx2910fRKNJ5WXk0jEiVJQFIiJM6mLYdG/zakdQFCQLecThJbDiL3jMkKjfxONgVHg04X9Z7L2nrL7OnhQgJdLrtVt+DFHP2MReuenn5KPBLmaMNjDwXLexfy3B6ENN5Pe255Y0ojl7v/rP/N2cP2RpPvrrv6z/jniuP43UEsDBBQAAAAIAB13g12vxDwQygAAACEBAAAMAAAAc2Vzc2lvbi5qc29ubY1NSwNBEETv/opQ55lkPjYS5uZZBEHxoARpdjpuk83OMtMSRfzvshDEg3WsesX7gmQkNG7t1V9iQwjBdjFGu+u6zm7/BAatH/hET1yblAkJfu3WDgaZlO5K5vF38gYqOjISHj4nHVilX91KLSv+mEtVGNAbT7q8kJD5QO/j0p5LPbaZer4nHRrSCzZ6mje5DfYotdhM9SyTjTuPvUFfmZTzjSIhuHBtfbAuPvqQnEvOPcNgpLZY5CD/c9sLV3kuTbRU4UW7/776AVBLAQIUAxQAAAAIAB13g118WcWV7gAAAO0CAAAOAAAAAAAAAAAAAACkgQAAAABtZXNzYWdlcy5qc29ubFBLAQIUAxQAAAAIAB13g12vxDwQygAAACEBAAAMAAAAAAAAAAAAAACkgRoBAABzZXNzaW9uLmpzb25QSwUGAAAAAAIAAgB2AAAADgIAAAAA',
  'base64');

test('Kiro 3.8.1 native ZIP discovers, imports and restores the verified summary without rewriting the archive', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kiro-native-zip-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const zip = join(root, 'backup.zip');
  await writeFile(zip, exported);
  const adapter = new KiroCliAdapter();
  assert.ok((await adapter.detect([zip])).roots.some(path => path.endsWith('/backup.zip')));
  const { sessions } = await adapter.discoverLocal([zip, root]);
  assert.equal(sessions.length, 1);
  const ref = sessions[0]!;
  assert.equal(ref.title, 'Synthetic Kiro export');
  assert.equal(ref.bodyAvailable, true);
  const source = await new KiroCliAdapter().readSession(ref);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Old synthetic prompt', 'New synthetic prompt']);
  assert.match(JSON.stringify(source.turns[0]?.steps), /Old synthetic answer/);
  assert.equal(source.compactions[0]?.summaryText, 'Synthetic saved summary');
  assert.equal(source.activeContext?.kind, 'native-snapshot');
  const opts = { sessionId: 'imported-kiro-zip', cwd: root, mode: 'full-fidelity' } as const;
  const result = compileToDshV4(source, opts);
  validateDshV4Events(result.header, result.events);
  assert.deepEqual(result.manifest, previewDshV4(source, opts));
  assert.equal(result.manifest.coverage.importedSpan, 'all-observed');
  assert.equal(result.manifest.coverage.originalCompleteness, 'unknown');
  const provenance = result.events[0];
  assert.ok(provenance?.type === 'plugin:session-importer/provenance' && provenance.data.contextProjection);
  const current = JSON.stringify(result.events.slice(provenance.data.contextProjection.startSeq));
  assert.match(current, /Synthetic saved summary.*New synthetic prompt.*New synthetic answer/);
  assert.doesNotMatch(current, /Old synthetic/);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(result.header, JSON.parse(JSON.stringify(result.events)));
    sdk.assertReleasedV4Relationships({ header: result.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const messages = JSON.stringify(new sdk.Session(result.header.id, stored, result.header, 'restore').deriveMessages());
    assert.match(messages, /Synthetic saved summary.*New synthetic prompt.*New synthetic answer/);
    assert.doesNotMatch(messages, /Old synthetic/);
  }
  await assert.rejects(adapter.readSession({ ...ref, sessionId: 'sess_other' }), /names another session/);
  assert.deepEqual(await readFile(zip), exported);
  const corrupt = Buffer.from(exported);
  const directory = corrupt.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  corrupt[directory + 16] ^= 1; // Break the transcript's stored CRC without affecting JSON.
  await writeFile(zip, corrupt);
  await assert.rejects(adapter.readSession(ref), /failed integrity checks/);
  const invalidDirectory = Buffer.from(exported);
  invalidDirectory.write('../unsafe.json', directory + 46);
  await writeFile(zip, invalidDirectory);
  await assert.rejects(adapter.readSession(ref), /Invalid Kiro ZIP directory/);
  assert.deepEqual((await adapter.discoverLocal([zip])).sessions, []);
});

test('Kiro V3 replays inclusive rollback before compaction and downgrades ambiguous journals', async () => {
  const read = (rows: Array<[string, object]>) => parseKiroV3Transcript(Readable.from(rows.map(([id, payload]) =>
    Buffer.from(JSON.stringify({ id, payload }) + '\n'))));
  const dialogue: Array<[string, object]> = [
    ['old', { type: 'user', content: 'old prompt' }],
    ['reply', { type: 'assistant', operationType: 'Say', content: 'old reply' }],
    ['summary-cut', { type: 'tombstone', kind: 'summarization', effectiveFromMessageId: 'old' }],
    ['summary', { type: 'assistant', operationType: 'Summary', content: 'summary for model' }],
    ['abandoned', { type: 'user', content: 'abandoned prompt' }],
    ['rollback', { type: 'tombstone', kind: 'checkpoint_revert', effectiveFromMessageId: 'abandoned' }],
    ['new', { type: 'user', content: 'new prompt' }],
  ];
  const parsed = await read(dialogue);
  assert.deepEqual(parsed.rows.filter(row => row.role === 'user').map(row => row.content), ['old prompt', 'new prompt']);
  const active = JSON.stringify(parsed.activeContext);
  assert.match(active, /summary for model.*new prompt/);
  assert.doesNotMatch(active, /old prompt|abandoned prompt/);
  for (const extra of [
    ['bad-target', { type: 'tombstone', kind: 'checkpoint_revert', effectiveFromMessageId: 'not-present' }],
    ['new', { type: 'assistant', content: 'duplicated identity' }],
  ] satisfies Array<[string, object]>) {
    await assert.rejects(read([...dialogue, extra]), /checkpoint revert/i);
  }
  for (const extra of [
    ['tool', { type: 'tool_call', status: 'pending', toolCallId: 'a', toolName: 'read', args: {} }],
    ['wake', { type: 'user', content: 'private wake', _meta: { kiro: { syntheticUserMessageReason: 'agent-initiated-prompt' } } }],
  ] satisfies Array<[string, object]>) {
    const ambiguous = await read([...dialogue, extra]);
    assert.equal(ambiguous.activeContext, undefined);
    assert.doesNotMatch(JSON.stringify(ambiguous.rows), /private wake/);
  }
});

test('Kiro V3 drops tools left open by a revert and can reuse their call IDs in the new tail', async () => {
  const call = { type: 'tool_call', toolCallId: 'retry', toolName: 'inspect', status: 'requested', args: {} };
  const result = { type: 'tool_result', toolCallId: 'retry', success: true };
  const rows = [
    { type: 'user', content: 'Retained prompt' },
    call,
    { type: 'user', content: 'REVERTED_PROMPT' },
    { ...result, content: 'REVERTED_TOOL_RESULT' },
    { type: 'tombstone', kind: 'checkpoint_revert', effectiveFromMessageId: 'event-2' },
    { type: 'user', content: 'Temporary new prompt' },
    { type: 'tombstone', kind: 'checkpoint_revert', effectiveFromMessageId: 'event-5' },
    { type: 'user', content: 'New prompt' },
    call,
    { ...result, content: 'New tool result' },
  ];
  const parsed = await parseKiroV3Transcript(Readable.from(rows.map((payload, i) =>
    Buffer.from(`${JSON.stringify({ id: `event-${i}`, payload })}\n`))));
  assert.deepEqual(parsed.rows.map(row => row.role), ['user', 'user', 'assistant', 'tool']);
  assert.match(JSON.stringify(parsed.rows), /New tool result/);
  assert.doesNotMatch(JSON.stringify(parsed.rows), /REVERTED_|Temporary new prompt/);
});

test('the workbench accepts a Kiro ZIP file and offers a metadata-only full-fidelity preview', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kiro-zip-host-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archive = join(root, 'export.zip');
  await writeFile(archive, exported);
  t.mock.method(AdapterRegistry.prototype, 'list', () => [new KiroCliAdapter()]);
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
  async function request(endpoint: string, body?: object) {
    const url = new URL(`http://local/api/session-importer/${endpoint}`);
    const route = routes.get(url.pathname);
    assert.ok(route);
    const response = await route.fetch(new Request(url, body && { method: 'POST', body: JSON.stringify(body) }));
    assert.equal(response.status, 200);
    return response.json();
  }
  await request('custom-roots', { agentId: 'kiro-cli', path: archive });
  const { sessions } = await request('local-index?agent=kiro-cli');
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].bodyAvailable, true);
  const result = await request('preview', { ref: sessions[0] });
  assert.equal(result.manifest.coverage.mode, 'full-fidelity');
  assert.equal(result.manifest.coverage.observedTurns, 2);
  assert.equal(result.manifest.activeContext.kind, 'native-snapshot');
  assert.doesNotMatch(JSON.stringify(result), /synthetic prompt|saved summary/);
  assert.deepEqual(await readFile(archive), exported);
});
