import { isCodexSystemInjection } from '../ir/normalize.ts';
import type { CanonicalContextMessage } from '../ir/types.ts';
import type { RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';

const summaryPrefix = '<system>Previous context has been compacted. Here is the compaction output:</system>';
const taskSnapshotPrefix = '<system>The following background tasks are still active after compaction. Use TaskList if you need to re-enumerate them later.</system>';
const isTaskSnapshot = (row: RecordData) => row.role === 'user' && Array.isArray(row.content) &&
  row.content[0]?.type === 'text' && row.content[0].text === taskSnapshotPrefix;
const summaryText = (content: unknown) => {
  const blocks = Array.isArray(content) ? content : [];
  if (blocks[0]?.type !== 'text' || blocks[0].text !== summaryPrefix) return undefined;
  return portableText(blocks.slice(1));
};

const runtimeText = (text: string) => /^\s*<(?:system|system-reminder)(?:\s|>)/i.test(text) || isCodexSystemInjection(text);
const filterContent = (content: unknown) => Array.isArray(content)
  ? content.filter(block => block?.type !== 'think' && (typeof block?.text !== 'string' || !runtimeText(block.text)))
  : typeof content === 'string' && runtimeText(content) ? '' : content;

export const kimiArchiveRecords = (rows: RecordData[]) => rows.filter(row => !isTaskSnapshot(row)).map(row => {
  const summary = row.role === 'user' && summaryText(row.content);
  if (typeof summary === 'string') return { type: 'compaction', summary, sourceBoundary: true };
  return row.role === 'user' || row.role === 'assistant' ? { ...row, content: filterContent(row.content) } : row;
});

/** Kimi restores the current context file, not earlier rotated generations or wire UI history. */
export function kimiActiveContext(rows: RecordData[]) {
  const messages: CanonicalContextMessage[] = [];
  let omitted = 0;
  for (const row of rows) {
    if (row.role === '_checkpoint' || row.role === '_usage' || row.role === '_system_prompt' || row.role === 'system') continue;
    if (isTaskSnapshot(row)) { omitted++; continue; }
    const content = row.content;
    if (typeof content !== 'string' && !Array.isArray(content)) return;
    if (Array.isArray(content)) {
      if (content.some(block => !block || !['text', 'think', 'image_url', 'audio_url', 'video_url'].includes(block.type))) return;
      omitted += content.filter(block => block.type.endsWith('_url') ||
        (block.type === 'text' && typeof block.text === 'string' && runtimeText(block.text) && block.text !== summaryPrefix)).length;
    } else if (runtimeText(content)) omitted++;
    const text = portableText(filterContent(content));
    if (row.role === 'user') {
      const summary = summaryText(content);
      if (summary !== undefined && !summary.trim()) return;
      if (summary || text.trim()) messages.push({ role: 'user', text: summary ? `[Imported Kimi context summary]\n\n${summary}` : text });
    } else if (row.role === 'assistant') {
      if (row.tool_calls != null && !Array.isArray(row.tool_calls)) return;
      const calls = [];
      for (const call of row.tool_calls ?? []) {
        if (call?.type !== 'function' || typeof call.id !== 'string' || typeof call.function?.name !== 'string' ||
          typeof call.function?.arguments !== 'string') return;
        calls.push({ callId: call.id, name: call.function.name, argumentsJson: call.function.arguments });
      }
      if (text.trim() || calls.length) messages.push({ role: 'assistant', text, calls });
    } else if (row.role === 'tool' && typeof row.tool_call_id === 'string') {
      messages.push({ role: 'tool', callId: row.tool_call_id, text, isError: row.is_error === true });
    } else return;
  }
  return portableSnapshot(messages, omitted);
}
