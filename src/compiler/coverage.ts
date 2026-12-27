import type { CanonicalSession, CanonicalTurn, CompileMode, ConversionManifest } from '../ir/types.ts';

/** One-based inclusive positions in this revision's observed canonical turn array, not DSH seqs. */
export interface TurnRange {
  readonly start: number;
  readonly end: number;
}

/** Wire contract: provenance.data.coverage (DSH v4) and preview/import manifest.coverage. */
export interface ImportCoverageV1 {
  readonly version: 1;
  readonly mode: CompileMode;
  readonly source: { readonly agent: string; readonly sessionId: string; readonly hash: string };
  readonly observedTurns: number;
  readonly retainedRanges: readonly TurnRange[];
  readonly omittedRanges: readonly TurnRange[];
  readonly importedSpan: 'all-observed' | 'partial' | 'unknown';
  readonly originalCompleteness: 'unknown';
  /** Source session status; structural DSH turn/end events do not measure this. */
  readonly status: 'unknown';
}

export const activeContextKinds = ['native-checkpoint', 'native-snapshot', 'native-resume', 'bounded-history', 'unverified-history', 'resume-lite'] as const;

export type CoveredManifest = ConversionManifest & {
  readonly coverage: ImportCoverageV1;
  readonly redactSecrets: boolean;
  readonly resumeBudgetTokens: number | null;
  readonly activeContext: {
    readonly kind: typeof activeContextKinds[number];
    readonly estimatedTokens: number;
    readonly budgetTokens: number | null;
    readonly excerptFrom?: 'source-window' | 'archive';
    readonly omittedItems?: number;
  };
};

export function buildImportCoverage(
  session: CanonicalSession, retained: readonly CanonicalTurn[], mode: CompileMode,
): ImportCoverageV1 {
  const retainedRanges: TurnRange[] = [];
  const omittedRanges: TurnRange[] = [];
  let next = 0;
  let start = 1;
  let previous: boolean | undefined;
  for (let i = 0; i < session.turns.length; i++) {
    const keep = next < retained.length && session.turns[i] === retained[next];
    if (keep) next++;
    if (previous !== undefined && previous !== keep) {
      (previous ? retainedRanges : omittedRanges).push({ start, end: i });
      start = i + 1;
    }
    previous = keep;
  }
  if (previous !== undefined) {
    (previous ? retainedRanges : omittedRanges).push({ start, end: session.turns.length });
  }
  if (next !== retained.length) throw new Error('Retained turns must be an ordered subsequence of observed turns');
  return {
    version: 1, mode,
    source: { agent: session.sourceAgent, sessionId: session.sourceSessionId, hash: session.sourceHash },
    observedTurns: session.turns.length, retainedRanges, omittedRanges,
    importedSpan: !session.turns.length ? 'unknown' : omittedRanges.length ? 'partial' : 'all-observed',
    originalCompleteness: 'unknown',
    status: 'unknown',
  };
}
