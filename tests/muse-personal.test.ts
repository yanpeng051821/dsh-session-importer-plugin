import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const agent = 'muse-personal', main = '11111111-2222-4333-8444-555555555555';
const child = '22222222-3333-4444-8555-666666666666', background = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const date = '2026-10-05T15:04:05.123456789+00:00';
const header = (id: string) => ({ type: 'session_header', version: 1, session_id: id, agent_id: id, created_at: date });
const item = (seq: number, item: object, source = 'runtime') => ({ type: 'item', seq, source, created_at: date, item });
const msg = (seq: number, role: string, text: string, source?: string) => item(seq, { type: 'message', role, text }, source);
const pathOf = (root: string, id = main) => join(root, `agent-${id}`, 'sessions', `${id}.jsonl`);
const jsonl = (...rows: object[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const adapter = () => {
  const a = new AdapterRegistry().get(agent);
  assert.ok(a?.discoverLocal, 'Muse Personal must be independently registered');
  return { discover: a.discoverLocal.bind(a), read: a.readSession.bind(a) };
};
async function temp(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-muse-personal-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function put(path: string, content: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

test('Muse Personal sorts committed items and pairs tools without reading paths or context snapshots', async t => {
  const root = await temp(t), path = pathOf(root);
  const call = item(2, { type: 'function_call', call_id: 'call', name: 'read', arguments: '{"path":"file"}' });
  const saved = jsonl(header(main), msg(0, 'developer', 'PRIVATE_CONTEXT', 'runtime.chats'),
    item(1, { type: 'message_parts', role: 'user', parts: [
      { type: 'text', text: 'Voice question' }, { type: 'file_ref', path: '/PRIVATE_ATTACHMENT' },
    ] }, 'runtime.voice_audio'),
    item(3, { type: 'function_call_output', call_id: 'call', output: 'Recorded result', success: true, metadata: 'PRIVATE_META' }),
    call, call, item(4, { type: 'thinking', thinking: 'PRIVATE_THINKING' }),
    { type: 'compaction_checkpoint', created_at: 1791213000, summary: 'Recorded summary', details_json: 'PRIVATE_REPLACEMENT' },
    msg(5, 'user', 'PRIVATE_APPROVAL', 'runtime.tool_approval'),
    msg(6, 'user', 'Final question'), msg(7, 'assistant', 'Long answer '.repeat(6500)));
  await put(path, saved);
  await put(join(dirname(path), 'sessions.json'), JSON.stringify({ version: 1, sessions: [
    { session_id: main, agent_id: main, created_at: '2026-10-05T15:04:05.123456789Z', updated_at: '2031-01-01T00:00:00Z',
      transcript_path: '/PRIVATE_WRONG_PATH', context_window_usage: { notes: 'PRIVATE_WINDOW' }, title: 'PRIVATE_UNVERIFIED_TITLE' },
    { session_id: main, agent_id: main, created_at: '2026-10-05T15:04:05.123456780Z', updated_at: '2040-01-01T00:00:00Z' },
  ] }));
  const a = adapter(), { sessions } = await a.discover([root, path]);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]?.title, 'Voice question');
  assert.equal(sessions[0]?.updatedAt, Date.parse('2031-01-01T00:00:00Z'));
  const s = await adapter().read(sessions[0]!);
  assert.deepEqual(s.turns.map(t => t.userText), ['Voice question', 'Final question']);
  assert.deepEqual(s.turns[0]?.steps.flatMap(x => x.toolCalls).map(c => c.resultText), ['Recorded result']);
  assert.equal(s.compactions[0]?.beforeTurnIndex, 1);
  assert.equal(s.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE_/);
  assert.equal(await readFile(path, 'utf8'), saved);
  const c = compileToDshV4(s, { sessionId: 'muse-personal-dsh', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(c.header, c.events);
  assert.equal(c.manifest.coverage.observedTurns, 2);
  assert.equal(c.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(c.manifest.activeContext.estimatedTokens <= 512);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(c.header, JSON.parse(JSON.stringify(c.events)));
    sdk.assertReleasedV4Relationships({ header: c.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const restored = JSON.stringify(new sdk.Session(c.header.id, stored, c.header, 'restore').deriveMessages());
    assert.match(restored, /Final question/);
    assert.doesNotMatch(restored, /PRIVATE_/);
    assert.ok(Buffer.byteLength(restored) < 6000);
  }
});

test('Muse Personal keeps background sessions out of chat import and extracts delegated task text', async t => {
  const root = await temp(t);
  await put(pathOf(root), jsonl(header(main), msg(1, 'user', 'Conversation')));
  await put(pathOf(root, child), jsonl(header(child), msg(1, 'user',
    '[Subagent Context] You are running as a subagent (depth 1/2); your completed results are delivered to your parent agent automatically, so do not busy-poll for status.\n' +
    `- Requester agent id: ${main}.\n- Your session: PRIVATE_WRONG.\n\nSummarize the notes.`)));
  await put(pathOf(root, background), jsonl(header(background),
    msg(2, 'user', 'Later approval'), msg(1, 'user', 'PRIVATE_CRON', 'scheduler.cron')));
  const a = adapter(), { sessions } = await a.discover([root]);
  assert.equal(sessions.length, 3);
  const delegated = sessions.find(s => s.sessionId === child)!;
  assert.equal(delegated.parentSessionId, main);
  assert.equal(delegated.relation, 'subagent');
  assert.deepEqual((await a.read(delegated)).turns.map(t => t.userText), ['[Delegated task] Summarize the notes.']);
  const worker = sessions.find(s => s.sessionId === background)!;
  assert.equal(worker.bodyAvailable, false);
  assert.doesNotMatch(worker.title, /PRIVATE_/);
  await assert.rejects(a.read(worker), /not an importable conversation/);
});

test('Muse Personal refuses conflicting records, unfinished writes, and foreign directory identities', async t => {
  const root = await temp(t), path = pathOf(root), a = adapter();
  const ref = { agentId: agent, sessionId: main, sourcePath: path };
  await put(path, jsonl(header(main), msg(1, 'user', 'One'), msg(1, 'user', 'Different')));
  await assert.rejects(a.read(ref), /conflicting sequence/i);
  await put(path, jsonl(header(main), msg(1, 'user', 'One')).trimEnd());
  await assert.rejects(a.read(ref), /unfinished/i);
  await put(path, jsonl({ ...header(main), agent_id: child }, msg(1, 'user', 'One')));
  await assert.rejects(a.read(ref), /identity/i);
});

test('Muse Personal reads public v1 chat, subagent, and non-conversation fixtures',
  { skip: !process.env.MUSE_PERSONAL_PUBLIC_ROOT }, async () => {
    const a = adapter(), { sessions } = await a.discover([process.env.MUSE_PERSONAL_PUBLIC_ROOT!]);
    assert.equal(sessions.length, 5);
    assert.equal(sessions.filter(s => s.bodyAvailable).length, 2);
    const s = await a.read(sessions.find(s => s.sessionId === main)!);
    assert.equal(s.turns.length, 2);
    assert.equal(s.turns[0]?.steps.flatMap(step => step.toolCalls).length, 3);
    assert.equal(s.compactions[0]?.summaryText, 'Synthetic compaction summary for the fixture.');
    assert.doesNotMatch(JSON.stringify(s), /Synthetic reasoning|Synthetic developer instruction|kite-chart\.png|replacement_history/);
  });
