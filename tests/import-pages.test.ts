import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { IndexDb, type RecordImportInput } from '../src/index-db.ts';
import { apply, type HostContext } from '../src/host.ts';
import { LocalSessionIndex } from '../src/local-index.ts';

const fixture = (n: number): RecordImportInput => {
  const source = {
    sourceAgent: 'codex', sourceSessionId: 'sample-' + n, sourceHash: 'test', mode: 'full-fidelity' as const,
  };
  return {
    ...source,
    dshSessionId: 'test-' + n, sourcePath: '/fixture/' + n, workspaceId: 'fixture',
    workspacePath: n < 2 ? '/work/100%_初稿' : '/work/100xa初稿',
    importedAt: n < 2 ? n : 3,
    manifest: {
      ...source, totalTurns: 1, retainedTurns: 1, droppedTurns: 0, retainedToolCalls: 0, summarizedToolCalls: 0,
      synthesizedToolResults: 0, droppedThinkingCount: 0, droppedSystemInjections: 0, redactedSecretsCount: 0,
      compactionsIncluded: 0, estimatedTokens: 4, changedFiles: ['PRIVATE_FILE'], warnings: ['PRIVATE_WARNING'],
    },
  };
};

test('import pages use a stable order for matching timestamps and do not cap search at 2,000 recent rows', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'si-pages-'));
  const db = new IndexDb(join(directory, 'index.sqlite'));
  const cleanup: Array<() => void | Promise<void>> = [];
  t.after(async () => {
    for (const close of cleanup) await close();
    db.close();
    await rm(directory, { recursive: true, force: true });
  });
  const inserted = Array.from({length: 2005}, (_, i) => db.recordImport(fixture(i)));
  t.mock.method(LocalSessionIndex.prototype, 'cachedTitleLookup', async () =>
    (agent: string, id: string, path: string) =>
      agent === 'codex' && id === 'sample-0' && path === '/fixture/0' ? '会议 Review' : undefined);
  let route: Parameters<HostContext['connection']['fetch']['register']>[0] | undefined;
  const unexpected = () => { throw new Error('Import history must not access workspace or DSH data'); };
  apply({
    connection: { fetch: { register(r) { if (r.path === '/api/session-importer/imports') route = r; } } },
    workspaceRegistry: { list: unexpected, create: unexpected },
    sessionPersistence: { create: unexpected, open: unexpected },
    effect(fn) { const close = fn(); if (close) cleanup.push(close); },
  }, { directory });
  const get = async (params: string) => {
    assert.ok(route);
    const response = await route.fetch(new Request('http://fixture.invalid' + route.path + '?' + params));
    assert.equal(response.status, 200);
    return response.json();
  };
  const first = await get('page=1&pageSize=12');
  const second = await get('page=2&pageSize=12');
  assert.deepEqual([first.total, first.page, second.page, second.pageSize], [2005, 1, 2, 12]);
  assert.deepEqual([...first.records, ...second.records].map(r => r.id),
    inserted.slice(2).map(r => r.id).sort().reverse().slice(0,24));
  const title = await get('q=会议+review&page=1');
  assert.equal(title.total, 1);
  assert.equal(title.records[0].id, inserted[0].id);
  assert.equal(title.records[0].displayTitle, '会议 Review');
  assert.equal(title.records[0].manifest.changedFileCount, 1);
  assert.doesNotMatch(JSON.stringify(title), /PRIVATE/);
  const literal = await get('q=100%25_&pageSize=1&page=2');
  assert.equal(literal.total, 2);
  assert.equal(literal.records[0].id, inserted[0].id);
  assert.equal((await get('page=1&pageSize=99999')).records.length, 200);
  const invalid = await get('page=-1&pageSize=1.5');
  assert.deepEqual([invalid.page, invalid.pageSize], [1,12]);
  const beyond = await get('page=300');
  assert.deepEqual([beyond.records, beyond.total], [[], 2005]);
  const legacy = await get('q=sample-0');
  assert.deepEqual(Object.keys(legacy), ['records']);
  assert.equal(legacy.records[0].id, inserted[0].id);
});
