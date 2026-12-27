import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';
import test from 'node:test';
import { OpenClawAdapter } from '../src/adapters/openclaw.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import type { CanonicalTurn } from '../src/ir/types.ts';

const id = 'cold-session', generation = 'original-generation';
const sha = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');

type Navigation = { kind: 'identity' | 'active' | 'index'; row: Record<string, unknown> };

function part(events: [number, object][], gen = generation, navigation: Navigation[] = []) {
  const rows = events.map(([seq, value]) => ({ kind: 'event',
    row: { seq, created_at: 1796280000000, event_json: JSON.stringify(value) } }));
  const records = [{ kind: 'header', version: 1, sessionId: id, generation: gen }, ...rows, ...navigation,
    { kind: 'fts', row: { text: 'PRIVATE_SEARCH_COPY', message_id: null, role: null, timestamp: null } }];
  const bytes = zstdCompressSync(Buffer.from(records.map(row => JSON.stringify(row)).join('\n') + '\n'));
  const digest = sha(bytes);
  return { bytes, digest, name: `${digest}.jsonl.zst`, first: events[0]![0], last: events.at(-1)![0],
    count: rows.length, raw: rows.reduce((sum, record) => sum + Buffer.byteLength(record.row.event_json) + 1, -1) };
}

test('OpenClaw reads file and embedded cold archives, single or chunked, without restoring the source database', async t => {
  const root = await mkdtemp(join(tmpdir(), 'openclaw-cold-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'agents', 'main', 'agent', 'openclaw-agent.sqlite');
  const coldDir = join(root, 'agents', 'main', 'sessions', 'cold');
  await mkdir(dirname(path), { recursive: true });
  await mkdir(coldDir, { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TABLE session_windows (session_id TEXT PRIMARY KEY,session_key TEXT,transcript_updated_at INTEGER);
      CREATE TABLE session_nodes (session_key TEXT,current_session_id TEXT,entry_valid INTEGER,entry_json TEXT);
      CREATE TABLE transcript_events (session_id TEXT,seq INTEGER,event_json TEXT,event_zstd BLOB,event_utf8_bytes INTEGER);
      CREATE TABLE session_transcript_cold_archives (session_id TEXT PRIMARY KEY,generation TEXT,archive_name TEXT,
        archive_sha256 TEXT,event_count INTEGER,raw_bytes INTEGER,archive_bytes INTEGER,last_seq INTEGER,storage TEXT,archive_blob BLOB);
      CREATE TABLE session_transcript_cold_archive_chunks (session_id TEXT,chunk_index INTEGER,archive_name TEXT,
        archive_sha256 TEXT,first_seq INTEGER,last_seq INTEGER,event_count INTEGER,raw_bytes INTEGER,archive_bytes INTEGER,archive_blob BLOB,
        PRIMARY KEY (session_id,chunk_index));`);
    db.prepare('INSERT INTO session_windows VALUES (?,?,?)').run(id, 'agent:main:cold', 1796280000000);
    db.prepare('INSERT INTO session_nodes VALUES (?,?,1,?)').run('agent:main:cold', id, '{"label":"Cold fixture title"}');
    const records: [number, object][] = [
      [0, { type: 'session', id, cwd: root, timestamp: '2026-12-03T08:00:00Z' }],
      [1, { type: 'message', id: 'u', message: { role: 'user', content: 'Earlier archived question' } }],
      [4, { type: 'message', id: 'a', message: { role: 'assistant', content: [{ type: 'thinking', text: 'PRIVATE_THINKING' },
        { type: 'text', text: 'Earlier archived answer' }] } }],
      [5, { type: 'message', id: 'u2', message: { role: 'user', content: 'Recent archived request' } }],
      [6, { type: 'message', id: 'a2', message: { role: 'assistant', content: 'Recent archived reply '.repeat(1800) } }],
    ];
    const single = [part(records)], multiple = [part(records.slice(0, 3)), part(records.slice(3))];
    const save = async (parts: ReturnType<typeof part>[], storage: 'file' | 'sqlite') => {
      db.exec('DELETE FROM session_transcript_cold_archives; DELETE FROM session_transcript_cold_archive_chunks;');
      const digest = parts.length === 1 ? parts[0]!.digest : sha(JSON.stringify(parts.map((p, index) =>
        [index, p.name, p.digest, p.first, p.last, p.count, p.raw, p.bytes.length])));
      db.prepare('INSERT INTO session_transcript_cold_archives VALUES (?,?,?,?,?,?,?,?,?,?)').run(
        id, generation, `${digest}.jsonl.zst`, digest, parts.reduce((s, p) => s + p.count, 0),
        parts.reduce((s, p) => s + p.raw, parts.length - 1), parts.reduce((s, p) => s + p.bytes.length, 0),
        parts.at(-1)!.last, storage, storage === 'sqlite' && parts.length === 1 ? parts[0]!.bytes : null);
      for (const [index, p] of parts.entries()) {
        if (storage === 'file') await writeFile(join(coldDir, p.name), p.bytes);
        if (parts.length > 1) db.prepare('INSERT INTO session_transcript_cold_archive_chunks VALUES (?,?,?,?,?,?,?,?,?,?)')
          .run(id, index, p.name, p.digest, p.first, p.last, p.count, p.raw, p.bytes.length, storage === 'sqlite' ? p.bytes : null);
      }
    };
    const a = new OpenClawAdapter(), ref = { agentId: a.id, sourcePath: path, sessionId: id };
    const hashes = new Set<string>();
    for (const parts of [single, multiple]) for (const storage of ['file', 'sqlite'] as const) {
      await save(parts, storage);
      const before = await readFile(path);
      const discovered = (await a.discoverLocal([path])).sessions[0]!;
      assert.equal(discovered.bodyAvailable, true);
      assert.equal(discovered.title, 'Cold fixture title');
      const canonical = await a.readSession(ref);
      hashes.add(canonical.sourceHash);
      assert.equal(canonical.originalCwd, root);
      assert.deepEqual(canonical.turns.map(turn => turn.userText), ['Earlier archived question', 'Recent archived request']);
      assert.equal(canonical.activeContext, undefined);
      assert.doesNotMatch(JSON.stringify(canonical), /PRIVATE_/);
      const output = compileToDshV4(canonical, { sessionId: 'imported-openclaw-cold', cwd: root, mode: 'full-fidelity',
        budget: { nativeMaxTokens: 512 } });
      validateDshV4Events(output.header, output.events);
      assert.equal(output.manifest.coverage.observedTurns, 2);
      assert.equal(output.manifest.activeContext.excerptFrom, 'archive');
      assert.ok(output.manifest.activeContext.estimatedTokens <= 512);
      if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
        const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
          ...await import(process.env.DSH_FORMAT_MODULE) };
        const stored = sdk.validateStoredEvents(output.header, JSON.parse(JSON.stringify(output.events)));
        sdk.assertReleasedV4Relationships({ header: output.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
        const projected = new sdk.Session(output.header.id, stored, output.header, 'restore').deriveMessages();
        assert.match(JSON.stringify(projected), /Recent archived request/);
        assert.doesNotMatch(JSON.stringify(projected), /PRIVATE_/);
      }
      assert.deepEqual(await readFile(path), before);
      if (storage === 'file') for (const p of parts) assert.deepEqual(await readFile(join(coldDir, p.name)), p.bytes);
    }
    assert.equal(hashes.size, 1, 'archive representation does not change its public transcript revision');

    const [header, earlier, answer, request, reply] = records;
    const indexed: [number, Record<string, any>][] = [
      header!, [1, { ...earlier![1], parentId: null }], [4, { ...answer![1], parentId: 'u',
        message: { role: 'assistant', content: 'Earlier archived answer '.repeat(1800) } }],
      [5, { ...request![1], parentId: 'a' }],
      [6, { type: 'message', id: 'display', parentId: 'u2',
        message: { role: 'assistant', content: 'Display-only notice', excludeFromContext: true } }],
      [7, { type: 'compaction', id: 'cut', parentId: 'display', firstKeptEntryId: 'u2', summary: 'Saved summary' }],
      [8, { ...reply![1], parentId: 'cut', message: { role: 'assistant', content: 'Recent archived reply' } }],
      [9, { type: 'message', id: 'side', parentId: 'a', appendMode: 'side',
        message: { role: 'user', content: 'Inactive side branch' } }],
      [10, { type: 'leaf', id: 'switch', parentId: 'side', targetId: 'a2' }],
    ];
    const identities = indexed.slice(1).map(([seq, value]): Navigation => ({ kind: 'identity',
      row: { seq, event_id: value.id, event_type: value.type, parent_id: value.parentId,
        created_at: 1796280000000, message_idempotency_key: null } }));
    let messagePosition = 0;
    const links = indexed.slice(1, -2).map(([seq, value], active_position): Navigation => ({
      kind: 'active', row: { active_position, event_seq: seq,
        message_position: value.type === 'message' ? messagePosition++ : null,
        context_eligible: value.message?.excludeFromContext === true ? 0 : 1 },
    }));
    const state: Navigation = { kind: 'index', row: { indexed_seq: 10, leaf_event_id: 'a2',
      needs_rebuild: 0, active_event_count: links.length, active_message_count: messagePosition, updated_at: 1796280000000 } };
    const navigation = [...identities, ...links, state];
    const recordSeq = (r: Navigation) => Number(r.row.seq ?? r.row.event_seq ?? 10);
    const split = (metadata: readonly Navigation[]) => [
      part(indexed.slice(0, 4), generation, metadata.filter(r => recordSeq(r) <= 5)),
      part(indexed.slice(4), generation, metadata.filter(r => recordSeq(r) > 5)),
    ];
    const indexedHashes = new Set<string>();
    let archivedTurns: CanonicalTurn[] | undefined;
    for (const parts of [[part(indexed, generation, navigation)], split(navigation)]) {
      for (const storage of ['file', 'sqlite'] as const) {
        await save(parts, storage);
        const before = await readFile(path);
        const canonical = await a.readSession(ref);
        indexedHashes.add(canonical.sourceHash);
        archivedTurns = canonical.turns;
        assert.deepEqual(canonical.turns.map(turn => turn.userText),
          ['Earlier archived question', 'Recent archived request', 'Inactive side branch']);
        assert.equal(canonical.activeContext?.kind, 'native-resume');
        const projected = JSON.stringify(canonical.activeContext?.messages);
        assert.match(projected, /Saved summary.*Recent archived request.*Recent archived reply/);
        assert.doesNotMatch(projected, /Earlier archived|Inactive side branch|Display-only|PRIVATE_/);
        const output = compileToDshV4(canonical, { sessionId: 'imported-openclaw-index', cwd: root,
          mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
        validateDshV4Events(output.header, output.events);
        assert.equal(output.manifest.coverage.observedTurns, 3);
        assert.equal(output.manifest.activeContext.kind, 'native-resume');
        assert.ok(output.manifest.activeContext.estimatedTokens <= 512);
        assert.match(JSON.stringify(output.events), /Earlier archived question.*Inactive side branch/);
        if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
          const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
            ...await import(process.env.DSH_FORMAT_MODULE) };
          const stored = sdk.validateStoredEvents(output.header, JSON.parse(JSON.stringify(output.events)));
          sdk.assertReleasedV4Relationships({ header: output.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
          const messages = JSON.stringify(new sdk.Session(output.header.id, stored, output.header, 'restore').deriveMessages());
          assert.match(messages, /Saved summary.*Recent archived request.*Recent archived reply/);
          assert.doesNotMatch(messages, /Earlier archived|Inactive side branch|Display-only|PRIVATE_/);
        }
        assert.deepEqual(await readFile(path), before);
        if (storage === 'file') for (const p of parts) assert.deepEqual(await readFile(join(coldDir, p.name)), p.bytes);
      }
    }
    assert.equal(indexedHashes.size, 1);
    for (const [label, metadata] of [
      ['missing state', navigation.slice(0, -1)],
      ['duplicate state', [...navigation, state]],
      ['stale index', [...navigation.slice(0, -1), { ...state, row: { ...state.row, indexed_seq: 9 } }]],
      ['rebuild requested', [...navigation.slice(0, -1), { ...state, row: { ...state.row, needs_rebuild: 1 } }]],
      ['unmatched leaf', [...navigation.slice(0, -1), { ...state, row: { ...state.row, leaf_event_id: 'side' } }]],
      ['missing active row', navigation.filter(r => r !== links[0])],
      ['duplicate active row', [...navigation, links[0]!]],
      ['unclassified active row', navigation.map(r => r === links[0] ? { ...r, row: { ...r.row, context_eligible: null } } : r)],
      ['incorrect message position', navigation.map(r => r === links[0] ? { ...r, row: { ...r.row, message_position: 9 } } : r)],
      ['mismatched identity', navigation.map(r => r === identities[0] ? { ...r, row: { ...r.row, event_id: 'another-id' } } : r)],
      ['unmatched parent', navigation.map(r => r === identities[1] ? { ...r, row: { ...r.row, parent_id: null } } : r)],
    ] as const) {
      await save(split(metadata), 'sqlite');
      const canonical = await a.readSession(ref);
      assert.equal(canonical.activeContext, undefined, label);
      assert.deepEqual(canonical.turns, archivedTurns, label);
      assert.ok(!indexedHashes.has(canonical.sourceHash), label);
    }
    const misfiled = split(navigation.filter(r => r !== links[0]));
    misfiled[1] = part(indexed.slice(4), generation,
      [...navigation.filter(r => recordSeq(r) > 5), links[0]!]);
    await save(misfiled, 'sqlite');
    const misplaced = await a.readSession(ref);
    assert.equal(misplaced.activeContext, undefined);
    assert.deepEqual(misplaced.turns, archivedTurns);
    assert.equal(compileToDshV4(misplaced, { sessionId: 'imported-openclaw-fallback', cwd: root,
      mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } }).manifest.activeContext.excerptFrom, 'archive');

    await save(multiple, 'sqlite');
    db.exec('UPDATE session_transcript_cold_archive_chunks SET raw_bytes=raw_bytes+1 WHERE chunk_index=1');
    await assert.rejects(a.readSession(ref), /chunk manifest does not match/);
    await save([part(records, 'different-generation')], 'sqlite');
    await assert.rejects(a.readSession(ref), /archive identity differs/);
    await save(single, 'sqlite');
    db.exec('UPDATE session_transcript_cold_archives SET event_count=event_count+1');
    await assert.rejects(a.readSession(ref), /event totals differ/);
    await save(single, 'file');
    const archiveFile = join(coldDir, single[0]!.name);
    await writeFile(archiveFile, Buffer.alloc(single[0]!.bytes.length));
    await assert.rejects(a.readSession(ref), /digest mismatch/);
    await rm(archiveFile);
    const unrelated = join(root, 'unrelated.zst');
    await writeFile(unrelated, single[0]!.bytes);
    await symlink(unrelated, archiveFile);
    assert.equal((await a.discoverLocal([path])).sessions[0]?.bodyAvailable, false);
    await assert.rejects(a.readSession(ref), /missing or unreadable/);
    await rm(archiveFile);
    await save(single, 'sqlite');
    db.prepare('INSERT INTO transcript_events VALUES (?,0,?,NULL,?)').run(id, '{}', 2);
    assert.equal((await a.discoverLocal([path])).sessions[0]?.bodyAvailable, false);
    await assert.rejects(a.readSession(ref), /conflicts with live transcript/);
  } finally { db.close(); }
});
