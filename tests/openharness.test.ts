import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { OpenHarnessAdapter } from '../src/adapters/openharness.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const text = (role: 'user' | 'assistant', value: string) => ({ role, content: [{ type: 'text', text: value }] });
const session = (id: string, cwd: string, messages: unknown[], summary = 'Saved session title') => ({
  session_id: id, cwd, summary, created_at: 1770000000, model: 'synthetic',
  message_count: messages.length, messages, system_prompt: 'PRIVATE_SOURCE_SYSTEM',
  tool_metadata: { permission_mode: 'PRIVATE_SOURCE_PERMISSION' },
});

test('OpenHarness indexes project snapshots without double counting latest or joining unrelated stores', async t => {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'openharness-index-')));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const data = join(tmp, 'data'), root = join(data, 'sessions');
  const project = join(tmp, 'project'), other = join(tmp, 'other');
  const dir = join(root, 'project-hash'), otherDir = join(root, 'other-hash');
  await Promise.all([mkdir(dir, { recursive: true }), mkdir(otherDir, { recursive: true })]);
  const write = (path: string, json: unknown) => writeFile(path, JSON.stringify(json));
  const first = join(dir, 'session-a.json'), latest = join(dir, 'latest.json');
  await Promise.all([
    write(first, session('a', project, [text('user', 'Original prompt')])),
    write(latest, session('a', project, [text('user', 'Do not merge mirror')])),
    write(join(dir, 'session-wrong.json'), session('b', project, [text('user', 'Filename conflict')])),
    write(join(otherDir, 'latest.json'), session('a', other, [text('user', 'Independent latest')])),
    writeFile(join(otherDir, 'session-a.json'), '{not JSON'),
  ]);
  const adapter = new OpenHarnessAdapter();
  assert.ok(new AdapterRegistry().get('openharness') instanceof OpenHarnessAdapter);
  const roots = (await adapter.detect([tmp, data, root, dir])).roots.filter(p => p.startsWith(tmp));
  const { sessions } = await adapter.discoverLocal(roots);
  assert.deepEqual(sessions.map(s => s.sourcePath).sort(), [first, join(otherDir, 'latest.json')].sort());
  assert.deepEqual(new Set(sessions.map(s => s.workspacePath)), new Set([project, other]));
  const workspaces = await adapter.listWorkspaces(roots);
  assert.deepEqual(workspaces.map(ws => ws.sessionCount), [1, 1]);
  const named = sessions.find(s => s.sourcePath === first)!;
  assert.equal(named.title, 'Saved session title');
  const recovered = await new OpenHarnessAdapter().readSession(named);
  assert.equal(recovered.turns[0]?.userText, 'Original prompt');
  const fallback = sessions.find(s => s.sourcePath !== first)!;
  await write(join(otherDir, 'session-a.json'), session('a', other, [text('user', 'Named now present')]));
  await assert.rejects(adapter.readSession(fallback), /preview again/);
  await write(first, session('a', project, [text('user', 'Updated revision')]));
  assert.notEqual((await adapter.readSession(named)).sourceHash, recovered.sourceHash);
  await assert.rejects(adapter.readSession({ ...named, sessionId: 'other' }), /identity changed/);
  await write(join(otherDir, 'session-a.json'), session('different', other, [text('user', 'Inconsistent identity')]));
  assert.equal((await adapter.discoverLocal([otherDir])).sessions.length, 0);
});

test('OpenHarness keeps saved compaction as evidence, restores portable messages and enforces the DSH budget', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'openharness-window-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'session-test.json');
  const data = session('test', dir, [
    text('user', '[Compact boundary marker]\nEarlier conversation was compacted. Use the summary and preserved assets below as the continuity boundary.'),
    text('user', 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nPrior work and decisions\n\nRecent messages are preserved verbatim.\nContinue the conversation from where it left off without asking the user any further questions. PRIVATE_SOURCE_RESUME_INSTRUCTION'),
    text('user', 'Retained real question'),
    { role: 'assistant', content: [{ type: 'tool_use', id: 'call-1', name: 'read', input: { path: 'test.txt' },
      extra_content: { reasoning: 'PRIVATE_SOURCE_PROVIDER' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'Known tool result',
      result_metadata: { host: 'PRIVATE_SOURCE_METADATA' } }] },
    text('assistant', 'Retained real answer'),
    text('user', '[Compact attachment: metadata] PRIVATE_SOURCE_ATTACHMENT'),
    text('user', 'Follow-up'),
    text('assistant', 'Follow-up answer '.repeat(3000)),
  ], '[Compact boundary marker]');
  const bytes = JSON.stringify(data);
  await writeFile(path, bytes);
  const adapter = new OpenHarnessAdapter();
  const ref = (await adapter.discoverLocal([dir])).sessions[0]!;
  assert.equal(ref.title, 'Retained real question');
  const source = await adapter.readSession(ref);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Retained real question', 'Follow-up']);
  assert.equal(source.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Known tool result');
  assert.deepEqual(source.compactions.map(c => [c.kind, c.beforeTurnIndex, c.summaryText]),
    [['source-boundary', 0, 'Prior work and decisions']]);
  assert.equal(source.activeContext?.kind, 'native-resume');
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_SOURCE_/);
  const compiled = compileToDshV4(source, { sessionId: 'openharness-import', cwd: dir, mode: 'full-fidelity',
    budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.coverage.observedTurns, 2);
  assert.equal(compiled.manifest.coverage.originalCompleteness, 'unknown');
  assert.equal(compiled.manifest.activeContext.excerptFrom, 'source-window');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    for (const budget of [512, 40_000]) {
      const { header, events } = compileToDshV4(source, { sessionId: `openharness-${budget}`, cwd: dir,
        mode: 'full-fidelity', budget: { nativeMaxTokens: budget } });
      const stored = sdk.validateStoredEvents(header, JSON.parse(JSON.stringify(events)));
      sdk.assertReleasedV4Relationships({ header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
      const messages = new sdk.Session(header.id, stored, header, 'restore').deriveMessages();
      assert.match(JSON.stringify(messages), /Follow-up/);
      assert.doesNotMatch(JSON.stringify(messages), /PRIVATE_SOURCE_|Compact boundary marker/);
      if (budget > 512) assert.match(JSON.stringify(messages), /Prior work and decisions.*Known tool result/s);
    }
  }
  assert.equal(await readFile(path, 'utf8'), bytes);
});

test('OpenHarness falls back on ambiguous tools and opaque context without inventing turns or copying media', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'openharness-fallback-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'session-test.json');
  await writeFile(path, JSON.stringify(session('test', dir, [
    text('user', 'Actual prompt'),
    { role: 'assistant', content: [{ type: 'tool_use', id: 'unclosed', name: 'read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'other', content: 'ORPHAN_OUTPUT' },
      { type: 'image', media_type: 'image/png', data: 'OPAQUE_IMAGE' }, { type: 'text', text: 'Next real question' }] },
    { role: 'assistant', content: [{ type: 'reasoning', text: 'PRIVATE_REASONING' }, { type: 'text', text: 'Visible answer' }] },
  ])));
  const adapter = new OpenHarnessAdapter();
  const source = await adapter.readSession((await adapter.discoverLocal([dir])).sessions[0]!);
  assert.equal(source.activeContext, undefined);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Actual prompt', 'Next real question']);
  assert.match(JSON.stringify(source.turns), /Visible answer/);
  assert.doesNotMatch(JSON.stringify(source), /ORPHAN_OUTPUT|OPAQUE_IMAGE|PRIVATE_REASONING|unclosed/);
});

test('OpenHarness does not treat a summary inside saved history as a verified replacement prefix', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'openharness-ambiguous-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'session-test.json');
  await writeFile(path, JSON.stringify(session('test', dir, [
    text('user', 'Earlier observed prompt'),
    text('assistant', 'Earlier observed reply'),
    text('user', '[conversation summary]\nUnverified summary evidence'),
    text('user', 'Later observed prompt'),
  ])));
  const adapter = new OpenHarnessAdapter();
  const source = await adapter.readSession((await adapter.discoverLocal([dir])).sessions[0]!);
  assert.equal(source.activeContext, undefined);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Earlier observed prompt', 'Later observed prompt']);
  assert.deepEqual(source.compactions.map(c => [c.beforeTurnIndex, c.summaryText]), [[1, 'Unverified summary evidence']]);
});
