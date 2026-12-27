import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, copyFile, mkdir, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DshSessionEvent, DshSessionHeader } from '../src/ir/types.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { IndexDb } from '../src/index-db.ts';
import {
  SessionImporterService,
  type DshSessionPersistence,
  type DshWorkspace,
  type DshWorkspaceRegistry,
} from '../src/importer.ts';
import { computeFileHash } from '../src/ir/normalize.ts';

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

class MemoryDshHarness {
  readonly stored = new Map<string, { header: DshSessionHeader; events: DshSessionEvent[] }>();
  readonly workspaces: Array<{
    id: string;
    path: string;
    title: string;
    sessionIds: string[];
  }> = [];
  corruptNextReadBack = false;

  readonly persistence: DshSessionPersistence = {
    create: async (header) => {
      const buffer: DshSessionEvent[] = [];
      let flushed = false;
      return {
        append: async (events) => {
          buffer.push(...events);
        },
        flush: async () => {
          flushed = true;
          this.stored.set(header.id, {
            header: structuredClone(header),
            events: structuredClone(buffer),
          });
        },
        close: async () => {
          if (!flushed) {
            this.stored.set(header.id, {
              header: structuredClone(header),
              events: structuredClone(buffer),
            });
          }
        },
      };
    },
    open: async (sessionId, _mode) => {
      const entry = this.stored.get(sessionId);
      if (!entry) throw new Error(`Session not found: ${sessionId}`);
      return {
        read: async () => {
          const events = structuredClone(entry.events);
          if (this.corruptNextReadBack) {
            this.corruptNextReadBack = false;
            events.pop(); // simulate truncated disk read-back
          }
          return { header: structuredClone(entry.header), events };
        },
        close: async () => {},
      };
    },
  };

  readonly workspaceRegistry: DshWorkspaceRegistry = {
    list: async () => this.workspaces.map((w) => this.wrapWorkspace(w)),
    create: async (dir, title) => {
      const canonical = await realpath(dir);
      const record = {
        id: `ws-${this.workspaces.length + 1}`,
        path: canonical,
        title: title ?? canonical.split('/').at(-1) ?? canonical,
        sessionIds: [] as string[],
      };
      this.workspaces.push(record);
      return this.wrapWorkspace(record);
    },
  };

  private wrapWorkspace(record: {
    id: string;
    path: string;
    title: string;
    sessionIds: string[];
  }): DshWorkspace {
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
          throw new Error(`Header cwd "${headerCwd}" does not match workspace "${record.path}"`);
        }
        record.sessionIds.unshift(sessionId);
      },
    };
  }
}

test('SessionImporterService end-to-end: preview, import to new & existing workspace, dedup/fork, idempotency, and read-back rollback', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-imp-e2e-'));
  const targetDir = join(tmp, 'workspace-a');
  await mkdir(targetDir, { recursive: true });
  const sourceFile = join(tmp, 'claude-sess-001.jsonl');
  await copyFile(join(fixturesDir, 'claude-sample.jsonl'), sourceFile);

  const beforeStat = await stat(sourceFile);
  const beforeHash = await computeFileHash(sourceFile);

  const harness = new MemoryDshHarness();
  const indexDb = new IndexDb(join(tmp, 'index.sqlite'));
  const registry = new AdapterRegistry();
  const service = new SessionImporterService(registry, indexDb, {
    workspaceRegistry: harness.workspaceRegistry,
    sessionPersistence: harness.persistence,
  });

  try {
    const ref = {
      agentId: 'claude-code',
      sessionId: 'claude-sess-001',
      sourcePath: sourceFile,
      workspacePath: targetDir,
    };

    // 1. Preview (dry-run: writes nothing)
    const preview = await service.preview({ ref, mode: 'resume-lite', redactSecrets: true });
    assert.equal(preview.manifest.retainedTurns, 2);
    assert.equal(preview.existingImport, undefined);
    assert.equal(harness.stored.size, 0);

    // 2. Import into a new workspace
    const res1 = await service.importSession({
      ref,
      target: { kind: 'new-workspace', targetDir, title: 'Demo Project' },
      mode: 'resume-lite',
      requestId: 'req-001',
    });
    assert.equal(res1.status, 'imported');
    assert.equal(harness.workspaces.length, 1);
    assert.deepEqual(harness.workspaces[0]!.sessionIds, [res1.dshSessionId]);

    // 3. Idempotent replay with same requestId
    const replay = await service.importSession({
      ref,
      mode: 'resume-lite',
      target: { kind: 'existing-workspace', workspaceId: res1.workspaceId },
      requestId: 'req-001',
    });
    assert.equal(replay.status, 'idempotent-replay');
    assert.equal(replay.dshSessionId, res1.dshSessionId);

    assert.equal((await service.preview({ ref, mode: 'full-fidelity' })).existingImport?.sameSource, true);
    // 4. Duplicate import with default conflictStrategy='skip'
    const skipped = await service.importSession({
      ref,
      mode: 'resume-lite',
      target: { kind: 'existing-workspace', workspaceId: res1.workspaceId },
    });
    assert.equal(skipped.status, 'skipped');
    assert.equal(skipped.dshSessionId, res1.dshSessionId);

    // 5. Duplicate import with conflictStrategy='fork' in full-fidelity mode
    const forked = await service.importSession({
      ref,
      target: { kind: 'existing-workspace', workspaceId: res1.workspaceId },
      mode: 'full-fidelity',
      conflictStrategy: 'fork',
    });
    assert.equal(forked.status, 'imported');
    assert.notEqual(forked.dshSessionId, res1.dshSessionId);
    assert.equal(harness.workspaces[0]!.sessionIds.length, 2);

    // 6. Missing directory fails cleanly without creating workspace
    await assert.rejects(
      () =>
        service.importSession({
          ref,
          target: { kind: 'new-workspace', targetDir: join(tmp, 'does-not-exist') },
          conflictStrategy: 'fork',
        }),
      /does not exist on disk/,
    );

    // 7. Read-back corruption prevents workspace attachment and index recording
    harness.corruptNextReadBack = true;
    const countBeforeCorrupt = harness.workspaces[0]!.sessionIds.length;
    const importsBeforeCorrupt = indexDb.listImports();
    await assert.rejects(
      () =>
        service.importSession({
          ref,
          target: { kind: 'existing-workspace', workspaceId: res1.workspaceId },
          conflictStrategy: 'fork',
        }),
      /Read-back event count mismatch/,
    );
    assert.equal(harness.workspaces[0]!.sessionIds.length, countBeforeCorrupt);
    assert.deepEqual(indexDb.listImports(), importsBeforeCorrupt);

    // 8. Source file strictly untouched
    const afterStat = await stat(sourceFile);
    const afterHash = await computeFileHash(sourceFile);
    assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
    assert.equal(afterHash, beforeHash);

    // A later update to this temporary fixture must not offer reuse as if current.
    await appendFile(sourceFile, '\n' + JSON.stringify({type:'user', sessionId:ref.sessionId,
      uuid:'test-followup', timestamp:'2026-12-24T08:30:00Z',message:{role:'user',content:'Updated request'}}) + '\n');
    const update = await service.preview({ref, mode:'full-fidelity'});
    assert.equal(update.existingImport?.sameSource, false);
    assert.deepEqual(indexDb.listImports(),importsBeforeCorrupt);
  } finally {
    indexDb.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('the relay mirror is not a destination for new or existing workspaces', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'mirror-target-'));
  const mirrorDir = join(tmp, 'custom-mirror');
  const targetDir = join(mirrorDir, 'sessions', 'device', 'project');
  await mkdir(targetDir, { recursive: true });
  const db = new IndexDb(join(tmp, 'index.sqlite'));
  t.after(async () => { db.close(); await rm(tmp, { recursive: true, force: true }); });
  db.saveRelayConfig({ mirrorDir, remoteUrl: 'https://github.com/example/private.git' });
  const h = new MemoryDshHarness();
  const service = new SessionImporterService(new AdapterRegistry(), db,
    { workspaceRegistry: h.workspaceRegistry, sessionPersistence: h.persistence });
  const ws = await h.workspaceRegistry.create(targetDir);
  const ref = { agentId: 'claude-code', sessionId: 'claude-sess-001', sourcePath: join(fixturesDir, 'claude-sample.jsonl') };
  for (const target of [{ kind:'new-workspace', targetDir }, { kind:'existing-workspace', workspaceId:ws.id }] as const) {
    await assert.rejects(service.importSession({ ref, target, mode:'full-fidelity' }), /同步仓库以外/);
  }
  assert.equal(h.workspaces.length, 1);
  assert.equal(h.stored.size, 0);
  const sibling = mirrorDir + '-local';
  await mkdir(sibling);
  assert.equal((await service.importSession({ ref, mode:'full-fidelity', target:{ kind:'new-workspace', targetDir:sibling } })).status, 'imported');
});
