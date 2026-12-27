import type { CanonicalCompaction, CanonicalTurn } from '../ir/types.ts';
import { estimateTokens } from '../ir/normalize.ts';

export interface BudgetOptions {
  /** Target model context window in tokens (default: 128_000). */
  readonly contextWindowTokens?: number;
  /** Fraction of the context window allowed for imported history (default: 0.30). */
  readonly budgetRatio?: number;
  /** Explicit max token cap overriding contextWindowTokens * budgetRatio. */
  readonly maxTokens?: number;
  /** Estimated input allowance for native history after output and runtime reserves. */
  readonly nativeMaxTokens?: number;
}

export interface BudgetedSelection {
  readonly turns: ResumeTurn[];
  readonly compactionsIncluded: number;
}

interface ResumeTurn {
  readonly source: CanonicalTurn;
  readonly userText: string;
  readonly assistantText: string;
  readonly summarizedToolCalls: number;
  readonly redactedSecrets: number;
}

export function resumeTokenBudget(options: BudgetOptions = {}): number {
  const value = options.maxTokens ?? (options.contextWindowTokens ?? 128_000) * (options.budgetRatio ?? 0.3);
  if (!Number.isFinite(value) || value < 0) throw new RangeError('Invalid resume-lite token budget');
  return Math.max(256, Math.floor(value));
}

function summarizeToolArgsBrief(argumentsJson: string): string {
  try {
    const parsed: unknown = JSON.parse(argumentsJson);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const entries = Object.entries(parsed as Record<string, unknown>)
        .slice(0, 3)
        .map(([k, v]) => {
          const val = typeof v === 'string' ? v : JSON.stringify(v);
          const clipped = val && val.length > 60 ? `${val.slice(0, 59)}…` : val;
          return `${k}=${clipped}`;
        });
      return entries.join(', ');
    }
  } catch {
    // fallback to raw slice
  }
  const singleLine = argumentsJson.replace(/\s+/g, ' ').trim();
  return singleLine.length > 80 ? `${singleLine.slice(0, 79)}…` : singleLine;
}

function summarizeResultOneLine(resultText: string | undefined, isError?: boolean): string {
  if (resultText === undefined) return isError ? 'error (no output recorded)' : 'no output recorded';
  const oneLine = resultText.replace(/\s+/g, ' ').trim();
  if (!oneLine) return isError ? 'error (empty)' : 'ok';
  const clipped = oneLine.length > 120 ? `${oneLine.slice(0, 119)}…` : oneLine;
  return isError ? `ERROR: ${clipped}` : clipped;
}

/**
 * Format a turn's assistant steps into compact resume-lite text, folding tool
 * calls into a concise summary rather than emitting replayable tool blocks.
 */
/** Keep folded summaries readable and, more importantly, short enough not to
 *  blow up the chat layout in the DSH UI (very long single lines overflow). */
const MAX_TOOL_LINES_PER_TURN = 6;
const MAX_TOOL_LINE_CHARS = 110;
const MAX_ASSISTANT_CHARS_PER_TURN = 2_400;

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Unbalanced backticks inside a chat message break Markdown rendering. */
function sanitizeInline(text: string): string {
  return text.replace(/`/g, "'");
}

export function formatResumeLiteAssistantText(turn: CanonicalTurn): {
  readonly text: string;
  readonly summarizedToolCalls: number;
} {
  const sections: string[] = [];
  const sampleLines: string[] = [];
  const counts = new Map<string, number>();
  let summarizedToolCalls = 0;

  for (const step of turn.steps) {
    if (step.assistantText.trim()) {
      sections.push(clip(step.assistantText, 800));
    }
    for (const tc of step.toolCalls) {
      summarizedToolCalls += 1;
      counts.set(tc.name, (counts.get(tc.name) ?? 0) + 1);
      if (sampleLines.length >= MAX_TOOL_LINES_PER_TURN) continue;
      const argsBrief = sanitizeInline(clip(summarizeToolArgsBrief(tc.argumentsJson), 40));
      const resBrief = sanitizeInline(clip(summarizeResultOneLine(tc.resultText, tc.isError), 50));
      sampleLines.push(clip(`- \`${tc.name}\`(${argsBrief}) → ${resBrief}`, MAX_TOOL_LINE_CHARS));
    }
  }

  if (summarizedToolCalls > 0) {
    const byName = [...counts]
      .sort((a, b) => b[1] - a[1])
      .map(([name, count]) => `${name}×${count}`)
      .join('，');
    const lines = [...sampleLines];
    const hidden = summarizedToolCalls - sampleLines.length;
    if (hidden > 0) lines.push(`- …另有 ${hidden} 次工具调用（已折叠）`);
    sections.push(`[Tool Summary] 共 ${summarizedToolCalls} 次：${byName}\n${lines.join('\n')}`);
  }

  const text = sections.join('\n\n').trim() || '(No assistant text recorded)';
  return {
    text: text.length > MAX_ASSISTANT_CHARS_PER_TURN
      ? `${text.slice(0, MAX_ASSISTANT_CHARS_PER_TURN - 1)}…（本回合内容过长，已折叠）`
      : text,
    summarizedToolCalls,
  };
}

function clipToTokens(text: string, limit: number): string {
  if (estimateTokens(text) <= limit) return text;
  const marker = '\n[Excerpt: clipped to fit the continuation budget]';
  if (estimateTokens(marker) > limit) return '';
  let start = 0, end = Math.min(text.length, limit * 4);
  while (start < end) {
    const mid = Math.floor((start + end + 1) / 2);
    if (estimateTokens(text.slice(0, mid) + marker) <= limit) start = mid;
    else end = mid - 1;
  }
  if (start && /[\uD800-\uDBFF]/.test(text[start - 1]!)) start--;
  return text.slice(0, start) + marker;
}

const turnCost = (turn: ResumeTurn) => estimateTokens(turn.userText) + estimateTokens(turn.assistantText) + 16;

/** Project a recent suffix, the initial intent, and a bounded source summary. */
export function applyResumeLiteBudget(
  source: readonly CanonicalTurn[],
  compactions: readonly CanonicalCompaction[],
  options: BudgetOptions | undefined,
  prepare: (turn: CanonicalTurn) => { turn: CanonicalTurn; redactedSecrets: number },
): BudgetedSelection {
  if (!source.length) return { turns: [], compactionsIncluded: 0 };
  const max = resumeTokenBudget(options);
  const note = (dropped: number) => `[Imported history: ${dropped} middle turn(s) omitted.]\n\n`;
  const project = (original: CanonicalTurn): ResumeTurn => {
    const { turn, redactedSecrets } = prepare(original);
    const assistant = formatResumeLiteAssistantText(turn);
    return { source: original, userText: turn.userText.trim() || '(Empty user message)',
      assistantText: assistant.text, summarizedToolCalls: assistant.summarizedToolCalls, redactedSecrets };
  };
  const fit = (turn: ResumeTurn, budget: number): ResumeTurn => {
    if (turnCost(turn) <= budget) return turn;
    const assistantBudget = Math.min(estimateTokens(turn.assistantText), Math.floor((budget - 16) / 3));
    const userText = clipToTokens(turn.userText, budget - 16 - assistantBudget);
    return { ...turn, userText, assistantText: clipToTokens(turn.assistantText, budget - 16 - estimateTokens(userText)) };
  };

  const maxSummary = Math.floor(max / 5);
  const notes = compactions.slice(-2).filter(c => c.summaryText.trim()).map((c, i, list) =>
    clipToTokens(`[Source summary]\n${c.summaryText}\n\n`, Math.floor(maxSummary / list.length)));
  const preamble = notes.filter(Boolean).join('\n\n');
  // Reserve a separator and the worst-case omission note before admitting turns.
  let remaining = max - estimateTokens(preamble + '\n\n') - (source.length > 2 ? estimateTokens(note(source.length)) : 0);
  let first = project(source[0]!);
  const tail: ResumeTurn[] = [];
  if (source.length > 1) {
    let last = project(source.at(-1)!);
    if (turnCost(first) + turnCost(last) > remaining) {
      first = fit(first, Math.min(turnCost(first), Math.floor(remaining / 3)));
      last = fit(last, remaining - turnCost(first));
    }
    remaining -= turnCost(first) + turnCost(last);
    tail.push(last);
    for (let i = source.length - 2; i >= 1; i--) {
      if (remaining < 16) break;
      const turn = project(source[i]!);
      const cost = turnCost(turn);
      if (cost > remaining) break;
      tail.push(turn);
      remaining -= cost;
    }
  } else first = fit(first, remaining);
  const dropped = source.length - tail.length - 1;
  first = { ...first, userText: (preamble ? preamble.trimEnd() + '\n\n' : '') + (dropped ? note(dropped) : '') + first.userText };
  return { turns: [first, ...tail.reverse()], compactionsIncluded: notes.filter(Boolean).length };
}
