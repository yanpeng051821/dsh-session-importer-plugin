import test from 'node:test';
import assert from 'node:assert/strict';
import type { CanonicalSession } from '../src/ir/types.ts';
import { compileToDshV4, previewDshV4 } from '../src/compiler/dsh-v4.ts';
import { assertReadBackFidelity, validateDshV4Events } from '../src/compiler/verify.ts';

function buildSampleCanonical(turnCount = 2): CanonicalSession {
  const turns = Array.from({ length: turnCount }, (_, idx) => ({
    index: idx,
    timestamp: 1_763_712_000_000 + idx * 10_000,
    userText:
      idx === 0
        ? 'Please inspect deploy.sh with Bearer secretTokenXYZ and SSHPASS=topSecret99'
        : `Follow-up task #${idx}: ${'detailed context '.repeat(40)}`,
    steps: [
      {
        assistantText: `Completed step for turn #${idx}.`,
        toolCalls:
          idx === 0
            ? [
                {
                  callId: 'call_ok_1',
                  name: 'write_file',
                  argumentsJson: JSON.stringify({ file_path: 'deploy.sh', token: 'api_key=abc123456' }),
                  resultText: 'Wrote deploy.sh',
                  isError: false,
                },
                {
                  callId: 'call_unclosed_2',
                  name: 'run_shell',
                  argumentsJson: JSON.stringify({ cmd: 'npm test' }),
                  // intentionally missing resultText to test auto-synthesis
                },
              ]
            : [],
        droppedThinkingCount: 1,
      },
    ],
  }));

  return {
    sourceAgent: 'codebuddy',
    sourceSessionId: 'cb-unit-1',
    sourcePath: '/tmp/cb-unit-1.jsonl',
    sourceHash: 'deadbeef',
    title: 'Inspect deploy.sh',
    originalCwd: '/tmp/project',
    createdAt: 1_763_712_000_000,
    updatedAt: 1_763_712_050_000,
    turns,
    compactions: [
      {
        timestamp: 1_763_712_005_000,
        summaryText: 'Earlier compaction summary of deploy setup.',
      },
    ],
    changedFiles: ['deploy.sh'],
    droppedThinkingCount: turnCount,
    droppedSystemInjections: 2,
    warnings: [],
  };
}

test('compileToDshV4 resume-lite mode folds tool calls, redacts secrets, enforces budget, and passes DSH v4 contract', () => {
  const canonical = buildSampleCanonical(12);
  const compiled = compileToDshV4(canonical, {
    sessionId: 'imported-lite-1',
    cwd: '/tmp/target-workspace',
    mode: 'resume-lite',
    redactSecrets: true,
    budget: { maxTokens: 450 },
  });

  // Strict DSH v4 validation
  validateDshV4Events(compiled.header, compiled.events);

  assert.equal(compiled.header.version, 4);
  assert.equal(compiled.header.isSeeded, false);
  assert.equal(compiled.header.cwd, '/tmp/target-workspace');

  // seq 0 must be ignorable provenance record with no surfaceOp
  const seq0 = compiled.events[0]!;
  assert.equal(seq0.type, 'plugin:session-importer/provenance');
  assert.equal(seq0.seq, 0);
  assert.equal(seq0.ignorable, true);
  assert.equal('surfaceOp' in seq0, false);

  // Resume-lite should not emit replayable tool/call or tool/result events
  assert.equal(
    compiled.events.some((e) => e.type === 'tool/call' || e.type === 'tool/result'),
    false,
  );
  assert.ok(compiled.manifest.summarizedToolCalls >= 2);
  assert.ok(compiled.manifest.droppedTurns > 0);
  assert.ok(compiled.manifest.retainedTurns < 12);
  assert.ok(compiled.manifest.estimatedTokens <= 450);
  assert.ok(compiled.manifest.redactedSecretsCount >= 2);

  // Secrets must not appear anywhere in serialized events
  const serialized = JSON.stringify(compiled.events);
  assert.equal(serialized.includes('secretTokenXYZ'), false);
  assert.equal(serialized.includes('topSecret99'), false);
  assert.equal(serialized.includes('[REDACTED]'), true);
});

test('continuation budget covers oversized first and latest prompts, summaries, and tool payloads for every source', () => {
  const sample = buildSampleCanonical(5);
  const huge = '证据'.repeat(10_000);
  const turns = sample.turns.map((turn, i) => ({
    ...turn,
    userText: `source-marker-${i} ${huge}`,
    steps: [{ ...turn.steps[0]!, assistantText: `reply-${i} ${huge}` }],
  }));
  const compactions = [
    { timestamp: sample.createdAt, summaryText: `summary-1 ${huge}` },
    { timestamp: sample.createdAt, summaryText: `summary-2 ${huge}` },
  ];
  const changedFiles = Array.from({ length: 40 }, (_, i) => `/tmp/artifact-${i}-${'a'.repeat(200)}`);
  const options = { sessionId: 'budgeted', cwd: '/tmp/workspace', mode: 'resume-lite', budget: { maxTokens: 256 } } as const;
  for (const sourceAgent of ['codebuddy', 'codex', 'claude-code', 'gemini-cli', 'opencode', 'cursor', 'workbuddy', 'gongfeng-copilot']) {
    const source = { ...sample, sourceAgent, turns, compactions, changedFiles };
    const compiled = compileToDshV4(source, options);
    validateDshV4Events(compiled.header, compiled.events);
    assert.deepEqual(previewDshV4(source, options), compiled.manifest);
    assert.ok(compiled.manifest.estimatedTokens <= 256);
    assert.deepEqual(compiled.manifest.coverage.retainedRanges, [{ start: 1, end: 1 }, { start: 5, end: 5 }]);
    const data = JSON.stringify(compiled.events);
    assert.match(data, /source-marker-0/);
    assert.match(data, /source-marker-4/);
    assert.match(data, /clipped to fit/);
    assert.doesNotMatch(data, /source-marker-[123]|Changed Files in Imported Session|secretTokenXYZ/);
    assert.deepEqual(compiled.manifest.changedFiles, changedFiles);
  }
  const full = previewDshV4({ ...sample, turns, compactions }, { ...options, mode: 'full-fidelity' });
  assert.equal(full.coverage.importedSpan, 'all-observed');
  assert.ok(full.estimatedTokens > 256);
});

test('one oversized prompt remains a marked excerpt within the continuation budget', () => {
  const sample = buildSampleCanonical(1);
  const source = { ...sample, turns: [{ ...sample.turns[0]!, userText: `Task ${'🔥'.repeat(10_000)}` }] };
  const compiled = compileToDshV4(source, { sessionId: 'single', cwd: '/tmp', mode: 'resume-lite', budget: { maxTokens: 256 } });
  validateDshV4Events(compiled.header, compiled.events);
  assert.equal(compiled.manifest.retainedTurns, 1);
  assert.ok(compiled.manifest.estimatedTokens <= 256);
  assert.match(JSON.stringify(compiled.events), /clipped to fit/);
});

test('an oversized verified snapshot falls back from the active window, not the transcript', () => {
  const archive = buildSampleCanonical();
  const opts = { sessionId: 'bounded-snapshot', cwd: '/tmp', mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } } as const;
  for (const kind of ['native-snapshot', 'native-resume'] as const) {
    const source: CanonicalSession = { ...archive, activeContext: { kind, messages: [
      { role: 'user', text: `Verified checkpoint summary ${'large detail '.repeat(1000)}` },
      { role: 'user', text: 'Live question' },
      { role: 'assistant', text: 'Live answer', calls: [{ callId: 'live-call', name: 'inspect',
        argumentsJson: '{"token":"private-snapshot-value","path":"a.txt"}' }] },
      { role: 'tool', callId: 'live-call', text: 'Live result', isError: false },
    ] } };
    const full = compileToDshV4(source, opts);
    validateDshV4Events(full.header, full.events);
    assert.deepEqual(previewDshV4(source, opts), full.manifest);
    assert.equal(full.manifest.activeContext.kind, 'bounded-history');
    assert.equal(full.manifest.activeContext.excerptFrom, 'source-window');
    assert.ok(full.manifest.activeContext.estimatedTokens <= 512);
    assert.equal(full.manifest.retainedTurns, archive.turns.length);
    assert.equal(full.manifest.coverage.importedSpan, 'all-observed');
    const first = full.events[0];
    assert.ok(first?.type === 'plugin:session-importer/provenance' && first.data.contextProjection);
    const model = JSON.stringify(full.events.slice(first.data.contextProjection.startSeq));
    assert.match(model, /Verified checkpoint summary.*Live question.*Live answer.*Live result/);
    assert.doesNotMatch(model, /deploy\.sh|Follow-up task|private-snapshot-value/);
    assert.match(JSON.stringify(full.events.slice(0, first.data.contextProjection.startSeq)), /deploy\.sh|Follow-up task/);
  }
});

test('a large target model does not admit an unverified archive as its continuation window', () => {
  const sample = buildSampleCanonical();
  const source: CanonicalSession = { ...sample, turns: sample.turns.map((turn, index) => ({
    ...turn, userText: index === 0 ? `${turn.userText} ${'Archive-only detail. '.repeat(11_000)}` : turn.userText,
  })) };
  const options = { sessionId: 'archive-cap', cwd: '/tmp', mode: 'full-fidelity',
    budget: { nativeMaxTokens: 900_000 } } as const;
  const compiled = compileToDshV4(source, options);
  validateDshV4Events(compiled.header, compiled.events);
  assert.deepEqual(previewDshV4(source, options), compiled.manifest);
  assert.equal(compiled.manifest.coverage.importedSpan, 'all-observed');
  assert.ok(compiled.manifest.estimatedTokens < 900_000);
  assert.equal(compiled.manifest.activeContext.kind, 'bounded-history');
  assert.equal(compiled.manifest.activeContext.excerptFrom, 'archive');
  assert.equal(compiled.manifest.activeContext.budgetTokens, 38_400);
  assert.ok(compiled.manifest.activeContext.estimatedTokens <= 38_400);
  const first = compiled.events[0];
  assert.ok(first?.type === 'plugin:session-importer/provenance' && first.data.contextProjection);
  assert.match(JSON.stringify(compiled.events.slice(first.data.contextProjection.startSeq)), /clipped to fit/);
  const verified: CanonicalSession = { ...source, activeContext: {
    kind: 'native-snapshot', messages: [{ role: 'user', text: source.turns[0]!.userText }],
  } };
  const native = previewDshV4(verified, options).activeContext;
  assert.equal(native.kind, 'native-snapshot');
  assert.equal(native.budgetTokens, 900_000);
  assert.equal(native.excerptFrom, undefined);
});

test('unverified summaries remain separate evidence and only enter a bounded projection as background', () => {
  const base = buildSampleCanonical();
  const source = { ...base, compactions: [
    { timestamp: base.createdAt, summaryText: 'Unplaced background' },
    { timestamp: base.updatedAt, summaryText: 'End-of-archive background', beforeTurnIndex: base.turns.length },
  ] };
  const opts = { sessionId: 'summary-evidence', cwd: '/tmp', mode: 'full-fidelity', redactSecrets: false } as const;
  const ordinary = compileToDshV4(source, opts);
  validateDshV4Events(ordinary.header, ordinary.events);
  assert.deepEqual(ordinary.manifest, previewDshV4(source, opts));
  assert.deepEqual(ordinary.events.flatMap(event => event.type === 'plugin:session-importer/source-checkpoint' ? [event.data.summary] : []),
    ['Unplaced background', 'End-of-archive background']);
  const userText = (events: typeof ordinary.events) => events.flatMap(event =>
    event.type === 'user/message' && event.data.source.kind === 'user'
      ? event.data.content.flatMap(block => block.type === 'text' ? [block.text] : []) : []);
  assert.deepEqual(userText(ordinary.events), base.turns.map(turn => turn.userText.trim()));
  assert.equal(ordinary.events.at(-1)?.type, 'plugin:session-importer/source-checkpoint');
  assert.equal(ordinary.manifest.activeContext.kind, 'unverified-history');
  assert.ok(ordinary.manifest.estimatedTokens > ordinary.manifest.activeContext.estimatedTokens);

  const bounded = compileToDshV4(source, { ...opts, budget: { nativeMaxTokens: 256 } });
  validateDshV4Events(bounded.header, bounded.events);
  assert.deepEqual(userText(bounded.events), base.turns.map(turn => turn.userText.trim()));
  const first = bounded.events[0];
  assert.ok(first?.type === 'plugin:session-importer/provenance' && first.data.contextProjection);
  assert.equal(bounded.manifest.activeContext.excerptFrom, 'archive');
  assert.match(JSON.stringify(bounded.events.slice(first.data.contextProjection.startSeq)), /\[Source summary\].*End-of-archive background/);
});

test('compileToDshV4 full-fidelity mode preserves tool/call pairs and synthesizes missing tool/result', () => {
  const canonical = buildSampleCanonical(2);
  const compiled = compileToDshV4(canonical, {
    sessionId: 'imported-full-1',
    cwd: '/tmp/target-workspace',
    mode: 'full-fidelity',
    redactSecrets: true,
  });

  validateDshV4Events(compiled.header, compiled.events);

  assert.equal(compiled.manifest.retainedTurns, 2);
  assert.equal(compiled.manifest.droppedTurns, 0);
  assert.equal(compiled.manifest.retainedToolCalls, 2);
  assert.equal(compiled.manifest.synthesizedToolResults, 1);

  const toolCalls = compiled.events.filter((e) => e.type === 'tool/call');
  const toolResults = compiled.events.filter((e) => e.type === 'tool/result');
  assert.equal(toolCalls.length, 2);
  assert.equal(toolResults.length, 2);

  const synthesized = toolResults.find(
    (e) => e.type === 'tool/result' && e.data.message.toolCallId === 'call_unclosed_2',
  );
  assert.ok(synthesized && synthesized.type === 'tool/result');
  assert.equal(synthesized.data.message.isError, true);
  assert.equal(synthesized.surfaceOp, 'append');
});

test('validateDshV4Events rejects non-contiguous seq and forbidden surfaceOp on non-surface events', () => {
  const canonical = buildSampleCanonical(1);
  const compiled = compileToDshV4(canonical, {
    sessionId: 'imported-bad-1',
    cwd: '/tmp/target-workspace',
    mode: 'resume-lite',
  });

  const brokenSeq = compiled.events.map((ev, idx) => (idx === 1 ? { ...ev, seq: 99 } : ev));
  assert.throws(() => validateDshV4Events(compiled.header, brokenSeq as never), /Non-contiguous seq/);

  const badSurfaceOp = compiled.events.map((ev, idx) =>
    idx === 1 ? { ...ev, surfaceOp: 'append' } : ev,
  );
  assert.throws(
    () => validateDshV4Events(compiled.header, badSurfaceOp as never),
    /must not carry surfaceOp/,
  );
});

test('assertReadBackFidelity reports truncated event counts before secondary structural errors', () => {
  const compiled = compileToDshV4(buildSampleCanonical(1), {
    sessionId: 'read-back-truncated',
    cwd: '/tmp/target-workspace',
    mode: 'full-fidelity',
  });
  assert.throws(
    () => assertReadBackFidelity(compiled.header, compiled.events, compiled.header, compiled.events.slice(0, -1)),
    { code: 'read-back-failed', message: `Read-back event count mismatch: expected ${compiled.events.length}, got ${compiled.events.length - 1}` },
  );
});

test('imported sessions keep the source conversation title via a native session/title event', () => {
  const canonical = buildSampleCanonical(2);
  for (const mode of ['full-fidelity', 'resume-lite'] as const) {
    const compiled = compileToDshV4(canonical, { sessionId: `title-${mode}`, cwd: '/tmp/target-workspace', mode });
    const title = compiled.events.find((ev) => ev.type === 'session/title');
    assert.ok(title, `${mode} must emit session/title`);
    const data = title.data as unknown as { title: string; messageSeqs: readonly number[]; source: { kind: string } };
    assert.equal(data.title, canonical.title);
    assert.equal(data.source.kind, 'provider');
    const cited = compiled.events[data.messageSeqs[0]!]!;
    assert.equal(cited.type, 'user/message');
    assert.deepEqual((cited.data as { source: { kind: string } }).source, { kind: 'user' });
    assert.throws(
      () => validateDshV4Events(compiled.header, compiled.events.map((ev, i) => (ev.type === 'session/title' ? { ...ev, data: { ...data, title: '' }, seq: i } : { ...ev, seq: i })) as never),
      /requires a non-empty title/,
    );
  }
});

test('compiled turns and steps are 1-based like DSH Relationships, and lifecycle errors are caught', () => {
  const compiled = compileToDshV4(buildSampleCanonical(2), {
    sessionId: 'numbering',
    cwd: '/tmp/target-workspace',
    mode: 'full-fidelity',
  });
  const turns = compiled.events.filter((ev) => ev.type === 'turn/start').map((ev) => (ev.data as { turn: number }).turn);
  assert.deepEqual(turns, [1, 2]);
  const firstStep = compiled.events.find((ev) => ev.type === 'step/start')!;
  assert.equal((firstStep.data as { step: number }).step, 1);

  // 0-based numbering must be rejected, exactly like DSH's reader.
  const zeroBased = compiled.events.map((ev) => {
    if (ev.type === 'turn/start' || ev.type === 'turn/end') return { ...ev, data: { ...(ev.data as object), turn: (ev.data as { turn: number }).turn - 1 } };
    if (ev.type === 'step/start' || ev.type === 'step/end') {
      const data = ev.data as { turn: number; step: number };
      return { ...ev, data: { ...data, turn: data.turn - 1, step: data.step - 1 } };
    }
    return ev;
  });
  assert.throws(() => validateDshV4Events(compiled.header, zeroBased as never), /does not open the expected turn/);

  // An advertised tool call without tool/call → tool/result must fail at step/end.
  const unresolved = compiled.events.filter((ev) => ev.type !== 'tool/call' && ev.type !== 'tool/result');
  assert.throws(
    () => validateDshV4Events(compiled.header, unresolved.map((ev, i) => ({ ...ev, seq: i })) as never),
    /leaves unresolved tool call/,
  );
});

test('assertReadBackFidelity still checks structure, header identity and exact event payloads', () => {
  const compiled = compileToDshV4(buildSampleCanonical(1), {
    sessionId: 'read-back-exact',
    cwd: '/tmp/target-workspace',
    mode: 'full-fidelity',
  });
  assert.doesNotThrow(() => assertReadBackFidelity(compiled.header, compiled.events, structuredClone(compiled.header), structuredClone(compiled.events)));
  const brokenSeq = compiled.events.map((ev, i) => i === 1 ? { ...ev, seq: 99 } : ev);
  assert.throws(() => assertReadBackFidelity(compiled.header, compiled.events, compiled.header, brokenSeq), /Non-contiguous seq/);
  assert.throws(() => assertReadBackFidelity(compiled.header, compiled.events, { ...compiled.header, id: 'other' }, compiled.events), /Read-back header does not match/);
  const changedPayload = compiled.events.map((ev, i) => i === 0 ? { ...ev, time: ev.time + 1 } : ev);
  assert.throws(() => assertReadBackFidelity(compiled.header, compiled.events, compiled.header, changedPayload), /Read-back event payload mismatch at seq 0/);
});

test('a machine title becomes a redacted session title for the notebook without editing the source', () => {
  const id = '22222222-2222-2222-2222-222222222222';
  const sample = buildSampleCanonical(1);
  const source = { ...sample, title: id, sourceSessionId: id, turns: [
    { ...sample.turns[0]!, userText: '排查 password=PRIVATE_TEST 超时' }
  ] };
  const compiled = compileToDshV4(source, { sessionId: 'readable-title', cwd: '/tmp/target', mode: 'full-fidelity' });
  const event = compiled.events.find(e => e.type === 'session/title');
  assert.equal((event?.data as {title:string}).title, '排查 password=[REDACTED] 超时');
  assert.equal(source.title, id);
});
