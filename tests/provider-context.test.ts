import assert from 'node:assert/strict';
import { readFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync, zstdCompressSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import { PiAgentAdapter } from '../src/adapters/pi-agent.ts';
import { OpenCodeAdapter } from '../src/adapters/opencode.ts';
import { QwenCodeAdapter } from '../src/adapters/qwen-code.ts';
import { RooCodeAdapter } from '../src/adapters/roo-code.ts';
import { KiloCodeLegacyAdapter } from '../src/adapters/kilo-code-legacy.ts';
import { KiloCliAdapter } from '../src/adapters/kilo-cli.ts';
import { WorkBuddyAdapter } from '../src/adapters/workbuddy.ts';
import { KimiCliAdapter } from '../src/adapters/kimi-cli.ts';
import { GeminiCliAdapter } from '../src/adapters/gemini-cli.ts';
import { ClineAdapter } from '../src/adapters/cline.ts';
import { CopilotCliAdapter } from '../src/adapters/copilot-cli.ts';
import { OpenClawAdapter } from '../src/adapters/openclaw.ts';
import { MistralVibeAdapter } from '../src/adapters/mistral-vibe.ts';
import { AmpAdapter } from '../src/adapters/amp.ts';
import { FactoryDroidAdapter } from '../src/adapters/factory-droid.ts';
import { KiroCliAdapter } from '../src/adapters/kiro-cli.ts';
import { openVibeGeneration } from '../src/adapters/vibe-unified-store.ts';
import { IFlowCliAdapter } from '../src/adapters/iflow-cli.ts';
import { compileToDshV4, previewDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import type { CanonicalSession } from '../src/ir/types.ts';

const id = '00000000-0000-4000-8000-000000000001';
const opts = { sessionId: 'fixture', cwd: tmpdir(), mode: 'full-fidelity' } as const;
const native = process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE
  ? {
    ...await import(process.env.DSH_CONTRACT_MODULE),
    ...await import(process.env.DSH_SESSION_MODULE),
    ...await import(process.env.DSH_FORMAT_MODULE),
  } : undefined;
const contents = (source: CanonicalSession, kind = 'native-snapshot',
  options: Parameters<typeof compileToDshV4>[1] = opts) => {
  const compiled = compileToDshV4(source, options);
  validateDshV4Events(compiled.header, compiled.events);
  assert.deepEqual(compiled.manifest, previewDshV4(source, options));
  assert.equal(compiled.manifest.activeContext.kind, kind);
  assert.equal(compiled.manifest.coverage.observedTurns, source.turns.length);
  const first = compiled.events[0];
  assert.ok(first?.type === 'plugin:session-importer/provenance' && first.data.contextProjection);
  if (native) {
    const { header, events } = compiled;
    const stored = native.validateStoredEvents(header, JSON.parse(JSON.stringify(events)));
    native.assertReleasedV4Relationships({ header, events: stored, inheritedEventCount: 0 }, native.KNOWN_SESSION_EVENT_TYPES);
    const session = new native.Session(header.id, stored, header, 'restore');
    assert.equal(session.surface.replaceGeneration, 1);
    assert.ok(session.surface.nodes.every((seq: number) => seq >= first.data.contextProjection!.startSeq));
    if (kind !== 'bounded-history' && source.activeContext && 'messages' in source.activeContext) {
      assert.equal(session.deriveMessages().length, source.activeContext.messages.length);
    }
  }
  return compiled.events.slice(first.data.contextProjection.startSeq);
};
const writeRows = async (dir: string, rows: object[]) => {
  const path = join(dir, `${id}.jsonl`);
  await writeFile(path, rows.map(row => JSON.stringify(row)).join('\n'));
  return path;
};

test('Claude uses its resume reader and preserves parallel tool lifecycles without replaying archive prompts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-native-context-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const msg = (uuid: string, parentUuid: string | null, type: 'user' | 'assistant', content: string | object[], extra = {}) =>
    ({ uuid, parentUuid, type, sessionId: id, cwd: dir, isSidechain: false, message: { id: uuid, role: type, content }, ...extra });
  const path = await writeRows(dir, [
    msg('archive', null, 'user', 'Archive question'),
    msg('before', 'archive', 'assistant', 'Archive answer'),
    { type: 'system', subtype: 'compact_boundary', uuid: 'boundary', parentUuid: null, logicalParentUuid: 'before', sessionId: id },
    msg('summary', 'boundary', 'user', 'Retained summary', { isCompactSummary: true, isVisibleInTranscriptOnly: true }),
    msg('user', 'summary', 'user', 'Current prompt'),
    msg('assistant', 'user', 'assistant', [
      { type: 'thinking', thinking: 'PRIVATE' }, { type: 'tool_use', id: 'a', name: 'inspect', input: {} },
      { type: 'tool_use', id: 'b', name: 'inspect', input: {} },
    ]),
    msg('result-a', 'assistant', 'user', [{ type: 'tool_result', tool_use_id: 'a', content: 'First result' }]),
    msg('result-b', 'result-a', 'user', [{ type: 'tool_result', tool_use_id: 'b', content: 'Second result' }]),
    msg('answer', 'result-b', 'assistant', 'Current answer'),
  ]);
  const a = new ClaudeCodeAdapter();
  const ref = { agentId: a.id, sessionId: id, sourcePath: path };
  const before = await readFile(path);
  const source = await a.readSession(ref);
  assert.ok(source.turns.some(turn => turn.userText === 'Archive question'));
  const projection = contents(source);
  assert.doesNotMatch(JSON.stringify(projection), /Archive question|PRIVATE/);
  assert.match(JSON.stringify(projection), /Retained summary/);
  assert.deepEqual(projection.flatMap(e => e.type === 'tool/result' ? [e.data.message.toolCallId] : []), ['a', 'b']);
  assert.deepEqual(await readFile(path), before);
});

test('Pi replays the latest compaction, retained pre-boundary tail, and context edits on the active branch', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pi-native-context-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const msg = (id: string, parentId: string | null, role: string, content: unknown, extra = {}) =>
    ({ type: 'message', id, parentId, message: { role, content, ...extra } });
  const rows = [
    { type: 'session', version: 3, id, cwd: dir },
    msg('old', null, 'user', 'ARCHIVE_ONLY'),
    msg('kept', 'old', 'user', 'Original retained input'),
    msg('call', 'kept', 'assistant', [{ type: 'toolCall', id: 'call-1', name: 'inspect', arguments: {} }]),
    msg('result', 'call', 'toolResult', [{ type: 'text', text: 'Archived tool result' }], { toolCallId: 'call-1' }),
    { type: 'compaction', id: 'compact', parentId: 'result', firstKeptEntryId: 'kept', summary: 'Native Pi summary' },
    msg('abandoned', 'old', 'assistant', 'DISCARDED_BRANCH'),
    { type: 'context_edit', id: 'edit', parentId: 'compact', targetId: 'kept', replacement: { content: 'Edited retained input' } },
    msg('tail', 'edit', 'user', 'Tail prompt'),
  ];
  const path = await writeRows(dir, rows);
  const a = new PiAgentAdapter(), ref = { agentId: a.id, sessionId: id, sourcePath: path };
  const source = await a.readSession(ref);
  const projection = JSON.stringify(contents(source));
  assert.match(projection, /Native Pi summary.*Edited retained input.*Archived tool result.*Tail prompt/);
  assert.doesNotMatch(projection, /ARCHIVE_ONLY|Original retained input|DISCARDED_BRANCH/);
  assert.ok(source.turns.some(t => t.userText === 'Original retained input'));
  await writeRows(dir, rows.map(row => row.type === 'compaction' ? { ...row, firstKeptEntryId: 'missing' } : row));
  assert.equal((await a.readSession(ref)).activeContext, undefined);
});

test('OpenCode SQLite recognizes completed compaction pairs and rejects unverified marker shapes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'opencode-native-context-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'opencode.db');
  const db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TABLE session(id TEXT,directory TEXT,title TEXT,time_created INTEGER,time_updated INTEGER);
      CREATE TABLE message(id TEXT,session_id TEXT,time_created INTEGER,data TEXT);
      CREATE TABLE part(id TEXT,message_id TEXT,time_created INTEGER,data TEXT);`);
    db.prepare('INSERT INTO session VALUES (?,?,?,?,?)').run(id, dir, 'Native fixture', 1, 5);
    const msg = db.prepare('INSERT INTO message VALUES (?,?,?,?)');
    const part = db.prepare('INSERT INTO part VALUES (?,?,?,?)');
    const append = (idPart: string, time: number, data: object, block: object) => {
      msg.run(idPart, id, time, JSON.stringify(data));
      part.run(idPart, idPart, time, JSON.stringify(block));
    };
    append('old', 1, { role: 'user' }, { type: 'text', text: 'Archived prompt' });
    append('compact', 2, { role: 'user' }, { type: 'compaction', auto: true });
    append('summary', 3, { role: 'assistant', parentID: 'compact', summary: true, finish: 'stop' },
      { type: 'text', text: 'Native OpenCode summary' });
    append('tail', 4, { role: 'user' }, { type: 'text', text: 'New prompt' });
  } finally { db.close(); }
  const a = new OpenCodeAdapter(), ref = { agentId: a.id, sessionId: id, sourcePath: path };
  const before = await readFile(path);
  const source = await a.readSession(ref);
  assert.equal(source.turns.length, 2);
  const projection = JSON.stringify(contents(source));
  assert.match(projection, /What did we do so far.*Native OpenCode summary.*New prompt/);
  assert.doesNotMatch(projection, /Archived prompt/);
  assert.deepEqual(await readFile(path), before);
  const edit = new DatabaseSync(path);
  try {
    edit.prepare('UPDATE part SET data=? WHERE id=?').run(JSON.stringify({ type: 'compaction', tailStartId: 'older' }), 'compact');
  } finally { edit.close(); }
  const unsupported = await a.readSession(ref);
  assert.equal(unsupported.activeContext, undefined);
  assert.notEqual(unsupported.sourceHash, source.sourceHash);
});

test('OpenCode retained-tail compaction reorders the model projection but not the archive', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'opencode-retained-tail-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'opencode.db'), db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TABLE session(id TEXT,directory TEXT,title TEXT,time_created INTEGER,time_updated INTEGER,revert TEXT);
      CREATE TABLE message(id TEXT,session_id TEXT,time_created INTEGER,data TEXT);
      CREATE TABLE part(id TEXT,message_id TEXT,time_created INTEGER,data TEXT);`);
    db.prepare('INSERT INTO session VALUES (?,?,?,?,?,NULL)').run(id, dir, 'Retained-tail fixture', 1, 10);
    const msg = db.prepare('INSERT INTO message VALUES (?,?,?,?)');
    const part = db.prepare('INSERT INTO part VALUES (?,?,?,?)');
    const add = (key: string, time: number, data: object, block: object) => {
      msg.run(key, id, time, JSON.stringify(data));
      part.run(key, key, time, JSON.stringify(block));
    };
    add('omitted', 1, { role: 'user' }, { type: 'text', text: 'Old archive-only prompt' });
    add('keep', 2, { role: 'user' }, { type: 'text', text: 'Retained user prompt' });
    add('tool', 3, { role: 'assistant', parentID: 'keep' }, { type: 'tool', callID: 'read', tool: 'read_file',
      state: { status: 'completed', input: { path: 'sample.txt' }, output: 'Unpruned archive output', time: { compacted: 4 } } });
    add('compact', 5, { role: 'user' }, { type: 'compaction', auto: true, tail_start_id: 'keep' });
    add('summary', 6, { role: 'assistant', parentID: 'compact', summary: true, finish: 'stop' },
      { type: 'text', text: 'Retained-tail summary' });
    add('latest', 7, { role: 'user' }, { type: 'text', text: 'Newest prompt' });
    const a = new OpenCodeAdapter(), ref = { agentId: a.id, sessionId: id, sourcePath: path };
    const source = await a.readSession(ref);
    assert.deepEqual(source.turns.map(turn => turn.userText), ['Old archive-only prompt', 'Retained user prompt', 'Newest prompt']);
    assert.equal(source.turns[1]?.steps[0]?.toolCalls[0]?.resultText, 'Unpruned archive output');
    const compact = JSON.stringify(contents(source));
    assert.match(compact, /Retained-tail summary.*Retained user prompt.*Old tool result content cleared.*Newest prompt/);
    assert.doesNotMatch(compact, /Old archive-only prompt|Unpruned archive output/);
    db.prepare('UPDATE session SET revert=?').run('{}');
    await assert.rejects(a.readSession(ref), /revert/i);
    db.exec('UPDATE session SET revert=NULL');
    for (const tail_start_id of ['missing', 'newest', 'tool', '']) {
      db.prepare('UPDATE part SET data=? WHERE id=?').run(JSON.stringify({ type: 'compaction', tail_start_id }), 'compact');
      assert.equal((await a.readSession(ref)).activeContext, undefined);
    }
  } finally { db.close(); }
});

test('OpenCode session_v2 selects completed text checkpoints and rebuilds the public kept range by sequence', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'opencode-v2-context-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'opencode.db'), db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TABLE session_v2(id TEXT,directory TEXT,title TEXT,time_created INTEGER,time_updated INTEGER,revert TEXT);
      CREATE TABLE session_message(id TEXT,session_id TEXT,type TEXT,seq INTEGER,time_created INTEGER,data TEXT);
      CREATE TABLE session_part(message_id TEXT,type TEXT,ordinal INTEGER,call_id TEXT,data TEXT);`);
    db.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?,NULL)').run(id, dir, 'V2 fixture', 1, 20);
    const add = (key: string, type: string, seq: number, data: object) =>
      db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?)').run(`msg_${key}`, id, type, seq, 100 - seq, JSON.stringify(data));
    add('first', 'user', 1, { text: 'Archive before keep' });
    add('kept', 'user', 4, { text: 'Kept public request' });
    add('retained_reply', 'assistant', 5, { time: { completed: 6 },
      content: [{ type: 'text', text: 'Inline retained answer' }, { type: 'reasoning', text: 'PRIVATE_REASONING' }] });
    db.prepare('INSERT INTO session_part VALUES (?,?,?,?,?)').run('msg_retained_reply', 'text', 1, null,
      JSON.stringify({ type: 'text', text: 'Split retained answer' }));
    add('system', 'system', 6, { text: 'PRIVATE_INSTRUCTIONS' });
    add('checkpoint', 'compaction', 7, { status: 'completed', reason: 'auto',
      summary: 'Current text summary', metadata: { keepID: 'msg_kept', recent: 'UNTRUSTED_STORED_RECENT' } });
    add('current', 'user', 10, { text: 'Current user prompt' });
    add('failed', 'compaction', 11, { status: 'failed', reason: 'auto', error: { message: 'Not a usable checkpoint' } });
    const a = new OpenCodeAdapter(), ref = { agentId: a.id, sessionId: id, sourcePath: path };
    const before = await readFile(path);
    const source = await a.readSession(ref);
    assert.deepEqual(source.turns.map(turn => turn.userText), ['Archive before keep', 'Kept public request', 'Current user prompt']);
    assert.equal(source.compactions.length, 1);
    const projected = JSON.stringify(contents(source, 'native-resume'));
    assert.match(projected, /Current text summary.*Kept public request.*Split retained answer.*Inline retained answer.*Current user prompt/);
    assert.doesNotMatch(projected, /Archive before keep|PRIVATE_|UNTRUSTED_STORED_RECENT|Not a usable/);
    assert.deepEqual(await readFile(path), before);
    add('model_bound', 'compaction', 12, { status: 'completed', reason: 'auto', summary: 'Not portable',
      native: { messages: [] }, model: { providerID: 'fixture', id: 'source-model' } });
    assert.equal((await a.readSession(ref)).activeContext, undefined);
    db.exec("DELETE FROM session_message WHERE id='msg_model_bound'");
    db.prepare('UPDATE session_message SET data=? WHERE id=?').run(
      JSON.stringify({ status: 'completed', reason: 'auto', summary: 'Broken', metadata: { keepID: 'msg_missing' } }), 'msg_checkpoint');
    assert.equal((await a.readSession(ref)).activeContext, undefined);
  } finally { db.close(); }
});

test('Qwen public chat uses compressedHistory on the active branch and rejects unknown material replay operations', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'qwen-native-context-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const rows = [
    { uuid: 'old', parentUuid: null, type: 'user', message: { role: 'user', parts: [{ text: 'Old Qwen input' }] } },
    { uuid: 'cp', parentUuid: 'old', type: 'system', subtype: 'chat_compression', systemPayload: {
      directoryContextIndices: [0], compressedHistory: [
        { role: 'user', parts: [{ text: 'LOCALLY_INJECTED' }] },
        { role: 'user', parts: [{ text: 'Retained Qwen summary' }] },
        { role: 'model', parts: [{ text: 'Acknowledged' }] },
      ],
    } },
    { uuid: 'tail', parentUuid: 'cp', type: 'user', message: { role: 'user', parts: [{ text: 'Qwen tail' }] } },
  ];
  const path = await writeRows(dir, rows);
  const a = new QwenCodeAdapter(), ref = { agentId: a.id, sessionId: id, sourcePath: path };
  const source = await a.readSession(ref);
  const projection = JSON.stringify(contents(source));
  assert.match(projection, /Retained Qwen summary.*Qwen tail/);
  assert.doesNotMatch(projection, /Old Qwen input|LOCALLY_INJECTED/);
  const answer = { uuid: 'answer', parentUuid: 'tail', type: 'assistant', message: { role: 'model', parts: [{ text: 'Qwen tail answer' }] } };
  const checkpoint = { uuid: 'branch', parentUuid: 'answer', type: 'system', subtype: 'branch_checkpoint',
    systemPayload: { v: 1, startExclusiveRecordUuid: 'cp', assistantRecordUuid: 'answer' } };
  const followup = { uuid: 'followup', parentUuid: 'branch', type: 'user', message: { role: 'user', parts: [{ text: 'Qwen follow-up' }] } };
  const sibling = { ...followup, uuid: 'sibling', message: { role: 'user', parts: [{ text: 'Abandoned sibling' }] } };
  await writeRows(dir, [...rows, answer, checkpoint, sibling, followup]);
  const resumed = await a.readSession(ref);
  assert.deepEqual(resumed.turns.map(turn => turn.userText), ['Old Qwen input', 'Qwen tail', 'Qwen follow-up']);
  const messages = JSON.stringify(contents(resumed));
  assert.match(messages, /Retained Qwen summary.*Qwen tail answer.*Qwen follow-up/);
  assert.doesNotMatch(messages, /Old Qwen input|LOCALLY_INJECTED|Abandoned sibling/);
  for (const bad of [
    { ...checkpoint, systemPayload: { ...checkpoint.systemPayload, v: 2 } },
    { ...checkpoint, systemPayload: { ...checkpoint.systemPayload, assistantRecordUuid: 'other-branch' } },
    { ...checkpoint, message: { role: 'user', parts: [{ text: 'Not a branch point' }] } },
  ]) {
    await writeRows(dir, [...rows, answer, bad, followup]);
    assert.equal((await a.readSession(ref)).activeContext, undefined);
  }
  await writeRows(dir, [...rows, { uuid: 'unknown', parentUuid: 'tail', type: 'system', subtype: 'slash_command' }]);
  assert.equal((await a.readSession(ref)).activeContext, undefined);
});

test('Qwen managed journal imports verified committed bodies and a compressed continuation, not the uncommitted tail', async t => {
  const root = await mkdtemp(join(tmpdir(), 'qwen-managed-context-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'worktree'), chats = join(root, 'projects', 'fixture', 'chats', 'archive');
  await mkdir(chats, { recursive: true });
  const sessionKey = { tenantId: 'tenant', workspaceId: 'workspace', sessionId: id };
  const canonical = (value: any): string => Array.isArray(value) ? `[${value.map(canonical).join(',')}]` :
    value && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value);
  const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
  const body = async (kind: string, resourceId: string, value: Buffer | object) => {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
    const dir = join(root, 'resources', id, kind);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, resourceId), bytes);
    return { kind, resourceId, byteLength: bytes.length, schemaVersion: 1, digest: hash(bytes) };
  };
  const wrap = (uuid: string, extra: object) => ({ uuid, sessionId: id, cwd, version: 'fixture',
    timestamp: new Date(1_000).toISOString(), ...extra });
  const ordinary = (uuid: string, text: string, parentUuid: string | null) => wrap(uuid, {
    type: 'user', parentUuid, message: { role: 'user', parts: [
      { text },
      { text: 'PRIVATE_MEMORY_CATALOG', partMetadata: { 'qwen-code:memory-catalog-snapshot': true } },
    ] },
  });
  const old = await body('managed-message', 'old', ordinary('old', 'Archived original', null));
  const summary = await body('managed-compaction-summary', 'summary', wrap('summary', {
    type: 'system', subtype: 'chat_compression', systemPayload: {
      directoryContextIndices: [0], compressedHistory: [
        { role: 'user', parts: [{ text: 'SOURCE_CONTEXT' }] },
        { role: 'user', parts: [{ text: 'Effective summary' }] },
      ],
    },
  }));
  const current = Buffer.from(JSON.stringify(ordinary('now', 'Current question', 'old')));
  const first = await body('managed-message-part', 'p1', current.subarray(0, 20));
  const second = await body('managed-message-part', 'p2', current.subarray(20));
  const chunked = await body('managed-message-chunks', 'now', { parts: [first, second] });
  const title = await body('managed-session_metadata', 'title', { title: 'Native title' });
  const envelope = (subtype: string, n: number, data: object) => ({
    ...wrap(`envelope-${n}`, {}), type: 'system', subtype, managedSession: data,
  });
  const event = (sequence: number, kind: string, payload: object) => ({
    v: 1, sequence, eventId: `event-${sequence}`, sessionKey, kind, occurredAt: 1_000, payload,
  });
  const messages = [
    event(1, 'message.committed', { messageId: 'old', role: 'user', contentRef: old, parentMessageId: null }),
    event(2, 'context.compacted', { compactionId: 'summary', fromSequence: 1, toSequence: 1,
      summaryRef: summary, replacedMessageIds: ['old'], tokenCountsRef: null }),
    event(3, 'message.committed', { messageId: 'now', role: 'user', contentRef: chunked, parentMessageId: 'old' }),
    event(4, 'domain.committed', { domain: 'session_metadata', version: 1, operationId: 'title', recordRef: title }),
  ];
  const marker = (pending: typeof messages, previousCommitDigest: string | null) => ({
    transactionId: `transaction-${pending[0]!.sequence}`, commandId: `command-${pending[0]!.sequence}`, operation: 'fixture',
    contentDigest: hash('fixture'), firstSequence: pending[0]!.sequence, lastSequence: pending.at(-1)!.sequence,
    eventCount: pending.length, eventsDigest: hash(canonical(pending)), previousCommitDigest,
  });
  const firstCommit = marker(messages.slice(0, 2), null);
  const secondCommit = marker(messages.slice(2), hash(canonical(firstCommit)));
  const rows = [
    envelope('managed_session_header_v1', 0, { formatVersion: 1, minimumReader: 'managed-session/3', engine: 'managed',
      sessionKey, definitionRef: old, rootSnapshotRef: old, createdBy: 'fixture' }),
    ...messages.slice(0, 2).map(e => envelope('managed_session_event_v1', e.sequence, e)),
    envelope('managed_session_commit_v1', 9, firstCommit),
    ...messages.slice(2).map(e => envelope('managed_session_event_v1', e.sequence, e)),
    envelope('managed_session_commit_v1', 10, secondCommit),
    envelope('managed_session_event_v1', 5, event(5, 'message.committed', { contentRef: { resourceId: 'never-read' } })),
  ];
  const path = await writeRows(chats, rows);
  await writeFile(path, `${(await readFile(path, 'utf8'))}\n{"torn"`);
  const a = new QwenCodeAdapter(), ref = { agentId: a.id, sessionId: id, sourcePath: path };
  const before = await readFile(path);
  const discovery = await a.discoverLocal([root]);
  assert.equal(discovery.sessions[0]?.bodyAvailable, true);
  const source = await a.readSession(ref);
  assert.equal(source.title, 'Native title');
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Archived original', 'Current question']);
  assert.match(source.warnings.join(' '), /Uncommitted/);
  const projected = JSON.stringify(contents(source, 'native-resume'));
  assert.match(projected, /Effective summary.*Current question/);
  assert.doesNotMatch(projected, /Archived original|SOURCE_CONTEXT|PRIVATE_MEMORY/);
  assert.deepEqual(await readFile(path), before);
  const prefix = Buffer.from(`${rows.slice(0, 4).map(row => JSON.stringify(row)).join('\n')}\n`);
  const pageKind = 'managed-local-journal-snapshot-page', manifestKind = 'managed-local-journal-snapshot';
  const format = 'qwen-managed-local-journal-snapshot/1';
  const pages = [];
  for (const page of [prefix.subarray(0, prefix.indexOf(10) + 1), prefix.subarray(prefix.indexOf(10) + 1)]) {
    pages.push(await body(pageKind, hash(page), page));
  }
  const snapshot = { format, sessionKey, pages, byteLength: prefix.length, digest: hash(prefix), committedSequence: 2,
    lastCommitDigest: hash(canonical(firstCommit)), lastRecordUuid: rows[3]!.uuid,
    resources: [old, summary], titleRef: null, sourceRef: null };
  const writeSnapshot = async (value: typeof snapshot, tailRows = rows.slice(4)) => {
    const manifest = await body(manifestKind, hash(JSON.stringify(value)), value);
    const header = rows[0]!;
    const physicalHeader = { ...header, managedSession: { ...header.managedSession, minimumReader: 'managed-session/2' } };
    const base = wrap('snapshot-base', { type: 'system', subtype: 'managed_session_snapshot_base_v1',
      parentUuid: header.uuid, managedSessionSnapshot: { format, sessionKey, manifest } });
    const bytes = `${[physicalHeader, base, ...tailRows].map(row => JSON.stringify(row)).join('\n')}\n{"torn"`;
    await writeFile(path, bytes);
    return bytes;
  };
  const pagedBytes = await writeSnapshot(snapshot);
  const paged = await a.readSession(ref);
  assert.equal((await a.discoverLocal([root])).sessions[0]?.bodyAvailable, true);
  assert.deepEqual(paged.turns, source.turns);
  assert.deepEqual(paged.activeContext, source.activeContext);
  assert.equal(paged.sourceHash, source.sourceHash);
  assert.equal(paged.title, source.title);
  assert.equal(await readFile(path, 'utf8'), pagedBytes);
  await writeSnapshot({ ...snapshot, committedSequence: 3 });
  await assert.rejects(a.readSession(ref), /snapshot commit proof differs/);
  await writeSnapshot(snapshot, rows.slice(4).map(row => row.managedSession === secondCommit
    ? { ...row, managedSession: { ...secondCommit, previousCommitDigest: hash('foreign') } } : row));
  await assert.rejects(a.readSession(ref), /commit chain/);
  await writeSnapshot(snapshot);
  const missingPage = join(root, 'resources', id, pageKind, pages[0]!.resourceId);
  await rm(missingPage);
  await assert.rejects(a.readSession(ref), /referenced message resource is unavailable/);
  const assistant = await body('managed-message', 'answer', wrap('answer', {
    type: 'assistant', parentUuid: 'now', message: { role: 'model', parts: [{ text: 'Managed Qwen answer' }] },
  }));
  const boundary = wrap('branch', { type: 'system', subtype: 'branch_checkpoint', parentUuid: 'answer',
    systemPayload: { v: 1, startExclusiveRecordUuid: 'summary', assistantRecordUuid: 'answer' } });
  const stateRef = await body('managed-branch-checkpoint', 'branch', boundary);
  const followup = await body('managed-message', 'followup', ordinary('followup', 'Managed Qwen follow-up', 'branch'));
  const writeCheckpoint = async (patch = {}) => {
    const next = [
      event(5, 'message.committed', { messageId: 'answer', role: 'assistant', contentRef: assistant, parentMessageId: 'now' }),
      event(6, 'checkpoint.committed', { stateRef, checkpointId: 'branch', coveredSequence: 5,
        previousCheckpointId: null, boundary: null, ...patch }),
      event(7, 'message.committed', { messageId: 'followup', role: 'user', contentRef: followup, parentMessageId: 'branch' }),
    ];
    await writeFile(path, [...rows.slice(0, -1), ...next.map(e => envelope('managed_session_event_v1', e.sequence, e)),
      envelope('managed_session_commit_v1', 11, marker(next, hash(canonical(secondCommit))))].map(row => JSON.stringify(row)).join('\n') + '\n');
  };
  await writeCheckpoint();
  const withBranch = await a.readSession(ref);
  assert.deepEqual(withBranch.turns.map(turn => turn.userText), ['Archived original', 'Current question', 'Managed Qwen follow-up']);
  assert.match(JSON.stringify(contents(withBranch, 'native-resume')), /Effective summary.*Managed Qwen answer.*Managed Qwen follow-up/);
  const delta = (sequence: number, text: string) =>
    event(sequence, 'message.delta', { messageId: 'draft', turnId: 'now', role: 'assistant', text });
  const retract = (patch = {}) => event(7, 'message.retracted', {
    messageId: 'draft', turnId: 'now', fromSequence: 5, ...patch,
  });
  const final = event(8, 'message.committed', {
    messageId: 'answer', role: 'assistant', contentRef: assistant, parentMessageId: 'now',
  });
  const writeRetry = async (retry: typeof messages) => {
    await writeFile(path, [...rows.slice(0, -1), ...retry.map(e => envelope('managed_session_event_v1', e.sequence, e)),
      envelope('managed_session_commit_v1', 12, marker(retry, hash(canonical(secondCommit))))].map(row => JSON.stringify(row)).join('\n') + '\n');
  };
  const domain = event(9, 'domain.committed', { domain: 'file_history', version: 1,
    operationId: 'file-history', recordRef: { kind: 'managed-file_history', resourceId: 'not-a-conversation-body' } });
  for (const bounds of [{}, { throughSequence: 6, sourceBootId: 'boot', sourceEventEpoch: 'epoch' }]) {
    await writeRetry([delta(5, 'RETRACTED_PREFIX'), delta(6, 'RETRACTED_TAIL'), retract(bounds), final, domain]);
    const retried = await a.readSession(ref);
    assert.equal(retried.turns[1]?.steps[0]?.assistantText, 'Managed Qwen answer');
    assert.match(JSON.stringify(contents(retried, 'native-resume')), /Effective summary.*Current question.*Managed Qwen answer/);
    assert.doesNotMatch(JSON.stringify(retried), /RETRACTED_/);
  }
  for (const patch of [{ fromSequence: 6 }, { turnId: 'wrong' }, { throughSequence: 6 },
    { throughSequence: 5, sourceBootId: 'boot', sourceEventEpoch: 'epoch' },
    { messageId: 'answer' }]) {
    await writeRetry([delta(5, 'RETRACTED_PREFIX'), delta(6, 'RETRACTED_TAIL'), retract(patch), final]);
    const unproven = await a.readSession(ref);
    assert.equal(unproven.activeContext, undefined);
    assert.equal(unproven.turns[1]?.steps[0]?.assistantText, 'Managed Qwen answer');
    assert.match(unproven.warnings.join(' '), /retraction could not be verified/);
    assert.doesNotMatch(JSON.stringify(unproven), /RETRACTED_/);
  }
  await writeRetry([{ ...final, sequence: 5 }, { ...retract({ messageId: 'answer' }), sequence: 6 }]);
  assert.equal((await a.readSession(ref)).activeContext, undefined);
  const reused = await body('managed-message', 'draft', wrap('draft', {
    type: 'assistant', parentUuid: 'now', message: { role: 'model', parts: [{ text: 'Ambiguous final answer' }] },
  }));
  await writeRetry([delta(5, 'RETRACTED_PREFIX'), delta(6, 'RETRACTED_TAIL'), retract(),
    { ...final, payload: { ...final.payload, messageId: 'draft', contentRef: reused } }]);
  assert.equal((await a.readSession(ref)).activeContext, undefined);
  await writeRetry([delta(5, 'RETRACTED_PREFIX'), delta(6, 'RETRACTED_TAIL'), retract(), final, delta(9, 'RETRACTED_LATE')]);
  assert.equal((await a.readSession(ref)).activeContext, undefined);
  for (const patch of [{ coveredSequence: 4 }, { previousCheckpointId: 'unknown' }, { boundary: {} }]) {
    await writeCheckpoint(patch);
    await assert.rejects(a.readSession(ref), /invalid checkpoint coverage or predecessor/);
  }
  await writeCheckpoint({ stateRef: { ...stateRef, kind: 'unknown-checkpoint' } });
  await assert.rejects(a.readSession(ref), /branch or unknown checkpoint/);
  await writeCheckpoint();
  await writeFile(join(root, 'resources', id, stateRef.kind, stateRef.resourceId), Buffer.alloc(stateRef.byteLength));
  await assert.rejects(a.readSession(ref), /resource length or digest differs/);
  await writeFile(path, before);
  await writeFile(join(root, 'resources', id, 'managed-message-part', 'p2'), Buffer.alloc(second.byteLength));
  await assert.rejects(a.readSession(ref), /resource length or digest differs/);
  await writeRows(chats, rows.map(row => row.managedSession === secondCommit
    ? { ...row, managedSession: { ...secondCommit, previousCommitDigest: hash('foreign') } } : row));
  await assert.rejects(a.readSession(ref), /commit chain/);
});

test('Roo uses its last summary and surviving truncation markers without replacing archived turns', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'roo-native-context-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'api_conversation_history.json');
  await writeFile(path, JSON.stringify([
    { role: 'user', content: 'Archived task' },
    { role: 'user', content: 'Roo summary', isSummary: true, condenseId: 'condense' },
    { role: 'user', content: 'Truncated prompt', truncationParent: 'truncate' },
    { role: 'user', content: 'Context truncated', isTruncationMarker: true, truncationId: 'truncate' },
    { role: 'user', content: 'Current prompt', truncationParent: 'deleted-marker' },
  ]));
  const a = new RooCodeAdapter(), ref = { agentId: a.id, sessionId: dir.split('/').at(-1)!, sourcePath: path };
  const source = await a.readSession(ref);
  const projection = JSON.stringify(contents(source));
  assert.match(projection, /Roo summary.*Context truncated.*Current prompt/);
  assert.doesNotMatch(projection, /Archived task|Truncated prompt/);
  assert.equal(source.turns.length, 3);
});

test('Kilo Legacy filters persisted parents before selecting its summary and restores orphaned truncation entries', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kilo-legacy-context-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const task = join(await realpath(dir), 'tasks', 'legacy');
  await mkdir(task, { recursive: true });
  const path = join(task, 'api_conversation_history.json');
  const rows = [
    { role: 'user', content: 'Original task' },
    { role: 'user', content: 'Archive-only question', condenseParent: 'active' },
    { role: 'assistant', content: 'Kilo active summary', isSummary: true, condenseId: 'active' },
    { role: 'user', content: 'Hidden question', truncationParent: 'marker' },
    { role: 'user', content: 'Sliding window marker', isTruncationMarker: true, truncationId: 'marker' },
    { role: 'user', content: 'Restored question', truncationParent: 'removed-marker' },
    { role: 'assistant', content: 'Hidden newer summary', isSummary: true, condenseId: 'newer', truncationParent: 'marker' },
    { role: 'assistant', content: [
      { type: 'reasoning', text: 'PRIVATE_KILO' },
      { type: 'tool_use', id: 'inspect-1', name: 'inspect', input: {} },
    ] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'inspect-1', content: 'Kilo tool result' }] },
    { role: 'assistant', content: 'Latest answer' },
  ];
  const a = new KiloCodeLegacyAdapter(), ref = { agentId: a.id, sessionId: 'legacy', sourcePath: path };
  await writeFile(path, JSON.stringify(rows));
  const before = await readFile(path);
  const source = await a.readSession(ref);
  assert.deepEqual(source.turns.map(turn => turn.userText), [
    'Original task', 'Archive-only question', 'Hidden question', 'Restored question',
  ]);
  assert.equal(source.compactions.length, 3);
  const projected = JSON.stringify(contents(source, 'native-resume'));
  assert.match(projected, /Original task.*Kilo active summary.*Sliding window marker.*Restored question.*Kilo tool result.*Latest answer/);
  assert.doesNotMatch(projected, /Archive-only question|Hidden question|Hidden newer summary|PRIVATE_KILO/);
  assert.deepEqual(await readFile(path), before);
  await writeFile(path, JSON.stringify([...rows, { role: 'user', content: 'Large follow-up '.repeat(1500) }]));
  const large = await a.readSession(ref);
  assert.equal(large.activeContext?.kind, 'native-resume');
  const budget = { ...opts, budget: { nativeMaxTokens: 512 } };
  contents(large, 'bounded-history', budget);
  assert.ok(previewDshV4(large, budget).activeContext.estimatedTokens <= 512);
  await writeFile(path, JSON.stringify([...rows, { role: 'user', content: 'Ambiguous summary', isSummary: true }]));
  assert.equal((await a.readSession(ref)).activeContext, undefined);
});

test('Kilo CLI reads the sequenced SQLite store independently and keeps only the latest public continuation', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kilo-cli-context-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'kilo.db');
  const db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TABLE project(id TEXT,worktree TEXT,name TEXT);
      INSERT INTO project VALUES ('native-project','/tmp/kilo-project','Fixture project');
      CREATE TABLE session(id TEXT,directory TEXT,title TEXT,time_created INTEGER,time_updated INTEGER,
        project_id TEXT,parent_id TEXT,time_archived INTEGER,revert TEXT);
      INSERT INTO session VALUES ('s','/tmp/kilo-worktree','Native title',1,9,'native-project',NULL,NULL,NULL),
        ('empty','/tmp/kilo-worktree','Legacy-only entry',1,9,'native-project','s',9,NULL);
      CREATE TABLE session_message(id TEXT PRIMARY KEY,session_id TEXT,type TEXT,seq INTEGER,data TEXT,time_created INTEGER);
      CREATE TABLE message(id TEXT,session_id TEXT,data TEXT);
      INSERT INTO message VALUES ('legacy','s','{"role":"user","text":"LEGACY_DUPLICATE"}');`);
    const add = (session: string, id: string, seq: number | null, type: string, data: object) =>
      db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?)').run(id, session, type, seq, JSON.stringify(data), 100 - (seq ?? 0));
    add('s', 'latest-answer', 90, 'assistant', { content: [
      { type: 'reasoning', text: 'PRIVATE_KILO' },
      { type: 'text', text: 'Latest answer' },
      { type: 'tool', id: 'inspect', name: 'read_file', state: {
        status: 'completed', input: { path: 'a.ts' }, structured: {}, content: [{ type: 'text', text: 'Tool evidence' }],
      } },
    ] });
    add('s', 'legacy-user', null, 'user', { text: 'LEGACY_UNSEQUENCED' });
    add('s', 'old-user', 10, 'user', { text: 'Original project request' });
    add('s', 'old-compact', 20, 'compaction', { reason: 'auto', summary: 'Earlier summary', recent: '' });
    add('s', 'second-user', 30, 'user', { text: 'Earlier public turn' });
    add('s', 'new-compact', 50, 'compaction', {
      reason: 'auto', kilo_summary: 'Latest Kilo summary', recent: '[Assistant reasoning]: PRIVATE_RECENT',
      summary: 'Latest Kilo summary\n\nRecent context:\n[Assistant reasoning]: PRIVATE_RECENT',
    });
    add('s', 'system', 60, 'system', { text: 'SOURCE_POLICY' });
    add('s', 'latest-user', 70, 'user', { text: 'Latest question', files: [] });
    add('empty', 'empty-legacy', null, 'user', { text: 'Not native' });
    const a = new KiloCliAdapter(), before = await readFile(path);
    assert.ok((await a.detect([dir])).roots.includes(await realpath(dir)));
    const discovery = await a.discoverLocal([dir]);
    const current = discovery.sessions.find(s => s.sessionId === 's')!;
    assert.equal(current.title, 'Native title');
    assert.equal(current.project?.path, '/tmp/kilo-project');
    assert.equal(current.workspacePath, '/tmp/kilo-worktree');
    assert.equal(current.bodyAvailable, true);
    assert.equal(discovery.sessions.find(s => s.sessionId === 'empty')?.bodyAvailable, false);
    const [workspace] = await a.listWorkspaces([dir]);
    assert.equal((await a.listSessions(workspace!)).length, 2);
    const ref = { agentId: a.id, sessionId: current.sessionId, sourcePath: path };
    const source = await a.readSession(ref);
    assert.deepEqual(source.turns.map(turn => turn.userText), ['Original project request', 'Earlier public turn', 'Latest question']);
    assert.equal(source.compactions.length, 2);
    assert.equal(source.activeContext && 'omittedItems' in source.activeContext && source.activeContext.omittedItems, 2);
    const projected = JSON.stringify(contents(source, 'native-resume'));
    assert.match(projected, /Latest Kilo summary.*Latest question.*Latest answer.*Tool evidence/);
    assert.doesNotMatch(projected, /Earlier|Original project|SOURCE_POLICY|PRIVATE_|LEGACY_/);
    assert.doesNotMatch(JSON.stringify(source), /PRIVATE_|LEGACY_|SOURCE_POLICY/);
    const large = { ...source, activeContext: undefined,
      turns: source.turns.map((turn, i) => i === 0 ? { ...turn, userText: 'Large archive '.repeat(2000) } : turn) };
    const bounded = compileToDshV4(large, { ...opts, budget: { nativeMaxTokens: 512 } });
    validateDshV4Events(bounded.header, bounded.events);
    assert.equal(bounded.manifest.activeContext.kind, 'bounded-history');
    assert.ok(bounded.manifest.activeContext.estimatedTokens <= 512);
    assert.equal(bounded.manifest.coverage.importedSpan, 'all-observed');
    assert.deepEqual(await readFile(path), before);
    db.exec(`UPDATE session SET revert='{}' WHERE id='s'`);
    await assert.rejects(a.readSession(ref), /Kilo.*revert/i);
    db.prepare("UPDATE session SET revert=? WHERE id='s'").run(JSON.stringify({ messageID: 'latest-user' }));
    await assert.rejects(a.readSession(ref), /Kilo.*revert/i);
    db.exec(`UPDATE session SET revert=NULL WHERE id='s'`);
    add('s', 'unknown', 100, 'future-transition', {});
    assert.equal((await a.readSession(ref)).activeContext, undefined);
  } finally { db.close(); }
});

test('WorkBuddy checks malformed rows against the checkpoint location and verifies the current link chain', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workbuddy-native-context-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, `${id}.jsonl`);
  const make = (uid: string, parentId: string | null, role: string, content: string) =>
    ({ id: uid, sessionId: id, parentId, type: 'message', role, content });
  const old = make('old', null, 'user', 'WorkBuddy archive');
  const checkpoint = { ...make('checkpoint', null, 'user', 'WorkBuddy retained summary'), logicalParentId: 'old',
    providerData: { isCompacted: true, isCompactInternal: true } };
  const active = make('active', 'checkpoint', 'user', '<user_query>New WorkBuddy prompt</user_query>');
  const rows = [old, checkpoint, active].map(row => JSON.stringify(row));
  const a = new WorkBuddyAdapter(), ref = { agentId: a.id, sessionId: id, sourcePath: path };
  await writeFile(path, [rows[0], '{BAD', ...rows.slice(1)].join('\n'));
  const source = await a.readSession(ref);
  assert.equal(source.turns.length, 2);
  assert.match(JSON.stringify(contents(source)), /WorkBuddy retained summary.*New WorkBuddy prompt/);
  await writeFile(path, [...rows, '{BAD'].join('\n'));
  assert.equal((await a.readSession(ref)).activeContext, undefined);
  await writeFile(path, [...rows, JSON.stringify({ ...active, parentId: 'old' })].join('\n'));
  assert.equal((await a.readSession(ref)).activeContext, undefined);
});

test('Kimi reads the current saved context without promoting checkpoint instructions to human input', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'kimi-native-context-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const project = join(dir, 'sessions', 'project');
  await mkdir(project, { recursive: true });
  const path = await writeRows(project, [
    { role: '_system_prompt', content: 'SOURCE_SYSTEM' }, { role: '_checkpoint', id: 0 },
    { role: 'user', content: [{ type: 'text', text: '<system>Previous context has been compacted. Here is the compaction output:</system>' },
      { type: 'text', text: 'Kimi saved summary' }] },
    { role: 'user', content: [{ type: 'text', text: '<system>CHECKPOINT 0</system>' }] },
    { role: 'user', content: 'Current Kimi prompt' },
    { role: 'assistant', content: [{ type: 'think', think: 'PRIVATE' }, { type: 'text', text: 'Current Kimi answer' }] },
  ]);
  const a = new KimiCliAdapter(), source = await a.readSession({ agentId: a.id, sessionId: id, sourcePath: path });
  assert.equal(source.turns.length, 1);
  const projection = JSON.stringify(contents(source));
  assert.match(projection, /Kimi saved summary.*Current Kimi prompt.*Current Kimi answer/);
  assert.doesNotMatch(projection, /SOURCE_SYSTEM|CHECKPOINT 0|PRIVATE/);
});

test('Kimi verifies wire overlap before adding archive turns and keeps the saved continuation unchanged', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kimi-wire-context-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'sessions', 'fixture-project', id);
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'context.jsonl'), wire = join(dir, 'wire.jsonl');
  await writeFile(path, [
    { role: 'user', content: [{ type: 'text', text: '<system>Previous context has been compacted. Here is the compaction output:</system>' },
      { type: 'text', text: 'Saved Kimi checkpoint' }] },
    { role: 'user', content: [
      { type: 'text', text: '<system>The following background tasks are still active after compaction. Use TaskList if you need to re-enumerate them later.</system>' },
      { type: 'text', text: 'PRIVATE_BACKGROUND_SNAPSHOT' },
    ] },
    { role: 'user', content: 'Current task' },
    { role: 'assistant', content: 'Canonical current answer' },
  ].map(row => JSON.stringify(row)).join('\n'));
  const event = (type: string, payload: object = {}) => ({ timestamp: 1763712000, message: { type, payload } });
  const rows = [
    { type: 'metadata', protocol_version: '1.10' },
    event('TurnBegin', { user_input: 'Archived Kimi request' }),
    event('StepBegin', { n: 1 }),
    event('ContentPart', { type: 'text', text: 'FAILED_ATTEMPT' }),
    event('StepRetry', { n: 1 }),
    event('ContentPart', { type: 'think', think: 'PRIVATE_WIRE_REASONING' }),
    event('ContentPart', { type: 'text', text: 'Archived reply' }),
    event('ToolCall', { type: 'function', id: 'wire-tool', function: { name: 'inspect', arguments: '{"path":' } }),
    event('ToolCallPart', { arguments_part: '"a.txt"}' }),
    event('ToolResult', { tool_call_id: 'wire-tool', return_value: { is_error: false, output: 'Archived evidence', message: '' } }),
    event('SubagentEvent', { event: { type: 'ContentPart', payload: { type: 'text', text: 'CHILD_ONLY' } } }),
    event('TurnEnd'),
    event('TurnBegin', { user_input: 'Current task' }),
    event('ContentPart', { type: 'text', text: 'Stale display-only copy' }),
    event('TurnEnd'),
  ];
  const put = async (data: object[]) => writeFile(wire, data.map(row => JSON.stringify(row)).join('\n'));
  await put(rows);
  const before = await readFile(path);
  const a = new KimiCliAdapter(), ref = { agentId: a.id, sessionId: id, sourcePath: path };
  const source = await a.readSession(ref);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Archived Kimi request', 'Current task']);
  assert.equal(source.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Archived evidence');
  assert.deepEqual(source.turns[0]?.steps[0]?.toolCalls[0]?.argumentsJson, '{"path":"a.txt"}');
  assert.equal(source.turns[1]?.steps[0]?.assistantText, 'Canonical current answer');
  assert.equal(source.compactions[0]?.beforeTurnIndex, 1);
  const projection = JSON.stringify(contents(source));
  assert.match(projection, /Saved Kimi checkpoint.*Current task.*Canonical current answer/);
  assert.doesNotMatch(projection, /Archived Kimi|Archived evidence|PRIVATE_BACKGROUND/);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_|FAILED_ATTEMPT|CHILD_ONLY|Stale display/);
  assert.deepEqual(await readFile(path), before);
  await put([...rows.slice(0, -3), event('TurnBegin', { user_input: 'Different latest generation' })]);
  const unmatched = await a.readSession(ref);
  assert.deepEqual(unmatched.turns.map(turn => turn.userText), ['Current task']);
  assert.deepEqual(unmatched.activeContext, source.activeContext);
  assert.notEqual(unmatched.sourceHash, source.sourceHash);
});

test('Gemini reconstructs disk resume, using recorded tool replies over stale metadata and excluding private parts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-disk-resume-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'session-fixture.json');
  const result = (id: string, output: string) => ({ functionResponse: { id, name: 'inspect', response: { output } } });
  await writeFile(path, JSON.stringify({ sessionId: id, projectHash: 'fixture', messages: [
    { id: 'u0', type: 'user', content: '<session_context>SOURCE_RUNTIME</session_context>' },
    { id: 'u1', type: 'user', content: ['A Gemini task'] },
    { id: 'a1', type: 'gemini', content: [
      { text: 'PRIVATE', thought: true },
      { functionCall: { id: 'call', name: 'inspect', args: {} }, thoughtSignature: 'PRIVATE_SIGNATURE' },
    ], toolCalls: [{ id: 'call', name: 'inspect', result: [result('call', 'STALE_COPY')] }] },
    { id: 'r1', type: 'user', content: [result('call', 'Recorded result'), result('call', 'DUPLICATE_RESULT')] },
    { id: 'a2', type: 'gemini', content: 'Answer' },
  ] }));
  const a = new GeminiCliAdapter();
  const source = await a.readSession({ agentId: a.id, sessionId: id, sourcePath: path });
  assert.deepEqual(source.turns.map(turn => turn.userText), ['A Gemini task']);
  assert.match(source.turns[0]?.steps[0]?.toolCalls[0]?.resultText ?? '', /Recorded result/);
  assert.doesNotMatch(JSON.stringify(source.turns), /STALE_COPY|DUPLICATE_RESULT/);
  const projection = JSON.stringify(contents(source, 'native-resume'));
  assert.match(projection, /A Gemini task.*Recorded result.*Answer/);
  assert.doesNotMatch(projection, /SOURCE_RUNTIME|PRIVATE|STALE_COPY|DUPLICATE_RESULT/);
  const journal = `${path}l`;
  await writeFile(journal, [
    { sessionId: id, projectHash: 'fixture' },
    { id: 'u1', type: 'user', content: 'Current user' },
    { $unknownReplay: { target: 'u1' } },
  ].map(row => JSON.stringify(row)).join('\n'));
  await assert.rejects(a.readSession({ agentId: a.id, sessionId: id, sourcePath: journal }),
    /Unsupported Gemini history operation/);
});

test('Cline applies saved range and latest block edits without rewriting the API archive', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cline-context-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'tasks', id);
  await mkdir(dir, { recursive: true });
  await mkdir(join(root, 'state'));
  const path = join(dir, 'api_conversation_history.json');
  const edits = join(dir, 'context_history.json');
  const index = join(root, 'state', 'taskHistory.json');
  await writeFile(path, JSON.stringify([
    { role: 'user', content: [{ type: 'text', text: 'Original intent' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Original answer' }] },
    { role: 'user', content: 'Archive-only task' },
    { role: 'assistant', content: 'Archive-only reply' },
    { role: 'user', content: 'Current task' },
  ]));
  await writeFile(index, JSON.stringify([{ id, conversationHistoryDeletedRange: [2, 3] }]));
  await writeFile(edits, JSON.stringify([[1, [0, [[0, [[10, 'text', ['Earlier edit'], []], [20, 'text', ['Latest edit'], []]]]]]]]));
  const a = new ClineAdapter(), ref = { agentId: a.id, sessionId: id, sourcePath: path };
  const before = await readFile(path);
  const source = await a.readSession(ref);
  const projected = JSON.stringify(contents(source));
  assert.match(projected, /Original intent.*Latest edit.*Current task/);
  assert.doesNotMatch(projected, /Archive-only|Original answer|Earlier edit/);
  assert.equal(source.turns[0]?.steps[0]?.assistantText, 'Original answer');
  assert.equal(source.turns.length, 3);
  await writeFile(edits, JSON.stringify([[1, [0, [[0, [[21, 'text', ['New edit'], []]]]]]]]));
  assert.notEqual((await a.readSession(ref)).sourceHash, source.sourceHash);
  await writeFile(index, JSON.stringify([{ id, conversationHistoryDeletedRange: [2, 700] }]));
  assert.equal((await a.readSession(ref)).activeContext, undefined);
  assert.deepEqual(await readFile(path), before);
});

test('OpenClaw keeps the compaction summary and retained active branch, not abandoned or excluded messages', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'openclaw-context-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const msg = (id: string, parentId: string | null, role: string, content: string, extra = {}) =>
    ({ type: 'message', id, parentId, message: { role, content, ...extra } });
  const rows = [
    { type: 'session', id, cwd: dir, version: 3 },
    msg('old', null, 'user', 'Archive-only prompt'),
    msg('kept', 'old', 'user', 'Retained prompt'),
    msg('display', 'kept', 'assistant', 'Display-only answer', { excludeFromContext: true }),
    { type: 'compaction', id: 'cp', parentId: 'display', firstKeptEntryId: 'kept', summary: 'OpenClaw summary' },
    msg('off', 'old', 'user', 'Abandoned branch'),
    msg('tail', 'cp', 'user', 'Latest prompt'),
  ];
  const path = await writeRows(dir, rows);
  const a = new OpenClawAdapter(), ref = { agentId: a.id, sessionId: id, sourcePath: path };
  const source = await a.readSession(ref);
  assert.equal(source.turns[0]?.userText, 'Archive-only prompt');
  const projected = JSON.stringify(contents(source));
  assert.match(projected, /OpenClaw summary.*Retained prompt.*Latest prompt/);
  assert.doesNotMatch(projected, /Archive-only|Display-only|Abandoned/);
  await writeRows(dir, rows.map(row => row.type === 'compaction' ? { ...row, firstKeptEntryId: 'off' } : row));
  assert.equal((await a.readSession(ref)).activeContext, undefined);
});

test('OpenClaw SQLite keeps all observed rows but follows the current active index for continuation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'openclaw-indexed-context-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agentDir = join(root, 'agents', 'main');
  const store = join(agentDir, 'agent');
  await mkdir(store, { recursive: true });
  const path = join(store, 'openclaw-agent.sqlite'), db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TABLE session_windows (session_id TEXT PRIMARY KEY,session_key TEXT,transcript_updated_at INTEGER);
      CREATE TABLE session_nodes (session_key TEXT,current_session_id TEXT,entry_valid INTEGER,entry_json TEXT);
      CREATE TABLE transcript_events (session_id TEXT,seq INTEGER,event_json TEXT,event_zstd BLOB,event_utf8_bytes INTEGER,PRIMARY KEY(session_id,seq));
      CREATE TABLE session_transcript_index_state (session_id TEXT,indexed_seq INTEGER,active_event_count INTEGER,needs_rebuild INTEGER);
      CREATE TABLE session_transcript_active_events (session_id TEXT,active_position INTEGER,event_seq INTEGER,context_eligible INTEGER);
      CREATE TABLE session_transcript_cold_archives (session_id TEXT PRIMARY KEY,last_seq INTEGER);`);
    db.prepare('INSERT INTO session_windows VALUES (?,?,?)').run(id, 'agent:main:fixture', 1763712001000);
    db.prepare('INSERT INTO session_nodes VALUES (?,?,1,?)').run('agent:main:fixture', id, JSON.stringify({ label: 'Native session label' }));
    const insert = db.prepare('INSERT INTO transcript_events VALUES (?,?,?,?,?)');
    const append = (seq: number, record: object, compressed = false) => {
      const text = JSON.stringify(record);
      insert.run(id, seq, compressed ? null : text, compressed ? zstdCompressSync(Buffer.from(text)) : null, Buffer.byteLength(text));
    };
    const user = (id: string, parentId: string | null, content: string, extra = {}) =>
      ({ id, parentId, type: 'message', message: { role: 'user', content }, ...extra });
    const answer = (id: string, parentId: string, text: string) =>
      ({ id, parentId, type: 'message', message: { role: 'assistant', content: [{ type: 'text', text }] } });
    append(0, { type: 'session', id, cwd: '/tmp/openclaw-fixture', timestamp: '2026-12-03T00:00:00.000Z' });
    append(1, user('old', null, 'Archive only'));
    append(2, user('kept', 'old', 'Kept prompt'));
    append(3, { type: 'compaction', id: 'cp', parentId: 'kept', firstKeptEntryId: 'kept', summary: 'Saved summary' });
    append(4, user('new', 'cp', 'Active prompt'));
    append(5, answer('visible', 'new', 'Recovered compressed reply'), true);
    append(6, user('side', 'old', 'Side branch prompt', { appendMode: 'side' }));
    append(7, { type: 'leaf', id: 'switch', parentId: 'side', targetId: 'visible' });
    const link = db.prepare('INSERT INTO session_transcript_active_events VALUES (?,?,?,1)');
    for (const [i, seq] of [1, 2, 3, 4, 5].entries()) link.run(id, i, seq);
    db.prepare('INSERT INTO session_transcript_index_state VALUES (?,7,5,0)').run(id);
    const adapter = new OpenClawAdapter(), before = await readFile(path);
    const detected = await adapter.detect([path]);
    assert.ok(detected.roots.includes(await realpath(path)));
    const legacyDir = join(agentDir, 'sessions');
    await mkdir(legacyDir, { recursive: true });
    await writeRows(legacyDir, [{ type: 'session', id, version: 3 }, user('legacy', null, 'Mirrored legacy prompt')]);
    const { sessions } = await adapter.discoverLocal([root]);
    assert.equal(sessions.length, 2, 'same ID does not prove a legacy file has identical history');
    const nativeEntry = sessions.find(session => session.sourcePath === path);
    assert.equal(nativeEntry?.title, 'Native session label');
    assert.equal(nativeEntry?.workspacePath, '/tmp/openclaw-fixture');
    assert.equal(nativeEntry?.bodyAvailable, true);
    const ref = { agentId: adapter.id, sessionId: id, sourcePath: path };
    const session = await adapter.readSession(ref);
    assert.deepEqual(session.turns.map(turn => turn.userText), ['Archive only', 'Kept prompt', 'Active prompt', 'Side branch prompt']);
    const projected = JSON.stringify(contents(session, 'native-resume'));
    assert.match(projected, /Saved summary.*Kept prompt.*Active prompt.*Recovered compressed reply/);
    assert.doesNotMatch(projected, /Archive only|Side branch/);
    assert.deepEqual(await readFile(path), before);
    db.prepare('UPDATE session_nodes SET entry_json=?').run(JSON.stringify({ label: 'Renamed' }));
    assert.equal((await adapter.readSession(ref)).sourceHash, session.sourceHash, 'catalog metadata does not change transcript revision');
    db.exec('UPDATE session_transcript_active_events SET context_eligible=NULL WHERE active_position=0');
    assert.equal((await adapter.readSession(ref)).activeContext, undefined);
    db.exec('UPDATE session_transcript_active_events SET context_eligible=1');
    db.exec('UPDATE session_transcript_index_state SET indexed_seq=6');
    const stale = await adapter.readSession(ref);
    assert.equal(stale.activeContext, undefined);
    assert.notEqual(stale.sourceHash, session.sourceHash);
    assert.deepEqual(stale.turns, session.turns);
    db.exec('UPDATE transcript_events SET event_utf8_bytes=1 WHERE seq=5');
    await assert.rejects(adapter.readSession(ref));
    db.prepare('INSERT INTO session_transcript_cold_archives VALUES (?,7)').run(id);
    assert.equal((await adapter.discoverLocal([path])).sessions[0]?.bodyAvailable, false);
    await assert.rejects(adapter.readSession(ref), /cold archive/);
  } finally { db.close(); }
});

test('GitHub Copilot explicit rewind preserves original history but never promotes unverifiable compaction', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'github-copilot-context-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const event = (id: string, type: string, data: object) => ({ id, type, data });
  const rows = [
    event('start', 'session.start', { sessionId: id }),
    event('u1', 'user.message', { content: 'Original prompt' }),
    event('a1', 'assistant.message', { content: 'Original answer' }),
    event('u2', 'user.message', { content: 'Withdrawn prompt' }),
    event('a2', 'assistant.message', { content: 'Withdrawn answer' }),
    event('rewind', 'session.snapshot_rewind', { upToEventId: 'u2', eventIds: ['u2', 'a2'], eventsRemoved: 2 }),
    event('u3', 'user.message', { content: 'New prompt' }),
  ];
  const path = await writeRows(dir, rows);
  const a = new CopilotCliAdapter(), ref = { agentId: a.id, sessionId: id, sourcePath: path };
  const source = await a.readSession(ref);
  assert.ok(source.turns.some(turn => turn.userText === 'Withdrawn prompt'));
  const projected = JSON.stringify(contents(source, 'native-resume'));
  assert.match(projected, /Original answer.*New prompt/);
  assert.doesNotMatch(projected, /Withdrawn/);
  const compact = event('compact', 'session.compaction_complete', { success: true, summaryContent: 'Summary without retained range' });
  await writeRows(dir, [...rows, compact]);
  assert.equal((await a.readSession(ref)).activeContext, undefined);
  await writeRows(dir, [...rows, compact,
    event('clear', 'session.context_cleared', { messagesCleared: 3 }),
    event('u4', 'user.message', { content: 'After clear' }),
  ]);
  assert.match(JSON.stringify(contents(await a.readSession(ref), 'native-resume')), /After clear/);
});

test('GitHub Copilot follows numbered archives without importing replay checkpoint duplicates', async t => {
  const root = await mkdtemp(join(tmpdir(), 'github-copilot-journal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'session-state', id);
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'events.jsonl'), middle = join(dir, 'events.2.jsonl'), oldest = join(dir, 'events.1.jsonl');
  const event = (id: string, type: string, data: object, extra = {}) => ({ id, type, data, ...extra });
  const start = event('start', 'session.start', { sessionId: id, context: { cwd: '/tmp/copilot-origin' } });
  const oldestRows = [
    start, event('u1', 'user.message', { content: 'Oldest original request' }),
    event('a1', 'assistant.message', { content: 'Original reply', toolRequests: [{ toolCallId: 'one', name: 'inspect', arguments: {} }] }),
  ];
  const link = (n: number, previousFile: string, sessionId = id, version = 1) =>
    event(`link-${n}`, 'session.journal_link', { previousFile, sessionId, version }, { checkpoint: true });
  const middleRows = [
    link(2, 'events.1.jsonl'),
    { ...start, checkpoint: true },
    event('u1', 'user.message', { content: 'CHECKPOINT_COPY' }, { checkpoint: true }),
    event('r1', 'tool.execution_complete', { toolCallId: 'one', result: { content: 'Result from next file' }, success: true }),
    event('u2', 'user.message', { content: 'Middle original request' }),
  ];
  const headRows = [
    link(3, 'events.2.jsonl'),
    event('cp', 'session.compaction_complete', { success: true, summaryContent: 'UNVERIFIED_REPLAY_SUMMARY' }, { checkpoint: true }),
    event('clear', 'session.context_cleared', { messagesCleared: 8 }),
    event('u3', 'user.message', { content: 'Current original request' }),
    event('a3', 'assistant.message', { content: 'Current reply' }),
    event('title', 'session.title_changed', { title: 'Native Copilot title' }),
  ];
  const put = (file: string, rows: object[]) => writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  await put(oldest, oldestRows);
  await put(middle, middleRows);
  await put(path, headRows);
  const a = new CopilotCliAdapter(), ref = { agentId: a.id, sessionId: id, sourcePath: path };
  const before = await Promise.all([path, middle, oldest].map(file => readFile(file)));
  const { sessions } = await a.discoverLocal([root]);
  assert.deepEqual(sessions.map(row => row.sourcePath), [path]);
  assert.equal(sessions[0]?.bodyAvailable, true);
  const source = await a.readSession(ref);
  assert.equal(source.originalCwd, '/tmp/copilot-origin');
  assert.equal(source.title, 'Native Copilot title');
  assert.deepEqual(source.turns.map(turn => turn.userText), [
    'Oldest original request', 'Middle original request', 'Current original request',
  ]);
  assert.equal(source.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Result from next file');
  const projected = JSON.stringify(contents(source, 'native-resume'));
  assert.match(projected, /Current original request.*Current reply/);
  assert.doesNotMatch(projected, /Oldest original|Middle original|UNVERIFIED|CHECKPOINT_COPY/);
  assert.deepEqual(await Promise.all([path, middle, oldest].map(file => readFile(file))), before);
  await put(oldest, oldestRows.map(row => row.id === 'u1' ? { ...row, data: { content: 'Revised original' } } : row));
  assert.notEqual((await a.readSession(ref)).sourceHash, source.sourceHash);
  await put(path, headRows.filter(row => row.type !== 'session.context_cleared'));
  assert.equal((await a.readSession(ref)).activeContext, undefined);
  await put(path, [...headRows,
    event('rewind', 'session.snapshot_rewind', { upToEventId: 'clear', eventIds: ['clear', 'u3', 'a3'], eventsRemoved: 3 }),
    event('u4', 'user.message', { content: 'After withdrawing the clear' }),
  ]);
  assert.equal((await a.readSession(ref)).activeContext, undefined, 'a removed clear no longer proves the beginning of the window');
  for (const invalid of [link(3, '../events.2.jsonl'), link(3, 'events.2.jsonl', 'foreign'), link(3, 'events.2.jsonl', id, 2)]) {
    await put(path, [invalid, ...headRows.slice(1)]);
    await assert.rejects(a.readSession(ref), /scope, version or filename/);
  }
  await put(path, [link(3, 'events.9.jsonl'), ...headRows.slice(1)]);
  await assert.rejects(a.readSession(ref), /predecessor is unavailable/);
  await symlink(oldest, join(dir, 'events.9.jsonl'));
  await assert.rejects(a.readSession(ref), /not a symbolic link/);
  await put(path, headRows);
  await put(middle, [link(2, 'events.2.jsonl'), ...middleRows.slice(1)]);
  await assert.rejects(a.readSession(ref), /predecessor cycle/);
});

test('Mistral Vibe reconstructs the saved disk messages without private state or synthetic user turns', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mistral-vibe-context-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'messages.jsonl');
  await writeFile(join(dir, 'meta.json'), JSON.stringify({ session_id: id, environment: { working_directory: dir } }));
  await writeFile(path, [
    { role: 'system', content: 'SOURCE_SYSTEM' },
    { role: 'user', content: 'Vibe saved summary', context_boundary: 'compaction', injected: true },
    { role: 'user', content: 'Vibe question' },
    { role: 'assistant', content: '', reasoning_content: 'PRIVATE',
      tool_calls: [{ type: 'function', id: 't', function: { name: 'inspect', arguments: '{}' } }] },
    { role: 'tool', content: 'Tool evidence', tool_call_id: 't' },
    { role: 'assistant', content: 'Vibe response' },
  ].map(row => JSON.stringify(row)).join('\n'));
  const a = new MistralVibeAdapter();
  const source = await a.readSession({ agentId: a.id, sessionId: id, sourcePath: path });
  assert.equal(source.originalCwd, dir);
  assert.equal(source.turns.length, 1);
  assert.equal(source.turns[0]?.userText, 'Vibe question');
  const projection = JSON.stringify(contents(source, 'native-resume'));
  assert.match(projection, /Vibe saved summary.*Vibe question.*Tool evidence.*Vibe response/);
  assert.doesNotMatch(projection, /SOURCE_SYSTEM|PRIVATE/);
});

test('Factory Droid keeps observed turns and restores the portable suffix after the verified compaction anchor', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'factory-droid-context-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const msg = (id: string, role: string, content: string | object[], extra = {}, event = {}) => ({
    type: 'message', id, timestamp: '2026-11-25T08:00:00Z', message: { role, content, ...extra }, ...event,
  });
  const call = (id: string) => ({ type: 'tool_use', id, name: 'inspect', input: {} });
  const result = (id: string, content: string) => ({ type: 'tool_result', tool_use_id: id, content });
  const compact = { type: 'compaction_state', id: 'c1', timestamp: '2026-11-25T08:01:00Z',
    summaryText: 'Kept Droid summary', summaryTokens: 12, summaryKind: 'llm_summary', anchorMessage: { id: 'before', index: 1 },
    removedCount: 2, uiRenderCutoffMessageId: 'kept', systemInfoText: 'PRIVATE_SYSTEM' };
  const rows = [
    { type: 'session_start', id, cwd: dir },
    msg('early', 'user', 'ARCHIVE_ONLY question'),
    msg('before', 'assistant', [call('old-tool')]),
    msg('old-result', 'user', [result('old-tool', 'ARCHIVE_ONLY result')]),
    msg('kept', 'user', 'Retained before compaction was persisted'),
    compact,
    msg('__internal__system-notice__compaction::c1', 'user', 'VIEW_MARKER', { visibility: 'user_only' }),
    msg('hidden', 'user', 'PRIVATE_CONTEXT', { visibility: 'llm_only' }),
    msg('run', 'assistant', [call('new-tool'), { type: 'thinking', text: 'PRIVATE_THINKING' }], {}, { compactionSummaryId: 'c1' }),
    msg('complete', 'user', [result('new-tool', 'Retained tool result')], {}, { compactionSummaryId: 'c1' }),
    msg('answer', 'assistant', 'Retained answer'),
  ];
  const path = await writeRows(dir, rows);
  const a = new FactoryDroidAdapter(), ref = { agentId: a.id, sessionId: id, sourcePath: path };
  const source = await a.readSession(ref);
  assert.equal(source.turns.length, 2);
  assert.match(JSON.stringify(source.turns), /ARCHIVE_ONLY question.*ARCHIVE_ONLY result/);
  assert.equal(source.compactions[0]?.kind, 'source-boundary');
  const projected = JSON.stringify(contents(source));
  assert.match(projected, /Kept Droid summary.*Retained before compaction.*Retained tool result.*Retained answer/);
  assert.doesNotMatch(projected, /ARCHIVE_ONLY|PRIVATE|VIEW_MARKER/);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE|VIEW_MARKER/);
  await writeRows(dir, [...rows, msg('later', 'assistant', 'Budget marker '.repeat(3000))]);
  const large = await a.readSession(ref);
  const options = { ...opts, budget: { nativeMaxTokens: 512 } };
  assert.equal(compileToDshV4(large, options).manifest.coverage.observedTurns, 2);
  assert.doesNotMatch(JSON.stringify(contents(large, 'bounded-history', options)), /ARCHIVE_ONLY/);
  for (const replacement of [
    { ...compact, anchorMessage: { index: 1 } },
    { ...compact, anchorMessage: { id: 'missing' } },
    { ...compact, anchorMessage: { id: 'answer' } },
    { ...compact, summaryKind: 'provider_switch_serialization' },
  ]) {
    await writeRows(dir, rows.map(row => row === compact ? replacement : row));
    assert.equal((await a.readSession(ref)).activeContext, undefined);
  }
  await writeRows(dir, [...rows, msg('extra', 'assistant', [call('unmatched')])]);
  assert.equal((await a.readSession(ref)).activeContext, undefined);
  await writeRows(dir, [...rows, msg('extra', 'assistant', 'Other branch', {}, { compactionSummaryId: 'other' })]);
  assert.equal((await a.readSession(ref)).activeContext, undefined);
  await writeRows(dir, [...rows, msg('fork', 'user', 'Other branch with explicit parent', {}, { parentId: 'before' })]);
  const branched = await a.readSession(ref);
  assert.equal(branched.activeContext, undefined);
  assert.equal(branched.turns.length, 3);
});

test('Amp retains native title, thread summary evidence and closed tool outputs without inferring compaction', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'amp-thread-evidence-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const thread = 'T-evidence', folder = join(dir, 'threads'), path = join(folder, `${thread}.json`);
  await mkdir(folder);
  await writeFile(path, JSON.stringify({ id: thread, title: 'Native Amp title', env: { initial: { trees: [
    { uri: 'file:///bad%2Fpath' }, { uri: { scheme: 'file', path: dir } },
  ] } }, messages: [
    { role: 'user', content: 'Original Amp question' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'inspect', input: {} }] },
    { role: 'user', content: [
      { type: 'tool_result', toolUseID: 't1', status: 'running', output: 'TRANSIENT_OUTPUT' },
      { type: 'tool_result', toolUseID: 't1', status: 'error', output: 'Actual Amp output' },
    ] },
    { role: 'info', content: [
      { type: 'summary', summary: { type: 'message', summary: 'Amp summary evidence' } },
      { type: 'summary', summary: { type: 'thread', thread: 'T-unfetched' } },
    ] },
    { role: 'user', content: 'New Amp question' },
  ] }));
  const a = new AmpAdapter(), ref = { agentId: a.id, sessionId: thread, sourcePath: path };
  const { sessions } = await a.discoverLocal([dir]);
  assert.equal(sessions[0]?.workspacePath, dir);
  assert.equal(sessions[0]?.title, 'Native Amp title');
  const source = await a.readSession(ref);
  assert.equal(source.turns.length, 2);
  assert.equal(source.title, 'Native Amp title');
  assert.equal(source.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Actual Amp output');
  assert.ok(source.turns[0]?.steps[0]?.toolCalls[0]?.isError);
  assert.equal(source.activeContext, undefined);
  assert.deepEqual(source.compactions.map(c => [c.kind, c.summaryText]), [['source-boundary', 'Amp summary evidence']]);
  const compiled = compileToDshV4(source, opts);
  validateDshV4Events(compiled.header, compiled.events);
  assert.ok(compiled.events.some(e => e.type === 'plugin:session-importer/source-checkpoint'));
  assert.doesNotMatch(JSON.stringify(compiled), /TRANSIENT_OUTPUT|T-unfetched/);
});

test('Kiro v1 archives only typed public tool output and never treats session state as a replay boundary', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kiro-v1-evidence-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'sessions/cli');
  await mkdir(dir, { recursive: true });
  const meta = join(dir, `${id}.json`);
  await writeFile(meta, JSON.stringify({ session_id: id, title: 'Kiro native title', cwd: root,
    session_state: { rts_model_state: { summary: 'PRIVATE_RUNTIME' } } }));
  const path = await writeRows(dir, [
    { version: 'v1', kind: 'Prompt', data: { content: [{ kind: 'text', data: 'Kiro question' }] } },
    { version: 'v1', kind: 'AssistantMessage', data: { content: [
      { kind: 'toolUse', data: { toolUseId: 't1', name: 'inspect', input: {} } },
    ] } },
    { version: 'v1', kind: 'ToolResults', data: { content: [
      { kind: 'toolResult', data: { toolUseId: 't1', status: 'Error', content: [
        { kind: 'text', data: 'Kiro visible tool result' }, { kind: 'image', data: 'PRIVATE_ATTACHMENT' },
        { kind: 'thinking', data: { text: 'PRIVATE_THINKING' } },
      ] } },
    ], results: { t1: { state: 'PRIVATE_RICH_OUTCOME' } } } },
  ]);
  const a = new KiroCliAdapter(), ref = { agentId: a.id, sessionId: id, sourcePath: path };
  const source = await a.readSession(ref);
  assert.equal(source.title, 'Kiro native title');
  assert.equal(source.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Kiro visible tool result');
  assert.ok(source.turns[0]?.steps[0]?.toolCalls[0]?.isError);
  assert.equal(source.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  await writeFile(meta, JSON.stringify({ session_id: id, title: 'Renamed', cwd: root }));
  const renamed = await a.readSession(ref);
  assert.equal(renamed.title, 'Renamed');
  assert.notEqual(renamed.sourceHash, source.sourceHash);
  await writeFile(meta, JSON.stringify({ session_id: 'foreign' }));
  assert.deepEqual((await a.discoverLocal([root])).sessions, []);
  await assert.rejects(a.readSession(ref), /metadata names another session/);
});

test('Kiro V3 discovers hashed and direct layouts and imports only the public JSONL archive', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kiro-v3-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionId = `sess_${id}`, emptyId = `sess_${id.replace(/1$/, '2')}`;
  const sessionsRoot = join(root, 'sessions'), folder = join(sessionsRoot, 'workspace-hash', sessionId);
  const direct = join(sessionsRoot, emptyId);
  await mkdir(folder, { recursive: true });
  await mkdir(direct);
  const path = join(folder, 'session.json'), journal = join(folder, 'messages.jsonl');
  const metadata = { id: sessionId, schemaVersion: '1.0.0', dataModelVersion: 1, workspacePaths: ['relative', root],
    title: 'Kiro V3 title', createdAt: '2026-11-25T08:00:00Z', lastModifiedAt: '2026-11-25T09:00:00Z' };
  await writeFile(path, JSON.stringify(metadata));
  await writeFile(join(direct, 'session.json'), JSON.stringify({ ...metadata, id: emptyId, title: 'Metadata only' }));
  const log = (payloads: object[]) => payloads.map((payload, i) =>
    JSON.stringify({ id: `msg-${i}`, timestamp: '2026-11-25T08:00:00Z', payload })).join('\n') + '\n';
  const payloads = [
    { type: 'user', content: 'Kiro earlier question', images: ['PRIVATE_IMAGE'] },
    { type: 'assistant', content: 'PRIVATE_THINKING', operationType: 'reasoning' },
    { type: 'assistant', content: 'Public reply', operationType: 'text', reasoningSignature: 'PRIVATE_SIG' },
    { type: 'tool_call', toolCallId: 't1', toolName: 'inspect', status: 'requested', args: {} },
    { type: 'tool_call', toolCallId: 't1', toolName: 'inspect', status: 'executing', args: {} },
    { type: 'tool_result', toolCallId: 't1', content: 'Public evidence', success: false },
    { type: 'user', content: 'PRIVATE_INJECTION', syntheticUserMessageReason: 'agent-initiated-prompt' },
    { type: 'compaction', summary: 'Saved Kiro summary', effectiveFromMessageId: 'msg-0' },
    { type: 'user', content: 'Current Kiro question' },
    { type: 'assistant', content: 'Current reply '.repeat(2500) },
  ];
  await writeFile(journal, log(payloads));
  const a = new KiroCliAdapter(), ref = { agentId: a.id, sessionId, sourcePath: path };
  const before = await readFile(journal);
  const source = await a.readSession(ref);
  const { sessions } = await a.discoverLocal([root, sessionsRoot]);
  assert.deepEqual(sessions.map(s => [s.sessionId, s.workspacePath, s.bodyAvailable]).sort(),
    [[sessionId, root, true], [emptyId, root, false]]);
  assert.equal(source.title, metadata.title);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Kiro earlier question', 'Current Kiro question']);
  assert.equal(source.turns[0]?.steps.flatMap(step => step.toolCalls)[0]?.resultText, 'Public evidence');
  assert.equal(source.turns[0]?.steps.flatMap(step => step.toolCalls)[0]?.isError, true);
  assert.equal(source.compactions[0]?.summaryText, 'Saved Kiro summary');
  assert.equal(source.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  const options = { ...opts, budget: { nativeMaxTokens: 512 } };
  const compiled = compileToDshV4(source, options);
  assert.equal(compiled.manifest.coverage.importedSpan, 'all-observed');
  assert.equal(compiled.manifest.coverage.originalCompleteness, 'unknown');
  contents(source, 'bounded-history', options);
  assert.deepEqual(await readFile(journal), before);
  await assert.rejects(a.readSession({ ...ref, sessionId: emptyId, sourcePath: join(direct, 'session.json') }), /source file is missing/);
  await writeFile(path, JSON.stringify({ ...metadata, title: 'Renamed Kiro' }));
  assert.notEqual((await a.readSession(ref)).sourceHash, source.sourceHash);
  await writeFile(journal, Buffer.concat([before, Buffer.from([0xff])]));
  await assert.rejects(a.readSession(ref), /Invalid UTF-8/);
  await writeFile(journal, `${before.toString()}{broken\n`);
  await assert.rejects(a.readSession(ref), /refusing a partial import/);
  await writeFile(journal, log([...payloads, payloads[5]!]));
  await assert.rejects(a.readSession(ref), /Duplicate Kiro V3 tool record/);
  await writeFile(journal, log([
    { type: 'user', content: 'Retained before rewind' }, ...payloads.slice(0, 8),
    { type: 'tombstone', kind: 'checkpoint_revert', effectiveFromMessageId: 'msg-1' }, ...payloads.slice(8),
  ]));
  const rewound = await a.readSession(ref);
  assert.deepEqual(rewound.turns.map(turn => turn.userText), ['Retained before rewind', 'Current Kiro question']);
  assert.equal(rewound.compactions.length, 0);
  for (const mode of ['full-fidelity', 'resume-lite'] as const) {
    const built = compileToDshV4(rewound, { ...options, mode });
    validateDshV4Events(built.header, built.events);
    assert.equal(built.manifest.coverage.observedTurns, 2);
    assert.doesNotMatch(JSON.stringify(built.events), /Kiro earlier question|Public evidence|Saved Kiro summary/);
    if (native) {
      const stored = native.validateStoredEvents(built.header, JSON.parse(JSON.stringify(built.events)));
      native.assertReleasedV4Relationships({ header: built.header, events: stored, inheritedEventCount: 0 }, native.KNOWN_SESSION_EVENT_TYPES);
      const projection = new native.Session(built.header.id, stored, built.header, 'restore').deriveMessages();
      assert.match(JSON.stringify(projection), /Current Kiro question/);
      assert.doesNotMatch(JSON.stringify(projection), /Kiro earlier question|Public evidence|Saved Kiro summary/);
    }
  }
  await writeFile(journal, log([...payloads, { type: 'tombstone', kind: 'checkpoint_revert', effectiveFromMessageId: 'missing' }]));
  await assert.rejects(a.readSession(ref), /Kiro V3.*revert/i);
  await writeFile(path, JSON.stringify({ ...metadata, schemaVersion: '2.0.0' }));
  await assert.rejects(a.readSession(ref), /Unsupported Kiro V3/);
});

async function unifiedVibeFixture(root: string) {
  const dir = join(root, 'logs/session/unified', id);
  const generation = '0000000000000003', gen = join(dir, 'generations', generation);
  const sequence = 7, journal = join(dir, 'journal', '0000000000000008.jsonl');
  for (const folder of [gen, join(dir, 'journal'), join(dir, 'chunks')]) await mkdir(folder, { recursive: true });
  const path = join(dir, 'CURRENT'), agent = new MistralVibeAdapter();
  const ref = { agentId: agent.id, sessionId: id, sourcePath: path };
  const sha = (body: string) => createHash('sha256').update(body).digest('hex');
  const write = async (folder: string, name: string, value: unknown) => {
    const body = JSON.stringify(value);
    await writeFile(join(folder, name), `${body}\n`);
    return { path: name, sha256: sha(body) };
  };
  const chunk = async (value: object[], gzip = false) => {
    const body = JSON.stringify(value), digest = sha(body);
    await writeFile(join(dir, 'chunks', `${digest}.json${gzip ? '.gz' : ''}`),
      gzip ? gzipSync(`${body}\n`) : `${body}\n`);
    return digest;
  };
  const txt = (text: string, extra = {}) => ({ type: 'text', text, ...extra });
  const pub = (entryId: string, turnId: string, role: string, text: string) => ({
    id: entryId, sessionId: id, turnId, type: 'message', role,
    source: role === 'user' ? 'turn_start' : 'harness', generationStatus: 'completed',
    createdAt: 1_790_000_000_000, updatedAt: 1_790_000_000_000, content: [txt(text)],
  });
  const archive = [
    { ...pub('imported-1', 't1', 'user', 'ARCHIVE: old Vibe request'), turnId: null, source: 'harness' },
    pub('a1a', 't1', 'assistant', 'Old decision'),
    { sessionId: id, type: 'reasoning', text: 'PRIVATE_ARCHIVE' },
    pub('a2u', 't2', 'user', 'Current Vibe request'),
    { ...pub('draft', 't2', 'assistant', 'DISCARDED_DRAFT'), outcome: { type: 'discarded' } },
    { sessionId: id, turnId: 't2', type: 'effect', toolCallId: 'effect-1',
      detail: { kind: 'tool', toolName: 'list_files', input: {} }, state: { status: 'completed', outputText: 'Public tool evidence' } },
    pub('a2a', 't2', 'assistant', 'Current Vibe answer'),
  ];
  const contextRow = (role: string, content: object[], fields = {}, source = 'history') => ({
    message: { role, content, ...fields }, source,
  });
  const checkpoint = [
    contextRow('user', [txt('PRIVATE_HOOK')], { context: true }, 'injection'),
    contextRow('user', [txt('You are continuing a trajectory after a context compaction.\n\n' +
      'Here are some of the most recent previous user messages, preserved verbatim where possible. Treat them as prior context, not as new requests.\n\n<previous_user_messages>')], {}, 'injection'),
    contextRow('user', [txt('</previous_user_messages>\n\nHere is a summary of what has happened so far:\n\n<compaction_summary>\n' +
      'Retained Vibe summary\n</compaction_summary>')], {}, 'injection'),
    contextRow('user', [txt('HOOK_REWRITE', { _meta: { 'vibe.hookOriginalText': 'Current Vibe request' } }),
      txt('PRIVATE_HOOK_BLOCK', { _meta: { 'vibe.hookContext': true } }), { type: 'image', data: 'PRIVATE_IMAGE' }]),
    contextRow('assistant', [{ type: 'reasoning', content: [{ type: 'text', text: 'PRIVATE_CORE' }] },
      { type: 'tool_call', id: 'effect-1', name: 'list_files', arguments: { type: 'json', raw: '{}', value: {} } }]),
    contextRow('tool', [txt('Window tool result')], { tool_call_id: 'effect-1', name: 'list_files', outcome: 'failure' }),
    contextRow('assistant', [txt('Current Vibe answer')]),
  ];
  const publish = async ({
    mode = 'pooled', entries = archive, messages = checkpoint, minor = 11, state = 'quiescent', manifestPatch = {},
  }: {
    mode?: 'pooled' | 'inline'; entries?: object[]; messages?: object[]; minor?: number;
    state?: string; manifestPatch?: Record<string, unknown>;
  } = {}) => {
    const chunked = mode === 'pooled';
    const cp = await write(gen, 'checkpoint.json', { checkpoint_version: 1, compaction_count: 1,
      turn: { type: 'terminal' }, context: { messages: chunked ? [] : messages } });
    const projection = await write(gen, 'projection-state.json', {
      projection_state_version: 1, session_id: id, snapshot_sequence: sequence, watermark: 10,
      snapshot: { format: 'harness.public-session-state/v1', session: { id },
        history: { range: 'latest', entries: chunked ? [] : entries } },
    });
    const runtime = await write(gen, 'runtime-state.json', { runtime_state_version: 3, session_id: id, snapshot_sequence: sequence,
      session_metadata: { cwd: root, root_session_id: id }, core_capabilities: null, other_internal_state: 'PRIVATE_RUNTIME' });
    const early = chunked ? await chunk(entries.slice(0, 3)) : undefined;
    const late = chunked ? await chunk(entries.slice(3), true) : undefined;
    const active = chunked ? await chunk(messages, true) : undefined;
    const capability = chunked ? await chunk([{ private: 'PRIVATE_CAPABILITY' }]) : undefined;
    const manifest = await write(gen, 'manifest.json', {
      manifest_version: 1, session_id: id, generation, snapshot_sequence: sequence, execution_state: state,
      created_at: '2026-09-21T14:13:20.000Z', checkpoint: { ...cp, checkpoint_version: 1, chunks: active && [active] },
      projection_state: { ...projection, chunks: early && [early, late] },
      runtime_state: { ...runtime, chunks: capability && [capability] },
      recovery_journal_segment: { path: 'journal/0000000000000008.jsonl', first_sequence: 8 },
      ...manifestPatch,
    });
    await write(dir, 'CURRENT', { store_format: 'mistral.vibe.unified-session-store/v1', store_format_minor: minor,
      session_id: id, generation, snapshot_sequence: sequence, manifest_sha256: manifest.sha256 });
    return { early, late, active };
  };
  await writeFile(journal, '');
  await write(dir, 'meta.json', { session_id: id, title: 'Vibe native title', environment: { working_directory: root } });
  return { ref, agent, dir, gen, journal, publish, archive, checkpoint };
}

test('Vibe Unified discovers a stable generation and keeps archive, Core window, and DSH budget independent', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vibe-unified-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { ref, agent, publish, archive, checkpoint } = await unifiedVibeFixture(root);
  for (const mode of ['inline', 'pooled'] as const) {
    await publish({ mode, minor: mode === 'inline' ? 1 : 11 });
    const source = await agent.readSession(ref); // Cold read, before discovery.
    assert.equal(source.title, 'Vibe native title');
    assert.equal(source.originalCwd, root);
    assert.deepEqual(source.turns.map(turn => turn.userText), ['ARCHIVE: old Vibe request', 'Current Vibe request']);
    assert.equal(source.turns[1]?.steps.flatMap(step => step.toolCalls)[0]?.resultText, 'Public tool evidence');
    const projected = JSON.stringify(contents(source));
    assert.match(projected, /Retained Vibe summary.*Current Vibe request.*Window tool result.*Current Vibe answer/);
    assert.doesNotMatch(projected, /ARCHIVE|PRIVATE|HOOK_REWRITE|Public tool evidence/);
    assert.doesNotMatch(JSON.stringify(source), /PRIVATE|HOOK_REWRITE|DISCARDED_DRAFT/);
    const { sessions } = await agent.discoverLocal([root, join(root, 'logs/session')]);
    assert.deepEqual(sessions.map(s => [s.bodyAvailable, s.title, s.workspacePath]), [[true, source.title, root]]);
    assert.ok(sessions[0]!.sizeBytes > (await readFile(ref.sourcePath)).length);
  }
  await publish({ entries: [...archive], messages: [...checkpoint.slice(0, -1),
    { source: 'history', message: { role: 'assistant', content: [{ type: 'text', text: 'Window answer '.repeat(3000) }] } },
  ] });
  const large = await agent.readSession(ref);
  const budget = { ...opts, budget: { nativeMaxTokens: 512 } };
  const compiled = compileToDshV4(large, budget);
  assert.equal(compiled.manifest.coverage.importedSpan, 'all-observed');
  assert.equal(compiled.manifest.coverage.originalCompleteness, 'unknown');
  const bounded = JSON.stringify(contents(large, 'bounded-history', budget));
  assert.match(bounded, /Window answer/);
  assert.doesNotMatch(bounded, /ARCHIVE|Public tool evidence/);
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
});

test('Vibe Unified refuses unsupported or changed durable components rather than importing partial history', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vibe-invalid-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { ref, agent, dir, gen, journal, publish, archive, checkpoint } = await unifiedVibeFixture(root);
  await publish({ minor: 12 });
  assert.equal((await agent.discoverLocal([root])).sessions[0]?.bodyAvailable, false);
  await assert.rejects(agent.readSession(ref), /Unsupported Vibe Unified store version/);
  await publish({ state: 'recoverable' });
  await assert.rejects(agent.readSession(ref), /not quiescent/);
  await publish({ manifestPatch: { projection_state: { path: '../foreign.json', sha256: 'a'.repeat(64) } } });
  await assert.rejects(agent.readSession(ref), /generation filename/);
  const { early, active } = await publish();
  const original = await agent.readSession(ref);
  const pointer = await readFile(ref.sourcePath);
  await writeFile(ref.sourcePath, pointer.toString().replace(/"manifest_sha256":"[a-f0-9]+"/, `"manifest_sha256":"${'0'.repeat(64)}"`));
  await assert.rejects(agent.readSession(ref), /document digest mismatch/);
  await writeFile(ref.sourcePath, pointer);
  const opened = await openVibeGeneration(ref.sourcePath, ref.sessionId);
  await writeFile(journal, '{}\n');
  await assert.rejects(opened.confirm(), /source changed; preview again/);
  await assert.rejects(agent.readSession(ref), /Unsupported Vibe Unified recovery journal record/);
  await writeFile(journal, '');
  for (const path of [join(gen, 'projection-state.json'), join(dir, 'chunks', `${early}.json`),
    join(dir, 'chunks', `${active}.json.gz`)]) {
    const before = await readFile(path);
    await writeFile(path, path.endsWith('.gz') ? gzipSync('[{}]\n') : '[{}]\n');
    await assert.rejects(agent.readSession(ref), /digest mismatch/);
    await writeFile(path, before);
  }
  const plain = join(dir, 'chunks', `${early}.json`), substitute = join(dir, 'substitute.json');
  await writeFile(substitute, await readFile(plain));
  await rm(plain);
  await symlink(substitute, plain);
  await assert.rejects(agent.readSession(ref));
  await publish({ mode: 'inline', entries: [ ...archive, { ...archive[0], sessionId: 'unrelated' } ] });
  await assert.rejects(agent.readSession(ref), /history entry names another session/);
  await publish({ mode: 'inline', messages: checkpoint.filter(row => row.message.role !== 'tool') });
  const unbalanced = await agent.readSession(ref);
  assert.equal(unbalanced.activeContext, undefined);
  assert.notEqual(unbalanced.sourceHash, original.sourceHash);
  assert.equal(unbalanced.turns.length, original.turns.length);
});

test('Vibe Unified folds verified public recovery records and excludes the stale Core window', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vibe-journal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { ref, agent, journal, publish, archive } = await unifiedVibeFixture(root);
  await publish();
  const baseline = await agent.readSession(ref);
  assert.ok(baseline.activeContext);
  const append = (id: string, role: 'user' | 'assistant', text: string) => ({ op: 'append_entry',
    entry: { id, type: 'message', sessionId: ref.sessionId, turnId: 't3', role,
      source: role === 'user' ? 'turn_start' : 'harness', generationStatus: 'completed',
      content: [{ type: 'text', text }] } });
  function records(items: [string, object][], start = 8, breakChain = false) {
    let previous_record_sha256: string | null = null;
    return items.map(([type, payload], i) => {
      const body = JSON.stringify({ payload, previous_record_sha256: breakChain && i === 1 ? null : previous_record_sha256, recovery_journal_record_version: 1,
        sequence: start + i, type });
      const digest = createHash('sha256').update(body).digest('hex');
      previous_record_sha256 = digest;
      return body.replace(',"recovery_journal_record_version":', `,"record_sha256":"${digest}","recovery_journal_record_version":`) + '\n';
    }).join('');
  }
  const relocated = join(root, 'relocated');
  const projection = { format: 'harness.public-session-state/v1', session: { id: ref.sessionId },
    history: { range: 'latest', entries: archive } };
  const history = records([
    ['core_input', { input: { private: 'PRIVATE_RECOVERY_INPUT' } }],
    ['projection_advanced', { watermark: 11, snapshot: projection }],
    ['session_relocated', { watermark: 11, metadata: { cwd: relocated }, delta: [] }],
    ['projection_delta', { watermark: 12, delta: [
      { op: 'set_history_entries', entries: [...archive, archive[3]] },
      { op: 'replace_entry', id: 'a2a', entry: { ...archive[6], content: [{ type: 'text', text: 'Corrected Vibe answer' }] } },
      { op: 'remove_entry', id: 'a2u' },
      { op: 'set_envelope', state: { ...projection, history: { range: 'latest', entries: [] } } },
      append('a3u', 'user', 'Recovered Vibe request'), append('a3a', 'assistant', 'Recovered Vibe answer '.repeat(1_000)),
    ] }],
  ]);
  const raw = history + '{"torn":"PRIVATE_TORN';
  await writeFile(journal, raw);
  const discovered = (await agent.discoverLocal([root])).sessions[0]!;
  assert.equal(discovered.bodyAvailable, true);
  assert.equal(discovered.workspacePath, relocated);
  const recovered = await agent.readSession(ref);
  assert.equal(recovered.originalCwd, relocated);
  assert.equal(recovered.activeContext, undefined);
  assert.notEqual(recovered.sourceHash, baseline.sourceHash);
  assert.deepEqual(recovered.turns.map(turn => turn.userText), ['ARCHIVE: old Vibe request', 'Recovered Vibe request']);
  assert.doesNotMatch(JSON.stringify(recovered), /PRIVATE_|Current Vibe request|Current Vibe answer/);
  const options = { ...opts, budget: { nativeMaxTokens: 512 } };
  const compiled = compileToDshV4(recovered, options);
  assert.equal(compiled.manifest.coverage.observedTurns, 2);
  assert.equal(compiled.manifest.activeContext.excerptFrom, 'archive');
  assert.match(JSON.stringify(contents(recovered, 'bounded-history', options)), /Recovered Vibe request.*Recovered Vibe answer/);
  assert.doesNotMatch(JSON.stringify(compiled), /Retained Vibe summary|PRIVATE_/);
  if (native) {
    const stored = native.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
    const restored = new native.Session(compiled.header.id, stored, compiled.header, 'restore').deriveMessages();
    assert.match(JSON.stringify(restored), /Recovered Vibe request.*Recovered Vibe answer/);
    assert.doesNotMatch(JSON.stringify(restored), /Retained Vibe summary|PRIVATE_/);
  }
  assert.equal(await readFile(journal, 'utf8'), raw);
  await writeFile(journal, history);
  assert.equal((await agent.readSession(ref)).sourceHash, recovered.sourceHash);

  await writeFile(journal, history.replace('Corrected Vibe answer', 'Changed Vibe answer'));
  await assert.rejects(agent.readSession(ref), /journal digest mismatch/);
  await writeFile(journal, records([['projection_delta', { watermark: 12, delta: [] }]], 9));
  await assert.rejects(agent.readSession(ref), /journal sequence gap/);
  await writeFile(journal, records([
    ['projection_delta', { watermark: 12, delta: [] }], ['projection_delta', { watermark: 12, delta: [] }],
  ], 8, true));
  await assert.rejects(agent.readSession(ref), /journal chain mismatch/);
  await writeFile(journal, records([['projection_delta', { watermark: 9, delta: [] }]]));
  await assert.rejects(agent.readSession(ref), /watermark moved backwards/);
  await writeFile(journal, records([['projection_delta', { watermark: 12, delta: [
    { op: 'remove_entry', id: 'missing' },
  ] }]]));
  await assert.rejects(agent.readSession(ref), /references an absent entry/);
  await writeFile(journal, records([['projection_delta', { watermark: 12, delta: [
    { ...append('foreign', 'user', 'Wrong session'), entry: { ...append('foreign', 'user', 'Wrong session').entry, sessionId: 'foreign' } },
  ] }]]));
  await assert.rejects(agent.readSession(ref), /names another session/);
});

test('iFlow 0.5.19 starts its text-only disk continuation at the latest compact summary', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'iflow-context-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const user = (uuid: string, parentUuid: string | null, time: number, content: string, extra = {}) =>
    ({ uuid, parentUuid, sessionId: id, version: '0.5.19', type: 'user',
      timestamp: new Date(time).toISOString(), message: { role: 'user', content }, ...extra });
  const rows = [
    user('old', null, 1, 'Archived iFlow prompt'),
    user('earlier', 'old', 2, 'Old checkpoint', { isCompactSummary: true }),
    user('latest', 'earlier', 3, 'Active summary', { isCompactSummary: true }),
    user('now', 'latest', 4, 'Current task'),
  ];
  const path = await writeRows(dir, rows);
  const a = new IFlowCliAdapter(), ref = { agentId: a.id, sessionId: id, sourcePath: path };
  const source = await a.readSession(ref);
  assert.equal(source.turns.length, 2);
  const projected = JSON.stringify(contents(source, 'native-resume'));
  assert.match(projected, /Active summary.*Current task/);
  assert.doesNotMatch(projected, /Old checkpoint|Archived iFlow prompt/);
  await writeRows(dir, [...rows, user('unknown', 'now', 5, 'Unknown version', { version: '0.6.0' })]);
  assert.equal((await a.readSession(ref)).activeContext, undefined);
});
