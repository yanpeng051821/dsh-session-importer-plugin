import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { FactoryDroidAdapter } from '../src/adapters/factory-droid.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const lines = (...rows: object[]) => `${rows.map(row => JSON.stringify(row)).join('\n')}\n`;
const prompt = (id: string, content: string, visibility?: string) => ({ type: 'message', id,
  message: { role: 'user', content, visibility } });

test('Factory keeps native project buckets and parent links, including metadata-only sessions', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'factory-catalog-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bucket = join(root, 'sessions', '-project'), copy = join(root, 'copy', '-project');
  await Promise.all([mkdir(bucket, { recursive: true }), mkdir(copy, { recursive: true })]);
  const parent = join(bucket, 'parent.jsonl'), child = join(bucket, 'child.jsonl'), other = join(copy, 'parent.jsonl');
  const empty = join(bucket, 'empty.jsonl'), mismatch = join(bucket, 'foreign.jsonl');
  await writeFile(parent, lines({ type: 'session_start', id: 'parent', title: 'Native title', cwd: '/project' },
    prompt('notice', 'PRIVATE_UI_NOTICE', 'user_only'), prompt('q', 'Public question')));
  await writeFile(other, lines({ type: 'session_start', id: 'parent', cwd: '/project' }, prompt('q', 'Different profile')));
  await writeFile(child, lines({ type: 'session_start', id: 'child', callingSessionId: 'parent' }, prompt('q', 'Child work')));
  await writeFile(empty, lines({ type: 'session_start', id: 'empty' }, prompt('notice', 'Not a prompt', 'user_only')));
  await writeFile(mismatch, lines({ type: 'session_start', id: 'parent' }, prompt('q', 'Wrong identity')));
  const adapter = new FactoryDroidAdapter();
  const { sessions, warning } = await adapter.discoverLocal([root, join(root, 'copy'), parent]);
  assert.match(warning ?? '', /could not be read safely/);
  assert.equal(sessions.length, 4);
  const ref = (path: string) => sessions.find(row => row.sourcePath === path)!;
  assert.equal(ref(parent).title, 'Native title');
  assert.equal(ref(child).project?.id, ref(parent).project?.id);
  assert.equal(ref(child).project?.path, '/project');
  assert.equal(ref(child).workspacePath, undefined);
  assert.notEqual(ref(other).project?.id, ref(parent).project?.id);
  assert.equal(ref(child).parentSessionId, 'parent');
  assert.equal(ref(empty).bodyAvailable, false);
  const source = await new FactoryDroidAdapter().readSession(ref(child));
  assert.equal(source.relation, 'subagent');
  assert.equal(source.parentSessionId, 'parent');
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Child work']);
  assert.deepEqual((await adapter.readSession(ref(parent))).turns.map(turn => turn.userText), ['Public question']);
  await assert.rejects(adapter.readSession(ref(empty)), /no readable public user messages/);
  assert.equal((await adapter.discoverLocal([parent])).sessions.length, 1);
});

test('Factory public capture filters UI notices, keeps tool pairs, and refuses damaged history',
  { skip: !process.env.FACTORY_PUBLIC_TRANSCRIPT }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'factory-public-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const fixture = process.env.FACTORY_PUBLIC_TRANSCRIPT!, path = join(root, basename(fixture));
    const raw = await readFile(fixture, 'utf8'), adapter = new FactoryDroidAdapter();
    await writeFile(path, raw);
    const damaged = await adapter.discoverLocal([path]);
    assert.equal(damaged.sessions[0]?.bodyAvailable, false);
    assert.match(damaged.warning ?? '', /malformed/);
    await assert.rejects(adapter.readSession(damaged.sessions[0]!), /no partial history/);
    // The public parser fixture intentionally ends with one malformed line.
    const valid = raw.replace(/^\{not json\r?$\n?/m, '');
    assert.notEqual(valid, raw);
    await writeFile(path, valid);
    const { sessions, warning } = await adapter.discoverLocal([path]);
    assert.equal(warning, undefined);
    assert.equal(sessions[0]?.title, 'add retry to fetch helper');
    const source = await new FactoryDroidAdapter().readSession(sessions[0]!);
    assert.deepEqual(source.turns.map(turn => turn.userText),
      ['Add exponential backoff to fetchWithRetry in src/http.ts', 'The retry log in this screenshot looks wrong']);
    assert.equal(source.turns.flatMap(turn => turn.steps).flatMap(step => step.toolCalls).filter(call => call.resultText).length, 2);
    assert.equal(source.activeContext, undefined);
    assert.doesNotMatch(JSON.stringify(source), /MCP server|system-reminder|Need to read the file first/);
    const { header, events, manifest } = compileToDshV4(source, { mode: 'full-fidelity', sessionId: 'factory-public',
      cwd: root, budget: { nativeMaxTokens: 512 } });
    validateDshV4Events(header, events);
    assert.equal(manifest.coverage.observedTurns, 2);
    assert.ok(manifest.activeContext.estimatedTokens <= 512);
    if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_FORMAT_MODULE && process.env.DSH_SESSION_MODULE) {
      const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_FORMAT_MODULE),
        ...await import(process.env.DSH_SESSION_MODULE) };
      const stored = sdk.validateStoredEvents(header, JSON.parse(JSON.stringify(events)));
      sdk.assertReleasedV4Relationships({ header, events: stored, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
      assert.match(JSON.stringify(new sdk.Session(header.id, stored, header, 'restore').deriveMessages()), /screenshot looks wrong/);
    }
    assert.equal(await readFile(fixture, 'utf8'), raw);
  });

test('Factory streams 100 MiB of private records under a 64 MiB heap without dropping public turns', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'factory-large-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'large.jsonl');
  const file = await open(path, 'w');
  try {
    await file.writeFile(lines({ type: 'session_start', id: 'large' }, prompt('first', 'FIRST_ARCHIVED')));
    const chunk = lines(prompt('internal', 'PRIVATE_ENGINE_STATE '.repeat(13_108), 'llm_only'));
    for (let i = 0; i < 400; i++) await file.writeFile(chunk);
    await file.writeFile(lines(prompt('last', 'LATEST_VISIBLE')));
  } finally { await file.close(); }
  const run = promisify(execFile), module = new URL('../src/adapters/factory-droid.ts', import.meta.url).href;
  const { stdout } = await run(process.execPath, ['--max-old-space-size=64', '--input-type=module', '-e', `
    import { FactoryDroidAdapter } from ${JSON.stringify(module)};
    const adapter = new FactoryDroidAdapter();
    const { sessions } = await adapter.discoverLocal([process.argv[1]]);
    if (!sessions[0]?.bodyAvailable) throw new Error('Factory transcript was omitted');
    const source = await adapter.readSession(sessions[0]);
    console.log(JSON.stringify(source.turns.map(turn => turn.userText)));
  `, path], { timeout: 30_000 });
  assert.deepEqual(JSON.parse(stdout), ['FIRST_ARCHIVED', 'LATEST_VISIBLE']);
});
