import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';
import test from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

test('Zed reads project folders and a zstd thread while preserving the text compaction request order', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-zed-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'threads'), path = join(dir, 'threads.db');
  await mkdir(dir);
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE threads (id TEXT PRIMARY KEY, summary TEXT, updated_at TEXT, data_type TEXT, data BLOB,
        parent_id TEXT, folder_paths TEXT, folder_paths_order TEXT, created_at TEXT);`);
    const insert = db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?)');
    const time = '2026-12-03T08:00:00Z';
    const user = (id: string, content: unknown[]) => ({ User: { id, content } });
    const agent = (content: unknown[], tool_results = {}) => ({ Agent: { content, tool_results } });
    const current = { version: '0.3.0', title: 'Zed body title', updated_at: time, draft_prompt: 'PRIVATE_DRAFT', messages: [
      user('u1', [{ Text: 'Old question' }]),
      agent([{ Text: 'Old answer' }, { Thinking: { text: 'PRIVATE_THINKING' } }]),
      { Compaction: { Summary: 'Saved summary' } },
      user('u2', [{ Text: 'Current question' }]),
      agent([{ ToolUse: { id: 'tool-1', name: 'read_file', input: { type: 'json', value: {} }, is_input_complete: true } }],
        { 'tool-1': { tool_use_id: 'tool-1', tool_name: 'read_file', is_error: false, content: [{ Text: 'Tool result' }] } }),
      agent([{ Text: 'Current answer' }]),
    ] };
    const folder = join(root, 'a'), other = join(root, 'b');
    insert.run('t1', 'Zed title', time, 'zstd', zstdCompressSync(Buffer.from(JSON.stringify(current))),
      null, `${folder}\n${other}`, '1,0', time);
    insert.run('t2', 'Legacy title', time, 'json', Buffer.from(JSON.stringify({ version: '0.2.0', summary: 'Legacy title',
      updated_at: time, messages: [{ id: 1, role: 'user', segments: [{ type: 'text', text: 'Legacy prompt' }],
        context: 'PRIVATE_CONTEXT' }] })), 't1', `${folder}\n${other}`, '0,1', time);
    const before = await Promise.all([readFile(path), readFile(`${path}-wal`)]);
    const adapter = new AdapterRegistry().get('zed')!;
    assert.ok(adapter);
    const { sessions } = await adapter.discoverLocal!((await adapter.detect([root])).roots);
    assert.deepEqual(sessions.map(s => s.sessionId).sort(), ['t1', 't2']);
    const found = sessions.find(s => s.sessionId === 't1')!, legacy = sessions.find(s => s.sessionId === 't2')!;
    assert.equal(found.title, 'Zed title');
    assert.equal(found.projectSource, 'native');
    assert.deepEqual(found.project?.roots, [folder, other]);
    assert.equal(found.project?.id, legacy.project?.id);
    assert.equal(found.workspacePath, undefined);
    assert.equal(legacy.parentSessionId, 't1');
    const canonical = await adapter.readSession(found);
    assert.deepEqual(canonical.turns.map(turn => turn.userText), ['Old question', 'Current question']);
    assert.equal(canonical.turns[1]?.steps[0]?.toolCalls[0]?.resultText, 'Tool result');
    assert.equal(canonical.activeContext?.kind, 'native-resume');
    const expected = /Old question.*Saved summary.*Current question.*Tool result.*Current answer/;
    assert.match(JSON.stringify(canonical.activeContext), expected);
    assert.doesNotMatch(JSON.stringify(canonical.activeContext), /Old answer|PRIVATE_/);
    assert.doesNotMatch(JSON.stringify(await adapter.readSession(legacy)), /PRIVATE_/);
    const output = compileToDshV4(canonical, { sessionId: 'imported-zed', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
    validateDshV4Events(output.header, output.events);
    assert.equal(output.manifest.coverage.observedTurns, 2);
    assert.equal(output.manifest.activeContext.kind, 'native-resume');
    if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
      const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
        ...await import(process.env.DSH_FORMAT_MODULE) };
      const events = sdk.validateStoredEvents(output.header, JSON.parse(JSON.stringify(output.events)));
      sdk.assertReleasedV4Relationships({ header: output.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
      const messages = JSON.stringify(new sdk.Session(output.header.id, events, output.header, 'restore').deriveMessages());
      assert.match(messages, expected);
      assert.doesNotMatch(messages, /Old answer|PRIVATE_/);
    }
    assert.deepEqual(await Promise.all([readFile(path), readFile(`${path}-wal`)]), before);
    const update = db.prepare("UPDATE threads SET data_type='json',data=? WHERE id='t1'");
    update.run(JSON.stringify({ ...current, messages: [
      user('u1', [{ Text: 'x'.repeat(79997) }, { Text: '界!' }]), user('u0', [{ Text: 'ab' }]), ...current.messages.slice(1),
    ] }));
    const clipped = await adapter.readSession(found);
    assert.equal(clipped.activeContext?.kind, 'native-resume');
    if (clipped.activeContext?.kind === 'native-resume') assert.equal(clipped.activeContext.messages[0]?.text, 'x'.repeat(79997));
    const bounded = compileToDshV4(clipped, { sessionId: 'bounded-zed', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 256 } });
    assert.equal(bounded.manifest.activeContext.excerptFrom, 'source-window');
    assert.ok(bounded.manifest.activeContext.estimatedTokens <= 256);
    update.run(JSON.stringify({ ...current, messages: current.messages.map(message => 'Compaction' in message
      ? { Compaction: { ProviderNative: { items: ['PRIVATE_PROVIDER_ITEM'] } } } : message) }));
    const fallback = await adapter.readSession(found);
    assert.equal(fallback.activeContext, undefined);
    assert.deepEqual(fallback.turns, canonical.turns);
    assert.doesNotMatch(JSON.stringify(fallback), /PRIVATE_/);
    update.run(JSON.stringify({ ...current, messages: [
      user('u1', [{ Text: 'Old question' }, { Mention: { uri: {}, content: 'PRIVATE_ATTACHED_TEXT' } }]),
      ...current.messages.slice(1),
    ] }));
    const mention = await adapter.readSession(found);
    assert.equal(mention.activeContext, undefined);
    assert.deepEqual(mention.turns, canonical.turns);
    assert.doesNotMatch(JSON.stringify(mention), /PRIVATE_/);
  } finally { db.close(); }
});
