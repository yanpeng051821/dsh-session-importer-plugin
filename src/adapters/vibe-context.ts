import type { CanonicalContextMessage, CanonicalToolCall } from '../ir/types.ts';
import type { RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';

export function vibeArchiveRecords(rows: RecordData[]) {
  return rows.flatMap<RecordData>(row => {
    if (row.role === 'system' || row.injected === true && row.context_boundary !== 'compaction') return [];
    if (row.context_boundary === 'compaction' && row.role === 'user') {
      const summary = portableText(row.content);
      return summary ? [{ type: 'compaction', summary, sourceBoundary: true, timestamp: row.timestamp }] : [];
    }
    return [row];
  });
}

/** Vibe's legacy loader returns the saved LLMMessage list (except system).
 * This is not a reconstruction of newer Unified harness checkpoints. */
export function vibeDiskContext(rows: RecordData[]) {
  const messages: CanonicalContextMessage[] = [];
  let omitted = 0;
  for (const row of rows) {
    if (row.role === 'system') continue;
    if (row.context_boundary != null && row.context_boundary !== 'compaction') return;
    if (row.injected === true && row.context_boundary !== 'compaction') { omitted++; continue; }
    if (row.content != null && typeof row.content !== 'string' &&
      (!Array.isArray(row.content) || row.content.some(part => !part || typeof part.text !== 'string'))) return;
    const text = portableText(row.content);
    const calls: CanonicalToolCall[] = [];
    if (Array.isArray(row.images)) omitted += row.images.length;
    if (row.role === 'user') {
      if (text.trim()) messages.push({ role: 'user', text: row.context_boundary === 'compaction'
        ? `[Imported Vibe context summary]\n\n${text}` : text });
    } else if (row.role === 'assistant') {
      if (row.tool_calls != null && !Array.isArray(row.tool_calls)) return;
      for (const call of row.tool_calls ?? []) {
        const args = call?.function?.arguments;
        if (call?.type !== 'function' || typeof call.id !== 'string' || typeof call.function?.name !== 'string' || typeof args !== 'string') return;
        calls.push({ callId: call.id, name: call.function.name, argumentsJson: args });
      }
      if (text.trim() || calls.length) messages.push({ role: 'assistant', text, calls });
    } else if (row.role === 'tool') {
      if (typeof row.tool_call_id !== 'string' || typeof row.content !== 'string') return;
      const outcome = row.tool_result;
      messages.push({ role: 'tool', callId: row.tool_call_id, text, isError: row.is_error === true || !!outcome?.error || outcome?.cancelled === true });
    } else return;
  }
  return portableSnapshot(messages, omitted, 'native-resume');
}
