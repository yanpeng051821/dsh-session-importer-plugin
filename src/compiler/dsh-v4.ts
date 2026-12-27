import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import {
  DSH_SESSION_FORMAT_VERSION,
  fail,
  type CanonicalSession,
  type CanonicalStep,
  type CanonicalToolCall,
  type CanonicalTurn,
  type CompileMode,
  type DshContentBlock,
  type DshSessionEvent,
  type DshSessionHeader,
} from '../ir/types.ts';
import { readableLabel } from '../session-label.ts';
import { catalogName } from '../catalog-title.ts';
import { cleanTitleText, deriveTitle, estimateTokens, redactSecrets, redactToolArguments, redactToolCallId, truncateTitle } from '../ir/normalize.ts';
import { buildImportCoverage, type CoveredManifest } from './coverage.ts';
import { checkpointMessages, continuationTurns, projectNativeContext } from './context-projection.ts';
import {
  applyResumeLiteBudget,
  resumeTokenBudget,
  type BudgetOptions,
} from './budget.ts';

export interface CompileOptions {
  readonly sessionId: string;
  readonly cwd: string;
  readonly mode: CompileMode;
  readonly redactSecrets?: boolean;
  readonly budget?: BudgetOptions;
  readonly importedAt?: number;
  readonly tokenWarningThreshold?: number;
}

export interface CompiledDshV4Session {
  readonly header: DshSessionHeader;
  readonly events: DshSessionEvent[];
  readonly manifest: CoveredManifest;
}

function applyRedaction(
  text: string,
  enabled: boolean,
  counter: { count: number },
): string {
  if (!enabled || !text) return text;
  const res = redactSecrets(text);
  counter.count += res.count;
  return res.text;
}

function redactArgumentText(text: string, enabled: boolean, counter: { count: number }, sensitive?: true): string {
  if (!enabled || !sensitive) return applyRedaction(text, enabled, counter);
  counter.count++;
  return '[REDACTED]';
}

function redactTurn(
  turn: CanonicalTurn,
  enabled: boolean,
  counter: { count: number },
): CanonicalTurn {
  if (!enabled) return turn;
  return {
    ...turn,
    userText: applyRedaction(turn.userText, true, counter),
    steps: turn.steps.map<CanonicalStep>((step) => ({
      ...step,
      assistantText: applyRedaction(step.assistantText, true, counter),
      toolCalls: step.toolCalls.map<CanonicalToolCall>((tc) => ({
        ...tc,
        callId: redactToolCallId(tc.callId, text => applyRedaction(text, true, counter)),
        name: applyRedaction(tc.name, true, counter),
        argumentsJson: redactToolArguments(tc.argumentsJson, (text, sensitive) => redactArgumentText(text, true, counter, sensitive)),
        resultText:
          tc.resultText !== undefined ? applyRedaction(tc.resultText, true, counter) : undefined,
      })),
    })),
  };
}

/**
 * Compile a CanonicalSession IR into a strictly valid DSH SESSION_FORMAT_VERSION=4
 * header and contiguous event stream.
 */
export function compileToDshV4(
  canonical: CanonicalSession,
  options: CompileOptions,
): CompiledDshV4Session {
  return convert(canonical, options, true);
}

export function previewDshV4(canonical: CanonicalSession, options: CompileOptions): CoveredManifest {
  return convert(canonical, options, false).manifest;
}

function convert(
  canonical: CanonicalSession, options: CompileOptions, emit: boolean,
): CompiledDshV4Session {
  if (options.mode !== 'full-fidelity' && options.mode !== 'resume-lite') fail('invalid', 'Unknown import mode');
  if (!options.sessionId || typeof options.sessionId !== 'string') {
    fail('invalid', 'sessionId must be a non-empty string');
  }
  if (!options.cwd || !isAbsolute(options.cwd)) {
    fail('invalid', `cwd must be an absolute path, got "${String(options.cwd)}"`);
  }

  const createdAt =
    Number.isSafeInteger(canonical.createdAt) && canonical.createdAt >= 0
      ? canonical.createdAt
      : Math.max(0, Math.floor(Date.now()));
  const importedAt =
    options.importedAt !== undefined &&
    Number.isSafeInteger(options.importedAt) &&
    options.importedAt >= 0
      ? options.importedAt
      : Math.max(0, Math.floor(Date.now()));

  const shouldRedact = options.redactSecrets !== false;
  const redactionCounter = { count: 0 };

  const compactionsIncluded = options.mode === 'resume-lite' ? canonical.compactions.slice(-2) : canonical.compactions;
  const cleanedCompactions = compactionsIncluded.map(c => ({
    ...c, summaryText: applyRedaction(c.summaryText, shouldRedact, redactionCounter),
  }));
  // Budget the actual redacted text. Retained source positions still refer to unmodified turns.
  const resume = options.mode === 'resume-lite'
    ? applyResumeLiteBudget(canonical.turns, cleanedCompactions, options.budget, source => {
      const counter = { count: 0 };
      const turn = redactTurn(source, shouldRedact, counter);
      return { turn, redactedSecrets: counter.count };
    })
    : undefined;
  const selectedTurns = resume?.turns.map(turn => turn.source) ?? canonical.turns;
  const droppedTurns = canonical.turns.length - selectedTurns.length;
  const coverage = buildImportCoverage(canonical, selectedTurns, options.mode);
  const native = options.mode === 'full-fidelity' ? canonical.activeContext : undefined;
  const checkpointIndex = native?.kind === 'native-checkpoint' ? native.checkpointIndex : undefined;
  const snapshot = (native?.kind === 'native-snapshot' || native?.kind === 'native-resume') && selectedTurns.length ? native : undefined;
  const checkpoint = checkpointIndex === undefined ? undefined : cleanedCompactions[checkpointIndex];
  const boundary = checkpoint?.beforeTurnIndex;
  const checkpointWindow = checkpoint?.kind === 'native-checkpoint' && checkpoint.summaryText.trim() &&
    boundary !== undefined && Number.isSafeInteger(boundary) && boundary > 0 && boundary < selectedTurns.length
    ? { checkpoint, boundary } : undefined;
  const checkpointProjection = checkpointWindow && checkpointMessages(checkpointWindow.checkpoint.summaryText, selectedTurns.slice(checkpointWindow.boundary));
  const nativeContext = checkpointProjection ? checkpointWindow : undefined;
  const nativeLimit = options.budget?.nativeMaxTokens ?? options.tokenWarningThreshold ?? 64_000;
  if (!Number.isSafeInteger(nativeLimit) || nativeLimit < 0) fail('invalid', 'Invalid DSH continuation budget');

  const header: DshSessionHeader = {
    version: DSH_SESSION_FORMAT_VERSION,
    id: options.sessionId,
    createdAt,
    cwd: options.cwd,
    isSeeded: false,
    delegationDepth: 0,
  };

  const events: DshSessionEvent[] = [];
  // Reserve seq 0 for provenance. Its counters aren't final until conversion ends.
  let seq = 1;
  let lastEventTime = createdAt;
  const nextTime = (candidate?: number): number => {
    const base =
      candidate !== undefined && Number.isSafeInteger(candidate) && candidate >= 0
        ? candidate
        : lastEventTime;
    lastEventTime = Math.max(lastEventTime, base);
    return lastEventTime;
  };

  // Archive summaries as evidence. Only a verified checkpoint may replace
  // the conversation prefix; no summary is part of a historical user message.
  const checkpointsByTurn = new Map<number, CanonicalSession['compactions']>();
  if (options.mode === 'full-fidelity' && selectedTurns.length > 0) {
    for (const compaction of cleanedCompactions) {
      const boundary = compaction.beforeTurnIndex ?? 0;
      const at = Number.isSafeInteger(boundary) ? Math.min(Math.max(0, boundary), selectedTurns.length) : 0;
      const list = checkpointsByTurn.get(at) ?? [];
      list.push(compaction);
      checkpointsByTurn.set(at, list);
    }
  }

  let retainedToolCalls = 0;
  let summarizedToolCalls = 0;
  let synthesizedToolResults = 0;
  let estimatedTokens = 0;
  let archiveCheckpointTokens = 0;
  let titleEmitted = false;
  // A shared snapshot may store only a source ID. Keep it intact, but give the
  // destination session (and its notebook) a readable, redacted display title.
  const title = readableLabel(canonical.title, canonical.sourceSessionId)
    ?? catalogName(deriveTitle(selectedTurns, ''), canonical.sourceSessionId)
    ?? '未命名会话';
  const titleText = truncateTitle(cleanTitleText(applyRedaction(title, shouldRedact, redactionCounter)));
  const changedFiles = canonical.changedFiles.map((file) => applyRedaction(file, shouldRedact, redactionCounter));

  const modelId = canonical.sourceAgent || 'external-agent';

  function emitCheckpoints(at: number) {
    for (const item of checkpointsByTurn.get(at) ?? []) {
      const time = nextTime(item.timestamp);
      archiveCheckpointTokens += estimateTokens(item.summaryText) + 8;
      if (emit) events.push({
        type: 'plugin:session-importer/source-checkpoint', seq: seq++, time, ignorable: true,
        data: { summary: item.summaryText },
      });
    }
  }

  // Emit each retained turn as a strictly closed turn/step sequence
  for (let turnIdx = 0; turnIdx < selectedTurns.length; turnIdx += 1) {
    emitCheckpoints(turnIdx);
    const projected = resume?.turns[turnIdx];
    const turn = projected?.source ?? redactTurn(selectedTurns[turnIdx]!, shouldRedact, redactionCounter);
    redactionCounter.count += projected?.redactedSecrets ?? 0;
    const turnTime = nextTime(turn.timestamp);
    // DSH v4 numbers turns and steps from 1 (`Relationships.nextTurn = 1`).
    const turnNo = turnIdx + 1;

    const userText = projected?.userText ?? (turn.userText.trim() || '(Empty user message)');

    if (emit) events.push({
      type: 'turn/start',
      seq: seq++,
      time: turnTime,
      data: { turn: turnNo },
    });

    if (emit) events.push({
      type: 'step/start',
      seq: seq++,
      time: turnTime,
      data: { turn: turnNo, step: 1 },
    });

    estimatedTokens += estimateTokens(userText) + 8;
    const userSeq = seq;
    if (emit) events.push({
      type: 'user/message',
      seq: seq++,
      time: turnTime,
      surfaceOp: 'append',
      data: {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: userText }],
        source: { kind: 'user' },
      },
    });

    // Keep the source conversation name instead of letting DSH show 未命名.
    if (emit && !titleEmitted && titleText) {
      titleEmitted = true;
      events.push({
        type: 'session/title',
        seq: seq++,
        time: turnTime,
        data: {
          title: titleText,
          messageSeqs: [userSeq],
          source: { kind: 'provider', provider: 'session-importer', model: { provider: 'imported', model: modelId } },
        },
      });
    }

    if (projected) {
      summarizedToolCalls += projected.summarizedToolCalls;
      const assistantText = projected.assistantText;
      estimatedTokens += estimateTokens(assistantText) + 8;

      if (emit) events.push({
        type: 'assistant/message',
        seq: seq++,
        time: turnTime,
        surfaceOp: 'append',
        data: {
          turn: turnNo,
          step: 1,
          message: {
            id: randomUUID(),
            role: 'assistant',
            content: [{ type: 'text', text: assistantText }],
            source: {
              kind: 'model',
              provider: 'imported',
              model: modelId,
            },
          },
          stream: [],
        },
      });

      if (emit) events.push({
        type: 'step/end',
        seq: seq++,
        time: turnTime,
        data: { turn: turnNo, step: 1 },
      });
    } else {
      // Full-fidelity mode: preserve each step and pair every tool/call with a closed tool/result
      const steps: CanonicalStep[] =
        turn.steps.length > 0
          ? turn.steps
          : [{ assistantText: '(No assistant response recorded)', toolCalls: [], droppedThinkingCount: 0 }];

      for (let stepIdx = 0; stepIdx < steps.length; stepIdx += 1) {
        const step = steps[stepIdx]!;
        const stepNo = stepIdx + 1;
        if (emit && stepIdx > 0) {
          events.push({
            type: 'step/start',
            seq: seq++,
            time: turnTime,
            data: { turn: turnNo, step: stepNo },
          });
        }

        const contentBlocks: DshContentBlock[] = [];
        if (step.assistantText.trim()) {
          if (emit) contentBlocks.push({ type: 'text', text: step.assistantText.trim() });
          estimatedTokens += estimateTokens(step.assistantText);
        }
        estimatedTokens += 8;
        if (!step.assistantText.trim() && step.toolCalls.length === 0) estimatedTokens += estimateTokens('(No assistant text recorded)');

        for (const tc of step.toolCalls) {
          if (emit) contentBlocks.push({
            type: 'tool-call',
            id: tc.callId,
            name: tc.name,
            arguments: tc.argumentsJson,
          });
          estimatedTokens += estimateTokens(tc.name) + estimateTokens(tc.argumentsJson) + 8;
        }

        if (emit && contentBlocks.length === 0) {
          contentBlocks.push({ type: 'text', text: '(No assistant text recorded)' });
        }

        if (emit) events.push({
          type: 'assistant/message',
          seq: seq++,
          time: turnTime,
          surfaceOp: 'append',
          data: {
            turn: turnNo,
            step: stepNo,
            message: {
              id: randomUUID(),
              role: 'assistant',
              content: contentBlocks,
              source: {
                kind: 'model',
                provider: 'imported',
                model: modelId,
              },
            },
            stream: [],
          },
        });

        for (const tc of step.toolCalls) {
          retainedToolCalls += 1;
          if (emit) events.push({
            type: 'tool/call',
            seq: seq++,
            time: turnTime,
            data: {
              turn: turnNo,
              step: stepNo,
              callId: tc.callId,
              name: tc.name,
              arguments: tc.argumentsJson,
            },
          });

          const missingResult = tc.resultText === undefined;
          if (missingResult) synthesizedToolResults += 1;
          const resultText = missingResult
            ? '[Imported session: original tool call had no recorded result]'
            : tc.resultText!;
          const isError = missingResult ? true : tc.isError === true;
          estimatedTokens += estimateTokens(resultText) + 8;

          if (emit) events.push({
            type: 'tool/result',
            seq: seq++,
            time: turnTime,
            surfaceOp: 'append',
            data: {
              turn: turnNo,
              step: stepNo,
              message: {
                id: randomUUID(),
                role: 'tool',
                source: {
                  kind: 'tool',
                  callId: tc.callId,
                },
                toolCallId: tc.callId,
                content: [{ type: 'text', text: resultText }],
                isError,
              },
            },
          });
        }

        if (emit) events.push({
          type: 'step/end',
          seq: seq++,
          time: turnTime,
          data: { turn: turnNo, step: stepNo },
        });
      }
    }

    if (emit) events.push({
      type: 'turn/end',
      seq: seq++,
      time: turnTime,
      data: { turn: turnNo, reason: { kind: 'completed' } },
    });
  }

  emitCheckpoints(selectedTurns.length);
  const projectionStart = seq;
  const cleanContextText = (text: string, sensitive?: true) => redactArgumentText(text, shouldRedact, redactionCounter, sensitive);
  const nativeMessages = snapshot?.messages ?? checkpointProjection;
  const nativeTokens = nativeMessages ? projectNativeContext(nativeMessages,
    text => shouldRedact ? redactSecrets(text).text : text,
    text => shouldRedact ? redactToolArguments(text, (value, sensitive) => sensitive ? '[REDACTED]' : redactSecrets(value).text) : text,
    modelId).tokens : undefined;
  const candidateTokens = nativeTokens ?? estimatedTokens;
  const excerptLimit = Math.min(nativeLimit, resumeTokenBudget(options.budget));
  // A large destination window is not evidence that the source kept its entire archive active.
  const candidateLimit = snapshot || nativeContext ? nativeLimit : excerptLimit;
  const overBudget = !resume && selectedTurns.length > 0 && candidateTokens > candidateLimit;
  if (overBudget && nativeLimit < 256) fail('invalid', 'The current DSH model leaves too little input capacity for continuation');
  const fallbackLimit = overBudget ? excerptLimit : undefined;
  const fallback = fallbackLimit === undefined ? undefined : applyResumeLiteBudget(
    snapshot ? continuationTurns(snapshot.messages) : nativeContext ? selectedTurns.slice(nativeContext.boundary) : selectedTurns,
    snapshot ? [] : nativeContext ? [nativeContext.checkpoint] : cleanedCompactions,
    { maxTokens: fallbackLimit }, source => {
      const counter = { count: 0 };
      const turn = redactTurn(source, shouldRedact, counter);
      return { turn, redactedSecrets: counter.count };
    },
  );
  if (fallback && snapshot) {
    for (const turn of fallback.turns) redactionCounter.count += turn.redactedSecrets;
  }
  const contextMessages = fallback?.turns.flatMap(turn => [
    { role: 'user' as const, text: turn.userText },
    ...(turn.assistantText ? [{ role: 'assistant' as const, text: turn.assistantText }] : []),
  ]) ?? nativeMessages;
  const projectedContext = contextMessages && projectNativeContext(contextMessages,
    fallback ? text => text : cleanContextText, text => shouldRedact ? redactToolArguments(text, cleanContextText) : text, modelId,
    emit ? { events, turn: selectedTurns.length + 1, time: nextTime(canonical.updatedAt), seq } : undefined);
  if (fallbackLimit !== undefined && projectedContext && projectedContext.tokens > fallbackLimit) {
    fail('invalid', 'Projected continuation exceeds its estimated token budget');
  }
  if (projectedContext && emit) seq = projectedContext.seq;
  const resumeBudgetTokens = resume ? resumeTokenBudget(options.budget) : null;
  if (resumeBudgetTokens !== null && estimatedTokens > resumeBudgetTokens) {
    fail('invalid', 'Projected continuation exceeds its estimated token budget');
  }
  const activeContext: CoveredManifest['activeContext'] = {
    kind: resume ? 'resume-lite' : fallback ? 'bounded-history' : snapshot ? snapshot.kind : nativeContext ? 'native-checkpoint' : 'unverified-history',
    estimatedTokens: projectedContext ? projectedContext.tokens : estimatedTokens,
    budgetTokens: resume ? resumeBudgetTokens : fallbackLimit ??
      (options.budget?.nativeMaxTokens === undefined ? null : candidateLimit),
    ...(fallback ? { excerptFrom: snapshot || nativeContext ? 'source-window' : 'archive' } : {}),
    ...(!fallback && snapshot?.omittedItems ? { omittedItems: snapshot.omittedItems } : {}),
  };
  const warningThreshold = activeContext.budgetTokens ?? options.tokenWarningThreshold ?? 64_000;
  const tokenWarning = !resume && activeContext.estimatedTokens > warningThreshold
    ? `Estimated continuation (~${activeContext.estimatedTokens.toLocaleString()} tokens) exceeds the ${warningThreshold.toLocaleString()} token ${activeContext.budgetTokens === null ? 'advisory threshold' : 'input budget'}; use a larger context window or a separate "resume-lite" copy.`
    : undefined;

  const warnings = [...canonical.warnings];
  if (fallback && (snapshot || nativeContext)) {
    warnings.push('The source continuation exceeds the DSH input budget; only a bounded excerpt of that continuation is loaded.');
  } else if (fallback) {
    warnings.push('No verified source continuation window; only a bounded excerpt of the archive is loaded.');
  }
  if (synthesizedToolResults > 0) {
    warnings.push(
      `Synthesized ${synthesizedToolResults} missing tool_result event(s) to guarantee valid DSH Resume.`,
    );
  }

  const manifest: CoveredManifest = {
    sourceAgent: canonical.sourceAgent,
    sourceSessionId: canonical.sourceSessionId,
    sourceHash: canonical.sourceHash,
    mode: options.mode,
    totalTurns: canonical.turns.length,
    coverage,
    activeContext,
    redactSecrets: shouldRedact,
    resumeBudgetTokens,
    retainedTurns: selectedTurns.length,
    droppedTurns,
    retainedToolCalls,
    summarizedToolCalls,
    synthesizedToolResults,
    droppedThinkingCount: canonical.droppedThinkingCount,
    droppedSystemInjections: canonical.droppedSystemInjections,
    redactedSecretsCount: redactionCounter.count,
    compactionsIncluded: selectedTurns.length ? (resume?.compactionsIncluded ?? cleanedCompactions.length) : 0,
    estimatedTokens: estimatedTokens + archiveCheckpointTokens,
    ...(tokenWarning ? { tokenWarning } : {}),
    changedFiles,
    warnings,
  };

  if (emit) {
    const provenance = {
      type: 'plugin:session-importer/provenance', seq: 0, time: createdAt, ignorable: true,
      data: {
        sourceAgent: canonical.sourceAgent, sourceSessionId: canonical.sourceSessionId,
        sourcePath: canonical.sourcePath, sourceHash: canonical.sourceHash, mode: options.mode, importedAt,
        ...(canonical.originalCwd ? { originalCwd: canonical.originalCwd } : {}),
        retainedTurns: selectedTurns.length, droppedTurns,
        droppedThinkingCount: canonical.droppedThinkingCount, droppedSystemInjections: canonical.droppedSystemInjections,
        redactedSecretsCount: redactionCounter.count, coverage, activeContext,
        ...(projectedContext ? { contextProjection: { version: 1 as const, startSeq: projectionStart, endSeq: seq - 1 } } : {}),
        retainedToolCalls, summarizedToolCalls, synthesizedToolResults, compactionsIncluded: manifest.compactionsIncluded,
      },
    } as const;
    events.unshift(provenance);
  }
  return { header, events, manifest };
}
