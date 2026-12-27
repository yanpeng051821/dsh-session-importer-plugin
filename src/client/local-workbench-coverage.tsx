import { useI18n } from './locale.ts';
import React from 'react';
import type { ImportCoverageV1, TurnRange } from '../compiler/coverage.ts';
import type { CompileMode, ExternalSessionRef } from '../ir/types.ts';
import type { PreviewApiResponse } from './api.ts';

// Verify the partition in range order, without expanding it to one item per turn.
function hasValidRanges({ observedTurns, retainedRanges, omittedRanges, importedSpan }: ImportCoverageV1) {
  if (!Number.isSafeInteger(observedTurns) || observedTurns < 0 ||
      !Array.isArray(retainedRanges) || !Array.isArray(omittedRanges)) return false;
  let next = 1, kept = 0, skipped = 0;
  while (kept < retainedRanges.length || skipped < omittedRanges.length) {
    const range = retainedRanges[kept]?.start === next ? retainedRanges[kept++] : omittedRanges[skipped++];
    if (!range || range.start !== next || !Number.isSafeInteger(range.end) || range.end < next || range.end > observedTurns) return false;
    next = range.end + 1;
  }
  return next === observedTurns + 1 &&
    importedSpan === (observedTurns === 0 ? 'unknown' : omittedRanges.length ? 'partial' : 'all-observed');
}

export function reviewedCoverage(preview: PreviewApiResponse | null, ref: ExternalSessionRef, mode: CompileMode, redact: boolean) {
  if (!preview) return null;
  const { manifest, session } = preview;
  const coverage = manifest?.coverage;
  if (coverage?.version !== 1 || coverage.mode !== mode || manifest.mode !== mode || manifest.redactSecrets !== redact ||
      !session?.sourceHash || coverage.source?.hash !== session.sourceHash || manifest.sourceHash !== session.sourceHash ||
      !session.sourceAgent || coverage.source.agent !== session.sourceAgent || manifest.sourceAgent !== session.sourceAgent ||
      coverage.source.sessionId !== ref.sessionId || session.sourceSessionId !== ref.sessionId || manifest.sourceSessionId !== ref.sessionId ||
      session.sourcePath !== ref.sourcePath || (ref.agentId !== 'github-relay' && ref.agentId !== session.sourceAgent) ||
      coverage.originalCompleteness !== 'unknown' || coverage.status !== 'unknown' || !hasValidRanges(coverage)) return null;
  return coverage;
}

export function CoverageFacts({ coverage }: { coverage: ImportCoverageV1 }) {
  const { t, en } = useI18n();
  const ranges = (items: readonly TurnRange[]) =>
    items.map(({ start, end }) => start === end ? `${start}` : `${start}–${end}`).join(en ? ', ' : '、') || t('无');
  return <dl className="si-facts">
    <dt>{t('已观察范围')}</dt><dd>{coverage.importedSpan === 'all-observed' ? t('全部已观察轮次') : coverage.importedSpan === 'partial' ? t('部分已观察轮次') : t('未知')}</dd>
    <dt>{t('已观察轮数')}</dt><dd>{coverage.observedTurns}</dd>
    <dt>{t('保留的源轮次')}</dt><dd>{ranges(coverage.retainedRanges)}</dd>
    <dt>{t('省略的源轮次')}</dt><dd>{ranges(coverage.omittedRanges)}</dd>
    <dt>{t('原始会话是否完整')}</dt><dd>{t('未知')}</dd>
    <dt>{t('来源会话状态')}</dt><dd>{t('未知')}</dd>
    <dt>{t('来源版本')}</dt><dd>{coverage.source.agent} · {coverage.source.hash.slice(0, 12)}</dd>
  </dl>;
}
