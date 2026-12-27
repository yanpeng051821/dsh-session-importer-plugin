import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const thread = '11111111-1111-4111-8111-111111111111';
const middle = '22222222-2222-4222-8222-222222222222';
const leaf = '33333333-3333-4333-8333-333333333333';
const row = (ordinal: number, type: string, payload: object) => JSON.stringify({ ordinal, type, payload }) + '\n';
const msg = (ordinal: number, role: string, content: string) =>
  row(ordinal, 'response_item', { type: 'message', role, content });
const meta = (ordinal: number, history_base?: object) =>
  row(ordinal, 'session_meta', { id: thread, cwd: '/source', history_mode: 'paginated', history_base });
const cutoff = (thread_id: string, end_ordinal_exclusive: number, prefix: string) =>
  ({ thread_id, end_ordinal_exclusive, end_byte_offset: Buffer.byteLength(prefix) });

async function fixture(t: TestContext) {
  const profile = await realpath(await mkdtemp(join(tmpdir(), 'dsh-codex-pages-')));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const active = join(profile, 'sessions'), archived = join(profile, 'archived_sessions');
  await mkdir(active);
  await mkdir(archived);
  const db = new DatabaseSync(join(profile, 'state_5.sqlite'));
  try {
    db.exec('CREATE TABLE threads (id TEXT, rollout_path TEXT, title TEXT, history_mode TEXT)');
    db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?)').run(thread, '', 'Native thread title', 'paginated');
  } finally { db.close(); }
  return {
    profile, archived,
    original: join(archived, `rollout-2026-09-01T11-00-00-${thread}.jsonl.zst`),
    middlePath: join(archived, `rollout-2026-09-02T11-00-00-${thread}_${middle}.jsonl`),
    leafPath: join(active, `rollout-2026-09-03T11-00-00-${thread}_${leaf}.jsonl`),
    select(path: string) {
      const db = new DatabaseSync(join(profile, 'state_5.sqlite'));
      try { db.prepare('UPDATE threads SET rollout_path = ?').run(path); } finally { db.close(); }
    },
  };
}

test('Codex reads only the active page and its referenced prefixes, including a compressed ancestor', async t => {
  const f = await fixture(t);
  const first = meta(0) + msg(1, 'user', 'Retained root café') + msg(2, 'assistant', 'Root answer');
  const second = meta(3, cutoff(thread, 3, first)) + msg(4, 'user', 'Retained middle') + msg(5, 'assistant', 'Middle answer');
  const snapshot = row(7, 'compacted', { message: '', window_number: 1,
    replacement_history: [{ type: 'message', role: 'user', content: 'ACTIVE_CHECKPOINT' }] });
  await writeFile(f.original, zstdCompressSync(Buffer.from(first + msg(3, 'user', 'ABANDONED_ROOT_TAIL'))));
  await writeFile(f.middlePath, second + msg(6, 'user', 'ABANDONED_PAGE_TAIL'));
  await writeFile(f.leafPath, meta(6, cutoff(middle, 6, second)) + snapshot +
    msg(8, 'user', 'Retained leaf') + msg(9, 'assistant', 'Leaf answer'));
  f.select(f.leafPath);

  const adapter = new CodexAdapter();
  const { sessions } = await adapter.discoverLocal([f.profile]);
  assert.equal(sessions.length, 1);
  const ref = sessions[0]!;
  assert.equal(ref.sourcePath, f.leafPath);
  assert.equal(ref.title, 'Native thread title');
  assert.equal(ref.segmentCount, 3);
  assert.equal(ref.bodyAvailable, true);
  const session = await new CodexAdapter().readSession(ref);
  assert.deepEqual(session.turns.map(v => v.userText), ['Retained root café', 'Retained middle', 'Retained leaf']);
  assert.doesNotMatch(JSON.stringify(session), /ABANDONED/);
  assert.deepEqual(session.activeContext?.kind, 'native-snapshot');
  const output = compileToDshV4(session, { sessionId: 'paginated', cwd: '/synthetic', mode: 'full-fidelity',
    budget: { nativeMaxTokens: 6000 } });
  validateDshV4Events(output.header, output.events);
  assert.equal(output.manifest.coverage.observedTurns, 3);
  assert.doesNotMatch(JSON.stringify(output.events), /ABANDONED/);
  if (process.env.DSH_SESSION_MODULE && process.env.DSH_CONTRACT_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_SESSION_MODULE), ...await import(process.env.DSH_CONTRACT_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(output.header, JSON.parse(JSON.stringify(output.events)));
    sdk.assertReleasedV4Relationships({ header: output.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const messages = JSON.stringify(new sdk.Session(output.header.id, stored, output.header, 'restore').deriveMessages());
    assert.match(messages, /ACTIVE_CHECKPOINT.*Retained leaf.*Leaf answer/);
    assert.doesNotMatch(messages, /ABANDONED|Retained root|Retained middle/);
  }
  await writeFile(f.original, zstdCompressSync(Buffer.from(first + msg(3, 'user', 'OTHER_ABANDONED_TAIL'))));
  assert.equal((await adapter.readSession(ref)).sourceHash, session.sourceHash);
  f.select(f.middlePath);
  await assert.rejects(adapter.readSession(ref), /refresh the local index/);
});

test('Codex never substitutes chronology for a missing, ambiguous, or invalid page cutoff', async t => {
  const f = await fixture(t);
  const prefix = meta(0) + msg(1, 'user', 'Earlier retained prompt');
  await writeFile(f.original, zstdCompressSync(Buffer.from(prefix + msg(2, 'user', 'Later abandoned prompt'))));
  await writeFile(f.leafPath, meta(2, cutoff(thread, 2, prefix.slice(0, -1))) + msg(3, 'user', 'New prompt'));
  f.select(f.leafPath);
  const adapter = new CodexAdapter();
  const ref = () => adapter.discoverLocal([f.profile]).then(r => r.sessions[0]!);
  await assert.rejects(adapter.readSession(await ref()), /record boundary/);
  await writeFile(f.leafPath, meta(3, cutoff(thread, 3, prefix)) + msg(4, 'user', 'New prompt'));
  await assert.rejects(adapter.readSession(await ref()), /recorded cutoff/);
  await writeFile(f.leafPath, meta(2, cutoff(middle, 2, prefix)) + msg(3, 'user', 'New prompt'));
  assert.equal((await ref()).bodyAvailable, false);
  const unrelatedProfile = join(f.profile, 'another-profile');
  await mkdir(join(unrelatedProfile, 'sessions'), { recursive: true });
  await writeFile(join(unrelatedProfile, 'sessions', `rollout-2026-09-02T11-00-00-${middle}.jsonl`),
    prefix.replace(thread, middle));
  const separate = await adapter.discoverLocal([f.profile, unrelatedProfile]);
  assert.equal(separate.sessions.find(s => s.sessionId === thread)?.bodyAvailable, false);
  assert.equal(separate.sessions.find(s => s.sessionId === middle)?.bodyAvailable, true);
  await writeFile(f.leafPath, meta(2, cutoff(leaf, 2, prefix)) + msg(3, 'user', 'New prompt'));
  assert.equal((await ref()).bodyAvailable, false);
  await writeFile(f.leafPath, meta(2, cutoff(thread, 2, prefix)) + msg(3, 'user', 'New prompt'));
  await writeFile(join(f.archived, `rollout-2026-09-04T11-00-00-${thread}.jsonl`), prefix);
  assert.equal((await ref()).bodyAvailable, false);
  f.select(join(f.profile, 'sessions', 'missing.jsonl'));
  assert.equal((await ref()).bodyAvailable, false);
  await assert.rejects(adapter.readSession({ agentId: 'codex', sessionId: thread, sourcePath: f.leafPath }),
    /requires a verified source lineage/);
});

test('Codex checks body candidates only in the selected paginated chain', async t => {
  const f = await fixture(t), a = new CodexAdapter();
  const rootHeader = meta(0);
  const readRef = async () => (await a.discoverLocal([f.profile])).sessions[0]!;
  await writeFile(f.original, zstdCompressSync(rootHeader));
  await writeFile(f.leafPath, meta(1, cutoff(thread, 1, rootHeader)));
  await writeFile(f.middlePath, meta(1, cutoff(thread, 1, rootHeader)) + msg(2, 'user', 'Unselected sibling prompt'));
  f.select(f.leafPath);
  const empty = await readRef();
  assert.equal(empty.segmentCount, 2);
  assert.equal(empty.bodyAvailable, false);
  assert.equal((await a.readSession(empty)).turns.length, 0);

  const retained = rootHeader + msg(1, 'user', 'Retained ancestor prompt');
  await writeFile(f.original, zstdCompressSync(retained));
  await writeFile(f.leafPath, meta(2, cutoff(thread, 2, retained)));
  const withBody = await readRef();
  assert.equal(withBody.bodyAvailable, true);
  assert.deepEqual((await a.readSession(withBody)).turns.map(turn => turn.userText), ['Retained ancestor prompt']);
});
