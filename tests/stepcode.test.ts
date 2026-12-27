import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, open, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { StepCodeAdapter } from '../src/adapters/stepcode.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const time = '2026-09-01T12:00:00.000Z';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const text = (text: string) => ({ type: 'text', text });
const msg = (role: string, content: unknown, extra = {}) => ({ role, content, timestamp: 1788264000000, ...extra });
const entry = (type: string, id: string, parentId: string | null, data = {}) => ({ type, id, parentId, timestamp: time, ...data });
const message = (id: string, parentId: string | null, body: object) => entry('message', id, parentId, { message: body });
const header = (id = 'main', version = 3, extra = {}) => ({ type: 'session', id, version, timestamp: time, cwd: '/work/step', ...extra });
const serialize = (rows: unknown[]) => rows.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n') + '\n';

test('Step Code uses header identities, physical title changes, and isolated child transcripts', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'stepcode-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessions = join(root, 'agent', 'sessions'), project = join(sessions, '--work-step--');
  await mkdir(project, { recursive: true });
  const path = join(project, 'renamed.jsonl'), child = join(project, 'child.jsonl');
  const rows = [header(), message('u', null, msg('user', 'First request')), entry('session_info', 'n1', 'u', { name: 'Old title' }),
    message('abandoned', 'n1', msg('assistant', [text('ABANDONED')])), entry('session_info', 'n2', 'abandoned', { name: 'Native title' }),
    message('answer', 'u', msg('assistant', [text('Active answer')]))];
  await writeFile(path, serialize(rows));
  await writeFile(child, serialize([header('subagent-child', 3, { origin: 'subagent', parentSessionId: 'main' }),
    message('u', null, msg('user', 'Child request'))]));
  await writeFile(join(project, 'not-a-session.jsonl'), serialize([message('u', null, msg('user', 'Unknown file'))]));
  const adapter = new StepCodeAdapter();
  assert.ok(new AdapterRegistry().get('stepcode') instanceof StepCodeAdapter);
  const found = (await adapter.discoverLocal([root, sessions, path])).sessions;
  assert.equal(found.length, 2);
  const main = found.find(s => s.sessionId === 'main')!;
  assert.equal(main.title, 'Native title');
  assert.equal(main.project?.path, '/work/step');
  const subagent = found.find(s => s.sessionId === 'subagent-child')!;
  assert.equal(subagent.parentSessionId, 'main');
  assert.equal(subagent.relation, 'subagent');
  const workspaces = await adapter.listWorkspaces([sessions]);
  assert.deepEqual((await adapter.listSessions(workspaces[0]!)).map(s => s.sessionId).sort(), ['main', 'subagent-child']);
  const cold = await new StepCodeAdapter().readSession(main);
  assert.equal(cold.title, 'Native title');
  assert.doesNotMatch(JSON.stringify(cold), /ABANDONED|Child request/);
  assert.match(JSON.stringify(cold.activeContext), /Active answer/);
  await assert.rejects(adapter.readSession({ ...main, sessionId: 'renamed' }), /identity/i);
  await writeFile(path, serialize([...rows, entry('session_info', 'clear', 'answer', { name: ' ' })]));
  assert.equal((await adapter.readSession(main)).title, 'First request');
  assert.equal((await adapter.discoverLocal([path])).sessions[0]?.title, 'First request');
});

test('Step Code keeps archive and verified Live Context separate, strips skills, and pairs tools', async t => {
  const root = await mkdtemp(join(tmpdir(), 'stepcode-live-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'record.jsonl');
  const skillHead = '<skill name="sample" location="/skills/sample">\n';
  const skill = 'PRIVATE_SKILL with embedded </skill>';
  const request = `${skillHead}${skill}\n</skill>\n\nKept request`;
  // These literals are in canonical key order so the digest is independent of the importer.
  const user = { content: request, role: 'user',
    skills: [{ digest: sha(skill), end: skillHead.length + skill.length, location: '/skills/sample', name: 'sample', start: skillHead.length }],
    timestamp: 1788264000000 };
  const answer = { content: [text('ORIGINAL_KEPT_ANSWER')], role: 'assistant', timestamp: 1788264000000 };
  const summary = 'Compaction summary\n\n<active_skill_instructions>\nPreviously loaded skill instructions, preserved verbatim:\n\nPRIVATE_RETAINED_SKILL\n</active_skill_instructions>';
  const rows = [header(), message('old', null, msg('user', `ARCHIVE_ONLY ${'earlier data '.repeat(1200)}`)),
    message('kept', 'old', user), message('answer', 'kept', answer)];
  const overlay = { version: 1, revision: 1, sourceCount: 2,
    sourceDigest: sha(`${JSON.stringify(user)}\n${JSON.stringify({ ...answer, content: [{ text: 'ORIGINAL_KEPT_ANSWER', type: 'text' }] })}\n`),
    messages: [user, { ...answer, content: [text('EDITED_ANSWER')] }], sourceIndexes: [0, 1] };
  const compaction = (details: object = {}) => entry('compaction', 'c', 'answer', { firstKeptEntryId: 'kept', summary, tokensBefore: 20000, details });
  const tail = [message('next', 'c', msg('user', 'Latest request')),
    message('call', 'next', msg('assistant', [{ type: 'thinking', thinking: 'PRIVATE_REASONING' },
      { type: 'toolCall', id: 'call-1', name: 'inspect', arguments: { file: 'notes.md' } }])),
    message('result', 'call', msg('toolResult', [text('Tool output')], { toolCallId: 'call-1', toolName: 'inspect', isError: false, details: { exitCode: 2 } })),
    entry('custom_message', 'hidden', 'result', { customType: 'host', display: false, content: 'PRIVATE_HOST' }),
    message('reply', 'hidden', msg('assistant', [text('Latest reply')]))];
  const ref = { agentId: 'stepcode', sessionId: 'main', sourcePath: path };
  const adapter = new StepCodeAdapter();
  const input = serialize([...rows, compaction({ liveContext: overlay }), ...tail]);
  await writeFile(path, input);
  const session = await adapter.readSession(ref);
  assert.equal(session.turns.length, 3);
  assert.equal(session.turns[1]?.userText, 'Kept request');
  assert.equal(session.turns[2]?.steps[0]?.toolCalls[0]?.isError, false);
  assert.equal(session.compactions[0]?.summaryText, 'Compaction summary');
  assert.equal(session.activeContext?.kind, 'native-resume');
  assert.match(JSON.stringify(session.activeContext), /Compaction summary.*Kept request.*EDITED_ANSWER.*Latest request.*Tool output.*Latest reply/);
  assert.doesNotMatch(JSON.stringify(session.activeContext), /ARCHIVE_ONLY|ORIGINAL_KEPT_ANSWER/);
  assert.doesNotMatch(JSON.stringify(session), /PRIVATE_/);
  assert.equal(await readFile(path, 'utf8'), input);
  assert.equal(session.sourceHash, sha(input));

  const compiled = compileToDshV4(session, { sessionId: 'stepcode-import', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.coverage.observedTurns, 3);
  assert.equal(compiled.manifest.activeContext.kind, 'native-resume');
  assert.match(JSON.stringify(compiled.events), /ARCHIVE_ONLY/);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const events = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
    sdk.assertReleasedV4Relationships({ header: compiled.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const restored = JSON.stringify(new sdk.Session(compiled.header.id, events, compiled.header, 'restore').deriveMessages());
    assert.match(restored, /EDITED_ANSWER.*Latest request.*Tool output.*Latest reply/);
    assert.doesNotMatch(restored, /ARCHIVE_ONLY|ORIGINAL_KEPT_ANSWER|PRIVATE_/);
  }
  await writeFile(path, serialize([...rows, compaction({ liveContext: { ...overlay, sourceDigest: sha('stale') } }), ...tail]));
  const stale = await adapter.readSession(ref);
  assert.equal(stale.activeContext, undefined);
  assert.notEqual(stale.sourceHash, session.sourceHash);
  const excerpt = compileToDshV4(stale, { sessionId: 'stepcode-stale', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  assert.equal(excerpt.manifest.activeContext.kind, 'bounded-history');
  assert.equal(excerpt.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(excerpt.manifest.activeContext.estimatedTokens <= 512);
  assert.equal(excerpt.manifest.coverage.observedTurns, 3);
  const reset = entry('custom', 'reset', 'reply', { customType: 'step-live-context', data: { version: 1, revision: 3, reset: true } });
  await writeFile(path, serialize([...rows, compaction({ liveContext: overlay }), ...tail, reset]));
  assert.match(JSON.stringify((await adapter.readSession(ref)).activeContext), /ORIGINAL_KEPT_ANSWER/);

  const inline = entry('custom', 'overlay', 'answer', { customType: 'step-live-context', data: overlay });
  await writeFile(path, serialize([header(), ...rows.slice(2), inline].map(row => row.id === 'kept' ? { ...row, parentId: null } : row)));
  assert.match(JSON.stringify((await adapter.readSession(ref)).activeContext), /EDITED_ANSWER/);
});

test('Step Code v1 and v3 use different compaction anchors and do not guess around damage', async t => {
  const root = await mkdtemp(join(tmpdir(), 'stepcode-legacy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'legacy.jsonl');
  const ref = { agentId: 'stepcode', sessionId: 'main', sourcePath: path };
  const user = (content: string) => ({ type: 'message', message: msg('user', content) });
  const compaction = { type: 'compaction', summary: 'Old summary', firstKeptEntryIndex: 2, timestamp: time };
  const adapter = new StepCodeAdapter();
  await writeFile(path, serialize([header('main', 1), user('Old request'), user('Kept request'), compaction, user('New request')]));
  const legacy = await adapter.readSession(ref);
  assert.equal(legacy.turns.length, 3);
  assert.match(JSON.stringify(legacy.activeContext), /Old summary.*Kept request.*New request/);
  assert.doesNotMatch(JSON.stringify(legacy.activeContext), /Old request/);
  const v3 = [header(), message('u', null, msg('user', 'Old request')),
    message('k', 'u', msg('user', 'Kept request')), entry('compaction', 'c', 'k', compaction),
    message('n', 'c', msg('user', 'New request'))];
  await writeFile(path, serialize([...v3, '!malformed', entry('future_entry', 'f', 'n')]));
  const damaged = await adapter.readSession(ref);
  assert.equal(damaged.activeContext, undefined);
  assert.equal(damaged.turns.length, 3);
  assert.match(damaged.warnings.join(' '), /malformed/i);
  await writeFile(path, serialize(v3));
  assert.equal((await adapter.readSession(ref)).activeContext, undefined);
  await writeFile(path, serialize([...v3, message('broken', 'missing', msg('user', 'Unknown branch'))]));
  await assert.rejects(adapter.readSession(ref), /parent|branch/i);
});

test('Step Code discovers its marked records in shared env and configured directories without claiming Pi history', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'stepcode-roots-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agent = join(root, 'step-agent'), sessions = join(agent, 'sessions'), configured = join(root, 'configured');
  await mkdir(sessions, { recursive: true });
  await mkdir(configured);
  const path = join(configured, 'step.jsonl'), plain = join(sessions, 'pi.jsonl');
  await writeFile(join(agent, 'settings.json'), JSON.stringify({ sessionDir: configured }));
  await writeFile(plain, serialize([header('plain'), message('u', null, msg('user', 'Pi request'))]));
  await writeFile(path, serialize([header('step'), message('u', null, msg('user', 'Step request')),
    entry('custom', 'r', 'u', { customType: 'step-live-context', data: { version: 1, revision: 1, reset: true } })]));
  const adapterUrl = JSON.stringify(new URL('../src/adapters/stepcode.ts', import.meta.url).href);
  const script = `import { StepCodeAdapter } from ${adapterUrl};
    const adapter = new StepCodeAdapter(), found = await adapter.detect();
    const list = async roots => (await adapter.discoverLocal(roots)).sessions.map(s => s.sessionId).sort();
    console.log(JSON.stringify({ auto: await list(found.roots), explicit: await list([process.argv[1]]) }));`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, plain], {
    env: { ...process.env, HOME: root, USERPROFILE: root, STEP_CODING_AGENT_DIR: agent, STEP_CODING_AGENT_SESSION_DIR: sessions },
  });
  assert.deepEqual(JSON.parse(stdout), { auto: ['step'], explicit: ['plain'] });
});

test('Step Code workbench accepts an explicit file and previews metadata only', async t => {
  const root = await mkdtemp(join(tmpdir(), 'stepcode-host-')), path = join(root, 'external.jsonl');
  const bytes = serialize([header('external'), entry('session_info', 'n', null, { name: 'External Step session' }),
    message('u', 'n', msg('user', 'PRIVATE_PROMPT'))]);
  await writeFile(path, bytes);
  const adapter = new StepCodeAdapter();
  const detect = adapter.detect.bind(adapter);
  t.mock.method(adapter, 'detect', async (roots: string[]) => ({ ...await detect(roots), roots }));
  t.mock.method(AdapterRegistry.prototype, 'list', () => [adapter]);
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const disposers: Array<() => void | Promise<void>> = [];
  apply({ connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    workspaceRegistry: { list: async () => [], create: async () => { throw Error('Unexpected workspace creation'); } },
    sessionPersistence: { create: async () => { throw Error('Unexpected session creation'); }, open: async () => { throw Error('Unexpected session access'); } },
    effect(fn) { const dispose = fn(); if (dispose) disposers.push(dispose); } }, { directory: join(root, 'host') });
  t.after(async () => {
    for (const dispose of disposers.reverse()) await dispose();
    await rm(root, { recursive: true, force: true });
  });
  async function request(endpoint: string, body?: object) {
    const url = new URL(`http://local/api/session-importer/${endpoint}`);
    const route = routes.get(url.pathname);
    assert.ok(route);
    const response = await route.fetch(new Request(url, body && { method: 'POST', body: JSON.stringify(body) }));
    assert.equal(response.status, 200);
    return response.json();
  }
  await request('custom-roots', { agentId: 'stepcode', path });
  const { sessions } = await request('local-index?agent=stepcode');
  assert.deepEqual(sessions.map((s: { sessionId: string; title: string }) => [s.sessionId, s.title]), [['external', 'External Step session']]);
  const preview = await request('preview', { ref: sessions[0] });
  assert.equal(preview.manifest.coverage.mode, 'full-fidelity');
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_PROMPT/);
  assert.equal(await readFile(path, 'utf8'), bytes);
});

test('Step Code streams large obsolete context revisions without retaining them or replaying their content', async t => {
  const root = await mkdtemp(join(tmpdir(), 'stepcode-large-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'long.jsonl'), fd = await open(path, 'wx');
  const privateBody = 'PRIVATE_OLD_SNAPSHOT ' + 'x'.repeat(1024 * 1024);
  try {
    await fd.writeFile(serialize([header(), message('u', null, msg('user', 'First request'))]));
    for (let i = 0; i < 108; i++) await fd.writeFile(serialize([
      entry('custom', `s${i}`, i > 0 ? `s${i - 1}` : 'u', { customType: 'step-live-context', data: { diff: privateBody } }),
    ]));
    await fd.writeFile(serialize([
      entry('custom', 'reset', 's107', { customType: 'step-live-context', data: { version: 1, revision: 2, reset: true } }),
      message('a', 'reset', msg('assistant', [text('Latest answer')])),
    ]));
  } finally { await fd.close(); }
  const adapterUrl = JSON.stringify(new URL('../src/adapters/stepcode.ts', import.meta.url).href);
  const script = `import { StepCodeAdapter } from ${adapterUrl};
    const adapter = new StepCodeAdapter();
    const ref = (await adapter.discoverLocal([process.argv[1]])).sessions[0];
    console.log(JSON.stringify(await adapter.readSession(ref)));`;
  const { stdout } = await promisify(execFile)(process.execPath,
    ['--max-old-space-size=64', '--input-type=module', '-e', script, path], { timeout: 30000 });
  assert.doesNotMatch(stdout, /PRIVATE_OLD_SNAPSHOT/);
  const session = JSON.parse(stdout);
  assert.equal(session.turns.length, 1);
  assert.equal(session.activeContext.kind, 'native-resume');
  assert.equal(session.activeContext.messages.at(-1).text, 'Latest answer');
});

test('Step Code public malformed fixture preserves the observed archive without claiming native continuation',
  { skip: !process.env.STEPCODE_PUBLIC_FIXTURE }, async () => {
    const path = process.env.STEPCODE_PUBLIC_FIXTURE!;
    const adapter = new StepCodeAdapter();
    const { sessions } = await adapter.discoverLocal([path]);
    assert.equal(sessions.length, 1);
    const source = await adapter.readSession(sessions[0]!);
    assert.deepEqual(source.turns.map(turn => turn.userText), ['Fix the login bug', 'Look good to you?']);
    assert.equal(source.activeContext, undefined);
    assert.match(source.warnings.join(' '), /1 malformed Step Code JSONL/);
    const compiled = compileToDshV4(source, { sessionId: 'stepcode-public', cwd: '/tmp', mode: 'full-fidelity',
      budget: { nativeMaxTokens: 256 } });
    validateDshV4Events(compiled.header, compiled.events);
    assert.equal(compiled.manifest.coverage.observedTurns, 2);
    assert.equal(compiled.manifest.activeContext.kind, 'unverified-history');
    assert.ok(compiled.manifest.activeContext.estimatedTokens <= 256);
    if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
      const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
        ...await import(process.env.DSH_FORMAT_MODULE) };
      const events = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
      sdk.assertReleasedV4Relationships({ header: compiled.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
      assert.match(JSON.stringify(new sdk.Session(compiled.header.id, events, compiled.header, 'restore').deriveMessages()),
        /Look good to you.*Looks good/);
    }
  });
