import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { finished } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4, previewDshV4 } from '../src/compiler/dsh-v4.ts';
import { assertReadBackFidelity } from '../src/compiler/verify.ts';

// Local-only acceptance. No host mutation, model calls or transcript output.
const [secretaryRoot, rollout, agentId = 'codex', sourceSessionId = '', limit, ...extra] = process.argv.slice(2);
if (!secretaryRoot || !rollout || extra.length || (agentId !== 'codex' && !sourceSessionId) ||
    (limit !== undefined && (!Number.isSafeInteger(Number(limit)) || Number(limit) < 256))) {
  throw new Error('Usage: node scripts/check-codex-context.mjs <secretary checkout> <local transcript> [agentId sessionId budget]');
}
const { Sources } = await import(pathToFileURL(resolve(secretaryRoot, 'src/sources.mjs')));
const { historySdk, decodeHeader, decodeEvent, importContextProjectionOf } =
  await import(pathToFileURL(resolve(secretaryRoot, 'src/history-format.mjs')));
const sdk = historySdk();
const codec = sdk.releasedV4SessionFormatCodec;
const dir = await mkdtemp(join(tmpdir(), 'active-context-readback-'));
try {
  const opts = { sessionId: 'offline-context-check', cwd: dir, mode: 'full-fidelity', budget: { nativeMaxTokens: Number(limit ?? 900_000) } };
  const adapter = agentId === 'codex' ? new CodexAdapter() : new AdapterRegistry().get(agentId);
  assert.ok(adapter);
  const input = await adapter.readSession({ agentId, sessionId: sourceSessionId, sourcePath: resolve(rollout) });
  const compiled = compileToDshV4(input, opts);
  const active = compiled.manifest.activeContext;
  assert.ok(['native-snapshot', 'native-resume', 'bounded-history'].includes(active.kind));
  if (active.kind === 'bounded-history') assert.ok(active.estimatedTokens <= active.budgetTokens);
  assert.equal(compiled.manifest.coverage.importedSpan, 'all-observed');
  assert.deepEqual(previewDshV4(input, opts), compiled.manifest);
  const headerRow = codec.encodeHeader(compiled.header, 0);
  const header = decodeHeader(JSON.parse(JSON.stringify(headerRow)), opts.sessionId);
  const path = join(dir, 'import.jsonl');
  const out = createWriteStream(path, { flags: 'wx', mode: 0o600 });
  const done = finished(out);
  void done.catch(() => {});
  const restored = [];
  const write = async row => {
    if (!out.write(row + '\n')) await once(out, 'drain');
  };
  try {
    await write(JSON.stringify(headerRow));
    for (const event of compiled.events) {
      const row = JSON.stringify(codec.encodeEvent(event));
      await write(row);
      restored.push(decodeEvent(JSON.parse(row), restored.length, header));
    }
    const laterUser = {
      type: 'user/message', seq: restored.length, time: restored.at(-1).time,
      surfaceOp: 'append',
      data: { id: 'offline-follow-up', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Synthetic follow-up after import.' }] },
    };
    await write(JSON.stringify(codec.encodeEvent(laterUser)));
    out.end();
    await done;
  } finally { out.destroy(); }
  assertReadBackFidelity(compiled.header, compiled.events, header, restored);
  sdk.assertReleasedV4Relationships({ header, events: restored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
  const session = new sdk.Session(header.id, restored, header, 'restore');
  const messages = session.deriveMessages();
  const projection = importContextProjectionOf(restored[0]);
  assert.ok(projection);
  assert.equal(session.surface.replaceGeneration, 1);
  assert.ok(session.surface.nodes.every(seq => seq >= projection.startSeq && seq <= projection.endSeq));
  if (active.kind !== 'bounded-history') assert.equal(messages.length, input.activeContext.messages.length);
  const archive = compiled.events.find(e => e.type === 'user/message' && e.seq < projection.startSeq);
  assert.ok(archive);
  const sources = new Sources({ sessionPersistence: { stat: async () => ({ location: { kind: 'jsonl', path } }) } }, [], { indexDirectory: dir });
  const source = { id: opts.sessionId, locator: opts.sessionId, kind: 'dsh', cursor: -1 };
  const evidence = await sources.evidence(source, archive.seq);
  assert.equal(evidence.role, 'user');
  assert.ok(evidence.text.length > 0);
  const count = await sources.index.withSource(source, view => {
    let archivedUsers = 0;
    for (let i = 0; i < view.count; i++) {
      const item = view.get(i);
      if (i >= projection.startSeq && i <= projection.endSeq) {
        assert.ok(!item.user && !item.message && !item.tool);
      } else if (item.user) archivedUsers++;
    }
    assert.equal(view.count, restored.length + 1);
    assert.equal(view.get(restored.length).user, true);
    return archivedUsers - 1; // Exclude the synthetic post-import follow-up.
  });
  assert.equal(count, compiled.manifest.retainedTurns);
  console.log(JSON.stringify({
    kind: active.kind, archiveTurns: count, archiveEstimatedTokens: compiled.manifest.estimatedTokens,
    continuationMessages: messages.length, continuationEstimatedTokens: compiled.manifest.activeContext.estimatedTokens,
    continuationBudget: compiled.manifest.activeContext.budgetTokens, storedEvents: restored.length,
  }));
} catch (error) {
  // Assertion diffs can contain private source text; emit no payloads.
  console.error(`Offline verification failed: ${error.name} at ${error.stack?.split('\n').find(line => line.startsWith('    at '))?.trim() ?? 'unknown'}`);
  process.exitCode = 1;
} finally { await rm(dir, { recursive: true, force: true }); }
