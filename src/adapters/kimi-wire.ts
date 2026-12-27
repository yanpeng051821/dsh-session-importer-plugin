import { portableText } from './portable-context.ts';
import type { RecordData } from './message-records.ts';

const injected = /^(?:\s*<(?:system|system-reminder)(?:\s|>)|\[Imported context from )/i;
const publicText = (value: unknown) => {
  const text = portableText(value);
  return injected.test(text) ? '' : text;
};

export const kimiWirePrompt = publicText;

/** Wire records are displayed history, not messages saved for the next request. */
export function kimiLegacyWire(charge = (text: string) => text) {
  const records: RecordData[] = [];
  let inTurn = false;
  let step: RecordData | undefined, lastCall: RecordData | undefined;
  let lastTime = 0;
  const seenCalls = new Set<string>(), settled = new Set<string>();
  let attemptSettled = false;
  const flush = () => {
    if (step?.content || step?.tool_calls?.length) records.push(step);
    step = undefined;
    lastCall = undefined;
  };
  const assistant = () => step ??= { role: 'assistant', timestamp: lastTime, content: '', tool_calls: [] };
  let index = 0;
  function add(row: RecordData) {
    if (index++ === 0 && row.type === 'metadata') return /^1\.(?:[0-9]|10)$/.test(String(row.protocol_version));
    const { type, payload } = row.message ?? {};
    if (typeof type !== 'string' || !payload || typeof payload !== 'object' ||
      typeof row.timestamp !== 'number' || !Number.isFinite(row.timestamp)) return;
    lastTime = row.timestamp;
    switch (type) {
      case 'TurnBegin':
      case 'SteerInput': {
        if (type === 'SteerInput' && !inTurn) return;
        flush();
        const text = charge(publicText(payload.user_input));
        if (!text) {
          inTurn = false;
          break;
        }
        records.push({ role: 'user', timestamp: lastTime, content: text });
        inTurn = true;
        attemptSettled = false;
        break;
      }
      case 'TurnEnd': flush(); inTurn = false; break;
      case 'StepBegin': flush(); attemptSettled = false; break;
      case 'StepRetry':
        if (attemptSettled) return;
        for (const call of step?.tool_calls ?? []) seenCalls.delete(call.id);
        step = undefined;
        lastCall = undefined;
        break;
      case 'StepInterrupted': flush(); break;
      case 'ContentPart':
        if (inTurn && payload.type === 'text' && typeof payload.text === 'string' && !injected.test(payload.text)) {
          assistant().content += charge(payload.text);
        }
        break;
      case 'ToolCall':
        if (!inTurn) break;
        if (payload.type !== 'function' || typeof payload.id !== 'string' || !payload.id || seenCalls.has(payload.id) ||
          typeof payload.function?.name !== 'string' || (payload.function.arguments != null && typeof payload.function.arguments !== 'string')) return;
        seenCalls.add(payload.id);
        lastCall = { type: 'function', id: payload.id, function: { name: payload.function.name, arguments: charge(payload.function.arguments ?? '') } };
        assistant().tool_calls.push(lastCall);
        break;
      case 'ToolCallPart':
        if (!inTurn) break;
        if (!lastCall || (payload.arguments_part != null && typeof payload.arguments_part !== 'string')) return;
        lastCall.function.arguments += charge(payload.arguments_part ?? '');
        break;
      case 'ToolResult': {
        const value = payload.return_value;
        if (!inTurn || !seenCalls.has(payload.tool_call_id)) break;
        if (!value || typeof value.is_error !== 'boolean' || settled.has(payload.tool_call_id)) return;
        settled.add(payload.tool_call_id);
        attemptSettled = true;
        flush();
        records.push({ role: 'tool', tool_call_id: payload.tool_call_id, isError: value.is_error, timestamp: lastTime,
          content: charge([publicText(value.output), publicText(value.message)].filter(Boolean).join('\n')) });
        break;
      }
      default: break;
    }
    return true;
  }
  return { add, finish() {
    flush();
    return records.some(row => row.role === 'user') ? records : undefined;
  } };
}
