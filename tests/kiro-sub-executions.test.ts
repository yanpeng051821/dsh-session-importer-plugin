import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { KiroCliAdapter } from '../src/adapters/kiro-cli.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const rootId = 'sess_11111111-2222-4333-8444-555555555555';
const event = (payload: object) => ({ id: 'repeatable-event-id', timestamp: '2026-12-04T01:00:00Z', payload });
const user = (content: string) => event({ type: 'user', content });
const assistant = (content: string) => event({ type: 'assistant', operationType: 'Say', content });
const spawn = (subSessionId: string, subAgentName: string) =>
  event({ type: 'sub_agent_start', subSessionId, subAgentName, parentExecutionId: 'execution' });
const journal = (...events: object[]) => events.map(e => JSON.stringify(e)).join('\n') + '\n';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-kiro-sub-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'workspace', rootId), children = join(folder, 'sub-executions');
  await mkdir(children, { recursive: true });
  await writeFile(join(folder, 'session.json'), JSON.stringify({
    id: rootId, schemaVersion: '1.0.0', workspacePaths: ['/project'], title: 'Native root title',
  }));
  const main = join(folder, 'messages.jsonl');
  return { root, children, main, write: (id: string, ...events: object[]) => writeFile(join(children, `${id}.jsonl`), journal(...events)) };
}

test('Kiro V3 imports nested sub-executions independently and keeps their recorded project and parent', async t => {
  const f = await fixture(t);
  await writeFile(f.main, journal(user('Root request'), spawn('worker-a', 'Implementer'), assistant('Root answer')));
  await f.write('worker-a', user('First delegated request'), spawn('worker-b', 'Reviewer'), assistant('First delegated reply'));
  await f.write('worker-b', user('Nested request '.repeat(350)), assistant('Nested answer'));
  const adapter = new KiroCliAdapter();
  const { sessions } = await adapter.discoverLocal([f.root]);
  assert.equal(sessions.length, 3);
  const root = sessions.find(s => s.sessionId === rootId)!;
  const child = sessions.find(s => s.sessionId === 'worker-a')!;
  const nested = sessions.find(s => s.sessionId === 'worker-b')!;
  assert.equal(child.parentSessionId, rootId);
  assert.equal(nested.parentSessionId, 'worker-a');
  assert.equal(nested.rootSessionId, rootId);
  assert.equal(nested.title, 'Reviewer');
  assert.equal(nested.project?.id, root.project?.id);
  assert.equal(nested.bodyAvailable, true);
  const before = await readFile(nested.sourcePath);
  const canonical = await new KiroCliAdapter().readSession(nested);
  assert.equal(canonical.parentSessionId, 'worker-a');
  assert.equal(canonical.relation, 'subagent');
  assert.equal(canonical.activeContext, undefined);
  assert.equal(canonical.turns.length, 1);
  assert.doesNotMatch(JSON.stringify(canonical), /Root request|First delegated request/);
  assert.doesNotMatch(JSON.stringify(await adapter.readSession(root)), /Nested request|First delegated request/);
  const result = compileToDshV4(canonical, { sessionId: 'kiro-child', cwd: '/synthetic', mode: 'full-fidelity',
    budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(result.header, result.events);
  assert.equal(result.manifest.coverage.observedTurns, 1);
  assert.equal(result.manifest.activeContext.excerptFrom, 'archive');
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(result.header, JSON.parse(JSON.stringify(result.events)));
    sdk.assertReleasedV4Relationships({ header: result.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const messages = JSON.stringify(new sdk.Session(result.header.id, stored, result.header, 'restore').deriveMessages());
    assert.match(messages, /Nested request/);
    assert.doesNotMatch(messages, /Root request|First delegated request/);
  }
  assert.deepEqual(await readFile(nested.sourcePath), before);
  await f.write('worker-a', user('First delegated request'));
  await writeFile(f.main, journal(user('Root request'), spawn('worker-a', 'Implementer'), spawn('worker-b', 'Reviewer')));
  await assert.rejects(adapter.readSession(nested), /parent changed/);
});

test('Kiro V3 does not guess a spawner, promote assistant-only records, or follow linked children', async t => {
  const f = await fixture(t);
  await writeFile(f.main, journal(user('Root'), spawn('assistant-only', 'Worker'), spawn('duplicate', 'Worker'),
    spawn('duplicate', 'Worker'), spawn('link', 'Worker')));
  await f.write('assistant-only', assistant('Saved assistant output'));
  await f.write('duplicate', user('Ambiguous prompt'));
  await f.write('cycle-a', user('A'), spawn('cycle-b', 'B'));
  await f.write('cycle-b', user('B'), spawn('cycle-a', 'A'));
  await f.write('orphan', user('No spawn evidence'));
  await symlink(join(f.children, 'orphan.jsonl'), join(f.children, 'link.jsonl'));
  const adapter = new KiroCliAdapter();
  const { sessions } = await adapter.discoverLocal([f.root]);
  const children = sessions.filter(s => s.relation === 'subagent');
  assert.equal(children.length, 5);
  assert.ok(children.every(s => !s.bodyAvailable));
  assert.equal(children.find(s => s.sessionId === 'assistant-only')?.parentSessionId, rootId);
  assert.equal(children.find(s => s.sessionId === 'orphan')?.parentSessionId, undefined);
  await assert.rejects(adapter.readSession(children.find(s => s.sessionId === 'duplicate')!), /uniquely verified spawner/);
  await assert.rejects(adapter.readSession(children.find(s => s.sessionId === 'assistant-only')!), /no saved public user/);
  await assert.rejects(adapter.readSession({ agentId: adapter.id, sessionId: 'link', sourcePath: join(f.children, 'link.jsonl') }),
    /uniquely verified spawner/);
});
