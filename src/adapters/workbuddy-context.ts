import { isDeepStrictEqual } from 'node:util';
import type { CanonicalContextMessage, CanonicalToolCall } from '../ir/types.ts';
import type { RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';

export const isWorkBuddyCheckpoint = (row: RecordData) =>
  row.type === 'message' && row.role === 'user' &&
  row.providerData?.isCompacted === true && row.providerData.isCompactInternal === true;

const contextual = new Set(['message', 'reasoning', 'thinking', 'function_call', 'function_call_result']);
const metadata = new Set(['session-meta', 'ai-title', 'file-history-snapshot', 'acp-terminal-state', 'context-usage']);

export function workBuddyUserText(content: unknown) {
  const text = portableText(content);
  const query = text.match(/<user_query>([\s\S]*?)<\/user_query>/)?.[1]?.trim();
  return query ?? (/^\s*<system-reminder\b/i.test(text) ? '' : text);
}

/** WorkBuddy CLI JSONL: a self-contained internal summary resets the parent
 * chain; verify that the locally recorded leaf actually reaches that reset. */
export function workBuddyActiveContext(rows: RecordData[], lastMalformedBeforeRow: number) {
  let at = rows.length - 1;
  while (at >= 0 && !isWorkBuddyCheckpoint(rows[at]!)) at--;
  if (at < 0 || lastMalformedBeforeRow > at) return;
  const checkpoint = rows[at]!;
  if (typeof checkpoint.id !== 'string' || checkpoint.parentId != null || typeof checkpoint.logicalParentId !== 'string') return;
  const prior = rows.slice(0, at).filter(row => row.id === checkpoint.logicalParentId);
  if (prior.length !== 1 || !contextual.has(prior[0]!.type)) return;
  const tail = new Map<string, RecordData>(), conflicts = new Set<string>();
  let leaf: RecordData = checkpoint;
  for (const row of rows.slice(at)) {
    if (metadata.has(row.type)) continue;
    if (!contextual.has(row.type) || typeof row.id !== 'string' || !row.id) return;
    const earlier = tail.get(row.id);
    if (earlier && !isDeepStrictEqual(earlier, row)) conflicts.add(row.id);
    tail.set(row.id, row);
    leaf = row;
  }
  const path: RecordData[] = [], seen = new Set<string>();
  let row: RecordData | undefined = leaf;
  while (row?.id !== checkpoint.id) {
    if (!row || seen.has(row.id) || conflicts.has(row.id)) return;
    seen.add(row.id);
    path.push(row);
    row = tail.get(row.parentId);
  }
  if (conflicts.has(checkpoint.id) || !isDeepStrictEqual(row, checkpoint)) return;
  const summary = portableText(checkpoint.content);
  if (!summary.trim()) return;
  const messages: CanonicalContextMessage[] = [{ role: 'user', text: `[Imported WorkBuddy context summary]\n\n${summary}` }];
  let group: CanonicalToolCall[] = [], omitted = 0;
  const flush = () => {
    if (group.length) messages.push({ role: 'assistant', text: '', calls: group });
    group = [];
  };
  for (const entry of path.reverse()) {
    if (entry.type === 'reasoning' || entry.type === 'thinking') continue;
    if (entry.type === 'function_call') {
      if (typeof entry.callId !== 'string' || typeof entry.name !== 'string') return;
      let args: unknown;
      try { args = typeof entry.arguments === 'string' ? JSON.parse(entry.arguments) : entry.arguments; } catch { return; }
      if (!args || typeof args !== 'object' || Array.isArray(args)) return;
      group.push({ callId: entry.callId, name: entry.name, argumentsJson: JSON.stringify(args) });
      continue;
    }
    flush();
    if (entry.type === 'function_call_result') {
      if (typeof entry.callId !== 'string') return;
      const output = typeof entry.output === 'string' ? entry.output : entry.output?.text;
      if (typeof output !== 'string') return;
      messages.push({ role: 'tool', callId: entry.callId, text: output, isError: entry.isError === true ||
        entry.is_error === true || ['error', 'failed'].includes(String(entry.status)) });
      continue;
    }
    if (entry.type !== 'message' || !['user', 'assistant'].includes(entry.role)) return;
    const content = entry.content;
    if (typeof content !== 'string' && !Array.isArray(content)) return;
    if (Array.isArray(content)) {
      if (content.some(block => !block || !['input_text', 'output_text', 'text', 'image', 'input_image'].includes(block.type))) return;
      omitted += content.filter(block => ['image', 'input_image'].includes(block.type)).length;
    }
    const text = entry.role === 'user' ? workBuddyUserText(content) : portableText(content);
    if (text.trim()) messages.push({ role: entry.role, text });
  }
  flush();
  return portableSnapshot(messages, omitted);
}
