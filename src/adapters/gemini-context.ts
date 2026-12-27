import type { CanonicalContextMessage, CanonicalToolCall } from '../ir/types.ts';
import { portableSnapshot, portableText } from './portable-context.ts';

type Row = Record<string, unknown>;
const object = (value: unknown): Row | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined;
const asParts = (value: unknown): unknown[] => value == null ? [] : Array.isArray(value) ? value : [value];

export function geminiUserText(value: unknown) {
  const text = portableText(value);
  return /^\s*<(?:session_context|hook_context|system-reminder)\b/.test(text) ? '' : text;
}

/** Gemini CLI's disk resume reconstructs messages, not the live compressed
 * window. Keep that distinction even when the reconstruction is exact. */
export function geminiDiskResume(rows: readonly Row[]) {
  const messages: CanonicalContextMessage[] = [];
  const completed = new Set<string>();
  const pending = new Map<string, { call: CanonicalToolCall; metadata?: Row }>();
  let omitted = 0;
  const finishRound = (): boolean => {
    for (const [id, { call, metadata }] of pending) {
      const result = metadata?.result;
      let text: string;
      let failure = metadata?.status === 'error' || metadata?.status === 'cancelled';
      if (typeof result === 'string' && result) text = result;
      else {
        const parts = asParts(result);
        // A nested tool result is portable only if its stored ID matches.
        const response = parts.length === 1 ? object(object(parts[0])?.functionResponse) : undefined;
        const payload = object(response?.response);
        if (response?.id !== id || response.name !== call.name || !payload || response.parts !== undefined) return false;
        text = JSON.stringify(payload);
        failure ||= Object.hasOwn(payload, 'error');
      }
      messages.push({ role: 'tool', callId: id, text, isError: failure });
      completed.add(id);
    }
    pending.clear();
    return true;
  };
  for (const row of rows) {
    if (row.type === 'info' || row.type === 'error' || row.type === 'warning') continue;
    if (row.type !== 'user' && row.type !== 'gemini') return;
    if (row.type === 'gemini') {
      if (!finishRound()) return;
      completed.clear();
    }
    const parts = asParts(row.content).map(part => typeof part === 'string' ? { text: part } : object(part));
    if (parts.some(part => !part)) return;
    const modern = parts.some(part => part?.functionCall || part?.thought);
    const metadata = new Map<string, Row>();
    if (row.toolCalls !== undefined) {
      if (!Array.isArray(row.toolCalls) || row.type !== 'gemini') return;
      for (const entry of row.toolCalls) {
        const call = object(entry);
        if (!call || typeof call.id !== 'string' || metadata.has(call.id)) return;
        metadata.set(call.id, call);
      }
    }
    const texts: string[] = [], calls: CanonicalToolCall[] = [], results: CanonicalContextMessage[] = [];
    for (const part of parts) {
      const p = part!;
      if (p.thought === true) continue;
      if (p.inlineData || p.fileData) { omitted++; continue; }
      if (typeof p.text === 'string') {
        const text = row.type === 'user' ? geminiUserText(p.text) : portableText(p.text);
        if (row.type === 'user' && /^[/?]/.test(text.trimStart())) { omitted++; continue; }
        if (text.trim()) texts.push(text);
        else if (p.text.trim()) omitted++;
      } else if (p.functionResponse && row.type === 'user') {
        const response = object(p.functionResponse);
        const id = response?.id, payload = object(response?.response);
        if (typeof id !== 'string' || !payload || response?.parts !== undefined) return;
        if (completed.has(id)) continue;
        if (!pending.has(id) || pending.get(id)?.call.name !== response?.name) return;
        pending.delete(id);
        completed.add(id);
        results.push({ role: 'tool', callId: id, text: JSON.stringify(payload), isError: Object.hasOwn(payload, 'error') });
      } else if (!p.functionCall || row.type !== 'gemini') return;
    }
    if (row.type === 'gemini') {
      const definitions = modern ? parts.flatMap(p => p?.functionCall ? [p.functionCall] : []) : [...metadata.values()];
      for (const definition of definitions) {
        const def = object(definition);
        const args = def?.args ?? {};
        if (!def || typeof def.id !== 'string' || typeof def.name !== 'string' || !object(args) || pending.has(def.id)) return;
        const call = { callId: def.id, name: def.name, argumentsJson: JSON.stringify(args) };
        calls.push(call);
        pending.set(def.id, { call, metadata: metadata.get(def.id) });
      }
      if ([...metadata.keys()].some(id => !pending.has(id))) return;
      if (texts.length || calls.length) messages.push({ role: 'assistant', text: texts.join('\n'), calls });
    } else {
      messages.push(...results);
      if (texts.length) {
        if (!finishRound()) return;
        messages.push({ role: 'user', text: texts.join('\n') });
      }
    }
  }
  if (!finishRound()) return;
  return portableSnapshot(messages, omitted, 'native-resume');
}
