import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { QwenCodeAdapter } from '../src/adapters/qwen-code.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const id = '11111111-2222-4333-8444-555555555555';
const parent = '22222222-2222-4333-8444-555555555555';
const time = '2026-11-25T08:00:00Z';
const item = (uuid: string, parentUuid: string | null, fields: object) => ({
  uuid, parentUuid, sessionId: id, timestamp: time, ...fields,
});
const user = item('u', 'p', { type: 'user', message: { role: 'user', parts: [{ text: 'First prompt' }] } });
const title = (uuid: string, previous: string, customTitle: string, titleSource: string) =>
  item(uuid, previous, { type: 'system', subtype: 'custom_title', systemPayload: { customTitle, titleSource } });

test('Qwen public JSONL uses its saved rename and native parent without borrowing the parent body', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'qwen-public-meta-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'projects', 'sample', 'chats'), path = join(folder, `${id}.jsonl`);
  await mkdir(folder, { recursive: true });
  const link = item('p', null, { type: 'system', subtype: 'parent_session', systemPayload: { parentSessionId: parent } });
  const metadata = Array.from({ length: 45 }, (_, i) =>
    item(`meta-${i}`, i ? `meta-${i - 1}` : 'u', { type: 'system', subtype: 'turn_result' }));
  const rename = title('r', 'meta-44', 'Native saved title', 'manual');
  const rows = [link, user, ...metadata, rename];
  const put = (records: object[]) => writeFile(path, records.map(row => JSON.stringify(row)).join('\n') + '\n');
  await put(rows);
  const adapter = new QwenCodeAdapter();
  const [ref] = (await adapter.discoverLocal([root])).sessions;
  assert.equal(ref?.title, 'Native saved title');
  assert.equal(ref?.parentSessionId, parent);
  assert.equal(ref?.relation, 'subagent');
  const source = await new QwenCodeAdapter().readSession(ref!);
  assert.equal(source.title, ref?.title);
  assert.equal(source.parentSessionId, parent);
  assert.equal(source.relation, 'subagent');
  assert.deepEqual(source.turns.map(turn => turn.userText), ['First prompt']);
  assert.equal(source.activeContext, undefined);
  await put([...rows, item('foreign', 'r', { ...user, uuid: 'foreign', parentUuid: 'r', sessionId: parent })]);
  await assert.rejects(adapter.readSession(ref!), /mixed.*identit/i);
  await put([...rows, item('p2', 'r', { type: 'system', subtype: 'parent_session', systemPayload: { parentSessionId: id } })]);
  await assert.rejects(adapter.readSession(ref!), /parent.*identity/i);
});

test('Qwen public JSONL uses a validated title sidecar only as fallback and preserves an explicit fork', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'qwen-public-fork-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'projects', 'sample', 'chats'), path = join(folder, `${id}.jsonl`);
  await mkdir(folder, { recursive: true });
  const sidecar = join(folder, `${id}.title.json`);
  const fork = { ...user, parentUuid: null, forkedFrom: { sessionId: parent, messageUuid: 'original-u' } };
  await writeFile(path, JSON.stringify(fork) + '\n');
  const name = (displayName: string) => writeFile(sidecar, JSON.stringify({ version: 1, displayName, source: 'manual', updatedAt: time }));
  await name('Fallback saved name');
  const adapter = new QwenCodeAdapter();
  const [ref] = (await adapter.discoverLocal([root])).sessions;
  assert.equal(ref?.title, 'Fallback saved name');
  assert.equal(ref?.parentSessionId, parent);
  assert.equal(ref?.relation, 'fork');
  const a = await adapter.readSession(ref!);
  await name('Renamed sidecar');
  const b = await adapter.readSession(ref!);
  assert.notEqual(a.sourceHash, b.sourceHash);
  assert.equal(b.title, 'Renamed sidecar');
  assert.equal(b.relation, 'fork');
  await rm(sidecar);
  const unrelated = join(root, 'unrelated-title.json');
  await writeFile(unrelated, JSON.stringify({ version: 1, displayName: 'Other session', source: 'manual' }));
  await symlink(unrelated, sidecar);
  assert.equal((await adapter.readSession(ref!)).title, 'First prompt');
  await writeFile(path, [fork, title('r', 'u', 'Transcript title wins', 'auto')].map(row => JSON.stringify(row)).join('\n') + '\n');
  assert.equal((await adapter.readSession(ref!)).title, 'Transcript title wins');
});

test('Qwen reads the public native 0.22.1 capture through the catalog and DSH archive',
  { skip: !process.env.QWEN_PUBLIC_CAPTURE }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'qwen-public-capture-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const folder = join(root, 'projects', 'fixture', 'chats');
    const fixture = process.env.QWEN_PUBLIC_CAPTURE!, path = join(folder, basename(fixture));
    await mkdir(folder, { recursive: true });
    await copyFile(fixture, path);
    const adapter = new QwenCodeAdapter();
    const { sessions } = await adapter.discoverLocal([root]);
    assert.equal(sessions.length, 1);
    const source = await new QwenCodeAdapter().readSession(sessions[0]!);
    const { header, events, manifest } = compileToDshV4(source, {
      mode: 'full-fidelity', sessionId: 'qwen-public-capture', cwd: root, budget: { nativeMaxTokens: 512 },
    });
    validateDshV4Events(header, events);
    assert.equal(manifest.coverage.observedTurns, 1);
    assert.equal(source.turns[0]?.steps.flatMap(step => step.toolCalls).filter(call => call.resultText).length, 2);
    assert.ok(manifest.activeContext.estimatedTokens <= 512);
  });
