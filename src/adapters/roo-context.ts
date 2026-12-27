import type { RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { projectEditorApiContext } from './editor-api-context.ts';

const isHostText = (text: unknown) => typeof text === 'string' &&
  /^\s*<(?:environment_details|system-reminder)\b/i.test(text);

const withoutHostText = (content: unknown) => Array.isArray(content)
  ? content.filter(part => !isHostText(typeof part === 'string' ? part : part?.type === 'text' ? part.text : undefined))
  : isHostText(content) ? '' : content;

const isReasoningItem = (row: RecordData) => row.type === 'reasoning';

export const rooArchiveRecords = (rows: RecordData[]): RecordData[] => rows.filter(row => !isReasoningItem(row)).map(row => {
  if (row.isSummary === true || row.isTruncationMarker === true) {
    return { type: 'compaction', summary: portableText(withoutHostText(row.content)), timestamp: row.ts, sourceBoundary: true };
  }
  return { ...row, timestamp: row.ts ?? row.timestamp, ...(row.role === 'user' ? { content: withoutHostText(row.content) } : {}) };
});

export function rooActiveContext(rows: RecordData[]) {
  let summaryAt = rows.length - 1;
  while (summaryAt >= 0 && rows[summaryAt]!.isSummary !== true) summaryAt--;
  const fromSummary = summaryAt >= 0;
  const tail = fromSummary ? rows.slice(summaryAt) : rows;
  const truncationIds = new Set(tail.filter(row => row.isTruncationMarker === true && typeof row.truncationId === 'string')
    .map(row => row.truncationId));
  if (!fromSummary && !truncationIds.size) return;
  if (fromSummary && (tail[0]?.role !== 'user' || !portableText(withoutHostText(tail[0].content)).trim() ||
    truncationIds.has(tail[0].truncationParent))) return;
  return projectEditorApiContext(tail.filter(row => !isReasoningItem(row) && !truncationIds.has(row.truncationParent)), {
    skipOrphanResults: fromSummary, summaryLabel: 'Roo',
  });
}
