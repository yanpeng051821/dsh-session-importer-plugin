import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { OpenCodeAdapter } from '../src/adapters/opencode.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const id = 'ses_export';
const now = 1796338400000;
const sessionInfo = { id, projectID: 'saved-project', directory: '/source/project', parentID: 'ses_parent',
  version: '1.2.15', title: 'Native export title', time: { created: now, updated: now + 1000 } };
const message = (name: string, role: string, parts: object[], extra = {}) => ({
  info: { id: `msg_${name}`, sessionID: id, role, time: { created: now }, ...extra },
  parts: parts.map((part, i) => ({ id: `prt_${name}_${i}`, sessionID: id, messageID: `msg_${name}`, ...part })),
});
const text = (value: string) => ({ type: 'text', text: value });

test('OpenCode JSON exports preserve native metadata and visible turns, keeping reverted text out of DSH', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-opencode-export-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'saved export.json');
  const data = { info: { ...sessionInfo, revert: { messageID: 'msg_answer', partID: 'prt_answer_2' } },
    messages: [
      message('0_ask', 'user', [text('First question'), { ...text('PRIVATE_SYNTHETIC'), synthetic: true }]),
      message('answer', 'assistant', [text('Retained answer'), {
        type: 'tool', tool: 'read', callID: 'read-1',
        state: { status: 'completed', input: { path: 'README.md' }, output: 'Saved tool result' },
      }, text('ABANDONED_TAIL'), { type: 'reasoning', text: 'PRIVATE_REASONING' }], { parentID: 'msg_0_ask' }),
      message('z_abandoned', 'user', [text('ABANDONED_PROMPT')]),
    ] };
  const raw = JSON.stringify(data);
  await writeFile(path, raw);
  const adapter = new OpenCodeAdapter();
  assert.deepEqual((await adapter.discoverLocal([root])).sessions, []);
  assert.ok((await adapter.detect([path])).roots.includes(path));
  const { sessions, warning } = await adapter.discoverLocal([path]);
  assert.equal(warning, undefined);
  assert.equal(sessions.length, 1);
  const ref = sessions[0]!;
  assert.equal(ref.sessionId, id);
  assert.equal(ref.title, sessionInfo.title);
  assert.equal(ref.parentSessionId, sessionInfo.parentID);
  assert.deepEqual(ref.project?.roots, ['/source/project']);
  assert.equal(ref.project?.path, null);
  const canonical = await new OpenCodeAdapter().readSession(ref);
  assert.equal(canonical.originalCwd, undefined);
  assert.equal(canonical.activeContext, undefined);
  assert.equal(canonical.turns.length, 1);
  assert.equal(canonical.turns[0]?.steps[0]?.assistantText, 'Retained answer');
  assert.equal(canonical.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Saved tool result');
  assert.doesNotMatch(JSON.stringify(canonical), /ABANDONED|PRIVATE_/);
  const output = compileToDshV4(canonical, { sessionId: 'opencode-json', cwd: root, mode: 'full-fidelity' });
  validateDshV4Events(output.header, output.events);
  assert.equal(output.manifest.coverage.observedTurns, 1);
  assert.equal(output.manifest.coverage.originalCompleteness, 'unknown');
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(output.header, JSON.parse(JSON.stringify(output.events)));
    sdk.assertReleasedV4Relationships({ header: output.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const active = JSON.stringify(new sdk.Session(output.header.id, stored, output.header, 'restore').deriveMessages());
    assert.match(active, /First question.*Retained answer.*Saved tool result/);
    assert.doesNotMatch(active, /ABANDONED|PRIVATE_/);
  }
  assert.equal(await readFile(path, 'utf8'), raw);
  await writeFile(path, JSON.stringify({ ...data, info: { ...sessionInfo, revert: { messageID: 'msg_missing' } } }));
  await assert.rejects(adapter.readSession(ref), /revert message is missing/);
  await writeFile(path, JSON.stringify({ ...data, messages: [...data.messages].reverse() }));
  await assert.rejects(adapter.readSession(ref), /message order disagrees/);
});

test('OpenCode rejects mixed identities and does not count sanitized placeholders as prompts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-opencode-sanitized-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'sanitized.json'), adapter = new OpenCodeAdapter();
  const ask = message('ask', 'user', [text('[redacted:text:prt_ask_0]')]);
  await writeFile(path, JSON.stringify({ info: { ...sessionInfo, title: '[redacted:session-title:ses_export]',
    directory: '[redacted:session-directory:ses_export]' }, messages: [ask] }));
  const { sessions } = await adapter.discoverLocal([path]);
  assert.equal(sessions[0]?.bodyAvailable, false);
  assert.equal(sessions[0]?.title, id);
  await assert.rejects(adapter.readSession(sessions[0]!), /no readable public prompts/);
  await writeFile(path, JSON.stringify({ info: sessionInfo, messages: [{ ...ask, info: { ...ask.info, sessionID: 'ses_other' } }] }));
  await assert.rejects(adapter.readSession(sessions[0]!), /mixed OpenCode export message identity/);
  await writeFile(path, JSON.stringify({ info: sessionInfo, messages: [{ ...ask,
    parts: [{ ...ask.parts[0], messageID: 'msg_other' }] }] }));
  await assert.rejects(adapter.readSession(sessions[0]!), /part identity/);
});
