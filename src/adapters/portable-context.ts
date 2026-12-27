import type { CanonicalActiveContext, CanonicalContextMessage } from '../ir/types.ts';
import { flattenContentBlocks, isCodexSystemInjection } from '../ir/normalize.ts';

/** Shared target checks. Each provider selects its own native history and maps roles/blocks. */
export function portableSnapshot(messages: CanonicalContextMessage[], omittedItems = 0,
  kind: 'native-snapshot' | 'native-resume' = 'native-snapshot'): CanonicalActiveContext | undefined {
  if (messages[0]?.role !== 'user') return;
  const pending = new Set<string>(), seen = new Set<string>();
  for (const message of messages) {
    if (message.role === 'tool') {
      if (!pending.delete(message.callId)) return;
      continue;
    }
    if (pending.size || (!message.text.trim() && (message.role !== 'assistant' || !message.calls?.length))) return;
    if (message.role === 'assistant') for (const call of message.calls ?? []) {
      if (!call.callId || !call.name || seen.has(call.callId)) return;
      try {
        const args: unknown = JSON.parse(call.argumentsJson);
        if (!args || typeof args !== 'object' || Array.isArray(args)) return;
      } catch { return; }
      seen.add(call.callId);
      pending.add(call.callId);
    }
  }
  if (!pending.size) return { kind, messages, omittedItems };
}

export function portableText(content: unknown): string {
  if (!Array.isArray(content)) {
    return typeof content === 'string' && !isCodexSystemInjection(content) ? content : '';
  }
  return flattenContentBlocks(content.filter(block => {
    const text = typeof block === 'string' ? block : block?.text;
    return typeof text !== 'string' || !isCodexSystemInjection(text);
  })).text;
}
