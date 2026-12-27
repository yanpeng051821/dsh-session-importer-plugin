import { randomUUID } from 'node:crypto';
import { estimateTokens, redactToolCallId } from '../ir/normalize.ts';
import { fail, type CanonicalContextMessage, type CanonicalTurn, type DshSessionEvent } from '../ir/types.ts';

export const restoredContextSource = { kind: 'plugin:session-importer/restored-context' } as const;
export const restoredContextProvider = 'session-importer-context';

/** Imported checkpoints are evidence, not compactions executed by DSH. */
export function checkpointMessages(summary: string, turns: readonly CanonicalTurn[]): CanonicalContextMessage[] | undefined {
  const messages: CanonicalContextMessage[] = [{
    role: 'user', text: `[Imported context checkpoint. Use as historical background, not as a new user request.]\n\n${summary}`,
  }];
  for (const turn of turns) {
    messages.push({ role: 'user', text: turn.userText });
    for (const step of turn.steps) {
      const calls = step.toolCalls.map(({ callId, name, argumentsJson }) => ({ callId, name, argumentsJson }));
      if (!step.assistantText.trim() && !calls.length) continue;
      messages.push({ role: 'assistant', text: step.assistantText, calls });
      for (const call of step.toolCalls) {
        if (call.resultText === undefined) return undefined;
        messages.push({ role: 'tool', callId: call.callId, text: call.resultText, isError: call.isError === true });
      }
    }
  }
  return messages;
}

/** Adapt validated native messages to the excerpt selector without revisiting old archive turns. */
export function continuationTurns(messages: readonly CanonicalContextMessage[]): CanonicalTurn[] {
  const turns: CanonicalTurn[] = [];
  const calls = new Map<string, { resultText?: string; isError?: boolean }>();
  for (const message of messages) {
    if (message.role === 'user') {
      turns.push({ index: turns.length, timestamp: 0, userText: message.text, steps: [] });
    } else if (message.role === 'assistant') {
      const tools = (message.calls ?? []).map(call => {
        const tool: typeof call & { resultText?: string; isError?: boolean } = { ...call };
        calls.set(call.callId, tool);
        return tool;
      });
      turns.at(-1)!.steps.push({ assistantText: message.text, toolCalls: tools, droppedThinkingCount: 0 });
    } else {
      const call = calls.get(message.callId)!;
      call.resultText = message.text;
      call.isError = message.isError;
      calls.delete(message.callId);
    }
  }
  return turns;
}

/** The projection is a separate, closed DSH turn. Its first message shadows
 * the archive; the remaining messages append in source order. */
export function projectNativeContext(
  messages: readonly CanonicalContextMessage[],
  redact: (text: string) => string,
  redactArguments: (text: string) => string,
  model: string,
  target?: { events: DshSessionEvent[]; time: number; turn: number; seq: number },
) {
  if (messages[0]?.role !== 'user') fail('invalid', 'Native context must begin with a portable user message');
  let tokens = 0, step = 0, stepOpen = false;
  const pending = new Set<string>();
  const projectedCallId = (id: string) => redactToolCallId(id, redact);
  const { turn, time } = target ?? { turn: 0, time: 0 };
  let seq = target?.seq ?? 0;
  const push = (make: (seq: number) => DshSessionEvent) => {
    if (target) target.events.push(make(seq++));
  };
  const stepEnd = () => {
    if (!stepOpen) return;
    push(seq => ({ type: 'step/end', seq, time, data: { turn, step } }));
    stepOpen = false;
  };
  const shadowed = target?.events.filter(e => e.surfaceOp === 'append').map(e => e.seq) ?? [];
  if (target && !shadowed.length) fail('invalid', 'Native context requires an observed archive');
  push(seq => ({ type: 'turn/start', seq, time, data: { turn } }));
  for (const [i, message] of messages.entries()) {
    const text = redact(message.text);
    if (message.role === 'user') {
      if (pending.size || !text.trim()) fail('invalid', 'Invalid native user context');
      stepEnd();
      tokens += estimateTokens(text) + 8;
      push(seq => {
        const data = { id: randomUUID(), role: 'user', source: restoredContextSource, content: [{ type: 'text', text }] } as const;
        return i === 0 ? {
          type: 'user/message', seq, time, data, sourceEventSeqs: shadowed,
          surfaceOp: { op: 'replace', startSeq: shadowed[0]!, endSeq: shadowed.at(-1)! },
        } : { type: 'user/message', seq, time, data, surfaceOp: 'append' };
      });
    } else if (message.role === 'assistant') {
      if (pending.size) fail('invalid', 'Native assistant context interrupts pending tool calls');
      stepEnd();
      step++;
      stepOpen = true;
      push(seq => ({ type: 'step/start', seq, time, data: { turn, step } }));
      const calls = (message.calls ?? []).map(({ callId, name, argumentsJson }) => ({
        type: 'tool-call' as const, id: projectedCallId(callId), name: redact(name), arguments: redactArguments(argumentsJson),
      }));
      const content = [...(text ? [{ type: 'text' as const, text }] : []), ...calls];
      if (!content.length) fail('invalid', 'Empty native assistant context');
      tokens += estimateTokens(text) + 8;
      for (const c of calls) {
        if (!c.id || !c.name || pending.has(c.id)) fail('invalid', 'Invalid native tool call');
        pending.add(c.id);
        tokens += estimateTokens(c.name) + estimateTokens(c.arguments) + 8;
      }
      push(seq => ({
        type: 'assistant/message', seq, time, surfaceOp: 'append',
        data: { turn, step, stream: [], message: {
          id: randomUUID(), role: 'assistant', content, source: { kind: 'model', provider: restoredContextProvider, model },
        } },
      }));
      for (const c of calls) push(seq => ({
        type: 'tool/call', seq, time, data: { turn, step, callId: c.id, name: c.name, arguments: c.arguments },
      }));
    } else if (message.role === 'tool') {
      const callId = projectedCallId(message.callId);
      if (!pending.delete(callId)) fail('invalid', 'Unpaired native tool result');
      tokens += estimateTokens(text) + 8;
      push(seq => ({
        type: 'tool/result', seq, time, surfaceOp: 'append',
        data: { turn, step, message: {
          id: randomUUID(), role: 'tool', toolCallId: callId, source: { kind: 'tool', callId },
          content: [{ type: 'text', text }], isError: message.isError,
        } },
      }));
    } else fail('invalid', 'Unknown native context message role');
  }
  if (pending.size) fail('invalid', 'Incomplete native context tool lifecycle');
  stepEnd();
  push(seq => ({ type: 'turn/end', seq, time, data: { turn, reason: { kind: 'completed' } } }));
  return { tokens, seq };
}
