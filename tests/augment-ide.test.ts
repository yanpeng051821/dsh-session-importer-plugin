import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { crc32 } from 'node:zlib';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { apply, type HostContext } from '../src/host.ts';

const agentId = 'augment-ide', sessionId = 'thread:one';
const row = { threadId: sessionId, title: 'Native project thread', workspaceRoot: '/export-machine/project',
  createdAt: 1796256000, updatedAt: 1796256010 };
const stats = (exchanges: number) => ({ exchanges, truncations: 1 });
const index = (...threads: object[]) => ({ schema: 'augment-thread-export/1', threads });
const part = (exchanges: object[], ordinal?: number) => ({ schema: 'augment-thread-projection/4', ...row,
  exchanges, ...(ordinal ? { part: ordinal, partCount: 2 } : {}) });
const exchange = (request_message: string, response_text?: string, fields = {}) => ({ request_message, response_text, ...fields });
const firstPart = 'threads/thread-one.part1.json', secondPart = 'threads/thread-one.part2.json';

// The official ZIP writer uses stored members. Build the same framing for fixtures.
function zip(members: Array<[string, object]>) {
  const contents: Buffer[] = [], directory: Buffer[] = [];
  let offset = 0;
  for (const [path, value] of members) {
    const name = Buffer.from(path), data = Buffer.from(JSON.stringify(value)), crc = crc32(data);
    const local = Buffer.alloc(30), central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    offset += local.length + name.length + data.length;
    contents.push(local, name, data);
    directory.push(central, name);
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(members.length, 8);
  end.writeUInt16LE(members.length, 10);
  end.writeUInt32LE(directory.reduce((n, buffer) => n + buffer.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...contents, ...directory, end]);
}

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-augment-ide-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sourcePath = join(dir, 'augment-threads-synthetic.zip');
  return { dir, sourcePath, ref: { agentId, sessionId, sourcePath } };
}
const adapter = () => {
  const a = new AdapterRegistry().get(agentId);
  assert.ok(a?.discoverLocal);
  return { a, discover: a.discoverLocal.bind(a), read: a.readSession.bind(a) };
};

test('Augment IDE restores split export order and preserves source identity, title and observed tool pairs', async t => {
  const f = await fixture(t), { a, read, discover } = adapter();
  const archive = zip([
    [secondPart, part([exchange('', 'Tool follow-up', { tool_results: [{ toolUseId: 't1', content: 'Matched evidence' },
      { toolUseId: 'other', content: 'PRIVATE_UNMATCHED' }] }), exchange('New question', 'New answer')], 2)],
    [firstPart, part([exchange('First question', 'Early answer', { tool_calls: [
      { toolUseId: 't1', name: 'read_file', args: '{"path":"index.ts"}', argsTruncated: false },
      { toolUseId: 't2', name: 'private', args: 'PRIVATE_TRUNCATED', argsTruncated: true },
    ] })], 1)],
    ['index.json', index({ ...row, file: firstPart, stats: stats(3) })],
  ]);
  await writeFile(f.sourcePath, archive);
  assert.deepEqual((await a.detect([f.sourcePath])).roots, [f.sourcePath]);
  const { sessions, warning } = await discover([f.dir, f.sourcePath]);
  assert.equal(warning, undefined);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]?.sessionId, sessionId);
  assert.equal(sessions[0]?.title, row.title);
  assert.equal(sessions[0]?.project?.displayName, 'project');
  assert.equal(sessions[0]?.project?.path, null);
  assert.equal(sessions[0]?.workspacePath, undefined);
  const source = await read(sessions[0]!);
  assert.deepEqual(source.turns.map(s => s.userText), ['First question', 'New question']);
  assert.equal(source.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Matched evidence');
  assert.equal(source.turns[0]?.steps[1]?.assistantText, 'Tool follow-up');
  assert.equal(source.activeContext, undefined);
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE_/);
  assert.deepEqual(await readFile(f.sourcePath), archive);
});

test('Augment IDE does not import missing parts, wrong identities, duplicate members or damaged payloads', async t => {
  const f = await fixture(t), { read } = adapter();
  const one = part([exchange('One')], 1), two = part([exchange('Two')], 2);
  const manifest: [string, object] = ['index.json', index({ ...row, file: firstPart, stats: stats(2) })];
  await writeFile(f.sourcePath, zip([manifest, [firstPart, one]]));
  await assert.rejects(read(f.ref), /missing or ambiguous parts/i);
  await writeFile(f.sourcePath, zip([manifest, [firstPart, one], [secondPart, { ...two, threadId: 'other' }]]));
  await assert.rejects(read(f.ref), /does not match the index/i);
  await writeFile(f.sourcePath, zip([manifest, [firstPart, one], [firstPart, one], [secondPart, two]]));
  await assert.rejects(read(f.ref), /duplicate/i);
  const damaged = zip([[firstPart, one], [secondPart, two], manifest]);
  damaged[damaged.indexOf(Buffer.from('One'))] ^= 1;
  await writeFile(f.sourcePath, damaged);
  await assert.rejects(read(f.ref), /integrity/i);
});

test('Augment IDE keeps exports separate and hashes only the selected thread and its index row', async t => {
  const f = await fixture(t), { discover, read } = adapter();
  const selected = 'threads/thread-one.json', other = 'threads/other.json';
  const otherRow = { ...row, threadId: 'other', title: 'Other thread' };
  const pack = (answer: string, otherAnswer: string) => zip([
    ['index.json', index({ ...row, file: selected, stats: stats(1) }, { ...otherRow, file: other, stats: stats(1) })],
    [selected, part([exchange('Question', answer)])],
    [other, { ...part([exchange('Other question', otherAnswer)]), ...otherRow }],
  ]);
  const copied = join(f.dir, 'augment-threads-copy.zip');
  await writeFile(f.sourcePath, pack('First answer', 'Other answer'));
  await writeFile(copied, pack('Copied answer', 'Other answer'));
  const { sessions } = await discover([f.dir]);
  assert.equal(new Set(sessions.filter(s => s.sessionId === sessionId).map(s => s.project?.id)).size, 2);
  const before = await read(f.ref);
  await writeFile(f.sourcePath, pack('First answer', 'Changed other answer'));
  assert.equal((await read(f.ref)).sourceHash, before.sourceHash);
  await writeFile(f.sourcePath, pack('Revised answer', 'Changed other answer'));
  assert.notEqual((await read(f.ref)).sourceHash, before.sourceHash);
});

test('Augment IDE host previews without transcript excerpts and DSH keeps archive and budgeted history separate', async t => {
  const f = await fixture(t);
  const file = 'threads/thread-one.json';
  await writeFile(f.sourcePath, zip([
    ['index.json', index({ ...row, file, stats: stats(5) })],
    [file, part([exchange('Early question', 'ARCHIVE_REPLY '.repeat(16000) + 'ARCHIVE_END'),
      exchange('[3 turns elided]', undefined, { request_id: '__turns_elided__' }), exchange('PRIVATE_PREVIEW', 'Latest answer')])],
  ]));
  const source = await adapter().read(f.ref);
  assert.match(source.warnings.join(' '), /elided some exchanges/);
  const compiled = compileToDshV4(source, { sessionId: 'target', cwd: f.dir, mode: 'full-fidelity',
    budget: { nativeMaxTokens: 512, maxTokens: 512 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.coverage.observedTurns, 2);
  assert.equal(compiled.manifest.coverage.originalCompleteness, 'unknown');
  assert.equal(compiled.manifest.activeContext.kind, 'bounded-history');
  assert.match(JSON.stringify(compiled.events), /ARCHIVE_END/);
  if (process.env.DSH_SESSION_MODULE) {
    const { Session } = await import(process.env.DSH_SESSION_MODULE);
    const messages = JSON.stringify(new Session(compiled.header.id, compiled.events, compiled.header, 'restore').deriveMessages());
    assert.match(messages, /PRIVATE_PREVIEW.*Latest answer/);
    assert.doesNotMatch(messages, /ARCHIVE_END|turns elided/);
  }

  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const no = async () => { throw new Error('Unexpected DSH write'); };
  apply({ connection: { fetch: { register(r) { routes.set(r.path, r); } } },
    workspaceRegistry: { list: async () => [], create: no }, sessionPersistence: { create: no, open: no },
    effect(fn) { const dispose = fn(); if (dispose) t.after(dispose); },
  }, { directory: join(f.dir, 'host') });
  const post = (path: string, body: unknown) => {
    const url = new URL(`/api/session-importer/${path}`, 'http://localhost');
    return routes.get(url.pathname)!.fetch(new Request(url, { method: 'POST', body: JSON.stringify(body) }));
  };
  assert.equal((await post('custom-roots', { agentId, path: f.sourcePath })).status, 200);
  const response = await post('preview', { ref: f.ref });
  assert.equal(response.status, 200);
  const preview = await response.json();
  assert.equal(preview.manifest.coverage.observedTurns, 2);
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_PREVIEW|ARCHIVE_END/);
});
