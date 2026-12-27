import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createSessionRepositoryContract, parseSessionRepositoryContract, readRepositoryContract,
  requireRepositoryContract, SESSION_REPOSITORY_FILE, writeRepositoryContract } from '../src/relay/repository-contract.ts';
import { discoverSessionRepositories } from '../src/relay/github-account.ts';
import { findCommitForPath, initializeSessionRepository } from '../src/relay/git-ops.ts';
import { GitRelayPublisher } from '../src/relay/git-publisher.ts';
import { GitHubRepoAdapter } from '../src/adapters/github-relay.ts';
import { IndexDb } from '../src/index-db.ts';
import type { CanonicalSession } from '../src/ir/types.ts';

const exec = promisify(execFile);

function session(): CanonicalSession {
  return { sourceAgent: 'codex', sourceSessionId: 'live-contract', sourcePath: '/synthetic.jsonl', sourceHash: 'revision-1',
    originalCwd: '/synthetic/project', title: 'Contract check', createdAt: 100, updatedAt: 101,
    turns: [{ index: 0, timestamp: 100, userText: 'Only synthetic text', steps: [{ assistantText: 'Only synthetic reply', toolCalls: [], droppedThinkingCount: 0 }] }],
    compactions: [], changedFiles: [], droppedThinkingCount: 0, droppedSystemInjections: 0, warnings: [] };
}

test('repository declaration validates a stable identity and rejects incompatible policy', async () => {
  const contract = createSessionRepositoryContract('3d9a04d0-5b9e-4bca-9e0e-69f2d6b4f101', 1);
  assert.deepEqual(parseSessionRepositoryContract(contract), contract);
  assert.equal(parseSessionRepositoryContract({ ...contract, layout: 'sessions/v1' }), undefined);
  assert.equal(parseSessionRepositoryContract({ ...contract, policy: { ...contract.policy, visibility: 'public' } }), undefined);
  const root = await mkdtemp(join(tmpdir(), 'repository-contract-'));
  await writeRepositoryContract(root, contract);
  assert.deepEqual(await readRepositoryContract(root), contract);
  assert.deepEqual(await requireRepositoryContract(root), contract);
  await writeFile(join(root, SESSION_REPOSITORY_FILE), JSON.stringify({ ...contract, kind: 'other' }));
  assert.equal(await readRepositoryContract(root), undefined);
  await assert.rejects(requireRepositoryContract(root), /有效或兼容/);
});

test('GitHub discovery only reports private session-like repositories with a verified declaration', async () => {
  const marker = JSON.stringify(createSessionRepositoryContract('78b2a8d4-a03f-4c6b-bd7d-a7405b5edb1a', 1));
  const calls: string[][] = [];
  const run = async (args: readonly string[]) => {
    calls.push([...args]);
    const key = args.join(' ');
    if (key === 'api user') return JSON.stringify({ login: 'example' });
    if (key.startsWith('repo list')) return JSON.stringify([
      { nameWithOwner: 'example/agent-session-sync', url: 'https://github.com/example/agent-session-sync', isPrivate: true, name: 'agent-session-sync' },
      { nameWithOwner: 'example/random', url: 'https://github.com/example/random', isPrivate: true, name: 'random' },
      { nameWithOwner: 'example/public-sessions', url: 'https://github.com/example/public-sessions', isPrivate: false, name: 'public-sessions' },
    ]);
    if (key.includes('agent-session-sync/contents')) return JSON.stringify({ encoding: 'base64', content: Buffer.from(marker).toString('base64') });
    throw new Error('Missing marker');
  };
  const found = await discoverSessionRepositories(run);
  assert.equal(found.length, 1);
  assert.equal(found[0]!.marker, true);
  assert.equal(found[0]!.repositoryId, '78b2a8d4-a03f-4c6b-bd7d-a7405b5edb1a');
  assert.ok(calls.some(args => args.includes('repo')) && !calls.some(args => args.join(' ').includes('random/contents')));
});

test('two machines share an archive identity and a snapshot carries its provenance', async () => {
  const root = await mkdtemp(join(tmpdir(), 'repository-archive-'));
  const bare = join(root, 'archive.git'), a = join(root, 'machine-a'), b = join(root, 'machine-b');
  await mkdir(bare);
  await exec('git', ['init', '--bare', bare]);
  const initialized = await initializeSessionRepository(bare, a);
  const publisher = new GitRelayPublisher();
  const published = await publisher.publish(session(), { remoteUrl: bare, mirrorDir: a,
    machine: { id: 'machine-a', name: 'A' }, requirePrivateCheck: false,
    repositoryId: initialized.contract.repositoryId });
  assert.equal(published.repositoryId, initialized.contract.repositoryId);
  const stored = JSON.parse(await readFile(published.absolutePath, 'utf8')) as { repositoryId?: string };
  assert.equal(stored.repositoryId, initialized.contract.repositoryId);
  const commit = await findCommitForPath(a, published.relativePath);
  assert.ok(commit);
  const syncB = await exec('git', ['clone', bare, b]);
  assert.equal(syncB.stderr.includes('Cloning into'), true);
  assert.deepEqual(await requireRepositoryContract(b), initialized.contract);
  const adapter = new GitHubRepoAdapter();
  const detected = await adapter.detect([b]);
  assert.equal(detected.detected, true);
  const workspaces = await adapter.listWorkspaces(detected.roots);
  assert.ok(workspaces.length >= 1);
  const index = new IndexDb(':memory:');
  const record = index.recordImport({ sourceAgent: 'github-relay', sourceSessionId: 'live-contract',
    sourcePath: published.absolutePath, sourceHash: published.revisionHash!, dshSessionId: 'dsh-live',
    workspaceId: 'target', workspacePath: root, mode: 'full-fidelity',
    manifest: { sourceAgent: 'github-relay', sourceSessionId: 'live-contract', sourceHash: published.revisionHash!,
      mode: 'full-fidelity', totalTurns: 1, retainedTurns: 1, droppedTurns: 0, retainedToolCalls: 0,
      summarizedToolCalls: 0, synthesizedToolResults: 0, droppedThinkingCount: 0, droppedSystemInjections: 0,
      redactedSecretsCount: 0, compactionsIncluded: 0, estimatedTokens: 20, changedFiles: [], warnings: [] },
    repositoryId: initialized.contract.repositoryId, relativePath: published.relativePath,
    revisionHash: published.revisionHash, commitSha: commit });
  assert.equal(record.repositoryId, initialized.contract.repositoryId);
  assert.equal(record.commitSha, commit);
  index.close();
});
