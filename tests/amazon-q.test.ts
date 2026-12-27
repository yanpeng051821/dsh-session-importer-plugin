import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AmazonQAdapter } from '../src/adapters/amazon-q.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const date = '2026-12-04T00:00:00Z';
const user = (content: object, cwd?: string) => ({ content, timestamp: date, additional_context: 'PRIVATE_HOOK_CONTEXT',
  env_context: { env_state: { current_working_directory: cwd, environment_variables: ['PRIVATE_ENV'] } } });
const exchange = (prompt: string, content: string, cwd?: string) =>
  ({ user: user({ Prompt: { prompt } }, cwd), assistant: { Response: { content } } });

test('Amazon Q discovers one SQLite snapshot per project and separates the published disk window from the archive', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'amazon-q-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'amazon-q'), path = join(dir, 'data.sqlite3');
  await mkdir(dir);
  const project = join(root, 'project'), other = join(root, 'other');
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE conversations(key TEXT PRIMARY KEY,value TEXT); CREATE TABLE auth(key TEXT,value TEXT);');
    db.prepare('INSERT INTO auth VALUES(?,?)').run('credential', 'PRIVATE_AUTH');
    const items = [
      exchange('Earlier prompt', 'Earlier answer', project),
      { user: user({ Prompt: { prompt: 'Retained prompt' } }, project), assistant: { ToolUse: { content: '', tool_uses: [
        { id: 'r', name: 'read_file', args: { path: 'example.txt' }, orig_args: { hidden: 'PRIVATE_TOOL_ARGS' } },
      ] } } },
      { user: user({ CancelledToolUses: { prompt: 'Replacement prompt', tool_use_results: [
        { tool_use_id: 'r', status: 'Error', content: [{ Text: 'Cancelled' }, { Json: { detail: 'public' } }] },
      ] } }, project), assistant: { Response: { content: 'Current reply '.repeat(3500) } } },
    ];
    const state = { conversation_id: 'same-id', history: items, valid_history_range: [1, 3], next_message: null,
      latest_summary: ['Saved summary', { request_id: 'PRIVATE_REQUEST' }],
      transcript: ['PRIVATE_RAW_TRANSCRIPT'], tools: { stored: 'PRIVATE_TOOLS' } };
    const put = db.prepare('INSERT OR REPLACE INTO conversations VALUES(?,?)');
    put.run(project, JSON.stringify(state));
    put.run(other, JSON.stringify({ ...state, history: [exchange('Other project', 'Other reply', other)], valid_history_range: [0, 0] }));
    put.run(join(root, 'bad'), '{bad');
    const adapter = new AmazonQAdapter();
    assert.ok(new AdapterRegistry().get('amazon-q') instanceof AmazonQAdapter);
    const { roots } = await adapter.detect([root, dir, path]);
    const { sessions } = await adapter.discoverLocal(roots.filter(p => p.startsWith(root)));
    assert.equal(sessions.length, 2);
    assert.notEqual(sessions[0]?.sessionId, sessions[1]?.sessionId);
    const ref = sessions.find(s => s.workspacePath === project)!;
    const before = await Promise.all([readFile(path), readFile(`${path}-wal`)]);
    const source = await new AmazonQAdapter().readSession(ref);
    assert.equal(source.title, 'Earlier prompt');
    assert.deepEqual(source.turns.map(turn => turn.userText), ['Earlier prompt', 'Retained prompt', 'Replacement prompt']);
    const tool = source.turns[1]?.steps[0]?.toolCalls[0];
    assert.equal(tool?.isError, true);
    assert.equal(tool?.resultText, 'Cancelled\n{"detail":"public"}');
    assert.equal(source.compactions[0]?.summaryText, 'Saved summary');
    assert.equal(source.activeContext?.kind, 'native-resume');
    assert.match(JSON.stringify(source.activeContext), /Saved summary.*Retained prompt.*Cancelled.*Replacement prompt/s);
    assert.doesNotMatch(JSON.stringify(source.activeContext), /Earlier prompt|Earlier answer/);
    assert.doesNotMatch(JSON.stringify(source), /PRIVATE_|Other project/);
    const otherSource = await adapter.readSession(sessions.find(s => s.workspacePath === other)!);
    assert.equal(otherSource.activeContext?.kind, 'native-resume');
    const compiled = compileToDshV4(source, { sessionId: 'amazon-q-import', cwd: project, mode: 'full-fidelity',
      budget: { nativeMaxTokens: 512 } });
    validateDshV4Events(compiled.header, compiled.events);
    assert.equal(compiled.manifest.coverage.originalCompleteness, 'unknown');
    assert.equal(compiled.manifest.coverage.observedTurns, 3);
    assert.equal(compiled.manifest.activeContext.excerptFrom, 'source-window');
    assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
    if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
      const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
        ...await import(process.env.DSH_FORMAT_MODULE) };
      const large = compileToDshV4(source, { sessionId: 'amazon-q-window', cwd: project, mode: 'full-fidelity',
        budget: { nativeMaxTokens: 40_000 } });
      for (const { header, events } of [large, compiled]) {
        const stored = sdk.validateStoredEvents(header, JSON.parse(JSON.stringify(events)));
        sdk.assertReleasedV4Relationships({ header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
        const restored = JSON.stringify(new sdk.Session(header.id, stored, header, 'restore').deriveMessages());
        assert.match(restored, /Replacement prompt/);
        assert.doesNotMatch(restored, /Earlier prompt|PRIVATE_/);
      }
    }
    assert.deepEqual(await Promise.all([readFile(path), readFile(`${path}-wal`)]), before);
    put.run(project, JSON.stringify({ ...state, valid_history_range: [2, 3] }));
    assert.equal((await adapter.readSession(ref)).activeContext, undefined);
    put.run(project, JSON.stringify({ ...state, conversation_id: 'replaced' }));
    await assert.rejects(adapter.readSession(ref), /was replaced/);
  } finally { db.close(); }
});

test('Amazon Q JSON exports require explicit selection and do not replay tangent or pending state', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'amazon-q-export-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'export.json'), project = join(root, 'project');
  const state = { conversation_id: 'exported', history: [exchange('Public prompt', 'Public answer', project)],
    next_message: user({ Prompt: { prompt: 'PRIVATE_PENDING' } }), valid_history_range: [0, 1],
    tangent_state: { main_history: [exchange('PRIVATE_OTHER_BRANCH', 'Prior answer')] } };
  const bytes = JSON.stringify(state, null, 2);
  await writeFile(path, bytes);
  const adapter = new AmazonQAdapter();
  assert.deepEqual((await adapter.discoverLocal([root])).sessions, []);
  const ref = (await adapter.discoverLocal([path])).sessions[0]!;
  assert.equal(ref.workspacePath, project);
  const source = await adapter.readSession(ref);
  assert.equal(source.activeContext, undefined);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Public prompt']);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  assert.equal(await readFile(path, 'utf8'), bytes);
  await writeFile(path, '{bad');
  await assert.rejects(adapter.readSession(ref), /Invalid Amazon Q conversation JSON/);
});
