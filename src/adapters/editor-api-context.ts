import type { CanonicalContextMessage } from '../ir/types.ts';
import type { RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';

/** Translate Anthropic-shaped editor messages after provider-specific selection. */
export function projectEditorApiContext(rows: RecordData[], options: {
  skipOrphanResults?: boolean; summaryLabel?: string; kind?: 'native-snapshot' | 'native-resume';
} = {}) {
  const calls = options.skipOrphanResults ? new Set(rows.flatMap(row => row.role === 'assistant' && Array.isArray(row.content)
    ? row.content.filter(block => block?.type === 'tool_use').map(block => block.id) : [])) : undefined;
  const messages: CanonicalContextMessage[] = [];
  let omitted = 0;
  for (const row of rows) {
    if (row.role === 'system' || row.role === 'developer') continue;
    if (!['user', 'assistant'].includes(row.role)) return;
    if (typeof row.content !== 'string' && !Array.isArray(row.content)) return;
    const blocks: RecordData[] = typeof row.content === 'string' ? [{ type: 'text', text: row.content }] : row.content;
    const text: string[] = [], toolCalls = [], tools: CanonicalContextMessage[] = [];
    for (const block of blocks) {
      if (!block || typeof block !== 'object') return;
      if (block.type === 'text' && typeof block.text === 'string') {
        if (/^\s*<(?:environment_details|system-reminder)\b/i.test(block.text)) { omitted++; continue; }
        const part = portableText(block.text);
        if (part.trim()) text.push(part);
      } else if (block.type === 'tool_use' && row.role === 'assistant') {
        if (typeof block.id !== 'string' || typeof block.name !== 'string' ||
          !block.input || typeof block.input !== 'object' || Array.isArray(block.input)) return;
        toolCalls.push({ callId: block.id, name: block.name, argumentsJson: JSON.stringify(block.input) });
      } else if (block.type === 'tool_result' && row.role === 'user' && typeof block.tool_use_id === 'string') {
        if (calls && !calls.has(block.tool_use_id)) continue;
        const content = block.content ?? '';
        if (typeof content !== 'string' && !Array.isArray(content)) return;
        if (Array.isArray(content)) {
          if (content.some(part => !part || !['text', 'image'].includes(part.type))) return;
          omitted += content.filter(part => part.type === 'image').length;
        }
        tools.push({ role: 'tool', callId: block.tool_use_id, text: portableText(content), isError: block.is_error === true });
      } else if (block.type === 'image') omitted++;
      else if (block.type !== 'thinking' && block.type !== 'redacted_thinking') return;
    }
    const body = text.join('\n');
    if (row.role === 'assistant' && (body || toolCalls.length)) messages.push({ role: 'assistant', text: body, calls: toolCalls });
    messages.push(...tools);
    if (row.role === 'user' && body) messages.push({ role: 'user', text: row.isSummary === true && options.summaryLabel
      ? `[Imported ${options.summaryLabel} context summary]\n\n${body}` : body });
  }
  return portableSnapshot(messages, omitted, options.kind);
}
