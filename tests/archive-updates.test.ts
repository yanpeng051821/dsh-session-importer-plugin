import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { officeExportAdapters } from '../src/adapters/office-export.ts';
import { apply, type HostContext } from '../src/host.ts';
import { LocalSessionIndex } from '../src/local-index.ts';
import { IndexDb } from '../src/index-db.ts';
import { MachineArchiveService } from '../src/relay/archive-updates.ts';
import { initializeSessionRepository, findCommitForPath } from '../src/relay/git-ops.ts';
import { readRelayHead } from '../src/relay/snapshot-store.ts';
import { relaySessionDirectory, sanitizeSessionForRelay, localSessionLineage } from '../src/relay/format.ts';
import type { CanonicalSession, ProviderAdapter } from '../src/ir/types.ts';

const exec = promisify(execFile);

function sample(content: string): CanonicalSession {
  return { sourceAgent: 'codex', sourceSessionId: 'machine-local', sourcePath: '/virtual/codex.jsonl',
    sourceHash: 'revision-' + content.length, originalCwd: '/virtual/project', title: 'Machine update',
    createdAt: 100, updatedAt: 100 + content.length,
    turns: [{ index: 0, timestamp: 100, userText: content,
      steps: [{ assistantText: 'Synthetic reply', toolCalls: [], droppedThinkingCount: 0 }] }],
    compactions: [], changedFiles: [], droppedThinkingCount: 0, droppedSystemInjections: 0, warnings: [] };
}

class DynamicAdapter implements ProviderAdapter {
  readonly id = 'codex';
  readonly displayName = 'Codex';
  readonly vendor = 'OpenAI';
  readonly storageKind = 'jsonl' as const;
  session = sample('First request');
  async readSession() { return this.session; }
  async detect() { return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: true, roots: [] }; }
  async listWorkspaces() { return []; }
  async listSessions() { return []; }
}

test('a removed office file cannot be read or shared by an old archive confirmation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'archive-revoke-'));
  const saved = { ...process.env };
  const cleanup: (() => void | Promise<void>)[] = [];
  t.after(async () => {
    for (const dispose of cleanup.reverse()) await dispose();
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    await rm(root, { recursive: true, force: true });
  });
  for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];
  process.env.HOME = process.env.USERPROFILE = process.env.XDG_CONFIG_HOME = root;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_ALLOW_PROTOCOL = 'file';
  const bare = join(root, 'archive.git'), mirror = join(root, 'mirror');
  await exec('git', ['init', '--bare', bare]);
  const { contract } = await initializeSessionRepository(bare, mirror);
  const directory = join(root, 'host'), path = join(root, 'chat.md'), agentId = 'kimi-chat';
  await writeFile(path, '用户：周几开会？\n助手：周五。');
  const otherWindow = new IndexDb(join(directory, 'index.sqlite'));
  cleanup.push(() => otherWindow.close());
  otherWindow.saveRelayConfig({ remoteUrl: bare, mirrorDir: mirror, repositoryId: contract.repositoryId });
  const adapter = officeExportAdapters().find(a => a.id === agentId)!;
  t.mock.method(AdapterRegistry.prototype, 'list', () => [adapter]);
  t.mock.method(AdapterRegistry.prototype, 'get', (id: string) => id === agentId ? adapter : undefined);
  const reads = t.mock.method(adapter, 'readSession');
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const unused = async (): Promise<never> => { throw Error('Unexpected DSH write'); };
  apply({
    connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    workspaceRegistry: { list: async () => [], create: unused },
    sessionPersistence: { create: unused, open: unused },
    effect(fn) { const cb = fn(); if (cb) cleanup.push(cb); },
  }, { directory });
  async function post(endpoint: string, body: object, status = 200) {
    const url = new URL('http://local/api/session-importer/' + endpoint);
    const response = await routes.get(url.pathname)!.fetch(new Request(url, { method:'POST', body:JSON.stringify(body) }));
    const result = await response.json();
    assert.equal(response.status, status, endpoint + ' ' + result.error?.message);
    return result;
  }
  // Re-adding the same path must not revive the previous token.
  await post('custom-roots', { agentId, path });
  otherWindow.setMachineName('Sample laptop');
  const first = await post('archive/preview', { agents: [agentId] });
  assert.equal(first.preview.length, 1);
  const ref = first.sessions[0].ref;
  const single = await post('relay/preview', { ref });
  assert.equal(single.document.machine.name, 'Sample laptop');
  assert.equal(single.document.publisherHost, single.document.machine.name);
  await post('custom-roots', { agentId, path, action:'remove' });
  await post('custom-roots', { agentId, path });
  await post('archive/publish', { confirmationToken:first.token }, 403);
  await post('relay/publish', { ref, confirmationToken:single.confirmationToken }, 403);

  // A second window can remove the path without notifying this window's preview cache.
  const second = await post('archive/preview', { agents: [agentId] });
  assert.equal(second.preview.length, 1);
  const other = await post('relay/preview', { ref });
  reads.mock.resetCalls();
  assert.equal(otherWindow.removeCustomRoot(agentId, path), true);
  const before = (await exec('git', ['-C', mirror, 'rev-parse', 'HEAD'])).stdout;
  await post('archive/preview', { agents: [agentId] }, 403);
  await post('relay/publish', { ref, confirmationToken:other.confirmationToken }, 403);
  otherWindow.addCustomRoot(agentId, path);
  await post('archive/publish', { confirmationToken:second.token }, 403);
  await post('relay/publish', { ref, confirmationToken:other.confirmationToken }, 403);
  assert.equal(reads.mock.callCount(), 0);
  assert.equal((await exec('git', ['-C', mirror, 'rev-parse', 'HEAD'])).stdout, before);
  assert.equal((await exec('git', ['-C', mirror, 'status', '--porcelain'])).stdout, '');
});

test('current machine archive checks enabled sources, publishes updates and keeps unchanged revisions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'archive-updates-'));
  const bare = join(root, 'archive.git'), mirror = join(root, 'mirror');
  const sourcePath = join(root, 'source.jsonl');
  await mkdir(bare); await writeFile(sourcePath, '');
  await exec('git', ['init', '--bare', bare]);
  const initialized = await initializeSessionRepository(bare, mirror);
  const adapter = new DynamicAdapter();
  const registry = new AdapterRegistry([adapter]);
  const rows = [{ agentId: 'codex', sessionId: 'machine-local', sourcePath, workspacePath: root,
    title: 'Machine update', createdAt: 100, updatedAt: 101, sizeBytes: 1, projectId: 'project',
    projectSource: 'cwd' as const, bodyAvailable: true, archived: false, importedDshSessionId: null,
    importedWorkspaceId: null, importedAt: null }];
  const index = { snapshot: async () => ({ providers: [{ agentId: 'codex', displayName: 'Codex' }], sessions: rows }) };
  const db = { getRelayConfig: () => ({ remoteUrl: bare, mirrorDir: mirror, repositoryId: initialized.contract.repositoryId }),
    getMachine: () => ({ id: 'machine-test', name: 'Test machine' }) };
  const service = new MachineArchiveService(registry, index as unknown as LocalSessionIndex, db);
  try {
    const first = await service.status();
    assert.equal(first.repositoryId, initialized.contract.repositoryId);
    assert.equal(first.sessions[0]!.state, 'new');
    const plan = await service.preview();
    assert.equal(plan.preview.length, 1);
    assert.ok(plan.preview[0]!.revisionHash);
    const published = await service.publish(plan.token);
    assert.equal(published.published, 1);
    assert.ok(published.pushed);
    assert.ok(await findCommitForPath(mirror, plan.preview[0]!.relativePath));
    const doc = sanitizeSessionForRelay(adapter.session, { machine: db.getMachine(),
      lineage: localSessionLineage(adapter.session, db.getMachine()),
      repositoryId: initialized.contract.repositoryId, publishedAt: plan.expiresAt - 10 * 60 * 1000,
      publisherHost: db.getMachine().name }).document;
    const head = await readRelayHead(mirror, relaySessionDirectory(doc));
    assert.ok(head);
    assert.ok(await readFile(join(mirror, 'sessions', 'machine-test', 'codex',
      relaySessionDirectory(doc).split('/').slice(3).join('/'), 'head.json'), 'utf8'));
    const unchanged = await service.status();
    assert.equal(unchanged.sessions[0]!.state, 'unchanged');
    const noop = await service.preview();
    assert.equal(noop.preview.length, 0);
    await service.publish(noop.token);
    adapter.session = sample('A longer updated request');
    rows[0]!.updatedAt = adapter.session.updatedAt;
    const changed = await service.status();
    assert.equal(changed.sessions[0]!.state, 'changed');
    const updatedPlan = await service.preview();
    assert.equal(updatedPlan.preview.length, 1);
    const updated = await service.publish(updatedPlan.token);
    assert.equal(updated.published, 1);
    assert.ok(await findCommitForPath(mirror, updatedPlan.preview[0]!.relativePath));
    const finalHead = await readRelayHead(mirror, relaySessionDirectory(doc));
    assert.notEqual(finalHead?.revisionHash, head?.revisionHash);
    assert.equal(finalHead?.previousRevisionHash, head?.revisionHash);
    const realDb = new IndexDb(':memory:'); realDb.close();
  } finally { await rm(root, { recursive: true, force: true }); }
});
