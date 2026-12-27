import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFile, copyFile, mkdir, mkdtemp, open, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { zstdCompressSync } from 'node:zlib';
import test from 'node:test';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { streamCodexRollouts } from '../src/compiler/codex-rollout.ts';

const row = (type: string, payload: object) => JSON.stringify({ type, payload }) + '\n';
const who = 'synthetic-thread';
const meta = row('session_meta', { id: who });
const legacy = (text: string) => row('event_msg', { type: 'user_message', message: text });
const modern = (text: string) => row('response_item', { type: 'message', role: 'user', content: text });

test('cold Codex references from active and archived directories select the same ordered, deduplicated revision', async t => {
  const profile = await mkdtemp(join(tmpdir(), 'coverage-cold-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const active = join(profile, 'sessions', '2026', '01', '10');
  const archive = join(profile, 'archived_sessions');
  await mkdir(active, { recursive: true });
  await mkdir(archive);
  const name = `rollout-2026-01-09T00-00-00-${who}.jsonl`;
  const a = join(archive, name), b = join(active, `rollout-2026-01-10T00-00-00-${who}.jsonl.zst`);
  await writeFile(a, meta + legacy('EARLY'));
  const copy = join(active, name);
  await copyFile(a, copy);
  await writeFile(b, zstdCompressSync(Buffer.from(meta + legacy('TRANSITION') + modern('LATE') + legacy('LATE'))));
  await writeFile(join(archive, `rollout-2026-01-11T00-00-00-${who}-child.jsonl`),
    row('session_meta', { id: `${who}-child` }) + modern('WRONG_THREAD'));
  const read = (path: string) => new CodexAdapter().readSession({ agentId: 'codex', sourcePath: path, sessionId: who });
  const fromActive = await read(b);
  assert.deepEqual(fromActive.turns.map(v => v.userText), ['EARLY', 'TRANSITION', 'LATE']);
  const fromArchive = await read(a);
  assert.deepEqual(fromArchive.turns.map(v => v.userText), ['EARLY', 'TRANSITION', 'LATE']);
  assert.equal(fromArchive.sourceHash, fromActive.sourceHash);
  assert.equal((await read(copy)).sourceHash, fromArchive.sourceHash);
});

test('Codex prefers the plain rollout over its compressed sibling even if the index still points to the compressed path', async t => {
  const profile = await realpath(await mkdtemp(join(tmpdir(), 'coverage-compression-')));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const store = join(profile, 'sessions');
  await mkdir(store);
  const plain = join(store, `rollout-2026-01-10T00-00-00-${who}.jsonl`);
  const compressed = `${plain}.zst`;
  await writeFile(compressed, zstdCompressSync(Buffer.from(meta + modern('Before resume'))));
  const db = new DatabaseSync(join(profile, 'state_5.sqlite'));
  try {
    db.exec('CREATE TABLE threads (id TEXT, rollout_path TEXT, title TEXT)');
    db.prepare('INSERT INTO threads VALUES (?, ?, ?)').run(who, compressed, 'Recorded title');
  } finally { db.close(); }

  const adapter = new CodexAdapter();
  const before = (await adapter.discoverLocal([profile])).sessions[0]!;
  assert.equal(before.sourcePath, compressed);
  assert.deepEqual((await adapter.readSession(before)).turns.map(turn => turn.userText), ['Before resume']);

  await writeFile(plain, meta + modern('Before resume') + modern('After resume'));
  const cold = new CodexAdapter();
  const { sessions } = await cold.discoverLocal([profile]);
  assert.equal(sessions.length, 1);
  const current = sessions[0]!;
  assert.equal(current.sourcePath, plain);
  assert.equal(current.segmentCount, 1);
  assert.equal(current.title, 'Recorded title');
  const canonical = await cold.readSession(current);
  assert.deepEqual(canonical.turns.map(turn => turn.userText), ['Before resume', 'After resume']);
  const viaCompressedPath = await new CodexAdapter().readSession({
    ...current, sourcePath: compressed,
  });
  assert.equal(viaCompressedPath.sourceHash, canonical.sourceHash);
  await assert.rejects(adapter.readSession(before), /refresh the local index/);
  await rm(compressed);
  const afterCleanup = (await new CodexAdapter().discoverLocal([profile])).sessions[0]!;
  assert.equal(afterCleanup.sourceSetId, current.sourceSetId);
  assert.equal((await new CodexAdapter().readSession({ ...current, sourcePath: compressed })).sourceHash, canonical.sourceHash);
});

test('inherited fork metadata does not replace the final segment identity', async t => {
  const root = await mkdtemp(join(tmpdir(), 'coverage-fork-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const p = join(root, 'fork.jsonl');
  await writeFile(p, row('session_meta', { id: 'ancestor' }) + modern('inherited') +
    meta + modern('new') + legacy('new') + legacy('new'));
  const scan = streamCodexRollouts([p], who);
  const messages: unknown[] = [];
  for await (const row of scan.rows) if (row.type === 'response_item') messages.push((row.payload as {content:string}).content);
  assert.deepEqual(messages, ['inherited', 'new', 'new']);
  const wrong = streamCodexRollouts([p], 'ancestor');
  await assert.rejects(wrong.rows.next(), /identity changed/);
});

test('streamed Codex source rejects revision changes instead of signing mismatched data', async t => {
  const root = await mkdtemp(join(tmpdir(), 'coverage-race-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const p = join(root, 'source.jsonl');
  await writeFile(p, meta + legacy('before'));
  const scan = streamCodexRollouts([p], who);
  assert.equal((await scan.rows.next()).done, false);
  await appendFile(p, modern('after'));
  await assert.rejects(async () => { for await (const _row of scan.rows) { /* finish read */ } }, /changed while reading/);
  assert.throws(() => scan.result(), /did not finish/);
});

test('Codex previews and imports a >256 MiB synthetic segment within a 96 MiB JS heap without retaining raw rows', async t => {
  const profile = await mkdtemp(join(tmpdir(), 'coverage-low-heap-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const path = join(profile, `${who}.jsonl`);
  const chunk = Buffer.from(row('response_item', { type: 'reasoning', encrypted_content: 'x'.repeat(4096) }).repeat(256));
  const handle = await open(path, 'wx');
  try {
    await handle.writeFile(meta + modern('FIRST'));
    for (let n = 0; n < 256; n++) {
      if (n === 128) await handle.writeFile(modern('MIDDLE'));
      await handle.writeFile(chunk);
    }
    await handle.writeFile(modern('LAST'));
  } finally { await handle.close(); }
  const local = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const script = `import { AdapterRegistry } from ${local('../src/adapters/registry.ts')};
    import { IndexDb } from ${local('../src/index-db.ts')};
    import { SessionImporterService } from ${local('../src/importer.ts')};
    const ref = { agentId:'codex', sessionId:${JSON.stringify(who)}, sourcePath:process.argv[1] };
    const db = new IndexDb(':memory:');
    const events = [];
    let header;
    try {
      const service = new SessionImporterService(new AdapterRegistry(), db, {
        workspaceRegistry: {list:()=>[{id:'test',path:'/synthetic',attachSession:async()=>{}}]},
        sessionPersistence: {
          create:async h=>{header=h; return {append:async batch=>events.push(...batch),flush:async()=>{},close:async()=>{}}},
          open:async()=>({header,read:async()=>({events}),close:async()=>{}})
        }
      });
      const preview = await service.preview({ref});
      await service.importSession({ref,expectedSourceHash:preview.session.sourceHash,target:{kind:'existing-workspace',workspaceId:'test'}});
      console.log(JSON.stringify({seen:events.filter(e=>e.type==='user/message').map(e=>e.data.content[0].text),
        coverage:events[0].data.coverage, preview:preview.manifest.coverage, dropped:preview.manifest.droppedThinkingCount,
        hash:preview.session.sourceHash, rss:process.resourceUsage().maxRSS}));
    } finally { db.close(); }`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--max-old-space-size=96', '--input-type=module', '-e', script, path],
    { timeout: 90_000, maxBuffer: 64 * 1024 });
  const result = JSON.parse(stdout);
  assert.deepEqual(result.seen, ['FIRST', 'MIDDLE', 'LAST']);
  assert.deepEqual(result.coverage, result.preview);
  assert.deepEqual(result.coverage.retainedRanges, [{ start: 1, end: 3 }]);
  assert.equal(result.dropped, 65536);
  assert.match(result.hash, /^[\da-f]{64}$/);
  const mb = (await stat(path)).size / 1048576;
  assert.ok(mb > 256);
  t.diagnostic(`${mb.toFixed(1)} MiB synthetic source; 96 MiB heap limit, process peak RSS ${(result.rss / 1024).toFixed(1)} MiB`);
});
