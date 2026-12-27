import type { CanonicalContextMessage, CanonicalToolCall } from '../ir/types.ts';
import type { SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import type { RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';

export async function claudeActiveContext(rows: RecordData[], sessionId: string, cwd?: string) {
  let boundary = rows.length - 1;
  while (boundary >= 0 && !(rows[boundary]!.subtype === 'compact_boundary' && !rows[boundary]!.isSidechain)) boundary--;
  if (boundary < 0) return;
  if (typeof rows[boundary]!.uuid !== 'string') return;
  const { getSessionMessages } = await import('@anthropic-ai/claude-agent-sdk');
  const restored = await getSessionMessages(sessionId, {
    dir: cwd,
    sessionStore: {
      append: async () => { throw new Error('Claude import is read-only'); },
      load: async key => key.sessionId === sessionId && !key.subpath
        ? rows.filter((row): row is SessionStoreEntry => typeof row.type === 'string') : null,
    },
  });
  const tail = new Map<string, RecordData>();
  for (const row of rows.slice(boundary)) {
    if (row.isSidechain || typeof row.uuid !== 'string') continue;
    if (tail.has(row.uuid)) return;
    tail.set(row.uuid, row);
  }
  const seen = new Set<string>();
  const messages: CanonicalContextMessage[] = [];
  let omitted = 0;
  let text: string[] = [], calls: CanonicalToolCall[] = [];
  const flushAssistant = () => {
    if (text.length || calls.length) messages.push({ role: 'assistant', text: text.join('\n'), calls });
    text = []; calls = [];
  };
  const summary = restored[0] && tail.get(restored[0].uuid);
  if (!summary?.isCompactSummary || summary.parentUuid !== rows[boundary]!.uuid) return;
  for (const item of restored) {
    const row = tail.get(item.uuid);
    if (!row || seen.has(item.uuid) || item.type !== row.type || !['user', 'assistant'].includes(item.type)) return;
    seen.add(item.uuid);
    if (row.isMeta || (row.isVisibleInTranscriptOnly && !row.isCompactSummary)) { omitted++; continue; }
    if (row.isCompactSummary && row !== summary) return;
    const content = row.message?.content;
    if (typeof content !== 'string' && !Array.isArray(content)) return;
    const blocks: RecordData[] = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    if (item.type === 'user') flushAssistant();
    let userText: string[] = [];
    const flushUser = () => {
      const body = userText.join('\n');
      if (body.trim()) messages.push({ role: 'user', text: row.isCompactSummary ? `[Imported Claude context summary]\n\n${body}` : body });
      userText = [];
    };
    for (const block of blocks) {
      if (!block || typeof block !== 'object') return;
      if (block.type === 'text' && typeof block.text === 'string') {
        if (/^\s*<(?:system-reminder|local-command-(?:stdout|caveat)|command-name|command-args)\b/i.test(block.text)) {
          omitted++;
          continue;
        }
        const body = portableText(block.text);
        if (body.trim()) (item.type === 'assistant' ? text : userText).push(body);
      } else if (block.type === 'tool_use' && item.type === 'assistant') {
        if (typeof block.id !== 'string' || typeof block.name !== 'string' ||
          !block.input || typeof block.input !== 'object' || Array.isArray(block.input)) return;
        calls.push({ callId: block.id, name: block.name, argumentsJson: JSON.stringify(block.input) });
      } else if (block.type === 'tool_result' && item.type === 'user' && typeof block.tool_use_id === 'string') {
        flushUser();
        const body = block.content ?? '';
        if (typeof body !== 'string' && !Array.isArray(body)) return;
        if (Array.isArray(body)) {
          if (body.some(part => !part || !['text', 'image', 'document'].includes(part.type))) return;
          omitted += body.filter(part => part.type !== 'text').length;
        }
        messages.push({ role: 'tool', callId: block.tool_use_id, text: portableText(body), isError: block.is_error === true });
      } else if (['thinking', 'redacted_thinking'].includes(block.type)) {
        continue;
      } else if (['image', 'document'].includes(block.type)) {
        omitted++;
      } else return;
    }
    flushUser();
  }
  flushAssistant();
  if (messages[0]?.role !== 'user' || !messages[0].text.startsWith('[Imported Claude context summary]')) return;
  return portableSnapshot(messages, omitted);
}
