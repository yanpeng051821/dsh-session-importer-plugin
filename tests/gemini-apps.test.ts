import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const agentId = 'gemini-apps', time = 'Nov 9, 2026, 9:15:42 PM GMT-8';
const document = (...cells: string[]) => `<!doctype html><html lang="en"><head><title>My Activity History</title></head><body>${cells.join('\n')}</body></html>`;
const cell = (question: string, reply = '', stamp = time, product = 'Gemini Apps') =>
  `<div class="outer-cell"><div class="header-cell"><p>${product}<br></p></div>
    <div class="content-cell">Prompted&nbsp;${question}<br>${stamp}<br>${reply}</div>
    <div class="content-cell mdl-typography--caption">PRIVATE_METADATA</div></div>`;
const adapter = () => {
  const a = new AdapterRegistry().get(agentId);
  assert.ok(a?.discoverLocal, 'Gemini Apps Takeout needs its own offline adapter');
  return { detect: a.detect.bind(a), discover: a.discoverLocal.bind(a), read: a.readSession.bind(a) };
};
async function temp(t: TestContext) {
  const result = await realpath(await mkdtemp(join(tmpdir(), 'dsh-gemini-apps-')));
  t.after(() => rm(result, { recursive: true, force: true }));
  return result;
}

test('Gemini Apps discovers standalone records without joining timestamps or turning telemetry into chat', async t => {
  const root = await temp(t), dir = join(root, 'Takeout', 'My Activity', 'Gemini Apps'), sourcePath = join(dir, 'MyActivity.html');
  await mkdir(dir, { recursive: true });
  const response = '<p>First &amp; second.</p><pre><code>  let n = 1;\n    use(n);\n</code></pre><script>PRIVATE_SCRIPT</script><img src="http://localhost/never-load.png" alt="PRIVATE_IMAGE">';
  const first = cell('First line<br>Second line', response), second = cell('Independent question');
  const foreign = cell('PRIVATE_SEARCH', 'Not Gemini', time, 'Search');
  const feedback = cell('Ignored').replace('Prompted&nbsp;Ignored', 'Gave feedback: Good response');
  await writeFile(sourcePath, document(first, foreign, second, feedback));
  const before = await readFile(sourcePath), a = adapter(), { sessions } = await a.discover([root, sourcePath]);
  assert.equal(sessions.length, 2);
  assert.ok((await a.detect([root])).roots.includes(root));
  const s = sessions.find(row => row.title.startsWith('First line'))!;
  assert.equal(s.workspacePath, undefined);
  assert.equal(s.createdAt, Date.parse('2026-11-10T05:15:42Z'));
  const imported = await adapter().read(s);
  assert.deepEqual(imported.turns.map(turn => turn.userText), ['First line\nSecond line']);
  assert.match(imported.turns[0]?.steps[0]?.assistantText ?? '', /First & second\.\n+  let n = 1;\n    use\(n\);/);
  assert.doesNotMatch(JSON.stringify(imported), /PRIVATE_|never-load/);
  assert.equal(imported.activeContext, undefined);
  assert.deepEqual(await readFile(sourcePath), before);
  await writeFile(sourcePath, document(second, foreign, cell('First line<br>Second line', response + '<p>Updated answer.</p>')));
  const changed = await a.read(s);
  assert.equal(changed.sourceSessionId, imported.sourceSessionId);
  assert.notEqual(changed.sourceHash, imported.sourceHash);
  assert.match(changed.turns[0]?.steps[0]?.assistantText ?? '', /Updated answer/);
});

test('Gemini Apps skips ambiguous and unsupported timestamps, keeping stable distinct same-time identities', async t => {
  const root = await temp(t), sourcePath = join(root, 'MyActivity.html'), a = adapter();
  const invalid = cell('Invalid date', '', 'Feb 30, 2026, 12:00:00 AM UTC');
  const ambiguous = cell(`Prompt injected date<br>${time}`, 'Reply');
  const unknown = cell('Unknown zone', '', 'Nov 9, 2026, 9:15:42 PM IST');
  await writeFile(sourcePath, document(invalid, ambiguous, unknown, cell('Duplicate hint', '<p>One.</p>'), cell('Duplicate hint', '<p>Two.</p>')));
  const initial = await a.discover([sourcePath]);
  assert.equal(initial.sessions.length, 2);
  assert.ok(initial.warning);
  assert.equal(new Set(initial.sessions.map(s => s.sessionId)).size, 2);
  const one = initial.sessions[0]!;
  await writeFile(sourcePath, document(cell('Duplicate hint', '<p>Two.</p>'), cell('Duplicate hint', '<p>One.</p>')));
  assert.match((await a.read(one)).turns[0]?.steps[0]?.assistantText ?? '', /^One\.$/);
  await writeFile(sourcePath, document(cell('Duplicate hint', '<p>Two.</p>')));
  await assert.rejects(a.read(one), /activity record/i);
});

test('Gemini Apps workbench previews only coverage; DSH bounds the excerpt without clipping the archive', async t => {
  const root = await temp(t), sourcePath = join(root, 'MyActivity.html');
  const archiveText = 'LONG_ACTIVITY_ARCHIVE '.repeat(8000);
  await writeFile(sourcePath, document(cell('PRIVATE_GEMINI_ACTIVITY', `<p>${archiveText}</p>`)));
  const a = adapter(), selected = (await a.discover([sourcePath])).sessions[0]!;
  const source = await a.read(selected);
  const compiled = compileToDshV4(source, { sessionId: 'destination', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.coverage.originalCompleteness, 'unknown');
  assert.equal(compiled.manifest.activeContext.kind, 'bounded-history');
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 512);
  assert.match(JSON.stringify(compiled.events), /LONG_ACTIVITY_ARCHIVE/);
  if (process.env.DSH_SESSION_MODULE) {
    const { Session } = await import(process.env.DSH_SESSION_MODULE);
    const restored = JSON.stringify(new Session(compiled.header.id, compiled.events, compiled.header, 'restore').deriveMessages());
    assert.match(restored, /PRIVATE_GEMINI_ACTIVITY/);
    assert.ok(Buffer.byteLength(restored) < 4096);
  }
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const unexpected = async () => { throw new Error('Unexpected DSH write'); };
  apply({
    connection: { fetch: { register(route) { routes.set(route.path, route); } } },
    workspaceRegistry: { list: async () => [], create: unexpected },
    sessionPersistence: { create: unexpected, open: unexpected },
    effect(fn) { const dispose = fn(); if (dispose) t.after(dispose); },
  }, { directory: join(root, 'plugin') });
  const post = (path: string, body: unknown) => {
    const url = new URL(`/api/session-importer/${path}`, 'http://localhost');
    return routes.get(url.pathname)!.fetch(new Request(url, { method: 'POST', body: JSON.stringify(body) }));
  };
  assert.equal((await post('custom-roots', { agentId, path: sourcePath })).status, 200);
  const preview = await post('preview', { ref: selected });
  assert.equal(preview.status, 200);
  const payload = await preview.json();
  assert.equal(payload.manifest.coverage.observedTurns, 1);
  assert.doesNotMatch(JSON.stringify(payload), /PRIVATE_GEMINI_ACTIVITY|LONG_ACTIVITY_ARCHIVE/);
});

test('Gemini Apps reads the public AgentsView export sample', { skip: !process.env.GEMINI_APPS_PUBLIC_FIXTURE }, async t => {
  const root = await temp(t), sourcePath = join(root, 'MyActivity.html');
  await copyFile(process.env.GEMINI_APPS_PUBLIC_FIXTURE!, sourcePath);
  const a = adapter(), { sessions } = await a.discover([sourcePath]);
  assert.equal(sessions.length, 3);
  const result = await Promise.all(sessions.map(s => a.read(s)));
  assert.deepEqual(result.map(s => s.turns[0]?.userText), ['How do I list files sorted by size?', 'Write a haiku about rain.\nKeep it short.', 'Thanks!']);
  assert.equal(result[0]?.createdAt, Date.parse('2026-11-10T05:15:42Z'));
  assert.match(result[0]?.turns[0]?.steps[0]?.assistantText ?? '', /ls -lS/);
  assert.equal(result[2]?.turns[0]?.steps.length, 0);
});
