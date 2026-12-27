import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import type { CanonicalSession, DshSessionEvent, DshSessionHeader } from '../src/ir/types.ts';
import { sanitizeSessionForRelay, relaySessionDirectory } from '../src/relay/format.ts';
import { GitRelayPublisher } from '../src/relay/git-publisher.ts';
import { ensureMirrorRepo, withMirrorLock } from '../src/relay/git-ops.ts';
import { initializeSessionRepository } from '../src/relay/git-ops.ts';
import { readSnapshot, writeSnapshot } from '../src/relay/snapshot-store.ts';
import { GitHubRepoAdapter } from '../src/adapters/github-relay.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { IndexDb } from '../src/index-db.ts';
import { SessionImporterService } from '../src/importer.ts';

const exec = promisify(execFile);
const machine = { id: 'machine-a', name: 'Laptop A' };
function session(version = 1): CanonicalSession {
  return { sourceAgent: 'codex', sourceSessionId: 'same-id', sourcePath: '/synthetic.jsonl', sourceHash: String(version),
    originalCwd: '/synthetic/project', title: 'Synthetic session', createdAt: 100, updatedAt: 100 + version,
    turns: [{ index: 0, timestamp: 100, userText: `Question ${version}`, steps: [{ assistantText: `Answer ${version}`, toolCalls: [], droppedThinkingCount: 0 }] }],
    compactions: [], changedFiles: [], droppedThinkingCount: 0, droppedSystemInjections: 0, warnings: [] };
}

test('relay workspace labels preserve project identity without parsing names or exposing internal machine IDs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'shared-projects-'));
  try {
    const adapter = new GitHubRepoAdapter();
    const device = { id: 'private-device-id', name: 'Team / Laptop' };
    assert.equal(sanitizeSessionForRelay(session(), { machine: device }).document.publisherHost, device.name);
    const snapshot = sanitizeSessionForRelay(session(), { machine: device, publisherHost: 'private-host' }).document;
    await writeSnapshot(root, snapshot, null);
    const legacyDir = join(root, 'sessions', 'codex', 'legacy');
    await mkdir(legacyDir, { recursive: true });
    const legacy = sanitizeSessionForRelay(session(), { publisherHost: 'Desktop' }).document;
    await writeFile(join(legacyDir, 'one.canonical.json'), JSON.stringify(legacy));
    const entries = await adapter.listWorkspaces([root]);
    assert.equal(entries.length, 2);
    const current = entries.find(w => w.id === join(root, dirname(relaySessionDirectory(snapshot))))!;
    assert.equal(current.displayName, 'Team / Laptop / codex / project');
    assert.equal(current.projectName, 'project');
    assert.equal(current.machine, 'Team / Laptop');
    assert.equal(current.originalAgent, 'codex');
    const previous = entries.find(w => w.id === legacyDir)!;
    assert.equal(previous.displayName, 'codex / project');
    assert.equal(previous.projectName, 'project');
    assert.equal(previous.machine, 'Desktop');
    assert.equal(previous.originalAgent, 'codex');
    await writeFile(join(legacyDir, 'two.canonical.json'), JSON.stringify({ ...legacy, publisherHost: 'Other' }));
    const mixed = (await adapter.listWorkspaces([root])).find(w => w.id === legacyDir)!;
    assert.equal(mixed.machine, undefined);
    assert.equal(mixed.sessionCount, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('shared imports use only the session’s own working directory, never the mirror or another session’s path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'shared-cwd-'));
  try {
    const adapter = new GitHubRepoAdapter();
    const withoutCwd = { ...session(2), originalCwd: undefined, sourceSessionId: 'no-cwd' };
    const snapshot = sanitizeSessionForRelay(withoutCwd, { machine }).document;
    await writeSnapshot(root, snapshot, null);
    const current = sanitizeSessionForRelay(session(), { machine }).document;
    await writeSnapshot(root, current, null);
    const legacyDir = join(root, 'sessions', 'codex', 'legacy');
    await mkdir(legacyDir, { recursive: true });
    for (const source of [session(), withoutCwd]) {
      const legacy = sanitizeSessionForRelay(source, {}).document;
      await writeFile(join(legacyDir, source.sourceSessionId + '.canonical.json'), JSON.stringify(legacy));
    }

    const projects = await adapter.listWorkspaces([root]);
    const rows = (await Promise.all(projects.map(project => adapter.listSessions(project)))).flat();
    assert.equal(rows.length, 4);
    for (const row of rows) {
      assert.equal(row.workspacePath, row.sessionId === 'no-cwd' ? undefined : session().originalCwd);
    }
    const head = rows.find(row => row.sourcePath === join(root, relaySessionDirectory(snapshot), 'head.json'))!;
    const restored = await adapter.readSession(head);
    assert.equal(restored.originalCwd, undefined);
    assert.equal(restored.sourceHash, snapshot.revisionHash);
    assert.deepEqual(restored.lineage, snapshot.lineage);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('v2 groups lineage heads within a device, agent and project only, preserving individual import references', async () => {
  const root = await mkdtemp(join(tmpdir(), 'shared-heads-'));
  try {
    const adapter = new GitHubRepoAdapter();
    const id = '11111111-1111-1111-1111-111111111111';
    const first = { ...session(), title: id, sourceSessionId: id, turns: [
      { ...session().turns[0]!, userText: '排查 password=SHOULD_NOT_LEAK 超时' },
    ] };
    const one = sanitizeSessionForRelay(first, { machine }).document;
    const two = sanitizeSessionForRelay({ ...session(2), sourceSessionId: 'second' }, { machine }).document;
    const third = sanitizeSessionForRelay({ ...session(3), sourceSessionId: 'third', title: '', turns: [] }, { machine }).document;
    for (const doc of [one, two, third,
      sanitizeSessionForRelay({ ...session(), originalCwd: '/another/project' }, { machine }).document,
      sanitizeSessionForRelay({ ...session(), sourceAgent: 'claude-code' }, { machine }).document,
      sanitizeSessionForRelay(session(), { machine: { ...machine, id: 'other-device' } }).document,
    ]) await writeSnapshot(root, doc, null);
    const entries = await adapter.listWorkspaces([root, root]);
    assert.equal(entries.length, 4);
    assert.deepEqual(entries.map(w => w.sessionCount), [3, 1, 1, 1]);
    const ws = entries[0]!;
    assert.equal(ws.id, join(root, dirname(relaySessionDirectory(one))));
    assert.equal(ws.sourceRoot, ws.id);
    assert.equal(ws.lastActiveAt, 103);
    const rows = await adapter.listSessions(ws);
    assert.deepEqual(rows.map(s => s.sessionId), ['third', 'second', id]);
    assert.deepEqual(rows.map(s => s.title), ['未命名会话', 'Synthetic session', '排查 password=[REDACTED] 超时']);
    assert.deepEqual(rows.map(s => s.revisionHash), [third.revisionHash, two.revisionHash, one.revisionHash]);
    assert.equal(rows[2]!.sourcePath, join(root, relaySessionDirectory(one), 'head.json'));
    assert.equal((await adapter.readSession(rows[2]!)).title, id);
    assert.doesNotMatch(JSON.stringify(rows), /SHOULD_NOT_LEAK/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('immutable snapshots, machine isolation, integrity and stale head rejection', async () => {
  const root = await mkdtemp(join(tmpdir(), 'snapshot-store-'));
  try {
    const v1 = sanitizeSessionForRelay(session(), { machine, publishedAt: 200 }).document;
    const v2 = sanitizeSessionForRelay(session(2), { machine, publishedAt: 300 }).document;
    const first = await writeSnapshot(root, v1, null);
    const bytes = await readFile(join(root, first.revisionPath));
    await assert.rejects(writeSnapshot(root, v2, null), /newer revision/);
    const second = await writeSnapshot(root, v2, v1.revisionHash!);
    assert.equal(second.previousRevisionHash, v1.revisionHash);
    assert.deepEqual(await readFile(join(root, first.revisionPath)), bytes);
    assert.equal((await readdir(dirname(join(root, first.revisionPath)))).length, 2);
    assert.equal((await writeSnapshot(root, v2, v1.revisionHash!)).unchanged, true);
    const other = sanitizeSessionForRelay(session(), { machine: { id: 'machine-b', name: 'B' } }).document;
    assert.notEqual(relaySessionDirectory(other), relaySessionDirectory(v1));
    assert.notEqual(other.lineage!.id, v1.lineage!.id);
    await writeSnapshot(root, other, null);
    const mismatched = sanitizeSessionForRelay(session(4), { machine }).document;
    await assert.rejects(writeSnapshot(root, { ...mismatched, session: { ...mismatched.session, sourceHash: 'wrong' } }, v2.revisionHash!), /revision hash/);
    assert.equal((await readSnapshot(root, relaySessionDirectory(v2)))!.revisionHash, v2.revisionHash);
    await writeFile(join(root, second.revisionPath), JSON.stringify({ ...v2, session: { ...v2.session, title: 'tampered' } }));
    await assert.rejects(readSnapshot(root, relaySessionDirectory(v2)), /integrity mismatch/);
    const unsafe = join(root, 'sessions', 'machine-c');
    await symlink(tmpdir(), unsafe);
    const symlinked = sanitizeSessionForRelay(session(), { machine: { id: 'machine-c', name: 'C' } }).document;
    await assert.rejects(writeSnapshot(root, symlinked, null), /symbolic links/);
    const rootLink = `${root}-link`;
    await symlink(root, rootLink);
    try { await assert.rejects(readSnapshot(rootLink, relaySessionDirectory(other)), /symbolic links/); }
    finally { await rm(rootLink); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('two local devices publish v2 snapshots, detect stale updates, fork and import without rewriting DSH', async () => {
  const root = await mkdtemp(join(tmpdir(), 'snapshot-relay-'));
  const remote = join(root, 'private-test.git'), a = join(root, 'a'), b = join(root, 'b');
  const index = new IndexDb(join(root, 'index.sqlite'));
  try {
    await exec('git', ['init', '--bare', remote]);
    const archive = await initializeSessionRepository(remote, a);
    const publisher = new GitRelayPublisher();
    const one = await publisher.publish(session(), { remoteUrl: remote, mirrorDir: a, machine, requirePrivateCheck: false, repositoryId: archive.contract.repositoryId });
    assert.equal(one.repositoryId, archive.contract.repositoryId);
    assert.match(one.relativePath, /^sessions\/machine-a\/codex\/[^/]+\/[a-f0-9]{64}\/revisions\/[a-f0-9]{64}\.canonical.json$/);
    await ensureMirrorRepo(remote, b);
    const adapter = new GitHubRepoAdapter();
    const workspaces = await adapter.listWorkspaces([b]);
    assert.equal(workspaces.length, 1);
    const listed = await adapter.listSessions(workspaces[0]!);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.machine, machine.name);
    const stored = new Map<string, { header: DshSessionHeader; events: DshSessionEvent[] }>();
    const service = new SessionImporterService(new AdapterRegistry(), index, {
      workspaceRegistry: { list: () => [{ id: 'target', path: root, title: 'target', sessionIds: [...stored.keys()], attachSession: async () => {} }], create: async () => { throw new Error('unexpected'); } },
      sessionPersistence: { create: async header => { const events: DshSessionEvent[] = []; return { append: async value => { events.push(...structuredClone(value)); }, flush: async () => { stored.set(header.id, { header, events }); }, close: async () => {} }; },
        open: async id => ({ read: async () => structuredClone(stored.get(id)!), close: async () => {} }) },
    });
    const ref = { agentId: 'github-relay', sessionId: listed[0]!.sessionId, sourcePath: listed[0]!.sourcePath };
    const firstImport = await service.importSession({ ref, target: { kind: 'existing-workspace', workspaceId: 'target' } });
    const oldDsh = structuredClone(stored.get(firstImport.dshSessionId));
    const two = await publisher.publish(session(2), { remoteUrl: remote, mirrorDir: a, machine, expectedHeadHash: one.revisionHash!, requirePrivateCheck: false, repositoryId: archive.contract.repositoryId });
    await assert.rejects(publisher.publish(session(3), { remoteUrl: remote, mirrorDir: b, machine, expectedHeadHash: one.revisionHash!, requirePrivateCheck: false, repositoryId: archive.contract.repositoryId }), /newer revision/);
    await ensureMirrorRepo(remote, b);
    await assert.rejects(service.importSession({ ref, target: { kind: 'existing-workspace', workspaceId: 'target' }, expectedSourceHash: one.revisionHash! }), /changed after preview/);
    assert.equal(stored.size, 1);
    const newImport = await service.importSession({ ref, target: { kind: 'existing-workspace', workspaceId: 'target' } });
    assert.notEqual(newImport.dshSessionId, firstImport.dshSessionId);
    assert.deepEqual(stored.get(firstImport.dshSessionId), oldDsh);
    const repeated = await service.importSession({ ref, target: { kind: 'existing-workspace', workspaceId: 'target' } });
    assert.equal(repeated.status, 'skipped');
    const fork = { id: 'independent-fork', originMachine: 'machine-b', originAgent: 'codex', originSessionId: 'same-id', parentId: listed[0]!.lineage!.id, baseHash: two.revisionHash! };
    await publisher.publish(session(2), { remoteUrl: remote, mirrorDir: b, machine: { id: 'machine-b', name: 'B' }, lineage: fork, requirePrivateCheck: false, repositoryId: archive.contract.repositoryId });
    assert.equal((await adapter.listWorkspaces([b])).length, 2);
    await withMirrorLock(a, async () => { await assert.rejects(withMirrorLock(a, async () => {}), /busy/); });
    await writeFile(join(a, 'uncommitted.txt'), 'user work');
    await assert.rejects(ensureMirrorRepo(remote, a), /uncommitted changes/);
    assert.equal(await readFile(join(a, 'uncommitted.txt'), 'utf8'), 'user work');
  } finally { index.close(); await rm(root, { recursive: true, force: true }); }
});
