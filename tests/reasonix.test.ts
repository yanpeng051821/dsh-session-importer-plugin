import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { ReasonixAdapter } from '../src/adapters/reasonix.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const stamp = '2026-09-25T12:00:00Z', codec = 'reasonix.session.linear/v4';
const msg = (id: string, role: string, content: string, extra = {}) => ({ id, role, content, ...extra });
const jsonl = (rows: object[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
async function temp(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'reasonix-import-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function put(path: string, value: string | Buffer) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, value);
}
async function restore(result: ReturnType<typeof compileToDshV4>) {
  validateDshV4Events(result.header, result.events);
  if (!process.env.DSH_CONTRACT_MODULE || !process.env.DSH_SESSION_MODULE || !process.env.DSH_FORMAT_MODULE) return;
  const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
    ...await import(process.env.DSH_FORMAT_MODULE) };
  const events = sdk.validateStoredEvents(result.header, JSON.parse(JSON.stringify(result.events)));
  sdk.assertReleasedV4Relationships({ header: result.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
  return JSON.stringify(new sdk.Session(result.header.id, events, result.header, 'restore').deriveMessages());
}

function batch(first: number, events: { kind: string; data?: object; ref?: object }[], end: 'valid'|'torn'|'invalid' = 'valid') {
  const frames: Buffer[] = [], digest = createHash('sha256'), commitId = `commit-${first}`;
  function add(value: object, hash: boolean) {
    const raw = Buffer.from(JSON.stringify({ schemaVersion: 4, codec, ...value })), compressed = zstdCompressSync(raw);
    if (hash) digest.update(raw).update('\0');
    const header = Buffer.alloc(12);
    header.write('RX4F'); header.writeUInt32BE(compressed.length, 4); header.writeUInt32BE(raw.length, 8);
    frames.push(header, compressed);
  }
  add({ recordType: 'batch/begin', commitId, firstSeq: first, eventCount: events.length }, true);
  events.forEach((ev, n) => add({ recordType: 'batch/event', event: { id: `e-${first+n}`, seq: first+n, kind: ev.kind,
    ...(ev.ref ? { payloadRef: ev.ref } : { payload: Buffer.from(JSON.stringify(ev.data)).toString('base64') }) } }, true));
  if (end !== 'torn') add({ recordType: 'batch/end', commitId, firstSeq: first, eventCount: events.length,
    sha256: end === 'valid' ? digest.digest('hex') : '0'.repeat(64) }, false);
  return Buffer.concat(frames);
}

test('Reasonix V4 reads only committed frames and verifies content-addressed payloads', async t => {
  const root = await temp(t), id = 'a12b'.repeat(8), store = join(root, 'projects', '-work-project', 'sessions-v4');
  const dir = join(store, id), path = join(dir, 'manifest.json'), log = join(dir, 'events.frames');
  await put(path, JSON.stringify({ schemaVersion: 4, codec, storageRevision: 3, sessionId: id, createdAt: stamp, contentRoot: '../.content-v1' }));
  const pooled = Buffer.from(JSON.stringify({ message: msg('r', 'tool', 'Evidence', { tool_call_id: 'one', name: 'read' }) }));
  const digest = createHash('sha256').update(pooled).digest('hex');
  const object = join(store, '.content-v1', 'objects', digest.slice(0,2), digest.slice(2,4), digest);
  await put(object, pooled);
  const committed = batch(1, [
    { kind: 'legacy/import', data: { messages: [msg('u', 'user', 'Old message'), msg('r0', 'assistant', 'PRIVATE_RETRACTED')] } },
    { kind: 'message/upsert', data: { message: msg('u', 'user', 'Current question') } },
    { kind: 'message/retract', data: { messageIds: ['r0'] } },
    { kind: 'message/complete', data: { message: msg('host', 'user', 'PRIVATE_HOST', { origin: 'host' }) } },
    { kind: 'message/complete', data: { message: msg('read', 'assistant', '', { reasoning_content: 'PRIVATE_THINK', tool_calls: [
      { id: 'one', name: 'read', arguments: '{"path":"test.txt"}', thought_signature: 'PRIVATE_SIGNATURE' },
    ] }) } },
    { kind: 'message/complete', ref: { digest, bytes: pooled.length } },
    { kind: 'message/complete', data: { message: msg('a', 'assistant', 'Current answer') } },
    { kind: 'session/title', data: { title: 'Native V4 title' } },
  ]);
  await put(log, committed);
  const adapter = new ReasonixAdapter(), { sessions } = await adapter.discoverLocal([root, path, dir]);
  assert.ok(new AdapterRegistry().get('reasonix') instanceof ReasonixAdapter);
  assert.equal(sessions.length, 1);
  const ref = sessions[0]!;
  assert.equal(ref.title, 'Native V4 title');
  assert.equal(ref.projectSource, 'native');
  assert.equal(ref.workspacePath, undefined);
  const stable = await adapter.readSession(ref);
  await appendFile(log, batch(9, [{ kind: 'history/replace', data: { messages: [msg('xx', 'user', 'PRIVATE_UNCOMMITTED')] } }], 'torn'));
  const saved = await readFile(log), canonical = await new ReasonixAdapter().readSession(ref);
  assert.equal(canonical.sourceHash, stable.sourceHash);
  assert.deepEqual(canonical.turns.map(turn => turn.userText), ['Current question']);
  assert.equal(canonical.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Evidence');
  assert.equal(canonical.activeContext, undefined);
  assert.equal(canonical.droppedThinkingCount, 1);
  assert.match(canonical.warnings.join(' '), /Uncommitted/);
  assert.doesNotMatch(JSON.stringify(canonical), /PRIVATE_/);
  assert.deepEqual(await readFile(log), saved);
  const compiled = compileToDshV4(canonical, { sessionId: id, cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 256 } });
  assert.equal(compiled.manifest.activeContext.kind, 'unverified-history');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 256);
  assert.equal(compiled.manifest.coverage.originalCompleteness, 'unknown');
  await restore(compiled);
  await writeFile(log, Buffer.concat([committed, batch(9, [{ kind: 'session/title', data: { title: 'Bad' } }], 'invalid')]));
  await assert.rejects(adapter.readSession(ref), /batch checksum/);
  await writeFile(log, committed);
  await writeFile(object, Buffer.alloc(pooled.length));
  await assert.rejects(adapter.readSession(ref), /does not match its reference/);
  await put(join(dirname(store), 'sessions', `v4-${id}.v4-removed`), '{}');
  assert.equal((await adapter.discoverLocal([root])).sessions.length, 0);
  await assert.rejects(adapter.readSession(ref), /has been removed/);
});

test('Reasonix V4 catalog validates exact nanosecond timestamps before using a title cache', async t => {
  const root = await temp(t), id = 'c12d'.repeat(8), store = join(root, 'sessions-v4');
  const path = join(store, id, 'manifest.json'), log = join(dirname(path), 'events.frames');
  await put(path, JSON.stringify({ schemaVersion: 4, codec, storageRevision: 3, sessionId: id, createdAt: stamp }));
  await put(log, Buffer.alloc(257 * 1024));
  const statInfo = await stat(log, { bigint: true });
  const cache = join(store, '.query-cache', id, 'catalog-metadata.json');
  const metadata = { version: 5, codec, sessionId: id, createdAt: stamp, title: 'Cached title', logSize: Number(statInfo.size) };
  const writeCache = (ns: bigint) => put(cache, `${JSON.stringify(metadata).slice(0,-1)},"logModTimeNs":${ns}}`);
  await writeCache(statInfo.mtimeNs);
  const adapter = new ReasonixAdapter();
  assert.equal((await adapter.discoverLocal([root])).sessions[0]?.title, 'Cached title');
  await writeCache(statInfo.mtimeNs - 1n);
  assert.equal((await adapter.discoverLocal([root])).sessions[0]?.title, id);
});

test('Reasonix journal selects the live branch and applies patches and redactions over the checkpoint', async t => {
  const root = await temp(t), path = join(root, 'projects', 'one', 'sessions', 'session-1.jsonl');
  const ledger = path.slice(0,-6) + '.events.jsonl';
  const e = (type: string, body = {}) => ({ schema_version: 2, type, at: stamp, ...body });
  await put(path, jsonl([msg('old', 'user', 'PRIVATE_STALE_CHECKPOINT')]));
  await put(path + '.meta', JSON.stringify({ id: 'session-1', workspace_root: '/work/project', topic_title: 'Topic',
    custom_title: 'Manual rename', parent_id: 'parent', archived: true }));
  const events = [
    e('log', { generation: 1 }), e('message', { id: 'u', head: 'main', msgs: [msg('u', 'user', 'PRIVATE_ORIGINAL')] }),
    e('message', { id: 'a', parent: 'u', head: 'main', msgs: [msg('a', 'assistant', 'PRIVATE_ABANDONED')] }),
    e('fork', { head: 'main', from: 'u', new_head: 'branch' }),
    e('message', { id: 'b', parent: 'u', head: 'branch', msgs: [msg('b', 'assistant', 'Step answer')] }),
    e('patch', { target: 'b', msgs: [msg('b', 'assistant', 'Patched answer')] }),
    e('redact', { targets: { u: [msg('u', 'user', 'Redacted question')] } }), e('select', { head: 'branch' }),
  ];
  await put(ledger, jsonl(events));
  const adapter = new ReasonixAdapter(), { sessions } = await adapter.discoverLocal([root]);
  assert.equal(sessions.length, 1);
  const ref = sessions[0]!;
  assert.equal(ref.title, 'Manual rename');
  assert.equal(ref.parentSessionId, 'parent');
  assert.equal(ref.archived, true);
  const canonical = await adapter.readSession(ref);
  assert.equal(canonical.turns[0]?.userText, 'Redacted question');
  assert.equal(canonical.turns[0]?.steps[0]?.assistantText, 'Patched answer');
  assert.doesNotMatch(JSON.stringify(canonical), /PRIVATE_/);
  await put(ledger, jsonl([{ schema_version: 99, type: 'log' }]));
  assert.equal((await adapter.discoverLocal([root])).sessions[0]?.bodyAvailable, false);
  await assert.rejects(adapter.readSession(ref), /Unsupported Reasonix journal/);
});

test('Reasonix linear journals apply the latest replacement and refuse a misaligned append', async t => {
  const root = await temp(t), path = join(root, 'sessions', 'session-linear.jsonl'), log = path.slice(0,-6) + '.events.jsonl';
  const events = [
    { schema_version: 1, type: 'replace', revision: 12, base_revision: 11, messages: [msg('old', 'user', 'PRIVATE_REPLACED')] },
    { schema_version: 3, type: 'replace', revision: 13, base_revision: 12, messages: [msg('q', 'user', 'Current question')] },
    { schema_version: 5, type: 'append', revision: 14, base_revision: 13, message_index: 1, messages: [msg('a', 'assistant', 'Current answer')] },
  ];
  await put(log, jsonl(events));
  const adapter = new ReasonixAdapter(), { sessions } = await adapter.discoverLocal([root]);
  assert.equal(sessions.length, 1);
  const ref = sessions[0]!, canonical = await adapter.readSession(ref);
  assert.equal(canonical.turns[0]?.userText, 'Current question');
  assert.equal(canonical.turns[0]?.steps[0]?.assistantText, 'Current answer');
  assert.doesNotMatch(JSON.stringify(canonical), /PRIVATE_/);
  assert.equal(canonical.activeContext, undefined);
  await put(log, jsonl([...events.slice(0, 2), { ...events[2], message_index: 0 }]));
  await assert.rejects(adapter.readSession(ref), /revision or boundary/);
});

test('Reasonix restores the public flat and schema-2 journal fixtures without using the context sidecar',
  { skip: !process.env.REASONIX_PUBLIC_FLAT || !process.env.REASONIX_PUBLIC_JOURNAL }, async t => {
    const root = await temp(t), flat = process.env.REASONIX_PUBLIC_FLAT!, journal = process.env.REASONIX_PUBLIC_JOURNAL!;
    const a = join(root, 'projects', 'flat', 'sessions', basename(flat)), j = join(root, 'sessions', basename(journal));
    await put(a, await readFile(flat));
    await put(a + '.meta', await readFile(flat + '.meta'));
    await put(j, await readFile(journal));
    await put(j.replace(/\.events\.jsonl$/, '.context.json'), '{"projection":{"messages":[{"role":"user","content":"PRIVATE_CONTEXT"}]}}');
    const adapter = new ReasonixAdapter(), { sessions } = await adapter.discoverLocal([root]);
    assert.equal(sessions.length, 2);
    const legacy = await adapter.readSession(sessions.find(s => s.sourcePath === a)!);
    assert.equal(legacy.title, 'Bug fix');
    assert.equal(legacy.originalCwd, '/workspace/proj');
    assert.equal(legacy.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'file contents here');
    const canonical = await adapter.readSession(sessions.find(s => s.sourcePath !== a)!);
    assert.deepEqual(canonical.turns.map(turn => turn.userText),
      ['dag187 session: TOOLCALL', 'dag187 LONG one', 'dag187 LONG two', 'dag187 after compact BASHCALL']);
    assert.doesNotMatch(JSON.stringify(canonical), /PRIVATE_CONTEXT|host-generated snapshot/);
    for (const source of [legacy, canonical]) await restore(compileToDshV4(source, { sessionId: source.sourceSessionId, cwd: root, mode: 'full-fidelity' }));
  });
