import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PlandexAdapter } from '../src/adapters/plandex.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const org = uid(1), project = uid(2), plan = uid(3), main = uid(4), fork = uid(5);
const a = new PlandexAdapter(), time = '2025-01-01T00:00:00Z';
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-plandex-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'plandex-import.json'), repo = join(root, 'orgs', org, 'plans', plan);
  const manifest = { version: 1, organizationId: org, projects: [{ id: project, name: 'Original project' }],
    plans: [{ id: plan, projectId: project, name: 'Saved plan', archived: false }],
    branches: [ { id: main, planId: plan, name: 'main', archived: false, createdAt: time, updatedAt: time },
      { id: fork, planId: plan, parentId: main, name: 'try/alternative', archived: true, createdAt: time, updatedAt: time },
      { id: uid(6), planId: plan, name: 'missing', archived: false, createdAt: time, updatedAt: time } ] };
  await writeFile(path, JSON.stringify(manifest));
  await mkdir(join(repo, 'conversation'), { recursive: true });
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Fixture');
  git(repo, 'config', 'user.email', 'fixture@example.test');
  const msg = async (n: number, role: string, message: string, timestamp: string, owner = plan) => writeFile(
    join(repo, 'conversation', `${uid(n)}.json`), JSON.stringify({ id: uid(n), orgId: org, planId: owner, role, message,
      flags: { privateFixture: 'PRIVATE_FLAGS' }, createdAt: timestamp }));
  const commit = (branch: string) => { git(repo, 'add', 'conversation'); git(repo, 'commit', '-m', branch); };
  await msg(12, 'user', `EARLY ${'earlier text '.repeat(1500)}`, '2025-01-01T00:00:01.000000001Z');
  await msg(11, 'assistant', 'Initial answer', '2025-01-01T00:00:01.000000002Z');
  commit('first');
  git(repo, 'checkout', '-b', 'try/alternative');
  await msg(21, 'user', 'Alternative request', '2025-01-01T00:00:02.123456780Z');
  await msg(20, 'assistant', 'Alternative answer', '2025-01-01T00:00:02.123456781Z');
  await msg(22, 'system', 'PRIVATE_SYSTEM', '2025-01-01T00:00:02.123456782Z');
  commit('alternative');
  git(repo, 'checkout', 'main');
  await msg(31, 'user', 'Main-only prompt', '2025-01-01T00:00:03Z');
  commit('main-only');
  await msg(32, 'user', 'UNCOMMITTED', '2025-01-01T00:00:04Z');
  return { root, path, repo, manifest, msg, commit };
}

test('Plandex uses native titles, project and parent metadata, and reads the selected commit without checking it out', async t => {
  const { root, path, repo } = await fixture(t);
  const head = await readFile(join(repo, '.git/HEAD')), status = git(repo, 'status', '--porcelain');
  const catalog = await a.discoverLocal([root, path]);
  assert.equal(catalog.sessions.length, 3);
  const branch = catalog.sessions.find(s => s.sessionId === fork)!;
  assert.equal(branch.title, 'Saved plan (try/alternative)');
  assert.equal(branch.project?.displayName, 'Original project');
  assert.equal(branch.parentSessionId, main);
  assert.equal(branch.archived, true);
  assert.equal(branch.workspacePath, undefined);
  assert.equal(catalog.sessions.find(s => s.sessionId === uid(6))?.bodyAvailable, false);
  const s = await new PlandexAdapter().readSession(branch);
  assert.equal(s.relation, 'fork');
  assert.equal(s.turns.length, 2);
  assert.equal(s.turns[0]?.steps[0]?.assistantText, 'Initial answer');
  assert.equal(s.turns[1]?.userText, 'Alternative request');
  assert.equal(s.turns[1]?.steps[0]?.assistantText, 'Alternative answer');
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE_|UNCOMMITTED|Main-only/);
  assert.deepEqual(await readFile(join(repo, '.git/HEAD')), head);
  assert.equal(git(repo, 'status', '--porcelain'), status);
  const compiled = compileToDshV4(s, { sessionId: 'plandex-demo', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.coverage.observedTurns, 2);
  assert.equal(compiled.manifest.activeContext.kind, 'bounded-history');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
  const { DSH_CONTRACT_MODULE, DSH_SESSION_MODULE, DSH_FORMAT_MODULE } = process.env;
  if (DSH_CONTRACT_MODULE && DSH_SESSION_MODULE && DSH_FORMAT_MODULE) {
    const sdk = { ...await import(DSH_CONTRACT_MODULE), ...await import(DSH_SESSION_MODULE), ...await import(DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
    sdk.assertReleasedV4Relationships({ header: compiled.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const messages = JSON.stringify(new sdk.Session(compiled.header.id, stored, compiled.header, 'restore').deriveMessages());
    assert.match(messages, /Alternative request.*Alternative answer/);
    assert.doesNotMatch(messages, /Main-only|UNCOMMITTED|PRIVATE_|(?:earlier text ){100}/);
  }
});

test('Plandex rejects ambiguous branches and foreign message identities and binds revision to the branch tip', async t => {
  const { root, path, repo, manifest, msg, commit } = await fixture(t);
  const [ref] = (await a.discoverLocal([root])).sessions;
  const original = await a.readSession(ref!);
  await rm(join(repo, 'conversation', `${uid(32)}.json`));
  await msg(33, 'assistant', 'New saved answer', '2025-01-01T00:00:05Z');
  commit('new head');
  assert.notEqual((await a.readSession(ref!)).sourceHash, original.sourceHash);
  await msg(34, 'user', 'Foreign plan', '2025-01-01T00:00:06Z', uid(99));
  commit('foreign');
  await assert.rejects(a.readSession(ref!), /does not match its plan/);
  await writeFile(path, JSON.stringify({ ...manifest, branches: [...manifest.branches, { ...manifest.branches[0], id: uid(8) }] }));
  assert.equal((await a.discoverLocal([root])).sessions.length, 0);
  await assert.rejects(a.readSession(ref!), /ambiguous/i);
  await writeFile(path, JSON.stringify({ ...manifest, branches: [{ ...manifest.branches[0], parentId: main }] }));
  await assert.rejects(a.readSession(ref!), /cyclic/i);
});

test('Plandex snapshot can be registered through the host and preview exposes no transcript', async t => {
  const { path } = await fixture(t);
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const cleanup: (() => void | Promise<void>)[] = [];
  apply({
    connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    workspaceRegistry: { list: async () => [], create: async () => { throw Error('Unexpected workspace creation'); } },
    sessionPersistence: { create: async () => { throw Error('Unexpected session creation'); }, open: async () => { throw Error('Unexpected session access'); } },
    effect(fn) { const dispose = fn(); if (dispose) cleanup.push(dispose); },
  }, { directory: join(dirname(path), 'host') });
  t.after(async () => { for (const dispose of cleanup.reverse()) await dispose(); });
  async function request(endpoint: string, body?: object) {
    const url = new URL(`http://local/api/session-importer/${endpoint}`);
    const result = await routes.get(url.pathname)!.fetch(new Request(url, body && { method: 'POST', body: JSON.stringify(body) }));
    assert.equal(result.status, 200);
    return result.json();
  }
  await request('custom-roots', { agentId: a.id, path });
  const { sessions } = await request('local-index?agent=plandex');
  assert.equal(sessions.length, 3);
  const preview = await request('preview', { ref: sessions.find((s: { sessionId: string }) => s.sessionId === fork) });
  assert.equal(preview.manifest.coverage.observedTurns, 2);
  assert.equal(preview.manifest.coverage.originalCompleteness, 'unknown');
  assert.doesNotMatch(JSON.stringify(preview), /Alternative request|Alternative answer|previewTurns/);
});
