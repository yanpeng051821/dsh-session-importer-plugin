import type { CanonicalContextMessage, CanonicalToolCall } from '../ir/types.ts';
import type { RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';

export function openClawLegacyContext(branch: RecordData[]) {
  return projectBranch(branch, 'native-snapshot');
}

export function openClawIndexedContext(path: RecordData[]) {
  return projectBranch(path, 'native-resume');
}

export function openClawIndexedPath(state: RecordData | undefined, links: Iterable<RecordData> | undefined,
  lastSeq: number, entries: ReadonlyMap<number, RecordData>) {
  if (!state || !links || state.indexed_seq !== lastSeq || state.needs_rebuild !== 0 ||
    !Number.isSafeInteger(state.active_event_count) || state.active_event_count <= 0 ||
    state.active_event_count > entries.size) return;
  const path: RecordData[] = [];
  const ids = new Set<string>();
  let previous = -1;
  for (const link of links) {
    if (link.active_position !== path.length || typeof link.event_seq !== 'number' || link.event_seq <= previous ||
      (link.context_eligible !== 0 && link.context_eligible !== 1)) return;
    const entry = entries.get(link.event_seq);
    if (!entry || !['message','compaction','reset','branch_summary','custom','custom_message',
      'model_change','thinking_level_change','label','session_info'].includes(entry.type)) return;
    if (typeof entry.id !== 'string' || !entry.id || ids.has(entry.id)) return;
    ids.add(entry.id);
    const excluded = (entry.type === 'custom_message' ? entry : entry.message)?.excludeFromContext === true;
    if ((link.context_eligible === 0) !== excluded) return;
    previous = link.event_seq;
    path.push(entry);
  }
  return path.length === state.active_event_count ? path : undefined;
}

function projectBranch(branch: RecordData[], kind: 'native-snapshot' | 'native-resume') {
  if (branch.some(row => row.type === 'reset' || row.type === 'leaf' || row.supersedesEntryId !== undefined ||
    row.customType === 'openclaw.background-result-placement')) return;
  let boundary = branch.length - 1;
  while (boundary >= 0 && branch[boundary]!.type !== 'compaction') boundary--;
  if (boundary < 0 && kind === 'native-snapshot') return;
  const checkpoint = branch[boundary];
  const start = checkpoint ? branch.findIndex(entry => entry.id === checkpoint.firstKeptEntryId) : 0;
  if (checkpoint && (start < 0 || start >= boundary || typeof checkpoint.summary !== 'string' || !checkpoint.summary.trim())) return;
  const messages: CanonicalContextMessage[] = [];
  let omitted = 0;
  const summary = (text: string) => messages.push({ role: 'user', text: `[Imported OpenClaw context summary]\n\n${text}` });
  const textOf = (content: unknown) => {
    if (typeof content === 'string') return portableText(content);
    if (!Array.isArray(content) || content.some(part => !part || !['text', 'thinking', 'image', 'toolCall'].includes(part.type))) return undefined;
    omitted += content.filter(part => part.type === 'image').length;
    return portableText(content);
  };
  if (checkpoint) summary(checkpoint.summary);
  for (const entry of branch.slice(start)) {
    if (entry.type === 'branch_summary' && typeof entry.summary === 'string' && entry.summary.trim()) {
      summary(entry.summary);
      continue;
    }
    if (entry.type === 'custom_message') { omitted++; continue; }
    if (entry.type !== 'message') continue;
    const message = entry.message;
    if (!message || typeof message !== 'object') return;
    if (message.role === 'toolResult' && message.__openclaw != null) return;
    if (message.excludeFromContext === true || ['system', 'developer', 'custom'].includes(message.role)) { omitted++; continue; }
    const text = textOf(message.content);
    if (text === undefined) return;
    if (message.role === 'user') {
      if (text.trim()) messages.push({ role: 'user', text });
    } else if (message.role === 'assistant') {
      const calls: CanonicalToolCall[] = [];
      for (const part of Array.isArray(message.content) ? message.content : []) if (part.type === 'toolCall') {
        if (typeof part.id !== 'string' || typeof part.name !== 'string') return;
        calls.push({ callId: part.id, name: part.name, argumentsJson: JSON.stringify(part.arguments ?? {}) });
      }
      if (text.trim() || calls.length) messages.push({ role: 'assistant', text, calls });
    } else if (message.role === 'toolResult' && typeof message.toolCallId === 'string') {
      messages.push({ role: 'tool', callId: message.toolCallId, text, isError: message.isError === true });
    } else return;
  }
  return portableSnapshot(messages, omitted, kind);
}
