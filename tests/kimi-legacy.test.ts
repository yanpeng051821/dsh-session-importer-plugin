import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { KimiCliAdapter } from '../src/adapters/kimi-cli.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const id = 'local-session', cwd = '/work/demo';
const adapter = new KimiCliAdapter();
const rows = (entries: object[]) => entries.map(row => JSON.stringify(row)).join('\n') + '\n';
const prompt = (content: string) => ({ role: 'user', content });
const answer = (content: string) => ({ role: 'assistant', content });
const wire = (type: string, payload: object = {}) => ({ timestamp: 1763712000, message: { type, payload } });
const compaction = { role: 'user', content: [
  { type: 'text', text: '<system>Previous context has been compacted. Here is the compaction output:</system>' },
  { type: 'text', text: 'Saved summary' },
] };
const put = async (path: string, entries: object[]) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, rows(entries));
};
const context = (root: string, bucket: string, session = id) => join(root, 'sessions', bucket, session, 'context.jsonl');
const ref = (sourcePath: string, sessionId = id) => ({ agentId: adapter.id, sessionId, sourcePath });
const md5 = (path: string) => createHash('md5').update(path).digest('hex');
const temp = async (t: TestContext) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'kimi-legacy-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

test('legacy Kimi groups verified local and remote buckets, prefers nested context, and never performs a migration', async t => {
  const root = await temp(t), local = join(root, 'local'), other = join(root, 'other');
  const nested = context(local, md5(cwd)), metadata = join(dirname(nested), 'metadata.json');
  const state = join(dirname(nested), 'state.json'), flat = join(dirname(dirname(nested)), `${id}.jsonl`);
  const remote = context(local, `ssh_${md5(cwd)}`), copy = context(other, md5(cwd));
  await Promise.all([
    put(nested, [prompt('Current prompt')]), put(flat, [prompt('Stale flat copy')]),
    put(remote, [prompt('Remote prompt')]), put(copy, [prompt('Other profile')]),
    put(join(dirname(nested), 'wire.jsonl'), [wire('TurnBegin', { user_input: 'First native prompt' }), wire('TurnEnd')]),
    writeFile(join(root, 'unrelated.jsonl'), rows([prompt('Unrelated')]))
  ]);
  const index = { work_dirs: [{ path: cwd }, { path: cwd, kaos: 'ssh' }, { path: '/work/wrong' }] };
  await writeFile(join(local, 'kimi.json'), JSON.stringify(index));
  await writeFile(join(other, 'kimi.json'), JSON.stringify(index));
  await writeFile(state, JSON.stringify({ version: 1, custom_title: 'User title', archived: true }));
  await writeFile(metadata, JSON.stringify({ title: 'Old title' }));
  const listing = await adapter.discoverLocal([local, other, flat, join(root, 'unrelated.jsonl')]);
  assert.equal(listing.warning, undefined);
  assert.equal(listing.sessions.length, 3);
  const selected = listing.sessions.find(s => s.sourcePath === nested)!;
  const remoteEntry = listing.sessions.find(s => s.sourcePath === remote)!;
  assert.equal(selected.title, 'User title');
  assert.equal(selected.archived, true);
  assert.equal(selected.project?.path, cwd);
  assert.equal(remoteEntry.project?.path, null);
  assert.equal(remoteEntry.workspacePath, undefined);
  assert.notEqual(selected.project?.id, listing.sessions.find(s => s.sourcePath === copy)?.project?.id);
  const cold = new KimiCliAdapter();
  await assert.rejects(cold.readSession({ ...selected, sourcePath: copy }), /identity changed/);
  await assert.rejects(cold.readSession(ref(flat)), /layout changed/);
  const original = await cold.readSession(selected);
  assert.equal(original.title, selected.title);
  assert.deepEqual(original.turns.map(turn => turn.userText), ['Current prompt']);
  assert.equal(await readFile(flat, 'utf8'), rows([prompt('Stale flat copy')]));
  assert.deepEqual(JSON.parse(await readFile(metadata, 'utf8')), { title: 'Old title' });
  await rm(state);
  assert.equal((await cold.readSession(selected)).title, 'Old title');
  await rm(metadata);
  const untitled = await cold.readSession(selected);
  assert.equal(untitled.title, 'First native prompt');
  assert.notEqual(untitled.sourceHash, original.sourceHash);
  await writeFile(state, JSON.stringify({ version: 2, title: 'Other format' }));
  await assert.rejects(cold.readSession(selected), /unsupported legacy kimi state/i);
});

test('legacy Kimi keeps the native tool lifecycle and excludes unverified wire generations from DSH continuation', async t => {
  const root = await temp(t), path = context(root, 'project'), journal = join(dirname(path), 'wire.jsonl');
  const currentRows = [
    { role: '_system_prompt', content: 'PRIVATE_SYSTEM' },
    compaction, prompt('Current request'),
    { role: 'assistant', content: [{ type: 'think', think: 'PRIVATE_THOUGHT' }],
      tool_calls: [{ type: 'function', id: 'read', function: { name: 'Read', arguments: '{"path":"a.txt"}' } }] },
    { role: 'tool', tool_call_id: 'read', content: [{ type: 'text', text: 'Current evidence' },
      { type: 'image_url', image_url: { url: 'PRIVATE_ASSET' } }], is_error: true },
    answer('Current answer'),
  ];
  await put(path, currentRows);
  const early = [
    { type: 'metadata', protocol_version: '1.10' }, wire('TurnBegin', { user_input: 'Early request' }),
    wire('ContentPart', { type: 'text', text: 'Earliest answer' }), wire('TurnEnd'),
  ];
  const latest = [wire('TurnBegin', { user_input: 'Current request' }), wire('TurnEnd')];
  await put(journal, [...early, ...latest]);
  const source = await adapter.readSession(ref(path));
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Early request', 'Current request']);
  assert.equal(source.turns[1]?.steps[0]?.toolCalls[0]?.isError, true);
  assert.equal(source.activeContext?.kind, 'native-snapshot');
  const compiled = compileToDshV4(source, { mode: 'full-fidelity', cwd, sessionId: 'kimi-legacy', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.coverage.originalCompleteness, 'unknown');
  assert.equal(compiled.manifest.coverage.importedSpan, 'all-observed');
  const sourceEvent = compiled.events[0];
  assert.ok(sourceEvent?.type === 'plugin:session-importer/provenance' && sourceEvent.data.contextProjection);
  const input = JSON.stringify(compiled.events.slice(sourceEvent.data.contextProjection.startSeq));
  assert.match(input, /Saved summary.*Current request.*Current evidence.*Current answer/);
  assert.doesNotMatch(input, /Early request|Earliest answer|PRIVATE_/);
  assert.doesNotMatch(JSON.stringify(compiled.events), /PRIVATE_/);

  for (const unverified of [
    [...early, ...latest, ...latest], [...early, { type: 'turn.prompt', input: 'Foreign format' }, ...latest],
  ]) {
    await put(journal, unverified);
    const fallback = await adapter.readSession(ref(path));
    assert.deepEqual(fallback.turns.map(t => t.userText), ['Current request']);
    assert.deepEqual(fallback.activeContext, source.activeContext);
    assert.notEqual(fallback.sourceHash, source.sourceHash);
  }
  await writeFile(path, rows(currentRows) + '{"role":');
  assert.equal((await adapter.readSession(ref(path))).activeContext, undefined);
  await writeFile(path, rows(currentRows) + '{bad}\n' + rows([prompt('After corruption')]));
  await assert.rejects(adapter.readSession(ref(path)), /malformed/i);
  await rm(path);
  await symlink(journal, path);
  await assert.rejects(adapter.readSession(ref(path)), /invalid kimi context file/i);
});

test('legacy Kimi streams more than 256 MiB of raw context under a 96 MiB heap', async t => {
  const root = await temp(t), path = context(root, 'project');
  await put(path, [prompt('First observed prompt')]);
  const fd = await open(path, 'a');
  try {
    const privateLine = rows([{ role: '_system_prompt', content: 'x'.repeat(1024 * 1024) }]);
    for (let i = 0; i < 257; i++) await fd.write(privateLine);
    await fd.write(rows([answer('Final observed answer')]));
  } finally { await fd.close(); }
  const module = new URL('../src/adapters/kimi-cli.ts', import.meta.url).href;
  const code = `
    import assert from 'node:assert/strict';
    import { KimiCliAdapter } from ${JSON.stringify(module)};
    const a = new KimiCliAdapter();
    const { sessions } = await a.discoverLocal([process.argv[1]]);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].estimatedTurns, undefined);
    const s = await a.readSession(sessions[0]);
    assert.equal(s.turns.length, 1);
    assert.equal(s.turns[0].userText, 'First observed prompt');
    assert.equal(s.turns[0].steps[0].assistantText, 'Final observed answer');
    assert.equal(s.activeContext.kind, 'native-snapshot');
  `;
  await promisify(execFile)(process.execPath, ['--max-old-space-size=96', '--input-type=module', '-e', code, root], { timeout: 60_000 });
});

test('legacy Kimi treats a public wire-only fixture as observed history, not continuation', {
  skip: !process.env.KIMI_LEGACY_WIRE_FIXTURE,
}, async t => {
  const root = await temp(t), path = context(root, 'project'), journal = join(dirname(path), 'wire.jsonl');
  await mkdir(dirname(path), { recursive: true });
  await copyFile(process.env.KIMI_LEGACY_WIRE_FIXTURE!, journal);
  assert.deepEqual((await adapter.discoverLocal([root, journal])).sessions, []);
  const before = await readFile(journal, 'utf8');
  const followup = 'Later prompt from the saved context';
  await writeFile(journal, before.trimEnd() + '\n' + rows([wire('TurnBegin', { user_input: followup }), wire('TurnEnd')]));
  await put(path, [compaction, prompt(followup), answer('Saved answer')]);
  const [selected] = (await adapter.discoverLocal([root])).sessions;
  const source = await adapter.readSession(selected!);
  assert.equal(source.turns.length, 2);
  assert.ok(source.turns[0]?.steps.flatMap(step => step.toolCalls).some(call => call.name === 'Glob' && call.resultText));
  assert.equal(source.turns[1]?.userText, followup);
  assert.doesNotMatch(JSON.stringify(source.activeContext), /List the Go files|Glob/);
  const { header, events, manifest } = compileToDshV4(source, { mode: 'full-fidelity', cwd, sessionId: 'kimi-legacy-public' });
  validateDshV4Events(header, events);
  assert.equal(manifest.coverage.status, 'unknown');
  const { DSH_CONTRACT_MODULE, DSH_SESSION_MODULE, DSH_FORMAT_MODULE } = process.env;
  if (DSH_CONTRACT_MODULE && DSH_SESSION_MODULE && DSH_FORMAT_MODULE) {
    const sdk = { ...await import(DSH_CONTRACT_MODULE), ...await import(DSH_SESSION_MODULE), ...await import(DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(header, JSON.parse(JSON.stringify(events)));
    sdk.assertReleasedV4Relationships({ header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const messages = JSON.stringify(new sdk.Session(header.id, stored, header, 'restore').deriveMessages());
    assert.match(messages, /Saved summary.*Later prompt.*Saved answer/);
    assert.doesNotMatch(messages, /List the Go files|Glob/);
  }
});
