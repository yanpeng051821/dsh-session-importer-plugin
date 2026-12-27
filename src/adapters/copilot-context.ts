import type { CanonicalContextMessage, CanonicalToolCall } from '../ir/types.ts';
import type { RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';

export const copilotRootEvent = (row: RecordData) => !row.agentId && !row.checkpoint && !row.ephemeral;

/** Replay explicit durable rewinds. An applied summary or truncation count
 * alone does not identify the actual retained messages. */
export function copilotDiskContext(rows: RecordData[], requiredClearId?: string) {
  if (!rows.some(row => copilotRootEvent(row) && ['session.snapshot_rewind', 'session.context_cleared'].includes(row.type))) return;
  // Checkpoint rows may replace portions of the physical journal. A partial
  // set of original events cannot prove a replay boundary.
  if (rows.some(row => row.checkpoint || row.type === 'session.journal_link')) return;
  const active = new Map<string, RecordData>();
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.ephemeral) continue;
    if (typeof row.id !== 'string' || !row.id || seen.has(row.id)) return;
    seen.add(row.id);
    if (!row.agentId && row.type === 'session.snapshot_rewind') {
      const { upToEventId, eventIds, eventsRemoved } = row.data ?? {};
      if (!active.has(upToEventId) || !Number.isSafeInteger(eventsRemoved) || eventsRemoved < 1) return;
      const order = [...active.keys()];
      const cut = order.indexOf(upToEventId);
      const suffix = new Set(order.slice(cut));
      const removed = eventIds === undefined ? [...suffix] : eventIds;
      if (!Array.isArray(removed) || removed[0] !== upToEventId ||
        removed.length !== eventsRemoved || new Set(removed).size !== removed.length ||
        removed.some(id => !suffix.has(id))) return;
      for (const id of removed) active.delete(id);
    } else active.set(row.id, row);
  }
  if (requiredClearId !== undefined && !active.has(requiredClearId)) return;
  let messages: CanonicalContextMessage[] = [], omitted = 0, blocked = false;
  for (const row of active.values()) {
    if (!copilotRootEvent(row)) continue;
    const data = row.data ?? {};
    if (row.type === 'session.context_cleared') {
      if (!Number.isSafeInteger(data.messagesCleared) || data.messagesCleared < 0 ||
        (data.initialMessage !== undefined && typeof data.initialMessage !== 'string')) return;
      const initial = portableText(data.initialMessage);
      messages = initial.trim() ? [{ role: 'user', text: initial }] : [];
      blocked = false;
      omitted = 0;
    } else if ((row.type === 'session.compaction_complete' && data.success !== false) ||
      row.type === 'session.truncation' || row.type === 'session.handoff' || row.type === 'session.fusion_completed') {
      blocked = true;
    } else if (row.type === 'user.message') {
      if (data.isAutopilotContinuation || data.agentAuthored || data.source) { omitted++; continue; }
      if (typeof data.content !== 'string') return;
      if (Array.isArray(data.attachments)) omitted += data.attachments.length;
      const text = portableText(data.content);
      if (text.trim()) messages.push({ role: 'user', text });
    } else if (row.type === 'assistant.message') {
      const calls: CanonicalToolCall[] = [];
      if (data.toolRequests !== undefined && !Array.isArray(data.toolRequests)) return;
      for (const tool of data.toolRequests ?? []) {
        if (typeof tool?.toolCallId !== 'string' || typeof tool.name !== 'string') return;
        calls.push({ callId: tool.toolCallId, name: tool.name,
          argumentsJson: typeof tool.arguments === 'string' ? tool.arguments : JSON.stringify(tool.arguments ?? {}) });
      }
      const text = portableText(data.content);
      if (text.trim() || calls.length) messages.push({ role: 'assistant', text, calls });
    } else if (row.type === 'tool.execution_complete') {
      if (typeof data.toolCallId !== 'string') return;
      const result = data.result?.content ?? data.error?.message;
      if (typeof result !== 'string') return;
      messages.push({ role: 'tool', callId: data.toolCallId, text: result, isError: data.success === false });
    } else if (['external_tool.completed', 'external_tool.requested', 'tool.user_requested'].includes(row.type)) {
      blocked = true;
    }
  }
  return blocked ? undefined : portableSnapshot(messages, omitted, 'native-resume');
}
