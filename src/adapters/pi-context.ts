import type { CanonicalContextMessage } from '../ir/types.ts';
import type { RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';

function userText(text: string) {
  if (!/^<skill name="[^"\n]+" location="[^"\n]+">/.test(text)) return text;
  const match = /^<skill name="([^"\n]+)" location="[^"\n]+">\r?\n[\s\S]*?\r?\n<\/skill>(?:\r?\n\r?\n([\s\S]+))?$/.exec(text);
  return match ? `/skill:${match[1]}${match[2]?.trim() ? ` ${match[2].trim()}` : ''}` : '';
}

export function piPublicContent(content: unknown, role: string) {
  if (!Array.isArray(content)) return typeof content === 'string' ? role === 'user' ? userText(content) : content : undefined;
  return content.map((block: RecordData | null): RecordData => {
    if (['thinking', 'reasoning', 'redacted_thinking', 'thought'].includes(block?.type) ||
      block?.thought === true || (block && (Object.hasOwn(block, 'thoughtSignature') || Object.hasOwn(block, 'signature')))) return { type: 'thinking' };
    if (block?.type === 'image') return { type: 'image' };
    if (block?.type === 'text' && typeof block.text === 'string') {
      return { type: 'text', text: role === 'user' ? userText(block.text) : block.text };
    }
    if (role !== 'user' && block?.type === 'toolCall' && typeof block.id === 'string' && block.id &&
      typeof block.name === 'string' && block.name && block.arguments && typeof block.arguments === 'object' && !Array.isArray(block.arguments)) {
      return { type: 'toolCall', id: block.id, name: block.name, arguments: block.arguments };
    }
    return { type: 'unsupported' };
  });
}

const metadata = new Set(['model_change', 'thinking_level_change', 'usage', 'label', 'session_info', 'custom', 'context_edit', 'custom_message']);
export function piActiveContext(path: RecordData[]) {
  if (path.some(row => !['message', 'compaction', 'branch_summary'].includes(row.type) && !metadata.has(row.type))) return;
  let marker = path.length - 1;
  while (marker >= 0 && path[marker]!.type !== 'compaction') marker--;
  const checkpoint = path[marker];
  let selected = path;
  if (checkpoint) {
    const kept = path.findIndex(row => row.id === checkpoint.firstKeptEntryId);
    if (kept < 0 || kept >= marker || typeof checkpoint.summary !== 'string' || !checkpoint.summary.trim()) return;
    selected = [checkpoint, ...path.slice(kept, marker).filter(row => row.type !== 'compaction'), ...path.slice(marker + 1)];
  }
  const edits = new Map<string, RecordData | null>();
  const originalPositions = new Map(path.map((row, i) => [row.id, i]));
  for (const row of selected) if (row.type === 'context_edit') {
    const target = originalPositions.get(row.targetId), current = originalPositions.get(row.id);
    if (target === undefined || current === undefined || target >= current ||
      (row.replacement !== null && (!row.replacement || !Object.hasOwn(row.replacement, 'content')))) return;
    const original = path[target]!;
    if (original.type !== 'custom_message' &&
      (original.type !== 'message' || !['user', 'assistant', 'toolResult'].includes(original.message?.role))) return;
    edits.set(row.targetId, row.replacement);
  }
  const messages: CanonicalContextMessage[] = [];
  let omitted = 0;
  for (const row of selected) {
    const edit = edits.get(row.id);
    if (row.type === 'compaction' || row.type === 'branch_summary') {
      const text = portableText(row.summary);
      if (text.trim()) messages.push({ role: 'user', text: `[Imported Pi context summary]\n\n${text}` });
      continue;
    }
    if (row.type === 'custom_message') { omitted++; continue; }
    if (row.type !== 'message') continue;
    if (edit === null) continue;
    const message = row.message;
    if (!message || typeof message !== 'object') return;
    if (['system', 'developer', 'custom', 'hookMessage'].includes(message.role)) { omitted++; continue; }
    const content = edit ? piPublicContent(edit.content, message.role) : message.content;
    if (typeof content !== 'string' && !Array.isArray(content)) return;
    const blocks: RecordData[] = Array.isArray(content) ? content : [];
    if (blocks.some(block => !block || !['text', 'toolCall', 'thinking', 'image'].includes(block.type))) return;
    omitted += blocks.filter(block => block.type === 'image').length;
    const text = portableText(content);
    if (message.role === 'user' && text.trim()) messages.push({ role: 'user', text });
    else if (message.role === 'assistant') {
      const calls = [];
      for (const block of blocks) if (block.type === 'toolCall') {
        if (typeof block.id !== 'string' || typeof block.name !== 'string' || !block.arguments ||
          typeof block.arguments !== 'object' || Array.isArray(block.arguments)) return;
        calls.push({ callId: block.id, name: block.name, argumentsJson: JSON.stringify(block.arguments) });
      }
      if (text.trim() || calls.length) messages.push({ role: 'assistant', text, calls });
    } else if (message.role === 'toolResult') {
      if (typeof message.toolCallId !== 'string') return;
      messages.push({ role: 'tool', callId: message.toolCallId, text, isError: message.isError === true });
    } else if (message.role !== 'user') return;
  }
  return portableSnapshot(messages, omitted);
}
