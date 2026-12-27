import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { OmoAdapter } from '../src/adapters/omo.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const time = '2026-11-30T12:00:00Z';
const header = (id = 'root', fields = {}) => ({ type: 'session', id, version: 3, cwd: '/work/native', timestamp: time, ...fields });
const row = (type: string, id: string, parentId: string | null, fields = {}) => ({ type, id, parentId, timestamp: time, ...fields });
const text = (text: string) => ({ type: 'text', text });
const msg = (id: string, parentId: string | null, role: string, content: unknown, extra = {}, fields = {}) =>
  row('message', id, parentId, { message: { role, content, ...extra }, ...fields });
const jsonl = (rows: object[]) => rows.map(r => JSON.stringify(r)).join('\n') + '\n';

async function restored(compiled: ReturnType<typeof compileToDshV4>) {
  validateDshV4Events(compiled.header, compiled.events);
  if (!process.env.DSH_CONTRACT_MODULE || !process.env.DSH_SESSION_MODULE || !process.env.DSH_FORMAT_MODULE) return;
  const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
    ...await import(process.env.DSH_FORMAT_MODULE) };
  const events = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
  sdk.assertReleasedV4Relationships({ header: compiled.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
  return JSON.stringify(new sdk.Session(compiled.header.id, events, compiled.header, 'restore').deriveMessages());
}

test('OmO keeps original active history while applying selected edits and keyed tool results in DSH', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'omo-native-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'agent', 'sessions', 'project');
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'renamed.jsonl');
  const call = (runtimeItemKey: string) => ({ type: 'toolCall', id: 'reused', name: 'Read', arguments: { path: 'fixture' }, runtimeItemKey });
  const result = (id: string, parent: string, body: string, runtimeItemKey: string) =>
    msg(id, parent, 'toolResult', [text(body)], { toolCallId: 'reused', isError: false }, { runtimeItemKey });
  const rows = [header(), msg('early', null, 'user', `ARCHIVE_ONLY ${'prior data '.repeat(2400)}`),
    msg('off', 'early', 'assistant', [text('PRIVATE_OTHER_BRANCH')]),
    msg('u', 'early', 'user', 'Original request'),
    msg('injection', 'u', 'user', 'PRIVATE_EXTENSION', {}, { inputSource: 'extension' }),
    msg('a', 'injection', 'assistant', [{ type: 'thinking', thinking: 'PRIVATE_REASONING' }, call('exe:first'), call('exe:second')]),
    result('r2', 'a', 'Original second result', 'exe:second'),
    result('r1', 'r2', 'First result', 'exe:first'),
    row('compaction', 'c', 'r1', { firstKeptEntryId: 'u', summary: 'Portable summary', systemMessage: { content: 'PRIVATE_SYSTEM' } }),
    row('context_edit', 'e1', 'c', { targetId: 'u', replacement: { content: 'Revised request' } }),
    row('context_edit', 'e2', 'e1', { targetId: 'r2', replacement: { content: 'Shortened second result' } }),
    msg('omit', 'e2', 'assistant', [text('ORIGINAL_OMITTED')]),
    row('context_edit', 'e3', 'omit', { targetId: 'omit', replacement: null }),
    msg('final', 'e3', 'assistant', [text('Final answer')]),
    row('session_info', 'title', 'final', { name: 'Native title' }),
  ];
  const bytes = jsonl(rows);
  await writeFile(path, bytes);
  await writeFile(join(dir, 'child.jsonl'), jsonl([header('child', { spawnedBy: { parentSessionId: 'root', rootSessionId: 'root', taskId: 'task-1' } }),
    msg('1', null, 'user', 'Child request')]));
  await writeFile(join(dir, 'new-engine.jsonl'), jsonl([header('other', { version: 4, storageVersion: 1 })]));
  const a = new OmoAdapter();
  assert.ok(new AdapterRegistry().get('omo') instanceof OmoAdapter);
  const { sessions } = await a.discoverLocal([root, path]);
  assert.equal(sessions.length, 2);
  const ref = sessions.find(s => s.sessionId === 'root')!;
  assert.equal(ref.title, 'Native title');
  assert.equal(ref.project?.path, '/work/native');
  assert.equal(sessions.find(s => s.sessionId === 'child')?.parentSessionId, 'root');
  assert.equal(sessions.find(s => s.sessionId === 'child')?.relation, 'subagent');
  const source = await new OmoAdapter().readSession(ref);
  assert.equal(source.turns.length, 2);
  assert.equal(source.turns[1]?.userText, 'Original request');
  assert.deepEqual(source.turns[1]?.steps[0]?.toolCalls.map(c => c.resultText), ['First result', 'Original second result']);
  assert.match(JSON.stringify(source.turns), /ORIGINAL_OMITTED/);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_|Child request/);
  assert.equal(await readFile(path, 'utf8'), bytes);
  const compiled = compileToDshV4(source, { sessionId: 'omo-test', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 256 } });
  assert.equal(compiled.manifest.activeContext.kind, 'native-resume');
  assert.equal(compiled.manifest.coverage.observedTurns, 2);
  assert.match(JSON.stringify(compiled.events), /ARCHIVE_ONLY|ORIGINAL_OMITTED/);
  const replay = await restored(compiled);
  if (replay) {
    assert.match(replay, /Portable summary.*Revised request.*Shortened second result.*First result.*Final answer/);
    assert.doesNotMatch(replay, /ARCHIVE_ONLY|ORIGINAL_OMITTED|Original request|Original second result|PRIVATE_/);
  }

  await writeFile(path, jsonl(rows.map(r => r.id === 'r2' ? { ...r, runtimeItemKey: undefined, callUnknown: true } : r)));
  const ambiguous = await a.readSession(ref);
  assert.equal(ambiguous.activeContext, undefined);
  assert.notEqual(ambiguous.sourceHash, source.sourceHash);
  assert.match(ambiguous.warnings.join(' '), /ambiguous/);
});

test('OmO recognizes retain-none and v1 physical anchors, rejects guessed branches and opaque recovery', async t => {
  const root = await mkdtemp(join(tmpdir(), 'omo-boundary-')), path = join(root, 't.jsonl'), a = new OmoAdapter();
  t.after(() => rm(root, { recursive: true, force: true }));
  const ref = { agentId: a.id, sessionId: 'root', sourcePath: path };
  const old = msg('old', null, 'user', 'Keep as evidence');
  const compact = row('compaction', 'c', 'old', { firstKeptEntryId: 'c', summary: 'Only the summary remains' });
  await writeFile(path, jsonl([header(), old, compact, msg('reply', 'c', 'user', 'After boundary')]));
  const emptyTail = await a.readSession(ref);
  assert.equal(emptyTail.turns.length, 2);
  assert.match(JSON.stringify(emptyTail.activeContext), /Only the summary remains.*After boundary/);
  assert.doesNotMatch(JSON.stringify(emptyTail.activeContext), /Keep as evidence/);
  await writeFile(path, jsonl([header(), old, { ...compact, details: { retainedMessagePolicy: 'omit-unsafe-v1' } }]));
  assert.equal((await a.readSession(ref)).activeContext, undefined);
  await writeFile(path, jsonl([header(), old, msg('broken', 'unknown', 'user', 'Broken')]));
  await assert.rejects(a.readSession(ref), /parent chain/);
  const legacyRows = [old, msg('newer', 'old', 'user', 'Kept'),
    { ...compact, firstKeptEntryId: undefined, firstKeptEntryIndex: 2 }, msg('reply', 'c', 'assistant', [text('Done')]),
    row('session_info', 'name', 'reply', { name: 'Old title' }),
    row('session_info', 'clear', 'name', { name: '' })];
  await writeFile(path, jsonl([header('root', { version: undefined }),
    ...legacyRows.map(({ id: _id, parentId: _parentId, ...entry }) => entry)]));
  const legacy = await a.readSession(ref);
  assert.equal(legacy.title, 'Keep as evidence');
  assert.match(JSON.stringify(legacy.activeContext), /Only the summary remains.*Kept.*Done/);
  await writeFile(path, jsonl([header('root', { version: 1 }), ...legacyRows,
    row('context_edit', 'edit', 'clear', { targetId: 'newer', replacement: null })]));
  assert.equal((await a.readSession(ref)).activeContext, undefined);
});

test('OmO public fixture imports observed dialogue without claiming native context',
  { skip: !process.env.OMO_PUBLIC_FIXTURE }, async () => {
    const a = new OmoAdapter(), { sessions } = await a.discoverLocal([process.env.OMO_PUBLIC_FIXTURE!]);
    assert.equal(sessions.length, 1);
    const s = await a.readSession(sessions[0]!);
    assert.equal(s.turns.length, 2);
    assert.equal(s.activeContext, undefined);
    assert.match(s.warnings.join(' '), /malformed/);
    await restored(compileToDshV4(s, { sessionId: 'omo-public', cwd: '/tmp', mode: 'full-fidelity' }));
  });
