import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CodeBuddyAdapter } from '../src/adapters/codebuddy.ts';
import { compileToDshV4, previewDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const msg = (id: string, role: string, text: string, parentId?: string) =>
  ({ type: 'message', id, role, content: [{ type: 'input_text', text }], parentId });
const checkpoint = (id: string, logicalParentId: string, text: string) => ({
  ...msg(id, 'user', text), logicalParentId,
  providerData: { isCompacted: true, isCompactInternal: true, isSummary: false },
});

async function read(rows: readonly object[]) {
  const dir = await mkdtemp(join(tmpdir(), 'codebuddy-context-'));
  const path = join(dir, 'fixture.jsonl');
  try {
    await writeFile(path, rows.map(row => JSON.stringify(row)).join('\n'));
    return await new CodeBuddyAdapter().readSession({ agentId: 'codebuddy', sessionId: 'fixture', sourcePath: path });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const prior = [
  msg('a', 'user', 'Archive only: initial goal. '.repeat(500)),
  msg('b', 'assistant', 'Archive answer', 'a'),
  checkpoint('c', 'b', 'Earlier checkpoint'),
  msg('d', 'user', 'Archive follow-up', 'c'),
  msg('e', 'assistant', 'Archive follow-up answer', 'd'),
  checkpoint('f', 'e', 'Last checkpoint'),
];
const tail = [
  { ...msg('g', 'user', 'Active goal', 'f'), content: [
    { type: 'input_text', text: '<system-reminder data-role="environment">SOURCE_RUNTIME</system-reminder>' },
    { type: 'input_text', text: 'Active goal' },
  ] },
  { type: 'reasoning', id: 'h', parentId: 'g', content: 'PRIVATE_CHAIN' },
  { type: 'function_call', id: 'i', parentId: 'h', callId: 'call-1', name: 'inspect', arguments: {} },
  { type: 'function_call_result', id: 'j', parentId: 'i', callId: 'call-1', output: 'Active tool evidence' },
  msg('k', 'assistant', 'Active answer', 'j'),
  { type: 'context-usage', id: 'usage', parentId: 'k', contextTokens: 200 },
];
const opts = { sessionId: 'fixture', cwd: tmpdir(), mode: 'full-fidelity', budget: { nativeMaxTokens: 4096 } } as const;

test('CodeBuddy full import archives the earlier turns but restores only the proven checkpoint and tail', async () => {
  const canonical = await read([...prior, ...tail]);
  assert.deepEqual(canonical.activeContext, { kind: 'native-checkpoint', checkpointIndex: 1 });
  assert.equal(canonical.turns.length, 3, 'internal checkpoints are not human turns');
  const result = compileToDshV4(canonical, opts);
  validateDshV4Events(result.header, result.events);
  assert.deepEqual(previewDshV4(canonical, opts), result.manifest);
  assert.equal(result.manifest.coverage.importedSpan, 'all-observed');
  assert.equal(result.manifest.activeContext?.kind, 'native-checkpoint');
  assert.ok(result.manifest.activeContext!.estimatedTokens < result.manifest.estimatedTokens / 10);
  assert.equal(result.manifest.activeContext!.budgetTokens, 4096);
  assert.equal(result.manifest.tokenWarning, undefined);
  const replacement = result.events.find(e => e.type === 'user/message' && typeof e.surfaceOp === 'object');
  assert.ok(replacement?.type === 'user/message' && replacement.data.source.kind === 'plugin:session-importer/restored-context');
  assert.match(replacement.data.content[0]!.type === 'text' ? replacement.data.content[0]!.text : '', /Last checkpoint/);
  assert.ok(result.events.some(e => e.type === 'plugin:session-importer/source-checkpoint'));
  assert.ok(JSON.stringify(result.events).includes('Archive only'));
  assert.equal(JSON.stringify(result.events).includes('PRIVATE_CHAIN'), false);
  assert.equal(JSON.stringify(result.events).includes('SOURCE_RUNTIME'), false);
  assert.equal(result.manifest.droppedSystemInjections, 1);
  assert.throws(() => previewDshV4(canonical, { ...opts, budget: { nativeMaxTokens: 1 } }), /too little input capacity/);
  assert.throws(() => validateDshV4Events(result.header, result.events.map(e => e === replacement && typeof e.surfaceOp === 'object'
    ? { ...e, surfaceOp: e.surfaceOp, sourceEventSeqs: [] } : e)), /sourceEventSeqs/);
  const lite = compileToDshV4(canonical, { ...opts, mode: 'resume-lite' });
  assert.equal(lite.manifest.activeContext?.kind, 'resume-lite');
  assert.equal(lite.events.some(e => typeof e.surfaceOp === 'object'), false);
});

test('oversized CodeBuddy checkpoint loads one bounded replacement without reopening archived turns', async () => {
  const oversized = 'Large checkpoint detail '.repeat(1000);
  const canonical = await read([...prior.slice(0, -1), checkpoint('f', 'e', `Last checkpoint ${oversized}`), ...tail]);
  const options = { ...opts, budget: { nativeMaxTokens: 512 } };
  const result = compileToDshV4(canonical, options);
  validateDshV4Events(result.header, result.events);
  assert.deepEqual(previewDshV4(canonical, options), result.manifest);
  assert.equal(result.manifest.activeContext.kind, 'bounded-history');
  assert.ok(result.manifest.activeContext.estimatedTokens <= 512);
  assert.equal(result.manifest.coverage.importedSpan, 'all-observed');
  assert.equal(result.events.filter(e => typeof e.surfaceOp === 'object').length, 1);
  const provenance = result.events[0];
  assert.equal(provenance?.type, 'plugin:session-importer/provenance');
  if (provenance?.type !== 'plugin:session-importer/provenance') return;
  assert.ok(provenance.data.contextProjection);
  const projected = JSON.stringify(result.events.slice(provenance.data.contextProjection.startSeq));
  assert.match(projected, /Last checkpoint.*Active goal/);
  assert.doesNotMatch(projected, /Archive only|Archive follow-up|Earlier checkpoint/);
  assert.ok(result.events.some(e => e.type === 'plugin:session-importer/source-checkpoint' && e.data.summary.includes(oversized.trimEnd())));
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE) {
    const { validateStoredEvents } = await import(process.env.DSH_CONTRACT_MODULE);
    const { Session } = await import(process.env.DSH_SESSION_MODULE);
    const stored = validateStoredEvents(result.header, JSON.parse(JSON.stringify(result.events)));
    const session = new Session(result.header.id, stored, result.header, 'restore');
    const modelInput = JSON.stringify(session.deriveMessages());
    assert.equal(session.surface.replaceGeneration, 1);
    assert.match(modelInput, /Last checkpoint.*Active goal/);
    assert.doesNotMatch(modelInput, /Archive only|Archive follow-up|Earlier checkpoint/);
  }
});

test('native DSH request history excludes shadowed CodeBuddy turns after storage round trip', {
  skip: !process.env.DSH_CONTRACT_MODULE || !process.env.DSH_SESSION_MODULE || !process.env.DSH_FORMAT_MODULE,
}, async () => {
  const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE!), ...await import(process.env.DSH_SESSION_MODULE!),
    ...await import(process.env.DSH_FORMAT_MODULE!) };
  const { header, events } = compileToDshV4(await read([...prior, ...tail]), opts);
  const persisted = sdk.validateStoredEvents(header, JSON.parse(JSON.stringify(events)));
  sdk.assertReleasedV4Relationships({ header, events: persisted, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
  const session = new sdk.Session(header.id, persisted, header, 'restore');
  const input = JSON.stringify(session.deriveMessages());
  assert.equal(session.surface.replaceGeneration, 1);
  assert.doesNotMatch(input, /Archive only|Earlier checkpoint|PRIVATE_CHAIN/);
  assert.match(input, /Last checkpoint/);
  assert.match(input, /Active goal/);
  assert.match(input, /Active tool evidence/);
  assert.match(JSON.stringify(persisted), /Archive only/);
});

test('CodeBuddy does not claim native recovery for ambiguous, broken or unmatched tails', async () => {
  for (const rows of [
    [...prior, ...tail, msg('z', 'user', 'Switched to another branch', 'e')],
    [...prior, ...tail, msg('k', 'user', 'Duplicate id', 'j')],
    [...prior, tail[0]!, tail[2]!, tail[4]!],
    [...prior, ...tail, { type: 'new-format-context', id: 'unknown', parentId: 'k' }],
  ]) {
    const canonical = await read(rows);
    assert.equal(canonical.activeContext, undefined);
    const result = compileToDshV4(canonical, opts);
    assert.equal(result.manifest.activeContext?.kind, 'unverified-history');
    assert.equal(result.events.some(e => typeof e.surfaceOp === 'object'), false);
  }
});
