import { projectEditorApiContext } from './editor-api-context.ts';
import type { RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';

const hostText = (value: unknown) => typeof value === 'string' &&
  /^\s*<(?:environment_details|system-reminder)\b/i.test(value);

// Keep only fields used by archive and continuation. Carry placeholders for
// unsupported blocks so they cannot silently become a verified active window.
export function kiloLegacyPublicRow(row: RecordData): RecordData | undefined {
  if (row.type === 'reasoning' || row.role === 'system' || row.role === 'developer') return;
  const thinking = ['reasoning', 'thinking', 'redacted_thinking'];
  const content = Array.isArray(row.content) ? row.content.flatMap((block: RecordData | null) => {
    if (thinking.includes(block?.type) || block?.thought === true ||
      (block && (Object.hasOwn(block, 'thoughtSignature') || Object.hasOwn(block, 'signature')))) return [{ type: 'thinking' }];
    if (block?.type === 'text' && typeof block.text === 'string') {
      return row.role === 'user' && hostText(block.text) ? [] : [{ type: 'text', text: block.text }];
    }
    if (block?.type === 'image') return [{ type: 'image' }];
    if (row.role === 'assistant' && block?.type === 'tool_use' && typeof block.id === 'string' && block.id &&
      typeof block.name === 'string' && block.name && block.input && typeof block.input === 'object' && !Array.isArray(block.input)) {
      return [{ type: 'tool_use', id: block.id, name: block.name, input: block.input }];
    }
    if (row.role === 'user' && block?.type === 'tool_result' && typeof block.tool_use_id === 'string' && block.tool_use_id) {
      const content = block.content ?? '';
      if (typeof content !== 'string' && !Array.isArray(content)) return [{ type: 'unsupported' }];
      return [{ type: 'tool_result', tool_use_id: block.tool_use_id, is_error: block.is_error === true,
        content: Array.isArray(content) ? content.map(part => part?.type === 'text' && typeof part.text === 'string'
          ? { type: 'text', text: part.text } : { type: part?.type === 'image' ? 'image' : 'unsupported' }) : content }];
    }
    return [{ type: 'unsupported' }];
  }) : typeof row.content !== 'string' ? null :
    row.role === 'user' && hostText(row.content) ? '' : row.content;
  const boundaryId = (value: unknown) => typeof value === 'string' && value.length <= 200 ? value : undefined;
  return { role: row.role, content, ts: typeof row.ts === 'number' ? row.ts : undefined,
    ...(row.isSummary === true ? { isSummary: true, condenseId: boundaryId(row.condenseId) } : {}),
    ...(row.isTruncationMarker === true ? { isTruncationMarker: true, truncationId: boundaryId(row.truncationId) } : {}),
    condenseParent: boundaryId(row.condenseParent), truncationParent: boundaryId(row.truncationParent),
    ...(row.reasoning_content || row.reasoning_details ? { reasoning: true } : {}),
  };
}

export const kiloLegacyArchiveRecords = (rows: RecordData[]) => rows.map(row =>
  row.isSummary === true || row.isTruncationMarker === true
    ? { type: 'compaction', summary: portableText(row.content), timestamp: row.ts, sourceBoundary: true }
    : { ...row, timestamp: row.ts });

export function kiloLegacyActiveContext(rows: RecordData[]) {
  const summaries = new Set<string>(), markers = new Set<string>();
  for (const row of rows) {
    if (row.isSummary === true) {
      if (row.role !== 'assistant' || typeof row.condenseId !== 'string' || !row.condenseId ||
        summaries.has(row.condenseId) || !portableText(row.content).trim()) return;
      summaries.add(row.condenseId);
    }
    if (row.isTruncationMarker === true) {
      if (row.role !== 'user' || typeof row.truncationId !== 'string' || !row.truncationId ||
        markers.has(row.truncationId) || !portableText(row.content).trim()) return;
      markers.add(row.truncationId);
    }
  }
  if (!summaries.size && !markers.size) return;

  // Kilo filters existing parent markers before selecting the last visible summary.
  const visible = rows.filter(row => !summaries.has(row.condenseParent) && !markers.has(row.truncationParent));
  let from = visible.length - 1;
  while (from >= 0 && visible[from]!.isSummary !== true) from--;
  const selected = from < 0 ? visible : visible[0]?.role === 'user'
    ? [visible[0], ...visible.slice(from)]
    : [{ role: 'user', content: 'Please continue from the following summary:' }, ...visible.slice(from)];
  return projectEditorApiContext(selected, { kind: 'native-resume' });
}
