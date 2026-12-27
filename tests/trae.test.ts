import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { TraeAdapter } from '../src/adapters/trae.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

test('TRAE IDE imports a selected conversation from a read-only WAL snapshot', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'trae-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const user = join(root, 'User'), dir = join(user, 'workspaceStorage', 'hash');
  const cwd = join(root, 'project with spaces'), path = join(dir, 'state.vscdb');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'workspace.json'), JSON.stringify({ folder: pathToFileURL(cwd).href }));
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE ItemTable(key TEXT PRIMARY KEY,value BLOB)');
    const put = db.prepare('INSERT OR REPLACE INTO ItemTable VALUES(?,?)');
    const a = { sessionId: 'alpha', messages: [
      { role: 'assistant', content: 'PRIVATE_ORPHAN' },
      { role: 'user', content: 'First prompt', timestamp: 1700000000 },
      { role: 'assistant', content: '', agentTaskContent: { content: 'Visible answer', guideline: { planItems: [{ content: 'PRIVATE_PLAN' }] } } },
      { role: 'user', content: 'PRIVATE_HIDDEN', hidden: true },
      { role: 'system', content: 'PRIVATE_SYSTEM' },
      { role: 'user', content: 'Follow-up' },
      { role: 'assistant', content: 'Long response '.repeat(3500) },
    ] };
    const b = { sessionId: 'beta', messages: [{ role: 'user', content: 'OTHER_SESSION' }] };
    const duplicates = [{ sessionId: 'duplicate', messages: [] }, { sessionId: 'duplicate', messages: [] }];
    const save = (list: unknown[]) => put.run('memento/icube-ai-agent-storage', Buffer.from(JSON.stringify({ list })));
    save([a, b, { sessionId: 'empty', messages: [] }, ...duplicates]);
    put.run('unrelated', 'PRIVATE_SETTING');
    const sources = await Promise.all([readFile(path), readFile(`${path}-wal`)]);
    const adapter = new TraeAdapter();
    assert.ok(new AdapterRegistry().get('trae') instanceof TraeAdapter);
    const detected = await adapter.detect([root, user, path]);
    const { sessions, warning } = await adapter.discoverLocal(detected.roots.filter(p => p.startsWith(root)));
    assert.deepEqual(sessions.map(x => x.sessionId).sort(), ['alpha', 'beta', 'empty']);
    assert.match(warning ?? '', /duplicate/);
    assert.equal(sessions.find(s => s.sessionId === 'empty')?.bodyAvailable, false);
    const ref = sessions.find(s => s.sessionId === 'alpha')!;
    assert.equal(ref.workspacePath, cwd);
    assert.equal(ref.project?.path, cwd);
    const source = await new TraeAdapter().readSession(ref);
    assert.deepEqual(source.turns.map(turn => turn.userText), ['First prompt', 'Follow-up']);
    assert.equal(source.turns[0]?.steps[0]?.assistantText, 'Visible answer');
    assert.equal(source.activeContext, undefined);
    assert.doesNotMatch(JSON.stringify(source), /PRIVATE_|OTHER_SESSION/);
    const compiled = compileToDshV4(source, { sessionId: 'imported-trae', cwd, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
    validateDshV4Events(compiled.header, compiled.events);
    assert.equal(compiled.manifest.coverage.observedTurns, 2);
    assert.equal(compiled.manifest.coverage.originalCompleteness, 'unknown');
    assert.equal(compiled.manifest.activeContext.excerptFrom, 'archive');
    assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
    if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
      const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
        ...await import(process.env.DSH_FORMAT_MODULE) };
      const stored = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
      sdk.assertReleasedV4Relationships({ header: compiled.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
      const restored = JSON.stringify(new sdk.Session(compiled.header.id, stored, compiled.header, 'restore').deriveMessages());
      assert.match(restored, /Follow-up/);
      assert.doesNotMatch(restored, /PRIVATE_|OTHER_SESSION/);
    }
    await assert.rejects(adapter.readSession({ ...ref, sessionId: 'duplicate' }), /ambiguous/);
    assert.deepEqual(await Promise.all([readFile(path), readFile(`${path}-wal`)]), sources);
    save([a, { ...b, messages: [] }]);
    assert.equal((await adapter.readSession(ref)).sourceHash, source.sourceHash);
    await writeFile(join(dir, 'workspace.json'), JSON.stringify({ folder: pathToFileURL(join(root, 'moved')).href }));
    await assert.rejects(adapter.readSession(ref), /workspace changed/);
  } finally { db.close(); }
});

test('TRAE does not present an unsupported ModularData store as readable history', async t => {
  const root = await mkdtemp(join(tmpdir(), 'trae-modular-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'ModularData', 'ai-agent');
  await mkdir(dir, { recursive: true });
  await mkdir(join(root, 'User'));
  await writeFile(join(dir, 'database.db'), 'opaque data');
  const { sessions, warning } = await new TraeAdapter().discoverLocal([join(root, 'User')]);
  assert.deepEqual(sessions, []);
  assert.match(warning ?? '', /ModularData.*not supported/);
});
