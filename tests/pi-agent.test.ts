import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { PiAgentAdapter } from '../src/adapters/pi-agent.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import type { CanonicalSession } from '../src/ir/types.ts';

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pi-adapter-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const header = (id: string, cwd: string, extra = {}) => ({ type: 'session', version: 3, id, cwd, ...extra });
const msg = (id: string, parentId: string | null, role: string, content: unknown, extra = {}) =>
  ({ type: 'message', id, parentId, message: { role, content, ...extra } });
async function put(path: string, rows: unknown[], end = '') {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n' + end);
}

async function readback(s: CanonicalSession, cwd: string, budget = 512) {
  const out = compileToDshV4(s, { mode: 'full-fidelity', cwd, sessionId: 'import-pi', budget: { nativeMaxTokens: budget } });
  validateDshV4Events(out.header, out.events);
  assert.ok(out.manifest.activeContext.estimatedTokens <= budget);
  let active: string | undefined;
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const rows = sdk.validateStoredEvents(out.header, JSON.parse(JSON.stringify(out.events)));
    sdk.assertReleasedV4Relationships({ header: out.header, events: rows, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    active = JSON.stringify(new sdk.Session(out.header.id, rows, out.header, 'restore').deriveMessages());
  }
  return { out, active };
}

test('Pi uses the native session dir, latest rename, recorded project, and independently linked children', async t => {
  const root = await fixture(t), store = join(root, 'flat'), project = join(store, 'project'), foreign = join(root, 'other');
  const main = join(project, 'parent.jsonl'), fork = join(project, 'fork.jsonl'), other = join(foreign, 'other.jsonl');
  const child = join(project, 'parent', 'attempt', 'run-1', 'session.jsonl');
  const renamed = { type: 'session_info', id: 'rename', parentId: 'off', name: 'Native renamed task' };
  const rows = [header('same', root), msg('u', null, 'user', 'Initial prompt'), msg('off', 'u', 'user', 'OFF_BRANCH'),
    renamed, msg('a', 'u', 'assistant', 'Active response')];
  await Promise.all([
    put(main, rows), put(other, [header('same', root), msg('u', null, 'user', 'Other profile')]),
    put(child, [header('child', root, { parentSession: main }), msg('u', null, 'user', 'Independent child')]),
    put(fork, [header('fork', root, { parentSession: main }), msg('u', null, 'user', 'Fork prompt')]),
    put(join(project, 'subagent-artifacts', 'excluded.jsonl'), [header('ignored', root), msg('u', null, 'user', 'Excluded')]),
    put(join(project, 'step.jsonl'), [header('step', root), { type: 'custom', id: 's', parentId: null, customType: 'step-live-context' }]),
  ]);
  const env = 'PI_CODING_AGENT_SESSION_DIR', previous = process.env[env];
  process.env[env] = store;
  t.after(() => { if (previous === undefined) delete process.env[env]; else process.env[env] = previous; });
  const a = new PiAgentAdapter(), detected = await a.detect([foreign, main]);
  assert.ok(detected.roots.includes(store) && detected.roots.includes(main));
  const { sessions } = await a.discoverLocal(detected.roots);
  assert.equal(sessions.length, 4);
  const original = sessions.find(s => s.sourcePath === main)!;
  const nested = sessions.find(s => s.sourcePath === child)!;
  const forked = sessions.find(s => s.sourcePath === fork)!;
  assert.equal(original.title, 'Native renamed task');
  assert.equal(original.workspacePath, root);
  assert.equal(original.estimatedTurns, 1);
  assert.equal(nested.relation, 'subagent');
  assert.equal(forked.relation, 'fork');
  assert.equal(nested.parentSessionId, 'same');
  assert.equal(forked.parentSessionId, 'same');
  assert.equal(nested.project?.id, original.project?.id);
  assert.notEqual(sessions.find(s => s.sourcePath === other)?.project?.id, original.project?.id);
  assert.doesNotMatch(JSON.stringify(await a.readSession(original)), /OFF_BRANCH|Independent child/);
  await assert.rejects(a.readSession({ ...original, sourcePath: other }), /reference/);
  await assert.rejects(a.readSession({ ...original, workspacePath: '/different' }), /identity changed/);
  await put(main, [...rows, { type: 'session_info', id: 'clear', parentId: 'a', name: '' }]);
  assert.equal((await a.readSession(original)).title, 'Initial prompt');
});

test('Pi migrates v1 compaction indexes in memory and falls back on malformed or unfinished histories', async t => {
  const root = await fixture(t), path = join(root, 'linear.jsonl'), adapter = new PiAgentAdapter();
  const v1 = [
    header('v1', root, { version: undefined }), { type: 'message', message: { role: 'user', content: 'EARLY_ARCHIVE' } },
    { type: 'message', message: { role: 'assistant', content: 'Old reply' } },
    { type: 'message', message: { role: 'user', content: 'Retained question' } },
    { type: 'compaction', firstKeptEntryIndex: 3, summary: 'Saved summary' },
    { type: 'message', message: { role: 'assistant', content: 'Recent answer' } },
  ];
  await put(path, v1);
  const before = await readFile(path), [ref] = (await adapter.discoverLocal([path])).sessions;
  const source = await adapter.readSession(ref!);
  assert.deepEqual(source.turns.map(t => t.userText), ['EARLY_ARCHIVE', 'Retained question']);
  const { out, active } = await readback(source, root);
  assert.equal(out.manifest.activeContext.kind, 'native-snapshot');
  assert.match(active ?? JSON.stringify(source.activeContext), /Saved summary.*Retained question.*Recent answer/);
  assert.doesNotMatch(active ?? JSON.stringify(source.activeContext), /EARLY_ARCHIVE/);
  assert.deepEqual(await readFile(path), before);

  await put(path, v1, '{"type":');
  const partial = await adapter.readSession(ref!);
  assert.equal(partial.activeContext, undefined);
  assert.match(partial.warnings.join(' '), /unfinished tail/);
  assert.equal(partial.turns.length, 2);
  await put(path, v1, '{"type":\n');
  await assert.rejects(adapter.readSession(ref!), /Malformed Pi history/);
  await put(path, [header('v1', root), msg('u', null, 'user', 'Active'), msg('x', 'missing', 'assistant', 'Bad')]);
  await assert.rejects(adapter.readSession(ref!), /missing or forward parent/);
  await put(path, [header('v1', root), msg('u', null, 'user', 'Active'), msg('u', null, 'user', 'Duplicate')]);
  await assert.rejects(adapter.readSession(ref!), /duplicate entry/);
});

test('Pi drops injected skill content, bounds the verified source window, and rejects forward context edits', async t => {
  const root = await fixture(t), path = join(root, 'context.jsonl');
  const rows = [header('edit', root), msg('u', null, 'user', '<skill name="review" location="/test/SKILL.md">\nPRIVATE_SKILL\n</skill>\n\nCheck the result'),
    msg('a', 'u', 'assistant', [{ type: 'text', text: 'Visible answer' }, { type: 'thinking', thinking: 'PRIVATE_THINKING' }]),
    { type: 'custom_message', id: 'host', parentId: 'a', content: 'PRIVATE_CUSTOM' },
    msg('t', 'host', 'user', `Follow-up ${'detail '.repeat(2000)}`)];
  await put(path, rows);
  const a = new PiAgentAdapter(), [ref] = (await a.discoverLocal([path])).sessions;
  const s = await a.readSession(ref!);
  assert.equal(s.turns[0]?.userText, '/skill:review Check the result');
  assert.equal(s.droppedThinkingCount, 1);
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE_/);
  const { out } = await readback(s, root, 256);
  assert.equal(out.manifest.activeContext.excerptFrom, 'source-window');
  assert.equal(out.manifest.coverage.observedTurns, 2);
  await put(path, [...rows, { type: 'context_edit', id: 'edit', parentId: 't', targetId: 'later', replacement: { content: 'Forged change' } },
    msg('later', 'edit', 'user', 'Legitimate later input')]);
  assert.equal((await a.readSession(ref!)).activeContext, undefined);
});

test('Pi scans a large discarded branch without materializing it in the JavaScript heap', async t => {
  const root = await fixture(t), path = join(root, 'long.jsonl'), fd = await open(path, 'w');
  try {
    for (const row of [header('long', root), msg('root', null, 'user', 'Root request')]) await fd.writeFile(JSON.stringify(row) + '\n');
    const large = 'x'.repeat(1024 * 1024);
    for (let i = 0; i < 80; i++) await fd.writeFile(JSON.stringify(msg(`side-${i}`, 'root', 'assistant', large)) + '\n');
    await fd.writeFile(JSON.stringify(msg('last', 'root', 'assistant', 'Chosen response')) + '\n');
  } finally { await fd.close(); }
  const script = `
    import assert from 'node:assert/strict';
    import {PiAgentAdapter} from ${JSON.stringify(new URL('../src/adapters/pi-agent.ts', import.meta.url).href)};
    const a = new PiAgentAdapter(), {sessions:[ref]} = await a.discoverLocal([process.argv[1]]);
    assert.ok(ref.sizeBytes > 80 * 1024 * 1024);
    const s = await a.readSession(ref);
    assert.equal(s.turns[0].steps[0].assistantText, 'Chosen response');
  `;
  await promisify(execFile)(process.execPath, ['--max-old-space-size=64', '--input-type=module', '-e', script, path]);
});

test('Pi reads the pinned public skill fixture and rejects its corrupt sibling', { skip: !process.env.PI_PUBLIC_ROOT }, async () => {
  const root = await realpath(process.env.PI_PUBLIC_ROOT!), a = new PiAgentAdapter();
  const { sessions, warning } = await a.discoverLocal([root]);
  assert.ok(warning);
  assert.deepEqual(sessions.map(s => s.sessionId), ['pi-skill-session-uuid']);
  const s = await a.readSession(sessions[0]!);
  assert.equal(s.turns.length, 2);
  assert.equal(s.title, '/skill:review review the auth module');
  assert.ok(s.turns[0]?.userText.startsWith('/skill:review '));
  await readback(s, root);
});

test('Pi reads a publicly captured v0.80.6 session with its native title and matched tool results', {
  skip: !process.env.PI_NATIVE_PUBLIC_FILE,
}, async () => {
  const path = await realpath(process.env.PI_NATIVE_PUBLIC_FILE!), a = new PiAgentAdapter();
  const [ref] = (await a.discoverLocal([path])).sessions;
  assert.equal(ref?.title, 'repair-event-window-boundary');
  assert.equal(ref?.workspacePath, '/fixture/work');
  const s = await a.readSession(ref!);
  assert.equal(s.turns.length, 7);
  assert.equal(s.turns.flatMap(t => t.steps).flatMap(step => step.toolCalls).filter(c => c.resultText !== undefined).length, 3);
  await readback(s, dirname(path));
});
