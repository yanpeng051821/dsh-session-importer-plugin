import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { GrokAdapter } from '../src/adapters/grok.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const text = (text: string) => ({ type: 'text', text });
const acp = (sessionUpdate: string, content: string, meta?: object) => ({ sessionUpdate, content: text(content), _meta: meta });
const prompt = (index: number, content: string) => acp('user_message_chunk', content, { promptIndex: index });
const answer = (content: string) => acp('agent_message_chunk', content);
const envelope = (update: object, extension = false, sessionId = 'sample') => ({
  timestamp: 1796280000, method: extension ? '_x.ai/session/update' : 'session/update', params: { sessionId, update },
});
const records = (rows: object[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';

async function fixture(root: string) {
  const project = join(root, 'project'), cwd = join(root, 'worktree');
  const base = join(root, 'grok', 'sessions', encodeURIComponent(cwd)), dir = join(base, 'sample');
  await mkdir(dir, { recursive: true });
  const meta = { info: { id: 'sample', cwd }, created_at: '2026-12-03T00:00:00Z', generated_title: 'Saved native title',
    session_summary: 'Not the title', session_kind: 'worktree', source_workspace_dir: project, chat_format_version: 1,
    parent_session_id: 'parent' };
  await writeFile(join(dir, 'summary.json'), JSON.stringify(meta, null, 2));
  return { dir, base, meta, cwd, project, log: join(dir, 'updates.jsonl'), history: join(dir, 'chat_history.jsonl') };
}

test('Grok independently reads the current visible timeline and the verified disk continuation', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'grok-resume-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dir, base, cwd, project, log, history, meta } = await fixture(root);
  const reply = 'Long public answer '.repeat(3000);
  const updates = records([
    envelope(acp('user_message_chunk', 'PRIVATE_HOST', { hostTurn: true })),
    envelope(prompt(0, 'Real ')), envelope(prompt(0, 'question')),
    envelope(acp('agent_thought_chunk', 'PRIVATE_THOUGHT')),
    envelope({ sessionUpdate: 'tool_call', toolCallId: 'r1', rawInput: {}, status: 'pending',
      _meta: { 'x.ai/tool': { version: 1, name: 'read_file' } } }),
    envelope({ sessionUpdate: 'tool_call_update', toolCallId: 'r1', status: 'completed',
      content: [{ type: 'content', content: text('Public tool output') }], rawOutput: 'PRIVATE_RAW_OUTPUT' }),
    envelope(answer('Visible answer')), envelope({ sessionUpdate: 'turn_completed', stop_reason: 'end_turn' }, true),
    envelope(prompt(1, 'Follow-up')), envelope(answer(reply)),
  ]);
  const active = [
    { type: 'system', content: 'PRIVATE_SYSTEM' },
    { type: 'user', content: [text('PRIVATE_REMINDER')], synthetic_reason: 'system_reminder' },
    { type: 'user', content: [text('Real question')], prompt_index: 0 },
    { type: 'reasoning', content: 'PRIVATE_REASONING' },
    { type: 'assistant', content: '', tool_calls: [{ id: 'r1', name: 'read_file', arguments: '{}' }] },
    { type: 'tool_result', content: 'PRIVATE_MODEL_TOOL_OUTPUT', tool_call_id: 'r1' },
    { type: 'assistant', content: 'Visible answer' },
    { type: 'user', content: [text('Follow-up')], prompt_index: 1 },
    { type: 'assistant', content: reply },
  ];
  await Promise.all([writeFile(log, updates), writeFile(history, records(active))]);
  const hidden = join(base, 'child'), empty = join(base, 'empty');
  await Promise.all([mkdir(hidden), mkdir(empty)]);
  await Promise.all([writeFile(join(hidden, 'summary.json'), JSON.stringify({ ...meta, info: { id: 'child', cwd }, session_kind: 'subagent' })),
    writeFile(join(empty, 'summary.json'), JSON.stringify({ ...meta, info: { id: 'empty', cwd } }))]);
  const adapter = new GrokAdapter();
  assert.ok(new AdapterRegistry().get('grok') instanceof GrokAdapter);
  const roots = (await adapter.detect([join(root, 'grok'), dir])).roots.filter(path => path.startsWith(root));
  const { sessions } = await adapter.discoverLocal(roots);
  assert.equal(sessions.length, 2);
  assert.equal(sessions.find(s => s.sessionId === 'empty')?.bodyAvailable, false);
  const ref = sessions.find(s => s.sessionId === 'sample')!;
  assert.equal(ref.title, 'Saved native title');
  assert.equal(ref.workspacePath, cwd);
  assert.equal(ref.project?.path, project);
  assert.equal(ref.parentSessionId, 'parent');
  const source = await new GrokAdapter().readSession(ref);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Real question', 'Follow-up']);
  assert.equal(source.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Public tool output');
  assert.equal(source.activeContext?.kind, 'native-resume');
  assert.match(JSON.stringify(source.activeContext), /Public tool output.*Visible answer/s);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  const compiled = compileToDshV4(source, { sessionId: 'grok-import', cwd, mode: 'full-fidelity',
    budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.coverage.observedTurns, 2);
  assert.equal(compiled.manifest.coverage.originalCompleteness, 'unknown');
  assert.equal(compiled.manifest.activeContext.excerptFrom, 'source-window');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
    sdk.assertReleasedV4Relationships({ header: compiled.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const restored = JSON.stringify(new sdk.Session(compiled.header.id, stored, compiled.header, 'restore').deriveMessages());
    assert.match(restored, /Follow-up/);
    assert.doesNotMatch(restored, /PRIVATE_/);
  }
  assert.equal(await readFile(log, 'utf8'), updates);
  assert.equal(await readFile(history, 'utf8'), records(active));
  const changed = records(active.map(row => row.content === 'Visible answer' ? { ...row, content: 'Stale history' } : row));
  await writeFile(history, changed);
  const fallback = await adapter.readSession(ref);
  assert.equal(fallback.activeContext, undefined);
  assert.notEqual(fallback.sourceHash, source.sourceHash);
});

test('Grok handles rewind and compaction without reading opaque checkpoint files or stale model input', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'grok-rewind-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dir, log, history } = await fixture(root);
  const journal = [
    { sessionId: 'sample', update: prompt(0, 'Keep this') },
    envelope(answer('First reply')), envelope(prompt(1, 'Discarded question')),
    envelope(answer('Discarded reply')),
    envelope({ sessionUpdate: 'compaction_checkpoint', checkpoint_file: '../ignored.json' }, true),
    envelope({ sessionUpdate: 'rewind_marker', target_prompt_index: 1 }, true),
    envelope(prompt(1, 'Replacement question')), envelope(answer('Replacement reply')),
  ];
  await Promise.all([writeFile(log, records(journal)), writeFile(history, '{"type":"system","content":"PRIVATE_STALE"}\n')]);
  const adapter = new GrokAdapter();
  const ref = (await adapter.discoverLocal([dir])).sessions[0]!;
  const source = await adapter.readSession(ref);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Keep this', 'Replacement question']);
  assert.equal(source.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(source), /Discarded|PRIVATE_STALE/);
  await writeFile(log, records([...journal, envelope(prompt(2, 'Foreign prompt'), false, 'other')]));
  await assert.rejects(adapter.readSession(ref), /foreign Grok session update/);
  await writeFile(log, records(journal) + '{"timestamp":');
  await assert.rejects(adapter.readSession(ref), /Invalid Grok updates.jsonl record/);
});
