import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const agentId = 'jcode', sessionId = 'session_fox_1700000000000_abcd0123def45678';
const parent = 'session_1690000000000_12345', first = '2026-12-03T00:00:00Z';
const checkpoint = '2026-12-04T00:00:00.123456001Z', next = '2026-12-04T00:00:00.123456002Z';
const msg = (id: string, role: string, text: string, extra = {}) =>
  ({ id, role, content: [{ type: 'text', text }], ...extra });
const oldUser = msg('u1', 'user', 'First question');
const oldReply = msg('a1', 'assistant', 'ARCHIVE_ONLY '.repeat(12000));
const put = (file: string, value: unknown) => writeFile(file, JSON.stringify(value));
const appendLines = (file: string, ...values: unknown[]) => writeFile(file, values.map(v => JSON.stringify(v)).join('\n') + '\n');
const compaction = { summary_text: 'Saved public summary', covers_up_to_turn: 2, original_turn_count: 2, compacted_count: 2 };
const adapter = () => {
  const adapter = new AdapterRegistry().get(agentId);
  assert.ok(adapter?.discoverLocal);
  return { discover: adapter.discoverLocal.bind(adapter), read: adapter.readSession.bind(adapter), adapter };
};

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-jcode-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = join(dir, 'sessions'), project = join(dir, 'project'), worktree = join(dir, 'worktree');
  await mkdir(store);
  const sourcePath = join(store, `${sessionId}.json`), journal = join(store, `${sessionId}.journal.jsonl`);
  const base = {
    id: sessionId, parent_id: parent, title: 'Generated title', custom_title: 'Native title', saved: true, save_label: 'Bookmark',
    created_at: first, updated_at: checkpoint, working_dir: worktree, original_working_dir: project, status: 'Closed',
    messages: [oldUser, oldReply], compaction, system_prompt: 'PRIVATE_SYSTEM',
    memory_injections: [{ content: 'PRIVATE_MEMORY' }],
  };
  return { dir, store, project, worktree, sourcePath, journal, base, ref: { sessionId, sourcePath, agentId } };
}

test('Jcode cold replay deduplicates the checkpoint prefix and projects the verified summary plus tail', async t => {
  const f = await fixture(t);
  const { id: _, messages: __, compaction: ___, ...meta } = f.base;
  await put(f.sourcePath, f.base);
  await appendLines(f.journal,
    { meta: { ...meta, updated_at: first, custom_title: 'STALE NAME' }, append_messages: [oldUser] },
    { meta: { ...meta, updated_at: checkpoint, custom_title: 'STALE CHECKPOINT NAME' } },
    { meta: { ...meta, updated_at: next, custom_title: 'Renamed in journal', compaction_unchanged: true }, append_messages: [
      msg('n1', 'user', 'PRIVATE_REMINDER', { display_role: 'system' }),
      msg('n2', 'user', '[Scheduled task]\nPRIVATE_SCHEDULE'),
      msg('u2', 'user', 'Follow-up question', { display_role: 'jarvis_user' }),
      { id: 'a2', role: 'assistant', content: [
        { type: 'reasoning_trace', text: 'PRIVATE_REASONING' },
        { type: 'open_a_i_reasoning', id: 'reasoning-1', summary: ['PRIVATE_NATIVE_REASONING'], encrypted_content: 'PRIVATE_ENCRYPTED' },
        { type: 'tool_use', id: 'call-1', name: 'read_file', input: { path: 'app.ts' }, thought_signature: 'PRIVATE_SIGNATURE' },
      ] },
      { id: 'r2', role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'File not found', is_error: true }] },
      msg('a3', 'assistant', 'Final answer'),
    ] },
  );
  const before = await Promise.all([readFile(f.sourcePath), readFile(f.journal)]);
  const { discover, adapter: a } = adapter();
  assert.ok((await a.detect([f.dir])).roots.includes(f.dir));
  const { sessions, warning } = await discover([f.dir, f.store, f.sourcePath]);
  assert.equal(warning, undefined);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]?.title, 'Renamed in journal');
  assert.equal(sessions[0]?.project?.path, f.project);
  assert.equal(sessions[0]?.workspacePath, f.worktree);
  assert.equal(sessions[0]?.parentSessionId, parent);
  const source = await adapter().read(sessions[0]!);
  assert.deepEqual(source.turns.map(row => row.userText), ['First question', 'Follow-up question']);
  assert.match(source.turns[0]!.steps[0]!.assistantText, /ARCHIVE_ONLY/);
  assert.equal(source.turns[1]?.steps[0]?.toolCalls[0]?.resultText, 'File not found');
  assert.equal(source.turns[1]?.steps[0]?.toolCalls[0]?.isError, true);
  assert.equal(source.compactions[0]?.beforeTurnIndex, 1);
  assert.equal(source.activeContext?.kind, 'native-resume');
  assert.equal(source.droppedThinkingCount, 2);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_|STALE/);
  const compiled = compileToDshV4(source, { sessionId: 'target', cwd: f.dir, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.coverage.observedTurns, 2);
  assert.equal(compiled.manifest.coverage.originalCompleteness, 'unknown');
  assert.equal(compiled.manifest.activeContext.kind, 'native-resume');
  if (process.env.DSH_SESSION_MODULE) {
    const { Session } = await import(process.env.DSH_SESSION_MODULE);
    const restored = JSON.stringify(new Session(compiled.header.id, compiled.events, compiled.header, 'restore').deriveMessages());
    assert.match(restored, /Saved public summary.*Follow-up question.*File not found.*Final answer/);
    assert.doesNotMatch(restored, /ARCHIVE_ONLY/);
  }
  assert.deepEqual(await Promise.all([readFile(f.sourcePath), readFile(f.journal)]), before);
});

test('Jcode keeps source profiles separate and uses the source window when native continuation exceeds budget', async t => {
  const f = await fixture(t), { read, discover } = adapter();
  const other = join(f.dir, 'other-profile');
  await mkdir(other);
  await put(f.sourcePath, { ...f.base, messages: [...f.base.messages,
    msg('u2', 'user', 'Current question'), msg('a2', 'assistant', 'CURRENT_ANSWER '.repeat(2000))] });
  await put(join(other, `${sessionId}.json`), { ...f.base, custom_title: 'Other profile title' });
  const { sessions } = await discover([f.store, other]);
  assert.equal(new Set(sessions.map(s => s.project?.id)).size, 2);
  assert.equal(sessions.find(s => s.sourceProfile === other)?.title, 'Other profile title');
  const source = await read(f.ref);
  const result = compileToDshV4(source, { sessionId: 'target', cwd: f.dir, mode: 'full-fidelity',
    budget: { nativeMaxTokens: 512, maxTokens: 512 } });
  validateDshV4Events(result.header, result.events);
  assert.equal(result.manifest.coverage.retainedRanges[0]?.end, 2);
  assert.equal(result.manifest.activeContext.kind, 'bounded-history');
  assert.equal(result.manifest.activeContext.excerptFrom, 'source-window');
  assert.ok(result.manifest.activeContext.estimatedTokens <= 512);
  if (process.env.DSH_SESSION_MODULE) {
    const { Session } = await import(process.env.DSH_SESSION_MODULE);
    const restored = JSON.stringify(new Session(result.header.id, result.events, result.header, 'restore').deriveMessages());
    assert.match(restored, /Current question.*CURRENT_ANSWER/);
    assert.doesNotMatch(restored, /ARCHIVE_ONLY/);
  }
});

test('Jcode rejects damaged companion journals and foreign snapshot identities', async t => {
  const f = await fixture(t), { read, discover } = adapter();
  await put(f.sourcePath, f.base);
  const source = await read(f.ref);
  await appendLines(f.journal, { meta: { ...f.base, updated_at: next, compaction: null },
    append_messages: [msg('u2', 'user', 'A new question')] });
  const changed = await read(f.ref);
  assert.notEqual(changed.sourceHash, source.sourceHash);
  assert.equal(changed.activeContext, undefined);
  await writeFile(f.journal, '{"meta":');
  assert.equal((await discover([f.store])).sessions.length, 0);
  await assert.rejects(read(f.ref), /invalid jcode json/i);
  await rm(f.journal);
  await symlink(f.sourcePath, f.journal);
  await assert.rejects(read(f.ref), /regular local file/i);
  await rm(f.journal);
  await put(f.sourcePath, { ...f.base, id: parent });
  await assert.rejects(read(f.ref), /identity/i);
});

test('Jcode does not claim native continuation for opaque compaction or an open tool call', async t => {
  const f = await fixture(t), { read } = adapter();
  await put(f.sourcePath, { ...f.base, compaction: { ...compaction, openai_encrypted_content: 'PRIVATE_ENCRYPTED' } });
  let source = await read(f.ref);
  assert.equal(source.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  await put(f.sourcePath, { ...f.base, messages: [...f.base.messages, msg('u2', 'user', 'Follow-up'),
    { id: 'a2', role: 'assistant', content: [{ type: 'tool_use', id: 'open-call', name: 'read_file', input: {} }] }] });
  source = await read(f.ref);
  assert.equal(source.activeContext, undefined);
  const compiled = compileToDshV4(source, { sessionId: 'target', cwd: f.dir, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.coverage.observedTurns, 2);
  assert.equal(compiled.manifest.activeContext.kind, 'bounded-history');
});

test('Jcode explicit snapshot previews metadata only through the host', async t => {
  const f = await fixture(t);
  await put(f.sourcePath, { ...f.base, messages: [msg('u1', 'user', 'PRIVATE_PREVIEW')] });
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const no = async () => { throw new Error('Unexpected DSH write'); };
  apply({
    connection: { fetch: { register(r) { routes.set(r.path, r); } } },
    workspaceRegistry: { list: async () => [], create: no },
    sessionPersistence: { create: no, open: no },
    effect(fn) { const dispose = fn(); if (dispose) t.after(dispose); },
  }, { directory: join(f.dir, 'index') });
  const post = (path: string, body: unknown) => {
    const url = new URL(`/api/session-importer/${path}`, 'http://localhost');
    return routes.get(url.pathname)!.fetch(new Request(url, { method: 'POST', body: JSON.stringify(body) }));
  };
  assert.equal((await post('custom-roots', { agentId, path: f.sourcePath })).status, 200);
  const response = await post('preview', { ref: f.ref });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_PREVIEW/);
});
