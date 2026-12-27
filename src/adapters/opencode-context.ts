import type { CanonicalContextMessage, CanonicalToolCall } from '../ir/types.ts';
import { portableSnapshot, portableText } from './portable-context.ts';

export type OpenCodeMessage = {
  id: string; role: string; text: string; time: number; tools: CanonicalToolCall[];
  parentId: unknown; summary: boolean; completed: boolean; error: boolean;
  compaction: boolean; tailStartId?: string; unsupportedCompaction: boolean; omittedParts: number;
  compactedOutputIds: Set<string>; unsupportedToolContext: boolean;
};

export type OpenCodeV2Message = OpenCodeMessage & {
  seq: unknown; checkpoint?: { summary: string; keepId?: string; hasStoredRecent: boolean };
  unsupportedV2Context: boolean; nativeWindow: boolean;
};

export function openCodeV2Context(rows: OpenCodeV2Message[]) {
  if (new Set(rows.map(row => row.id)).size !== rows.length ||
    !rows.every((row, i) => Number.isSafeInteger(row.seq) && (!i || Number(rows[i - 1]!.seq) < Number(row.seq)))) return;
  let start = rows.length - 1;
  while (start >= 0 && !rows[start]!.checkpoint) {
    if (rows[start]!.nativeWindow) return;
    start--;
  }
  if (start < 0) return;
  const checkpoint = rows[start]!.checkpoint!;
  const messages: CanonicalContextMessage[] = [];
  let omitted = 0;
  const kept: string[] = [];
  if (checkpoint.keepId !== undefined) {
    const keep = rows.findIndex(row => row.id === checkpoint.keepId);
    if (keep < 0 || keep >= start) return;
    for (const row of rows.slice(keep, start)) {
      if (row.role !== 'user' && row.role !== 'assistant') { omitted++; continue; }
      if (row.unsupportedV2Context || row.unsupportedToolContext || row.error) return;
      omitted += row.omittedParts;
      const text = portableText(row.text);
      if (text) kept.push(`[${row.role === 'user' ? 'User' : 'Assistant'}]: ${text}`);
      for (const tool of row.tools) {
        kept.push(`[Assistant tool call]: ${tool.name}(${tool.argumentsJson})`);
        const output = tool.resultText;
        if (output === undefined) return;
        const clipped = Array.from(output.slice(0, 2500)).slice(0, 1250).join('');
        kept.push(`${tool.isError ? '[Tool error]' : '[Tool result]'}: ${clipped}${clipped.length < output.length ? '\n[truncated]' : ''}`);
      }
    }
  } else if (checkpoint.hasStoredRecent) omitted++;
  messages.push({ role: 'user', text: [
    '[Imported OpenCode conversation summary]', checkpoint.summary,
    ...(kept.length ? ['[Retained public context]', kept.join('\n')] : []),
  ].join('\n\n') });
  for (const row of rows.slice(start + 1)) {
    if (row.unsupportedV2Context || row.unsupportedToolContext || row.error || row.nativeWindow) return;
    if (['system', 'synthetic', 'skill'].includes(row.role)) { omitted++; continue; }
    if (['compaction', 'agent-switched', 'model-switched'].includes(row.role)) continue;
    const text = portableText(row.text);
    omitted += row.omittedParts;
    if (row.role === 'user') {
      if (text) messages.push({ role: 'user', text });
    } else if (row.role === 'assistant') {
      if (row.tools.some(tool => tool.resultText === undefined)) return;
      if (text || row.tools.length) messages.push({ role: 'assistant', text,
        calls: row.tools.map(({ callId, name, argumentsJson }) => ({ callId, name, argumentsJson })) });
      for (const tool of row.tools) {
        messages.push({ role: 'tool', callId: tool.callId, text: tool.resultText!, isError: tool.isError === true });
      }
    } else return;
  }
  return portableSnapshot(messages, omitted, 'native-resume');
}

// The newest completed compaction pair defines the boundary. v1.14.41
// can keep older messages and move that tail after the summary in model input.
export function openCodeActiveContext(rows: OpenCodeMessage[]) {
  if (new Set(rows.map(row => row.id)).size !== rows.length) return;
  const completed = new Set<string>();
  let start = rows.length - 1;
  for (; start >= 0; start--) {
    const row = rows[start]!;
    if (row.role === 'user' && row.compaction && completed.has(row.id)) break;
    if (row.role === 'assistant' && row.summary && row.completed && !row.error && row.text.trim() && typeof row.parentId === 'string') {
      completed.add(row.parentId);
    }
  }
  if (start < 0) return;
  const boundary = rows[start]!;
  let selected = rows.slice(start);
  if (boundary.tailStartId !== undefined) {
    const tail = rows.findIndex(row => row.id === boundary.tailStartId);
    const summary = rows.findIndex((row, i) => i > start && row.role === 'assistant' && row.summary && row.parentId === boundary.id);
    if (tail < 0 || tail >= start || rows[tail]?.role !== 'user' || summary !== start + 1) return;
    selected = [...rows.slice(start, summary + 1), ...rows.slice(tail, start), ...rows.slice(summary + 1)];
  }
  if (selected.some(row => row.unsupportedCompaction || row.unsupportedToolContext || (row.compaction && row !== boundary))) return;
  const summaries = selected.filter(row => row.summary);
  if (summaries.length !== 1 || summaries[0]?.parentId !== boundary.id ||
    !summaries[0].completed || summaries[0].error || summaries[0].tools.length) return;
  const messages: CanonicalContextMessage[] = [];
  let omitted = 0;
  for (const row of selected) {
    const text = portableText(row.text);
    omitted += row.omittedParts;
    if (row.role === 'user') {
      if (row.compaction || text.trim()) {
        messages.push({ role: 'user', text: [text, row.compaction ? 'What did we do so far?' : ''].filter(Boolean).join('\n') });
      }
      continue;
    }
    if (row.role !== 'assistant' || row.error ||
      row.tools.some(call => call.resultText === undefined && !row.compactedOutputIds.has(call.callId))) return;
    if (!text.trim() && !row.tools.length) continue;
    messages.push({ role: 'assistant', text, calls: row.tools.map(({ callId, name, argumentsJson }) => ({ callId, name, argumentsJson })) });
    for (const tool of row.tools) {
      const compacted = row.compactedOutputIds.has(tool.callId);
      if (compacted) omitted++;
      messages.push({ role: 'tool', callId: tool.callId,
        text: compacted ? '[Old tool result content cleared]' : tool.resultText!, isError: tool.isError === true });
    }
  }
  return portableSnapshot(messages, omitted);
}
