import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { CodexAdapter } from '../src/adapters/codex.ts';

async function fixture(t: TestContext) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'codex-clients-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, 'sessions'));
  async function rollout(id: string, meta: object) {
    const path = join(home, 'sessions', id + '.jsonl');
    const rows = [
      { type: 'session_meta', payload: { id, cwd: '/sample', ...meta } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: 'Synthetic question' } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: 'Synthetic answer' } },
    ];
    await writeFile(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    return path;
  }
  return { home, rollout, adapter: new CodexAdapter() };
}

test('Codex resolves explicit clients across the thread index and rollout without duplicating sessions', async t => {
  const { home, rollout, adapter } = await fixture(t);
  assert.equal(adapter.displayName, 'Codex');
  const mixed = await rollout('mixed', { originator: 'codex_cli_rs' });
  const desktop = await rollout('a', { source: 'vscode' });
  const cli = await rollout('b', { originator: 'codex_cli_rs' });
  const alternate = await rollout('c', { originator: 'Codex Desktop', source: 'vscode' });
  const db = new DatabaseSync(join(home, 'state_5.sqlite'));
  try {
    db.exec('CREATE TABLE threads (id TEXT, rollout_path TEXT, originator TEXT, source TEXT, project_id TEXT)');
    const insert = db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?)');
    insert.run('a', desktop, 'Codex Desktop', 'vscode', 'same-project');
    insert.run('b', cli, null, 'cli', 'same-project');
    insert.run('c', alternate, null, 'cli', 'same-project');
    insert.run('d', null, 'codex_cli_rs', null, 'same-project');
    insert.run('e', null, 'private-app-name', 'vscode', 'same-project');
    insert.run('mixed', mixed, 'Codex Desktop', 'cli', 'same-project');
  } finally { db.close(); }

  const { sessions, warning } = await adapter.discoverLocal([home]);
  assert.equal(warning, undefined);
  assert.equal(sessions.length, 6);
  assert.equal(new Set(sessions.map(s => s.project?.id)).size, 1);
  const byId = new Map(sessions.map(s => [s.sessionId, s]));
  assert.equal(byId.get('a')!.sourceClient, 'desktop');
  assert.equal(byId.get('b')!.sourceClient, 'cli');
  assert.equal(byId.get('c')!.sourceClient, 'desktop');
  assert.equal(byId.get('d')!.sourceClient, 'cli');
  assert.equal(byId.get('d')!.bodyAvailable, false);
  assert.ok(!('sourceClient' in byId.get('e')!));
  assert.ok(!('sourceClient' in byId.get('mixed')!));
  assert.doesNotMatch(JSON.stringify(sessions), /private-app-name|Codex Desktop|codex_cli_rs|clientHint/);
  const canonical = await adapter.readSession(byId.get('a')!);
  assert.equal(canonical.turns[0].userText, 'Synthetic question');
  assert.ok(!('sourceClient' in canonical));
});

test('Codex works without originator columns and never infers a client from vscode alone', async t => {
  const { home, rollout, adapter } = await fixture(t);
  const db = new DatabaseSync(join(home, 'state.sqlite'));
  try {
    db.exec("CREATE TABLE threads (id TEXT, source TEXT); INSERT INTO threads VALUES ('legacy', 'cli')");
  } finally { db.close(); }
  await rollout('desktop', { originator: 'Codex Desktop', source: 'vscode' });
  await rollout('terminal', { source: 'cli' });
  await rollout('extension', { source: 'vscode', originator: 'codex_vscode' });
  await rollout('ambiguous', { source: 'vscode' });
  await rollout('custom', { originator: 'private-client-name', source: 'other' });
  await rollout('old', {});
  const { sessions, warning } = await adapter.discoverLocal([home]);
  assert.equal(warning, undefined);
  assert.equal(sessions.length, 7);
  assert.deepEqual(Object.fromEntries(sessions.map(s => [s.sessionId, s.sourceClient])), {
    desktop: 'desktop', terminal: 'cli', extension: 'ide', legacy: 'cli',
    ambiguous: undefined, custom: undefined, old: undefined,
  });
  assert.doesNotMatch(JSON.stringify(sessions), /private-client-name|clientHint/);
});
