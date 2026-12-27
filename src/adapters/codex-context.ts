import { isCodexSystemInjection } from '../ir/normalize.ts';
import type { CanonicalContextMessage } from '../ir/types.ts';

type Row = Record<string, unknown>;
const record = (value: unknown): Row | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined;
export const codexItem = (payload: unknown) => {
  const row = record(payload);
  return row && (record(row.item) ?? row);
};

export const codexCompactionMarker = (payload: Row) =>
  payload.type === 'item_completed' && record(payload.item)?.type === 'ContextCompaction';

type Span = { start: number; user: boolean; inputs: number; bounded: boolean; checkpoint?: number };
type Replay = Span | { rollback: number };

// Track only turn boundaries on the hash probe. Resolve rollbacks backwards, then
// decode only the surviving checkpoint and tail on the verified replay pass.
export function codexReplayPlan() {
  const spans: Replay[] = [];
  let span: Span = { start: 1, user: false, inputs: 0, bounded: false };
  let openId: unknown, openMeta: string | undefined;
  let sawMeta = false, paired = false, ambiguous = false;
  const split = (start: number, bounded: boolean) => {
    if (span.start < start) spans.push(span);
    span = { start, user: false, inputs: 0, bounded };
    paired = false;
  };
  return {
    observe(row: Row, pos: number, segment: number) {
      const p = record(row.payload ?? row);
      if (!p) return;
      if (row.type === 'session_meta' && segment === 0) {
        if (sawMeta && typeof p.id === 'string' && p.id !== openMeta) {
          spans.length = 0;
          span = { start: pos, user: false, inputs: 0, bounded: false };
          openId = undefined;
          ambiguous = paired = false;
        }
        if (typeof p.id === 'string') openMeta = p.id;
        sawMeta = true;
        return;
      }
      if (row.type === 'event_msg') {
        if (p.type === 'turn_started' || p.type === 'task_started') {
          split(pos, typeof p.turn_id === 'string');
          openId = p.turn_id;
        } else if ((p.type === 'turn_complete' || p.type === 'task_complete' || p.type === 'turn_aborted')
          && openId !== undefined && p.turn_id === openId) {
          split(pos + 1, false);
          openId = undefined;
        } else if (p.type === 'thread_rolled_back') {
          split(pos, false);
          if (!Number.isSafeInteger(p.num_turns) || (p.num_turns as number) < 0) ambiguous = true;
          else spans.push({ rollback: p.num_turns as number });
          span.start = pos + 1;
          openId = undefined;
        } else if (p.type === 'user_message') {
          span.user = true;
        } else if (codexCompactionMarker(p)) {
          if (!paired) span.checkpoint = pos;
          paired = false;
        }
      } else if (row.type === 'compacted') {
        span.checkpoint = pos;
        paired = true;
      } else if (row.type === 'response_item') {
        const item = codexItem(p);
        if (item?.type === 'message' && item.role === 'user' && hasUserInput(item.content)) {
          span.user = true;
          span.inputs++;
        }
      }
    },
    select() {
      if (ambiguous) return undefined;
      let pending = 0, end = Number.POSITIVE_INFINITY;
      const discarded: { start: number; end: number }[] = [];
      for (let i = spans.length; i >= 0; i--) {
        const current = i === spans.length ? span : spans[i]!;
        if ('rollback' in current) {
          pending += current.rollback;
        } else {
          if (pending) {
            if (current.user && (!current.bounded || current.inputs > 1)) return undefined;
            if (current.start < end) discarded.push({ start: current.start, end });
            if (current.user) pending--;
          } else if (current.checkpoint !== undefined) {
            return { checkpoint: current.checkpoint, discarded: discarded.reverse() };
          }
          end = current.start;
        }
      }
      return undefined;
    },
  };
  function hasUserInput(content: unknown) {
    const blocks = typeof content === 'string' ? [{ type: 'input_text', text: content }] : Array.isArray(content) ? content : [];
    return blocks.some(block => block?.type === 'input_image' || block?.type === 'input_audio' ||
      (typeof block?.text === 'string' && block.text.trim() && !isCodexSystemInjection(block.text)));
  }
}

type Assistant = Extract<CanonicalContextMessage, { role: 'assistant' }>;
type Call = NonNullable<Assistant['calls']>[number];

export function codexContextProjection() {
  const messages: CanonicalContextMessage[] = [];
  const pending = new Map<string, string>();
  const seenCalls = new Set<string>();
  let calls: Call[] = [];
  let valid = true, omitted = 0;
  function flushCalls() {
    if (!calls.length) return;
    messages.push({ role: 'assistant', text: '', calls });
    calls = [];
  }
  function textOf(content: unknown, omitInjection = false): string {
    if (typeof content === 'string') return omitInjection && isCodexSystemInjection(content) ? '' : content;
    if (!Array.isArray(content)) { valid = false; return ''; }
    return content.flatMap(value => {
      const b = record(value);
      if (!b) { valid = false; return []; }
      if (['input_text', 'output_text', 'text'].includes(String(b.type)) && typeof b.text === 'string') {
        return omitInjection && isCodexSystemInjection(b.text) ? [] : [b.text];
      }
      if (['input_image', 'input_audio', 'output_audio', 'encrypted_content'].includes(String(b.type))) omitted++;
      else valid = false;
      return [];
    }).join('\n');
  }
  return {
    accept(raw: unknown) {
      if (!valid) return;
      const p = codexItem(raw);
      if (!p) { valid = false; return; }
      const type = p.type;
      // Never import source harness policies, tool schemas or private reasoning.
      if (type === 'reasoning' || (type === 'message' && (p.role === 'system' || p.role === 'developer'))) return;
      if (type === 'web_search_call' || type === 'tool_search_call' || type === 'tool_search_output') {
        omitted++;
        return;
      }
      if (type === 'message' && (p.role === 'user' || p.role === 'assistant')) {
        const text = textOf(p.content, p.role === 'user');
        if (!text.trim()) return;
        if (pending.size) { valid = false; return; }
        messages.push({ role: p.role, text });
      } else if (type === 'function_call' || type === 'custom_tool_call') {
        const { call_id: id, name } = p;
        const args = type === 'function_call' ? p.arguments : p.input;
        if (typeof id !== 'string' || !id || seenCalls.has(id) || typeof name !== 'string' || !name || typeof args !== 'string' ||
          (pending.size && !calls.length)) { valid = false; return; }
        const argumentsJson = type === 'custom_tool_call' ? JSON.stringify({ input: args }) : args;
        try {
          const parsed = JSON.parse(argumentsJson);
          if (!record(parsed)) { valid = false; return; }
        } catch { valid = false; return; }
        calls.push({ callId: id, name, argumentsJson });
        seenCalls.add(id);
        pending.set(id, `${type}_output`);
      } else if (type === 'function_call_output' || type === 'custom_tool_call_output') {
        const id = p.call_id;
        if (typeof id !== 'string' || pending.get(id) !== type) { valid = false; return; }
        flushCalls();
        pending.delete(id);
        messages.push({ role: 'tool', callId: id, text: textOf(p.output), isError: p.is_error === true });
      } else {
        valid = false;
      }
    },
    invalidate() { valid = false; },
    finish() {
      return valid && pending.size === 0 && messages[0]?.role === 'user' ? { messages, omitted } : undefined;
    },
  };
}
