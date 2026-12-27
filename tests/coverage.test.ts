import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4, previewDshV4 } from '../src/compiler/dsh-v4.ts';
import { SessionImporterService, type DshWorkspace } from '../src/importer.ts';
import { IndexDb } from '../src/index-db.ts';
import { apply, type HostContext } from '../src/host.ts';
import type { CoveredManifest } from '../src/compiler/coverage.ts';
import type { CanonicalSession, DshSessionEvent, DshSessionHeader } from '../src/ir/types.ts';

test('coverage uses observed positions, not source labels, DSH seqs or inferred session outcomes', () => {
  const session: CanonicalSession = {
    sourceAgent: 'test', sourceSessionId: 'synthetic', sourceHash: 'ab'.repeat(32), sourcePath: '/synthetic/session',
    title: 'Only a test', createdAt: 100, updatedAt: 200, changedFiles: [], droppedThinkingCount: 0,
    droppedSystemInjections: 0, warnings: [], compactions: [],
    turns: Array.from({ length: 5 }, (_, i) => ({
      index: i * 10 + 103, timestamp: 100 + i, userText: `BODY_${i} ${'abc '.repeat(480)}`, steps: [],
    })),
  };
  const opts = { sessionId: 'synthetic', cwd: '/tmp', mode: 'resume-lite', budget: { maxTokens: 256 } } as const;
  const { events, manifest } = compileToDshV4(session, opts);
  assert.deepEqual(previewDshV4(session, opts), manifest);
  assert.deepEqual(manifest.coverage, {
    version: 1, source: { agent: 'test', sessionId: 'synthetic', hash: session.sourceHash }, mode: 'resume-lite',
    observedTurns: 5, importedSpan: 'partial', originalCompleteness: 'unknown', status: 'unknown',
    retainedRanges: [{ start: 1, end: 1 }, { start: 5, end: 5 }], omittedRanges: [{ start: 2, end: 4 }],
  });
  const data = JSON.stringify(events);
  assert.match(data, /BODY_0/);
  assert.match(data, /BODY_4/);
  assert.doesNotMatch(data, /BODY_[123]/);
  const empty = previewDshV4({ ...session, turns: [] }, opts);
  assert.equal(empty.coverage.importedSpan, 'unknown');
  assert.deepEqual(empty.coverage.retainedRanges, []);
  assert.deepEqual(empty.coverage.omittedRanges, []);
});

test('long synthetic Codex: preview, full/partial import, exact DSH v4 provenance and same-revision conflicts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'coverage-codex-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const count = 2400;
  const sourcePath = join(dir, 'synthetic-session.jsonl');
  const ref = { agentId: 'codex', sessionId: 'synthetic-session', sourcePath };
  const base = 1_700_000_000_000;
  const line = (i: number, type: string, payload: object) => JSON.stringify({ timestamp: base + i, type, payload }) + '\n';
  await writeFile(sourcePath, line(0, 'session_meta', { id: ref.sessionId, cwd: dir }));
  let block = '';
  for (let i = 1; i <= count; i++) {
    if (i === 1100) block += line(i, 'compacted', { message: 'summary '.repeat(350) + 'COMPACTION_END' });
    block += line(i, 'response_item', { type: 'message', role: 'user', content: `USER_BODY_${i}_` });
    block += line(i, 'response_item', { type: 'message', role: 'assistant', content: `ASSISTANT_BODY_${i}_` });
    block += line(i, 'response_item', { type: 'function_call', call_id: `c${i}`, name: 'inspect', arguments: '{"q":"ARG_BODY"}' });
    block += line(i, 'response_item', { type: 'function_call_output', call_id: `c${i}`, output: 'RESULT_BODY ' + 'synthetic '.repeat(512) });
    block += line(i, 'response_item', { type: 'reasoning', content: 'PRIVATE_BODY' });
    if (i % 40 === 0) { await appendFile(sourcePath, block); block = ''; }
  }
  assert.equal(block.length, 0);
  const index = new IndexDb(join(dir, 'index.sqlite'));
  t.after(() => index.close());
  const archived = new Map<string, { header: DshSessionHeader; records: string[] }>();
  const chunkSizes: number[] = [];
  const attached: string[] = [];
  const workspace: DshWorkspace = { id: 'local', path: dir, title: 'test', sessionIds: attached,
    attachSession: async id => { attached.push(id); } };
  let corrupt = false;
  const service = new SessionImporterService(new AdapterRegistry(), index, {
    workspaceRegistry: { list: () => [workspace], create: async () => { throw new Error('unexpected'); } },
    sessionPersistence: {
      create: async header => {
        const records: string[] = [];
        archived.set(header.id, { header: structuredClone(header), records });
        return { append: async events => {
          chunkSizes.push(events.length);
          for (const event of events) {
            assert.equal(event.seq, records.length);
            records.push(JSON.stringify(event));
          }
        }, flush: async () => {}, close: async () => {} };
      },
      open: async id => {
        const { header, records } = archived.get(id)!;
        return { header, close: async () => {}, read: async () => {
          const events = records.map(v => JSON.parse(v));
          if (corrupt) events[0].data.coverage.retainedRanges = [];
          return { events };
        } };
      },
    },
  });
  const target = { kind: 'existing-workspace', workspaceId: workspace.id } as const;
  for (const mode of ['resume-lite', 'full-fidelity'] as const) {
    const opts = { ref, ...(mode === 'resume-lite' ? { mode, budget: { maxTokens: 256 } } : {}) };
    const preview = await service.preview(opts);
    const c = preview.manifest.coverage;
    assert.equal(c.mode, mode);
    assert.equal(c.status, 'unknown');
    assert.equal(c.originalCompleteness, 'unknown');
    assert.deepEqual(c.source, { agent: ref.agentId, sessionId: ref.sessionId, hash: preview.session.sourceHash });
    assert.equal(c.observedTurns, count);
    assert.equal(archived.size, mode === 'resume-lite' ? 0 : 1);
    assert.doesNotMatch(JSON.stringify(preview), /(?:USER|ASSISTANT|ARG|RESULT|PRIVATE)_BODY|COMPACTION_END|previewTurns/);
    assert.ok(Buffer.byteLength(JSON.stringify(preview)) < 4096);
    if (mode === 'full-fidelity') {
      assert.ok(preview.manifest.estimatedTokens > 200_000);
      assert.equal(preview.manifest.activeContext.kind, 'bounded-history');
      assert.ok(preview.manifest.activeContext.estimatedTokens <= preview.manifest.activeContext.budgetTokens!);
      assert.deepEqual(c.retainedRanges, [{ start: 1, end: count }]);
      assert.deepEqual(c.omittedRanges, []);
      assert.equal(c.importedSpan, 'all-observed');
      await assert.rejects(service.importSession({ ref, target }), /different or unverified coverage/);
      await assert.rejects(service.importSession({ ref, target, requestId: 'lite' }), /another import mode/);
    } else {
      assert.equal(c.importedSpan, 'partial');
      assert.equal(c.retainedRanges.length, 2);
      assert.equal(c.omittedRanges.length, 1);
    }
    const result = await service.importSession({ ...opts, target, requestId: mode === 'resume-lite' ? 'lite' : 'full',
      conflictStrategy: 'fork', expectedSourceHash: preview.session.sourceHash });
    assert.deepEqual(result.manifest, preview.manifest);
    const stored = index.findByRequestId(result.record.requestId!)?.manifest;
    assert.deepEqual((stored as CoveredManifest).coverage, c);
    const { header, records } = archived.get(result.dshSessionId)!;
    const first = JSON.parse(records[0]!);
    assert.equal(first.type, 'plugin:session-importer/provenance');
    assert.equal(first.seq, 0);
    assert.equal(first.ignorable, true);
    assert.equal(first.surfaceOp, undefined);
    assert.deepEqual(first.data.coverage, c);
    const messages = records.filter(r => r.includes('"type":"user/message"')).map(r => JSON.parse(r))
      .filter(r => r.data.source.kind === 'user').map(r => r.data.content[0].text);
    const expected = c.retainedRanges.flatMap(r => Array.from({ length: r.end - r.start + 1 }, (_, i) => r.start + i));
    assert.deepEqual(messages.map(s => Number(/USER_BODY_(\d+)_/.exec(s)![1])), expected);
    assert.equal(records.some(r => r.includes('PRIVATE_BODY')), false);
    if (mode === 'full-fidelity') {
      assert.equal(records.filter(r => r.includes('"type":"tool/result"')).length, count);
      assert.doesNotMatch(messages[1099]!, /COMPACTION_END/);
      assert.ok(records.some(r => {
        const record = JSON.parse(r);
        return record.type === 'plugin:session-importer/source-checkpoint' && record.data.summary.includes('COMPACTION_END');
      }));
      assert.equal(result.manifest.synthesizedToolResults, 0);
    }
    assert.equal(messages.length, first.data.retainedTurns);
    if (process.env.DSH_CONTRACT_MODULE) {
      const sdk = await import(process.env.DSH_CONTRACT_MODULE);
      sdk.validateStoredEvents(header, records.map(r => JSON.parse(r) as DshSessionEvent));
    }
    t.diagnostic(`${mode}: ${records.length} DSH events; ${messages.length}/${count} observed turns; preview ${Buffer.byteLength(JSON.stringify(preview))} bytes`);
  }
  assert.ok(chunkSizes.length > 4 && chunkSizes.every(n => n <= 512));
  corrupt = true;
  await assert.rejects(service.importSession({ ref, target, mode: 'resume-lite', conflictStrategy: 'fork' }), /payload mismatch at seq 0/);
  assert.equal(attached.length, 2);
  t.diagnostic(`source ${((await stat(sourcePath)).size / 1048576).toFixed(1)} MiB; peak append batch ${Math.max(...chunkSizes)} events`);
});

test('HTTP preview/import default to modeling, reject unrecognized modes, and expose metadata-only history records', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'coverage-http-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'synthetic.jsonl');
  const ref = { agentId: 'codex', sessionId: 'synthetic', sourcePath: path };
  const row = (type: string, payload: object) => JSON.stringify({ type, payload });
  await writeFile(path, [
    row('session_meta', { id: 'synthetic' }),
    row('event_msg', { type: 'user_message', message: 'SYNTHETIC_PRIVATE_PROMPT' }),
    row('response_item', { type: 'function_call', name: 'write_file', call_id: 't', arguments: '{"file_path":"/SYNTHETIC_PRIVATE_FILE"}' }),
    'malformed',
  ].join('\n'));
  const events: DshSessionEvent[] = [];
  let header: DshSessionHeader | undefined;
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const cleanup: Array<() => void | Promise<void>> = [];
  let modelWindow = 8000;
  let model = 'target', changeDuringLookup = false;
  apply({
    connection: { fetch: { register(r) { routes.set(r.path, r); } } },
    agentDefaultModel: { currentSelection: () => ({ provider: 'fixture', model }) },
    llm: { async resolveModelInfo(provider, requestedModel) {
      assert.deepEqual([provider, requestedModel], ['fixture', 'target']);
      if (changeDuringLookup) model = 'new-target';
      return { context: { contextWindow: modelWindow }, defaultMaxTokens: 2000 };
    } },
    workspaceRegistry: { list: () => [{ id: 'test', title: 'Test', path: dir, sessionIds: [], attachSession: async () => {} }],
      create: async () => { throw new Error('Unexpected workspace creation'); } },
    sessionPersistence: {
      create: async h => { header = h; return { append: async batch => { events.push(...batch); }, flush: async () => {}, close: async () => {} }; },
      open: async () => ({ read: async () => ({ header, events }), close: async () => {} }),
    },
    effect(fn) { const close = fn(); if (close) cleanup.push(close); },
  }, { directory: dir });
  t.after(async () => { for (const close of cleanup) await close(); });
  const call = (name: string, body?: object) => {
    const path = `/api/session-importer/${name}`;
    return routes.get(path)!.fetch(new Request(`http://fixture.invalid${path}`, body && { method: 'POST', body: JSON.stringify(body) }));
  };
  const target = { kind: 'existing-workspace', workspaceId: 'test' };
  changeDuringLookup = true;
  for (const name of ['preview', 'import']) {
    model = 'target';
    const response = await call(name, { ref, target });
    assert.equal(response.status, 409);
    assert.match(await response.text(), /default model changed while checking/);
  }
  model = 'target';
  changeDuringLookup = false;
  const emptyRef = { ...ref, sessionId:'metadata-only', sourcePath:join(dir,'metadata-only.jsonl') };
  await writeFile(emptyRef.sourcePath,row('session_meta',{id:emptyRef.sessionId}));
  for (const name of ['preview', 'import']) {
    for (const mode of [null, '', 'guess']) {
      assert.equal((await call(name, { ref, mode, target })).status, 400);
    }
    const empty = await call(name,{ref:emptyRef,target});
    assert.equal(empty.status,404);
    assert.match(await empty.text(),/no locally readable public conversation/);
  }
  assert.equal(events.length, 0);
  assert.equal(header, undefined);
  const lite = await call('preview', { ref, mode: 'resume-lite' });
  assert.equal(lite.status, 200);
  const litePreview = (await lite.json()).manifest;
  assert.equal(litePreview.coverage.mode, 'resume-lite');
  assert.equal(litePreview.resumeBudgetTokens, 1800);
  modelWindow = 4000;
  assert.equal((await call('import', { ref, target, mode: 'resume-lite', expectedResumeBudgetTokens: 1800 })).status, 409);
  assert.equal(events.length, 0);
  assert.equal((await (await call('preview', { ref, mode: 'resume-lite' })).json()).manifest.resumeBudgetTokens, 600);
  for (const name of ['preview', 'import']) {
    const over = await call(name, { ref, target: { kind: 'new-workspace', targetDir: dir } });
    assert.equal(over.status, 400);
    assert.match(await over.text(), /too little input capacity/);
  }
  assert.equal(events.length, 0);
  assert.equal(header, undefined);
  modelWindow = 6500;
  const previewResponse = await call('preview', { ref });
  assert.equal(previewResponse.status, 200);
  const preview = await previewResponse.json();
  assert.equal(preview.manifest.coverage.mode, 'full-fidelity');
  assert.equal(preview.manifest.coverage.status, 'unknown');
  const { kind, budgetTokens } = preview.manifest.activeContext;
  assert.equal((await call('import', { ref, target, expectedActiveContext: { kind: 'invented', budgetTokens } })).status, 400);
  assert.equal((await call('import', { ref, target, expectedActiveContext: { kind, budgetTokens, excerptFrom: 'archive' } })).status, 400);
  modelWindow = 8000;
  assert.equal((await call('import', { ref, target, expectedActiveContext: { kind, budgetTokens } })).status, 409);
  assert.equal(events.length, 0);
  const largeRef = { ...ref, sessionId: 'budgeted', sourcePath: join(dir, 'budgeted.jsonl') };
  await writeFile(largeRef.sourcePath, [
    row('session_meta', { id: 'budgeted' }),
    row('event_msg', { type: 'user_message', message: 'Long archive detail '.repeat(2000) }),
  ].join('\n'));
  const limited = (await (await call('preview', { ref: largeRef })).json()).manifest.activeContext;
  assert.equal(limited.kind, 'bounded-history');
  assert.equal(limited.excerptFrom, 'archive');
  assert.equal((await call('import', { ref: largeRef, target,
    expectedActiveContext: { kind: limited.kind, budgetTokens: limited.budgetTokens, excerptFrom: 'source-window' } })).status, 409);
  assert.equal(events.length, 0);
  modelWindow = 6500;
  const result = await (await call('import', { ref, target, expectedSourceHash: preview.session.sourceHash,
    expectedActiveContext: { kind, budgetTokens } })).json();
  assert.deepEqual(result.manifest.coverage, preview.manifest.coverage);
  const list = await (await call('imports')).json();
  assert.deepEqual(list.records[0].manifest, result.manifest);
  assert.ok(result.manifest.warningCount > 0);
  assert.ok(result.manifest.changedFileCount > 0);
  assert.doesNotMatch(JSON.stringify([preview, result, list]), /SYNTHETIC_PRIVATE|"(warnings|changedFiles|previewTurns)":/);
});
