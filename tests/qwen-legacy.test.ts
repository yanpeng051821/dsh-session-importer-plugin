import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { QwenCodeAdapter } from '../src/adapters/qwen-code.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

test('Qwen legacy JSON keeps the two historical assistant formats and their project buckets separate', async t => {
  const root = await mkdtemp(join(tmpdir(), 'qwen-legacy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const adapter = new QwenCodeAdapter();
  const fixtures = [];
  for (const [i, type] of ['gemini', 'qwen'].entries()) {
    const prefix = `${i + 1}`.repeat(8), sessionId = `${prefix}-2222-4333-8444-555555555555`;
    const projectHash = `${i + 1}`.repeat(64);
    const folder = join(root, 'tmp', projectHash, 'chats');
    await mkdir(folder, { recursive: true });
    const path = join(folder, `session-2026-12-03T08-00-${prefix}.json`);
    const time = '2026-12-03T08:00:00.000Z';
    const message = (id: string, type: string, content: unknown, extra = {}) => ({ id, type, content, timestamp: time, ...extra });
    const call = { id: 'c1', name: 'inspect', args: {}, status: 'success', result: [
      { functionResponse: { id: 'c1', name: 'inspect', response: { output: 'Visible file listing' } } },
      { inlineData: { data: 'PRIVATE_ATTACHMENT' } },
    ], resultDisplay: 'PRIVATE_UI' };
    const data = { sessionId, projectHash, startTime: time, lastUpdated: '2026-12-03T09:00:00.000Z', messages: [
      message('u1', 'user', [{ text: 'Earlier public question' }, { text: 'PRIVATE_MEMORY',
        partMetadata: { 'qwen-code:memory-catalog-snapshot': true } }]),
      message('a1', type, '', { toolCalls: [call], thoughts: [{ description: 'PRIVATE_THINKING' }] }),
      message('u2', 'user', 'Recent public question'),
      message('a2', type, [{ text: 'Recent reply '.repeat(2_000) }, { text: 'PRIVATE_THOUGHT', thought: true },
        { text: 'PRIVATE_REASONING', type: 'reasoning' }]),
    ] };
    const raw = JSON.stringify(data);
    await writeFile(path, raw);
    fixtures.push({ path, data, raw });
  }
  const { sessions } = await adapter.discoverLocal([root, join(root, 'tmp')]);
  assert.equal(sessions.length, 2);
  assert.equal(new Set(sessions.map(row => row.project?.id)).size, 2);
  assert.ok(sessions.every(row => row.bodyAvailable && row.projectSource === 'fallback' && !row.workspacePath));
  for (const { path, data, raw } of fixtures) {
    const ref = sessions.find(s => s.sessionId === data.sessionId)!;
    const source = await new QwenCodeAdapter().readSession(ref);
    assert.equal(source.title, 'Earlier public question');
    assert.deepEqual(source.turns.map(turn => turn.userText), ['Earlier public question', 'Recent public question']);
    assert.match(source.turns[0]!.steps[0]!.toolCalls[0]!.resultText!, /Visible file listing/);
    assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
    assert.equal(source.activeContext, undefined);
    const compiled = compileToDshV4(source, { sessionId: 'imported-qwen-legacy', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
    validateDshV4Events(compiled.header, compiled.events);
    assert.equal(compiled.manifest.coverage.importedSpan, 'all-observed');
    assert.equal(compiled.manifest.activeContext.excerptFrom, 'archive');
    assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
    if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
      const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
        ...await import(process.env.DSH_FORMAT_MODULE) };
      const stored = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
      sdk.assertReleasedV4Relationships({ header: compiled.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
      const messages = new sdk.Session(compiled.header.id, stored, compiled.header, 'restore').deriveMessages();
      assert.match(JSON.stringify(messages), /Recent public question/);
      assert.doesNotMatch(JSON.stringify(messages), /PRIVATE_/);
    }
    assert.equal(await readFile(path, 'utf8'), raw);
    await assert.rejects(adapter.readSession({ ...ref, sessionId: 'wrong' }), /identity changed/);
    await writeFile(path, JSON.stringify({ ...data, messages: [] }));
    assert.equal((await adapter.discoverLocal([root])).sessions.find(s => s.sessionId === data.sessionId)?.bodyAvailable, false);
    await assert.rejects(adapter.readSession(ref), /no readable user messages/);
    await writeFile(path, JSON.stringify({ ...data, projectHash: '0'.repeat(64) }));
    await assert.rejects(adapter.readSession(ref), /does not match its location/);
  }
  assert.deepEqual((await adapter.discoverLocal([root])).sessions, []);
});
