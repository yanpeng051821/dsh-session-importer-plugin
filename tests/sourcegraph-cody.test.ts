import assert from 'node:assert/strict';
import { mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { SourcegraphCodyAdapter } from '../src/adapters/sourcegraph-cody.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const a = new SourcegraphCodyAdapter(), agentId = a.id, id = 'Tue, 18 Nov 2025 12:00:00 GMT';
const chat = (title: string | undefined, prompt: string) => ({
  id, chatTitle: title, lastInteractionTimestamp: '2025-11-18T12:05:00Z',
  interactions: [{ humanMessage: { speaker: 'human', text: prompt }, assistantMessage: { speaker: 'assistant', text: 'Saved answer' } }],
});
const temp = async (t: TestContext) => {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'dsh-cody-')));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
};
const state = (chatMap: object) => JSON.stringify({ 'cody-local-chatHistory-v2': chatMap });

test('Cody detects global and named profiles, isolates same chat IDs by account and never writes the SQLite source', async t => {
  const root = await temp(t), user = join(root, 'User'), base = join(user, 'globalStorage', 'state.vscdb');
  const named = join(user, 'profiles', 'secondary', 'globalStorage', 'state.vscdb');
  const accounts = { 'https://internal.example/-first-user': { chat: { [id]: chat('Native title', 'First account') } },
    'https://internal.example/-second-user': { chat: { [id]: chat(undefined, 'Other account') } } };
  for (const path of [base, named]) {
    await mkdir(dirname(path), { recursive: true });
    const db = new DatabaseSync(path);
    t.after(() => db.close());
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE ItemTable(key TEXT PRIMARY KEY, value BLOB);');
    db.prepare('INSERT INTO ItemTable VALUES (?,?)').run('sourcegraph.cody-ai', Buffer.from(state(accounts)));
  }
  const before = await Promise.all([base, `${base}-wal`].map(p => readFile(p)));
  assert.ok((await a.detect([root])).roots.includes(named));
  const { sessions, warning } = await a.discoverLocal([root, base, named]);
  assert.equal(warning, undefined);
  assert.equal(sessions.length, 4);
  assert.equal(new Set(sessions.map(s => s.sessionId)).size, 4);
  assert.equal(new Set(sessions.map(s => s.project?.id)).size, 4);
  assert.doesNotMatch(JSON.stringify(sessions), /internal\.example|first-user|second-user/);
  const chosen = sessions.find(s => s.title === 'Native title' && s.sourcePath === base)!;
  assert.ok(chosen.sessionId.endsWith(id));
  assert.equal(chosen.project?.path, null);
  assert.equal(chosen.workspacePath, undefined);
  const s = await new SourcegraphCodyAdapter().readSession(chosen);
  assert.equal(s.title, 'Native title');
  assert.equal(s.turns[0]?.userText, 'First account');
  assert.equal(s.activeContext, undefined);
  await assert.rejects(a.readSession({ ...chosen, sourcePath: named }), /removed|not be found/);
  await assert.rejects(a.readSession({ ...chosen, sourceProfile: sessions.find(s => s.title === 'Other account')!.sourceProfile }), /account changed/);
  assert.deepEqual(await Promise.all([base, `${base}-wal`].map(p => readFile(p))), before);
});

test('Cody reads both official exports, verifies map identity, and excludes flattened duplicate IDs', async t => {
  const root = await temp(t), keyed = join(root, 'keyed.json'), flat = join(root, 'flat.json');
  const item = chat('Saved name', 'Unique question'), unique = { ...chat(undefined, 'Still available'), id: 'unique' };
  await writeFile(keyed, JSON.stringify({ chat: { [id]: item } }));
  await writeFile(flat, JSON.stringify([item, unique]));
  const { sessions } = await a.discoverLocal([keyed, flat]);
  assert.equal(sessions.length, 3);
  const entry = sessions.find(s => s.sourcePath === keyed)!;
  assert.equal((await a.readSession(entry)).title, 'Saved name');
  assert.equal((await a.readSession(entry)).originalCwd, undefined);
  await writeFile(flat, JSON.stringify([item, chat('Collision', 'Another account is unknown'), unique]));
  const duplicate = await a.discoverLocal([flat]);
  assert.match(duplicate.warning ?? '', /ambiguous/i);
  assert.equal(duplicate.sessions.length, 1);
  await assert.rejects(a.readSession(sessions.find(s => s.sourcePath === flat && s.title === 'Saved name')!), /ambiguous/i);
  await writeFile(keyed, JSON.stringify({ chat: { wrong: item } }));
  await assert.rejects(a.readSession(entry), /identity/);
  await writeFile(keyed, `{"chat":{${JSON.stringify(id)}:${JSON.stringify(item)}},"chat":{}}`);
  await assert.rejects(a.readSession(entry), /unsupported/i);
  const linked = join(root, 'linked.json');
  await symlink(keyed, linked);
  await assert.rejects(a.readSession({ ...entry, sourcePath: linked }), /regular/);
});

test('Cody preserves observed tool pairs and DSH sees only the budgeted continuation', async t => {
  const root = await temp(t), path = join(root, 'history.json');
  const tool = { type: 'tool_call', tool_call: { id: 'tool-a', name: 'Read', arguments: '{"path":"a.txt"}' } };
  const entry = {
    ...chat('Renamed', 'ignored'), interactions: [
      { humanMessage: { speaker: 'human', text: `EARLY_DIALOGUE ${'earlier detail '.repeat(1500)}` }, assistantMessage: null },
      { humanMessage: { speaker: 'human', text: 'LATEST_PROMPT', editorState: 'PRIVATE_EDITOR', contextFiles: ['PRIVATE_CONTEXT'] },
        assistantMessage: { speaker: 'assistant', text: 'Using a tool', content: [tool, { type: 'text', text: 'Using a tool' }],
          processes: ['PRIVATE_PROCESS'], subMessages: ['PRIVATE_SUBMESSAGE'] } },
      { humanMessage: { speaker: 'human', content: [{ type: 'tool_result', tool_result: { id: 'tool-a', content: 'Read evidence' } },
        { type: 'text', text: 'NOT_ANOTHER_PROMPT' }] },
        assistantMessage: { speaker: 'assistant', content: [{ type: 'text', text: 'Final response' },
          { type: 'text', text: 'PRIVATE_SIGNATURE', signature: 'hidden' }, { type: 'thinking', text: 'PRIVATE_THINK' }] } },
      { humanMessage: { speaker: 'human', text: '<environment_context>PRIVATE_INJECTED' },
        assistantMessage: { speaker: 'assistant', text: 'PRIVATE_ORPHAN' } },
    ],
  };
  await writeFile(path, JSON.stringify([entry]));
  const [ref] = (await a.discoverLocal([path])).sessions, source = await a.readSession(ref!);
  assert.equal(source.turns.length, 2);
  assert.equal(source.turns[1]?.steps[0]?.toolCalls[0]?.resultText, 'Read evidence');
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_|NOT_ANOTHER_PROMPT/);
  const compiled = compileToDshV4(source, { mode: 'full-fidelity', cwd: root, sessionId: 'cody', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.coverage.observedTurns, 2);
  assert.equal(compiled.manifest.coverage.importedSpan, 'all-observed');
  assert.equal(compiled.manifest.activeContext.kind, 'bounded-history');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
  assert.match(JSON.stringify(compiled.events), /EARLY_DIALOGUE/);
  const { DSH_CONTRACT_MODULE, DSH_SESSION_MODULE, DSH_FORMAT_MODULE } = process.env;
  if (DSH_CONTRACT_MODULE && DSH_SESSION_MODULE && DSH_FORMAT_MODULE) {
    const sdk = { ...await import(DSH_CONTRACT_MODULE), ...await import(DSH_SESSION_MODULE), ...await import(DSH_FORMAT_MODULE) };
    const stored = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
    sdk.assertReleasedV4Relationships({ header: compiled.header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
    const messages = JSON.stringify(new sdk.Session(compiled.header.id, stored, compiled.header, 'restore').deriveMessages());
    assert.match(messages, /LATEST_PROMPT.*Final response.*Read evidence/);
    assert.match(messages, /Excerpt: clipped to fit the continuation budget/);
    assert.doesNotMatch(messages, /PRIVATE_|(?:earlier detail ){100}/);
  }
  const original = source.sourceHash;
  await writeFile(path, JSON.stringify([{ ...entry, chatTitle: 'Changed title' }]));
  assert.notEqual((await a.readSession(ref!)).sourceHash, original);
});

test('Cody streams a multi-session export and keeps only the selected conversation', async t => {
  const root = await temp(t), path = join(root, 'large.json'), fd = await open(path, 'w');
  try {
    await fd.write('{"chat":{');
    for (let i = 0; i < 72; i++) {
      const other = String(i), value = { ...chat(undefined, 'Other'), id: other, ignored: 'x'.repeat(1024 * 1024) };
      await fd.write(`${JSON.stringify(other)}:${JSON.stringify(value)},`);
    }
    await fd.write(`${JSON.stringify(id)}:${JSON.stringify(chat('Selected', 'Last selected'))}}}`);
  } finally { await fd.close(); }
  const { execFile } = await import('node:child_process'), { promisify } = await import('node:util');
  const module = new URL('../src/adapters/sourcegraph-cody.ts', import.meta.url).href;
  const code = `
    import assert from 'node:assert/strict';
    import { SourcegraphCodyAdapter } from ${JSON.stringify(module)};
    const a = new SourcegraphCodyAdapter(), path = process.argv[1];
    const { sessions } = await a.discoverLocal([path]);
    assert.equal(sessions.length, 73);
    const chosen = sessions.find(s => s.title === 'Selected');
    const s = await a.readSession(chosen);
    assert.deepEqual(s.turns.map(t => t.userText), ['Last selected']);
  `;
  await promisify(execFile)(process.execPath, ['--max-old-space-size=64', '--input-type=module', '-e', code, path], { timeout: 60_000 });
});

test('Cody is selectable in the host and preview returns metadata without transcript excerpts', async t => {
  const root = await temp(t), path = join(root, 'cody-export.json');
  await writeFile(path, JSON.stringify({ chat: { [id]: chat('Visible title', 'PRIVATE_PREVIEW_BODY') } }));
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const cleanup: (() => void | Promise<void>)[] = [];
  apply({
    connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    workspaceRegistry: { list: async () => [], create: async () => { throw Error('Unexpected workspace creation'); } },
    sessionPersistence: { create: async () => { throw Error('Unexpected session creation'); }, open: async () => { throw Error('Unexpected session access'); } },
    effect(fn) { const dispose = fn(); if (dispose) cleanup.push(dispose); },
  }, { directory: join(root, 'host') });
  t.after(async () => { for (const dispose of cleanup.reverse()) await dispose(); });
  async function request(endpoint: string, body?: object) {
    const url = new URL(`http://local/api/session-importer/${endpoint}`);
    const result = await routes.get(url.pathname)!.fetch(new Request(url, body && { method: 'POST', body: JSON.stringify(body) }));
    assert.equal(result.status, 200);
    return result.json();
  }
  await request('custom-roots', { agentId, path });
  const { sessions } = await request(`local-index?agent=${agentId}`);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].title, 'Visible title');
  const preview = await request('preview', { ref: sessions[0], budget: { nativeMaxTokens: 512 } });
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.equal(preview.manifest.coverage.originalCompleteness, 'unknown');
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_PREVIEW_BODY|previewTurns/);
});
