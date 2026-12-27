import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { promisify } from 'node:util';
import test from 'node:test';
import { OhMyPiAdapter } from '../src/adapters/oh-my-pi.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

const time = '2026-09-01T12:00:00Z';
const head = (id = 't') => ({ type: 'session', version: 3, id, cwd: '/work/native', title: 'Stale header', timestamp: time });
const row = (type: string, id: string, parentId: string | null, fields = {}) => ({ type, id, parentId, timestamp: time, ...fields });
const message = (id: string, parentId: string | null, role: string, content: unknown, fields = {}) =>
  row('message', id, parentId, { message: { role, content, ...fields } });
const text = (text: string) => ({ type: 'text', text });
const serialize = (rows: object[]) => rows.map(r => JSON.stringify(r)).join('\n') + '\n';

async function readBack(compiled: ReturnType<typeof compileToDshV4>) {
  validateDshV4Events(compiled.header, compiled.events);
  if (!process.env.DSH_CONTRACT_MODULE || !process.env.DSH_SESSION_MODULE || !process.env.DSH_FORMAT_MODULE) return;
  const sdk = { ...await import(process.env.DSH_CONTRACT_MODULE), ...await import(process.env.DSH_SESSION_MODULE),
    ...await import(process.env.DSH_FORMAT_MODULE) };
  const events = sdk.validateStoredEvents(compiled.header, JSON.parse(JSON.stringify(compiled.events)));
  sdk.assertReleasedV4Relationships({ header: compiled.header, events, inheritedEventCount: 0 }, sdk.KNOWN_SESSION_EVENT_TYPES);
  return JSON.stringify(new sdk.Session(compiled.header.id, events, compiled.header, 'restore').deriveMessages());
}

test('Oh My Pi archive discovery uses the title slot, header ID, active leaf and structural child relationship', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'omp-archive-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'archive', 'sessions', 'encoded'), stem = join(dir, 'renamed');
  await mkdir(stem, { recursive: true });
  const path = `${stem}.jsonl.gz`, a = new OhMyPiAdapter();
  const slot = { type: 'title', v: 1, title: 'Current native title', source: 'user', updatedAt: time, pad: '' };
  slot.pad = ' '.repeat(256 - Buffer.byteLength(serialize([slot])));
  const bytes = gzipSync(serialize([slot, head(),
    message('u', null, 'user', 'Active request'),
    message('stale', null, 'user', 'PRIVATE_ABANDONED'),
    message('a', 'u', 'assistant', [text('Active answer')]),
    row('title_change', 'rename', 'a', { title: 'Stale audit title' }),
    row('model_usage', 'last', 'stale', { activeLeafId: 'rename', value: 'PRIVATE_USAGE' }),
  ]));
  await writeFile(path, bytes);
  await writeFile(join(stem, 'child.jsonl'), serialize([head('child'), message('c', null, 'user', 'Child request')]));
  assert.ok(new AdapterRegistry().get('oh-my-pi') instanceof OhMyPiAdapter);
  const { sessions } = await a.discoverLocal([root, path]);
  assert.equal(sessions.length, 2);
  const ref = sessions.find(s => s.sessionId === 't')!;
  assert.equal(ref.title, 'Current native title');
  assert.equal(ref.archived, true);
  assert.equal(ref.project?.path, '/work/native');
  assert.equal(sessions.find(s => s.sessionId === 'child')?.relation, 'subagent');
  assert.equal(sessions.find(s => s.sessionId === 'child')?.parentSessionId, 't');
  const source = await new OhMyPiAdapter().readSession(ref);
  assert.deepEqual(source.turns.map(turn => turn.userText), ['Active request']);
  assert.equal(source.activeContext?.kind, 'native-resume');
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_|Child request/);
  assert.deepEqual(await readFile(path), bytes);
  await assert.rejects(a.readSession({ ...ref, sessionId: 'renamed' }), /identity changed/);
  await writeFile(path, bytes.subarray(0, bytes.length - 8));
  await assert.rejects(a.readSession(ref));
});

test('Oh My Pi keeps pre-compaction and pre-reset evidence but restores only the selected text window', async t => {
  const root = await mkdtemp(join(tmpdir(), 'omp-context-')), path = join(root, 't.jsonl');
  t.after(() => rm(root, { recursive: true, force: true }));
  const rows = [head(), message('u', null, 'user', `ARCHIVE_ONLY ${'old history '.repeat(3000)}`),
    message('old', 'u', 'assistant', [text('Old answer')]),
    row('custom_message', 'skill', 'old', { attribution: 'user', customType: 'skill-prompt', content: 'PRIVATE_SKILL',
      details: { name: 'review', args: 'fixture' } }),
    message('a', 'skill', 'assistant', [{ type: 'thinking', thinking: 'PRIVATE_REASONING' },
      { type: 'toolCall', id: 'call', name: 'inspect', arguments: { path: 'fixture' } }]),
    message('r', 'a', 'toolResult', [text('Tool output')], { toolCallId: 'call', isError: false }),
    message('finish', 'r', 'assistant', [text('Fixture complete')]),
  ];
  const compaction = (fields = {}) => row('compaction', 'c', 'finish', {
    method: 'soft', summary: 'Portable checkpoint', firstKeptEntryId: 'skill', ...fields,
  });
  const a = new OhMyPiAdapter(), ref = { agentId: a.id, sessionId: 't', sourcePath: path };
  const final = message('late', 'c', 'user', 'Latest request');
  await writeFile(path, serialize([...rows, compaction(), final]));
  const source = await a.readSession(ref);
  assert.equal(source.turns.length, 3);
  assert.equal(source.turns[1]?.userText, '/skill:review fixture');
  assert.equal(source.activeContext?.kind, 'native-resume');
  const compiled = compileToDshV4(source, { sessionId: 'omp-import', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  assert.equal(compiled.manifest.activeContext.kind, 'native-resume');
  assert.equal(compiled.manifest.coverage.observedTurns, 3);
  assert.match(JSON.stringify(compiled.events), /ARCHIVE_ONLY/);
  assert.doesNotMatch(JSON.stringify(compiled.events), /PRIVATE_/);
  const replay = await readBack(compiled);
  if (replay) {
    assert.match(replay, /Portable checkpoint.*review fixture.*Tool output.*Latest request/);
    assert.doesNotMatch(replay, /ARCHIVE_ONLY|PRIVATE_/);
  }

  await writeFile(path, serialize([...rows, compaction({ method: 'remote', summary: 'PRIVATE_PROVIDER',
    preserveData: { openaiRemoteCompaction: { replacementHistory: [{ encrypted_content: 'PRIVATE_BLOB' }] } } }), final]));
  const opaque = await a.readSession(ref);
  assert.equal(opaque.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(opaque), /PRIVATE_/);
  const fallback = compileToDshV4(opaque, { sessionId: 'omp-fallback', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 256 } });
  assert.equal(fallback.manifest.activeContext.excerptFrom, 'archive');
  assert.ok(fallback.manifest.activeContext.estimatedTokens <= 256);

  const reset = row('reset_boundary', 'clear', 'late');
  await writeFile(path, serialize([...rows, compaction(), final, reset]));
  const cleared = await a.readSession(ref);
  assert.match(JSON.stringify(cleared.activeContext), /cleared its continuation context/);
  assert.equal(cleared.turns.length, 3);
  await writeFile(path, serialize([...rows, compaction(), final, reset, message('new', 'clear', 'user', 'After clear')]));
  const resumed = await a.readSession(ref);
  assert.deepEqual(resumed.activeContext, { kind: 'native-resume', messages: [{ role: 'user', text: 'After clear' }], omittedItems: 0 });
  assert.equal(resumed.turns.length, 4);
});

test('Oh My Pi public malformed fixture is readable but does not prove a native checkpoint',
  { skip: !process.env.OMP_PUBLIC_FIXTURE }, async () => {
    const a = new OhMyPiAdapter();
    const { sessions } = await a.discoverLocal([process.env.OMP_PUBLIC_FIXTURE!]);
    assert.equal(sessions.length, 1);
    const source = await a.readSession(sessions[0]!);
    assert.equal(source.turns.length, 2);
    assert.equal(source.activeContext, undefined);
    assert.match(source.warnings.join(' '), /malformed/);
    await readBack(compileToDshV4(source, { sessionId: 'omp-public', cwd: '/tmp', mode: 'full-fidelity' }));
  });

test('Oh My Pi detects default and named profiles without treating a shared Pi hint as product identity', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'omp-profiles-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const defaultDir = join(root, '.omp', 'agent', 'sessions'), profileDir = join(root, '.omp', 'profiles', 'work', 'agent', 'sessions');
  const shared = join(root, 'shared'), archive = join(root, '.omp', 'agent', 'archive', 'sessions');
  for (const dir of [defaultDir, profileDir, shared, archive]) await mkdir(dir, { recursive: true });
  const make = (id: string) => serialize([head(id), message('u', null, 'user', `Request ${id}`)]);
  await writeFile(join(defaultDir, 'default.jsonl'), make('default'));
  await writeFile(join(profileDir, 'profile.jsonl'), make('profile'));
  await writeFile(join(shared, 'ordinary-pi.jsonl'), make('pi'));
  await writeFile(join(archive, 'archived.jsonl.gz'), gzipSync(make('archive')));
  const module = JSON.stringify(new URL('../src/adapters/oh-my-pi.ts', import.meta.url).href);
  const script = `import { OhMyPiAdapter } from ${module};
    const a = new OhMyPiAdapter(), roots = (await a.detect()).roots;
    console.log(JSON.stringify((await a.discoverLocal(roots)).sessions.map(s=>s.sessionId).sort()));`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, HOME: root, USERPROFILE: root, XDG_DATA_HOME: '', PI_CONFIG_DIR: '', PI_CODING_AGENT_DIR: '',
      PI_CODING_AGENT_SESSION_DIR: shared },
  });
  assert.deepEqual(JSON.parse(stdout), ['archive', 'default', 'profile']);
});
