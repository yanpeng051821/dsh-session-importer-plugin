import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { CanonicalSession, DshSessionEvent, DshSessionHeader } from '../src/ir/types.ts';
import {
  DEFAULT_MAX_TOOL_RESULT_CHARS,
  buildSessionFileName,
  computeProjectKey,
  normalizeGitRemote,
  sanitizeSessionForRelay,
} from '../src/relay/format.ts';
import { ensureMirrorRepo, parseGithubRepoSlug } from '../src/relay/git-ops.ts';
import { initializeSessionRepository } from '../src/relay/git-ops.ts';
import { readRepositoryContract, SESSION_REPOSITORY_FILE } from '../src/relay/repository-contract.ts';
import { GitRelayPublisher } from '../src/relay/git-publisher.ts';
import { GitHubRepoAdapter } from '../src/adapters/github-relay.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { IndexDb } from '../src/index-db.ts';
import { computeContentHash } from '../src/ir/normalize.ts';
import {
  SessionImporterService,
  type DshSessionPersistence,
  type DshWorkspace,
  type DshWorkspaceRegistry,
} from '../src/importer.ts';

const execFileAsync = promisify(execFile);

function makeSampleSession(overrides: Partial<CanonicalSession> = {}): CanonicalSession {
  const bigOutput = 'x'.repeat(DEFAULT_MAX_TOOL_RESULT_CHARS + 500);
  return {
    sourceAgent: 'claude-code',
    sourceSessionId: 'sess-relay-001',
    sourcePath: '/tmp/fake/claude/sess-relay-001.jsonl',
    sourceHash: 'deadbeef',
    title: 'Fix auth Bearer sk-live-secret1234567890abcdef',
    originalCwd: '/tmp/project-alpha',
    createdAt: Date.UTC(2026, 10, 26, 12, 0, 0),
    updatedAt: Date.UTC(2026, 10, 26, 12, 5, 0),
    turns: [
      {
        index: 0,
        timestamp: Date.UTC(2026, 10, 26, 12, 0, 0),
        userText: 'Deploy with SSHPASS=supersecretpass and Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
        steps: [
          {
            assistantText: 'Running command with api_key=sk-proj-1234567890abcdefghijklmnop',
            toolCalls: [
              {
                callId: 'call-1',
                name: 'bash',
                argumentsJson: JSON.stringify({ cmd: 'curl -H "Authorization: Bearer tok_secret_9876543210"' }),
                resultText: bigOutput,
                isError: false,
              },
            ],
            droppedThinkingCount: 1,
          },
        ],
      },
    ],
    compactions: [
      {
        timestamp: Date.UTC(2026, 10, 26, 12, 3, 0),
        summaryText: 'Summary with https://alice:hunter2@internal.example.com/repo.git',
        beforeTurnIndex: 1,
      },
    ],
    changedFiles: ['src/auth.ts'],
    droppedThinkingCount: 1,
    droppedSystemInjections: 0,
    warnings: [],
    ...overrides,
  };
}

class MemoryDshHarness {
  readonly stored = new Map<string, { header: DshSessionHeader; events: DshSessionEvent[] }>();
  readonly workspaces: Array<{ id: string; path: string; title: string; sessionIds: string[] }> = [];

  readonly persistence: DshSessionPersistence = {
    create: async (header) => {
      const buffer: DshSessionEvent[] = [];
      return {
        append: async (events) => {
          buffer.push(...events);
        },
        flush: async () => {
          this.stored.set(header.id, {
            header: structuredClone(header),
            events: structuredClone(buffer),
          });
        },
        close: async () => {},
      };
    },
    open: async (sessionId) => {
      const entry = this.stored.get(sessionId);
      if (!entry) throw new Error(`Session not found: ${sessionId}`);
      return {
        read: async () => ({
          header: structuredClone(entry.header),
          events: structuredClone(entry.events),
        }),
        close: async () => {},
      };
    },
  };

  readonly workspaceRegistry: DshWorkspaceRegistry = {
    list: async () => this.workspaces.map((w) => this.wrap(w)),
    create: async (dir, title) => {
      const canonical = await realpath(dir);
      const record = {
        id: `ws-${this.workspaces.length + 1}`,
        path: canonical,
        title: title ?? canonical.split('/').at(-1) ?? canonical,
        sessionIds: [] as string[],
      };
      this.workspaces.push(record);
      return this.wrap(record);
    },
  };

  private wrap(record: { id: string; path: string; title: string; sessionIds: string[] }): DshWorkspace {
    return {
      id: record.id,
      path: record.path,
      title: record.title,
      get sessionIds() {
        return [...record.sessionIds];
      },
      attachSession: async (sessionId) => {
        const stored = this.stored.get(sessionId);
        if (!stored) throw new Error(`Cannot attach missing session ${sessionId}`);
        const headerCwd = await realpath(stored.header.cwd);
        if (headerCwd !== record.path) {
          throw new Error(`Header cwd mismatch: ${headerCwd} !== ${record.path}`);
        }
        record.sessionIds.unshift(sessionId);
      },
    };
  }
}

test('format.ts: SSH and HTTPS remotes normalize to identical projectKey', () => {
  const ssh = 'git@github.com:MyOrg/Reading-List.git';
  const https = 'https://github.com/myorg/reading-list.git';
  const httpsNoGit = 'https://github.com/myorg/reading-list/';

  assert.equal(normalizeGitRemote(ssh), 'github.com/myorg/reading-list');
  assert.equal(normalizeGitRemote(https), 'github.com/myorg/reading-list');
  assert.equal(normalizeGitRemote(httpsNoGit), 'github.com/myorg/reading-list');

  const keyA = computeProjectKey('reading-list', ssh, '/Users/alice/work/repo');
  const keyB = computeProjectKey('reading-list', https, '/home/bob/dev/repo');
  assert.equal(keyA, keyB);
  assert.match(keyA, /^reading-list--[0-9a-f]{6}$/);

  assert.equal(parseGithubRepoSlug(ssh), 'myorg/reading-list');
  assert.equal(parseGithubRepoSlug('/tmp/local-bare-repo.git'), undefined);
});

test('format.ts: sanitizeSessionForRelay redacts secrets and truncates oversized tool_result', () => {
  const sample = makeSampleSession();
  const res = sanitizeSessionForRelay(sample, {
    repoRemote: 'git@github.com:MyOrg/Project-Alpha.git',
  });

  assert.ok(res.redactedSecretsCount >= 4, `expected >=4 redacted secrets, got ${res.redactedSecretsCount}`);
  assert.equal(res.truncatedToolResultsCount, 1);

  const serialized = JSON.stringify(res.document);
  assert.ok(!serialized.includes('supersecretpass'), 'SSHPASS must be redacted');
  assert.ok(!serialized.includes('eyJhbGciOiJIUzI1NiJ9'), 'Bearer JWT must be redacted');
  assert.ok(!serialized.includes('sk-proj-1234567890'), 'API key must be redacted');
  assert.ok(!serialized.includes('hunter2'), 'URL password must be redacted');

  const toolResult = res.document.session.turns[0]!.steps[0]!.toolCalls[0]!.resultText ?? '';
  assert.ok(toolResult.includes('[truncated 500 chars for Git relay]'));
  assert.ok(toolResult.length < DEFAULT_MAX_TOOL_RESULT_CHARS + 100);

  const fileName = buildSessionFileName(sample.createdAt, 'Fix Auth Flow', sample.sourceSessionId);
  assert.equal(fileName, '2026-11-26_fix-auth-flow__sess-relay-001.canonical.json');
});

test('GitHub Relay end-to-end: Device A publishes -> Device B pulls, discovers, imports to DSH v4 -> Device A updates in place', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-relay-e2e-'));
  const bareRepo = join(tmp, 'relay-remote.git');
  const deviceAMirror = join(tmp, 'device-a-mirror');
  const deviceBMirror = join(tmp, 'device-b-mirror');
  const deviceAWorktree = join(tmp, 'device-a-project');
  const deviceBTargetDir = join(tmp, 'device-b-project');

  await mkdir(bareRepo, { recursive: true });
  await mkdir(deviceAWorktree, { recursive: true });
  await mkdir(deviceBTargetDir, { recursive: true });

  const indexDb = new IndexDb(join(tmp, 'index.sqlite'));

  try {
    await execFileAsync('git', ['init', '--bare', bareRepo]);
    const initialized = await initializeSessionRepository(bareRepo, deviceAMirror);
    assert.ok(initialized.contract.repositoryId);
    assert.equal((await readRepositoryContract(deviceAMirror))?.repositoryId, initialized.contract.repositoryId);

    await execFileAsync('git', ['init', deviceAWorktree]);
    await execFileAsync('git', [
      '-C',
      deviceAWorktree,
      'remote',
      'add',
      'origin',
      'git@github.com:DemoOrg/Relay-App.git',
    ]);

    const savedCfg = indexDb.saveRelayConfig({
      remoteUrl: bareRepo,
      mirrorDir: deviceBMirror,
      requirePrivateCheck: true,
    });
    assert.equal(savedCfg.remoteUrl, bareRepo);
    assert.deepEqual(indexDb.getRelayConfig(), savedCfg);

    const publisher = new GitRelayPublisher();
    const sessionV1 = makeSampleSession({
      originalCwd: deviceAWorktree,
      title: 'Implement OAuth login',
    });

    const contract = await readRepositoryContract(deviceAMirror);
    const reviewed = sanitizeSessionForRelay(sessionV1, {
      repoRemote: 'git@github.com:DemoOrg/Relay-App.git',
      publishedAt: Date.UTC(2026, 10, 28),
      repositoryId: contract!.repositoryId,
    }).document;
    const reviewedOptions = {
      reviewedDocumentHash: computeContentHash(JSON.stringify(reviewed)),
      publishedAt: reviewed.publishedAt,
    };
    await assert.rejects(publisher.publish({ ...sessionV1, changedFiles: ['unreviewed.ts'] }, {
      remoteUrl: bareRepo,
      mirrorDir: deviceAMirror,
      ...reviewedOptions,
    }), /content or workspace origin changed after preview/);
    assert.ok(await stat(join(deviceAMirror, SESSION_REPOSITORY_FILE)));

    const pub1 = await publisher.publish(sessionV1, {
      remoteUrl: bareRepo,
      mirrorDir: deviceAMirror,
      requirePrivateCheck: true,
      repositoryId: initialized.contract.repositoryId,
      ...reviewedOptions,
    });
    assert.deepEqual(JSON.parse(await readFile(pub1.absolutePath, 'utf8')), reviewed);

    assert.equal(pub1.committed, true);
    assert.equal(pub1.pushed, true);
    assert.equal(pub1.updatedInPlace, false);
    assert.equal(pub1.product, 'claude-code');
    assert.equal(pub1.projectName, 'relay-app');
    assert.equal(pub1.repoRemote, 'github.com/demoorg/relay-app');
    assert.match(
      pub1.relativePath,
      /^sessions\/claude-code\/relay-app--[0-9a-f]{6}\/2026-11-26_implement-oauth-login__sess-relay-001\.canonical\.json$/,
    );
    assert.ok(pub1.redactedSecretsCount > 0);
    assert.equal(pub1.truncatedToolResultsCount, 1);

    const syncB1 = await ensureMirrorRepo(bareRepo, deviceBMirror);
    assert.equal(syncB1.cloned, true);
    assert.equal(syncB1.emptyRemote, false);
    assert.equal(syncB1.repositoryId, initialized.contract.repositoryId);

    const adapter = new GitHubRepoAdapter();
    const detectB = await adapter.detect([deviceBMirror]);
    assert.equal(detectB.detected, true);
    assert.equal(detectB.agentId, 'github-relay');

    const workspacesB = await adapter.listWorkspaces(detectB.roots);
    assert.ok(workspacesB.length >= 1);
    assert.equal(workspacesB[0]!.displayName, 'claude-code / relay-app');
    assert.equal(workspacesB[0]!.sessionCount, 1);

    const sessionsB = await adapter.listSessions(workspacesB[0]!);
    assert.equal(sessionsB.length, 1);
    assert.equal(sessionsB[0]!.sessionId, 'sess-relay-001');
    assert.equal(sessionsB[0]!.title, 'Implement OAuth login');

    const harness = new MemoryDshHarness();
    const registry = new AdapterRegistry();
    const importer = new SessionImporterService(registry, indexDb, {
      workspaceRegistry: harness.workspaceRegistry,
      sessionPersistence: harness.persistence,
    });

    const importRes = await importer.importSession({
      ref: {
        agentId: 'github-relay',
        sessionId: sessionsB[0]!.sessionId,
        sourcePath: sessionsB[0]!.sourcePath,
        workspacePath: sessionsB[0]!.workspacePath,
      },
      target: { kind: 'new-workspace', targetDir: deviceBTargetDir, title: 'Relay App on B' },
      mode: 'full-fidelity',
    });

    assert.equal(importRes.status, 'imported');
    assert.equal(harness.workspaces.length, 1);
    assert.deepEqual(harness.workspaces[0]!.sessionIds, [importRes.dshSessionId]);
    assert.equal(importRes.manifest.retainedTurns, 1);
    assert.equal(importRes.manifest.retainedToolCalls, 1);

    const sessionV2: CanonicalSession = {
      ...sessionV1,
      title: 'Implement OAuth login and refresh tokens',
      updatedAt: Date.UTC(2026, 10, 26, 12, 30, 0),
      turns: [
        ...sessionV1.turns,
        {
          index: 1,
          timestamp: Date.UTC(2026, 10, 26, 12, 25, 0),
          userText: 'Now add token refresh logic.',
          steps: [
            {
              assistantText: 'Added refresh token rotation in src/auth.ts.',
              toolCalls: [],
              droppedThinkingCount: 0,
            },
          ],
        },
      ],
    };

    const pub2 = await publisher.publish(sessionV2, {
      remoteUrl: bareRepo,
      mirrorDir: deviceAMirror,
      repositoryId: initialized.contract.repositoryId,
    });

    assert.equal(pub2.updatedInPlace, true);
    assert.equal(pub2.relativePath, pub1.relativePath);
    assert.equal(pub2.committed, true);
    assert.equal(pub2.pushed, true);

    const projectDirA = dirname(pub2.absolutePath);
    const filesA = (await readdir(projectDirA)).filter((f) => f.endsWith('.canonical.json'));
    assert.equal(filesA.length, 1);

    const syncB2 = await ensureMirrorRepo(bareRepo, deviceBMirror);
    assert.equal(syncB2.updated, true);

    const sessionsBAfter = await adapter.listSessions(workspacesB[0]!);
    assert.equal(sessionsBAfter.length, 1);
    assert.equal(sessionsBAfter[0]!.estimatedTurns, 2);

    const canonicalAfter = await adapter.readSession({
      agentId: 'github-relay',
      sessionId: sessionsBAfter[0]!.sessionId,
      sourcePath: sessionsBAfter[0]!.sourcePath,
    });
    assert.equal(canonicalAfter.turns.length, 2);
    assert.equal(canonicalAfter.turns[1]!.userText, 'Now add token refresh logic.');
  } finally {
    indexDb.close();
    await rm(tmp, { recursive: true, force: true });
  }
});
