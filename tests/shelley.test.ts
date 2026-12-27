import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { ShelleyAdapter } from '../src/adapters/shelley.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const time = '2026-04-02 15:00:00';
const text = (Text: string) => ({ Type: 2, Text });
const call = (ID: string) => ({ Type: 5, ID, ToolName: 'inspect', ToolInput: { path: 'notes.md' } });
const result = (ToolUseID: string, output: string) => ({ Type: 6, ToolUseID, ToolResult: [text(output)] });
async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'shelley-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'shelley.db'), db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE conversations(conversation_id TEXT PRIMARY KEY, slug TEXT, created_at TEXT, updated_at TEXT, cwd TEXT,
      current_generation INTEGER, parent_conversation_id TEXT, user_initiated INTEGER, archived INTEGER, is_draft INTEGER,
      agent_working INTEGER, conversation_options TEXT);
    CREATE TABLE messages(conversation_id TEXT, sequence_id INTEGER, type TEXT, llm_data TEXT, user_data TEXT,
      created_at TEXT, generation INTEGER, excluded_from_context INTEGER, forked_from_message_id TEXT);`);
  const conversation = (id: string, generation = 1, options: { parent?: string; draft?: boolean; archived?: boolean; project?: string } = {}) =>
    db.prepare('INSERT INTO conversations VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(id, `Native ${id}`, time, time, '/work/tree/subdir',
      generation, options.parent ?? null, 1, Number(!!options.archived), Number(!!options.draft), 0,
      options.project ? JSON.stringify({ profile: options.project }) : null);
  const add = (id: string, n: number, type: string, content: object[] | null, options: {
    generation?: number; meta?: object; excluded?: boolean; forked?: boolean;
  } = {}) => db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?,?)').run(id, n, type,
    content ? JSON.stringify({ Role: type === 'agent' ? 1 : 0, Content: content }) : null,
    options.meta ? JSON.stringify(options.meta) : null, time, options.generation ?? 1, Number(!!options.excluded),
    options.forked ? 'source-message' : null);
  return { root, db, path, conversation, add };
}

test('Shelley separately restores the current generation with ordered trims, summaries and hidden pairs', async t => {
  const { root, db, path, conversation, add } = await fixture(t);
  conversation('main', 2, { archived: true, project: 'Native project' });
  conversation('draft', 1, { draft: true });
  db.exec("CREATE TABLE profile_projects(id INTEGER,profile TEXT,cwd TEXT); INSERT INTO profile_projects VALUES(8,'Native project','/work/tree')");
  const old = `ARCHIVE_OLD ${'prior dialogue '.repeat(1600)}`;
  add('main', 1, 'user', [text(old)]);
  add('main', 2, 'agent', [text('Old answer')]);
  add('main', 3, 'user', [text('Question carried into current generation')]);
  const gen = { generation: 2 };
  add('main', 4, 'system', [text('PRIVATE_SYSTEM')], gen);
  add('main', 5, 'user', [text('Question carried into current generation')], {
    ...gen, meta: { compaction_carried: 'true', carried_from_sequence_id: '3' },
  });
  add('main', 6, 'agent', [text('Observation before compaction')], gen);
  add('main', 7, 'user', [text('PRIVATE_HOST_NUDGE')], { ...gen, meta: { type: 'system' } });
  add('main', 8, 'agent', [text('Dropped call narration'), call('drop')], gen);
  add('main', 9, 'tool', [result('drop', 'Old tool result')], gen);
  add('main', 10, 'inplacecompaction', null, { ...gen, meta: {
    squishes: [{ from_sequence_id: 5, to_sequence_id: 6, summary: 'Current generation summary' }],
    hidden_sequence_ids: [7], hidden_tool_use_ids: ['drop'],
  } });
  add('main', 11, 'user', [text('LATEST_QUESTION')], gen);
  add('main', 12, 'agent', [{ Type: 3, Thinking: 'PRIVATE_REASONING' }, call('keep')], gen);
  add('main', 13, 'user', [result('keep', 'UNTRIMMED_RESULT')], gen);
  add('main', 14, 'agent', [text('Latest reply')], gen);
  add('main', 15, 'inplacecompaction', null, { ...gen, meta: { trims: [{ sequence_id: 13, tool_use_id: 'keep' }] } });
  add('main', 16, 'agent', [text('Context-excluded reply')], { ...gen, excluded: true });
  add('main', 17, 'error', [text('PRIVATE_INTERNAL_ERROR')], gen);
  add('draft', 1, 'user', [text('PRIVATE_DRAFT')]);

  const adapter = new ShelleyAdapter();
  assert.ok(new AdapterRegistry().get('shelley') instanceof ShelleyAdapter);
  assert.equal((await adapter.detect([root])).detected, true);
  const { sessions, warning } = await adapter.discoverLocal([root, path]);
  assert.equal(warning, undefined);
  assert.equal(sessions.length, 1);
  const ref = sessions[0]!;
  assert.equal(ref.title, 'Native main');
  assert.equal(ref.project?.path, '/work/tree');
  assert.equal(ref.workspacePath, '/work/tree/subdir');
  assert.equal(ref.archived, true);
  const before = await readFile(`${path}-wal`);
  const source = await new ShelleyAdapter().readSession(ref);
  assert.deepEqual(source.turns.map(t => t.userText), [old, 'Question carried into current generation', 'LATEST_QUESTION']);
  assert.equal(source.activeContext?.kind, 'native-resume');
  assert.equal(source.compactions[0]?.summaryText, 'Current generation summary');
  assert.equal(source.turns.at(-1)?.steps[0]?.toolCalls[0]?.resultText, 'UNTRIMMED_RESULT');
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  assert.deepEqual(await readFile(`${path}-wal`), before);
  const compiled = compileToDshV4(source, { sessionId: 'shelley-import', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.coverage.observedTurns, 3);
  assert.equal(compiled.manifest.activeContext.kind, 'native-resume');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
  assert.match(JSON.stringify(compiled.events), /ARCHIVE_OLD/);
  if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
    const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
      ...await import(process.env.DSH_FORMAT_MODULE) };
    const events = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
    sdk.assertReleasedV4Relationships({ header: compiled.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const restored = JSON.stringify(new sdk.Session(compiled.header.id, events, compiled.header, 'restore').deriveMessages());
    assert.match(restored, /Current generation summary.*LATEST_QUESTION.*Tool output omitted.*Latest reply/);
    assert.doesNotMatch(restored, /ARCHIVE_OLD|UNTRIMMED_RESULT|PRIVATE_|Dropped call|Context-excluded/);
  }
  add('main', 18, 'inplacecompaction', null, { ...gen, meta: { hidden_sequence_ids: [9999] } });
  const changed = await adapter.readSession(ref);
  assert.equal(changed.activeContext, undefined);
  assert.deepEqual(changed.turns, source.turns);
  assert.notEqual(changed.sourceHash, source.sourceHash);
});

test('Shelley scopes forks to their database and does not put a remote VM path into DSH as local CWD', async t => {
  const { db, path, conversation, add } = await fixture(t);
  conversation('fork', 1, { parent: 'parent' });
  conversation('system-only');
  db.exec("CREATE TABLE conversation_vms(conversation_id TEXT); INSERT INTO conversation_vms VALUES('fork')");
  add('fork', 3, 'user', [text('Copied prompt')], { forked: true });
  add('fork', 4, 'agent', [text('Answer')], { forked: true });
  add('system-only', 1, 'user', [text('PRIVATE_STATUS')], { meta: { type: 'system' } });
  const adapter = new ShelleyAdapter();
  const { sessions } = await adapter.discoverLocal([path]);
  assert.equal(sessions.find(s => s.sessionId === 'system-only')?.bodyAvailable, false);
  const ref = sessions.find(s => s.sessionId === 'fork')!;
  assert.equal(ref.workspacePath, undefined);
  assert.equal(ref.parentSessionId, 'parent');
  assert.equal(ref.relation, 'fork');
  const source = await new ShelleyAdapter().readSession(ref);
  assert.equal(source.originalCwd, undefined);
  assert.equal(source.turns[0]?.userText, 'Copied prompt');
  add('fork', 4, 'agent', [text('Ambiguous order')]);
  await assert.rejects(adapter.readSession(ref), /message order is ambiguous/);
});
