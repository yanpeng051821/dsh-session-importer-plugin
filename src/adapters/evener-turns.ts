import { createHash } from 'node:crypto';
import { normalizeTimestamp } from '../ir/normalize.ts';
import { fail, type CanonicalCompaction, type CanonicalContextMessage, type CanonicalToolCall, type CanonicalTurn } from '../ir/types.ts';
import type { RecordData } from './message-records.ts';
import { portableSnapshot } from './portable-context.ts';

export const object = (value: unknown): value is RecordData =>
  !!value && typeof value === 'object' && !Array.isArray(value);
export const nonempty = (value: unknown): value is string =>
  typeof value === 'string' && !!value.trim() && !value.includes('\0');

type Call = Omit<CanonicalToolCall, 'resultText' | 'isError'>;
type Result = Extract<CanonicalContextMessage, { role: 'tool' }> & { name?: string };
type PublicRow = {
  kind: string;
  user?: boolean;
  text: string;
  calls: Call[];
  results: Result[];
  ignored: number;
  thinking: number;
  unsafe: boolean;
};

export function evenerPublicRow(row: RecordData): PublicRow {
  const t = row.turn;
  const out: PublicRow = { kind: t.kind, text: '', calls: [], results: [], ignored: 0, thinking: 0, unsafe: false };
  const author = t.authorship?.author?.kind;
  const human = (author == null || author === 'human') && !t.goal_continuation;
  const user = human && (t.kind === 'USER_INPUT' || t.kind === 'STEERING' && t.steering_source === 'user');
  const assistant = t.kind === 'ASSISTANT' && (author == null || author === 'agent' || author === 'unknown');
  const tool = t.kind === 'TOOL' || t.kind === 'TOOL_RESULTS';
  const marker = t.kind === 'CHECKPOINT' || t.kind === 'SUMMARY';
  if (!user && !assistant && !tool && !marker) {
    out.ignored++;
    out.unsafe = !['SYSTEM', 'USER_INPUT', 'STEERING', 'ENVIRONMENT', 'NOTES_CONTEXT', 'MEMORY_CONTEXT',
      'MODEL_SWITCH', 'TURN_FAILURE', 'HOOK_COMPLETED', 'ATTENTION_RESOLUTION', 'TURN_COMPLETION',
      'TURN_REOPEN', 'COMMUNICATE', 'NOTICE'].includes(t.kind);
    return out;
  }
  out.user = user;
  out.unsafe = !!t.attention_id || t.quiet_companion === true ||
    user && t.message?.role !== 'user' || assistant && t.message?.role !== 'assistant' ||
    t.kind === 'TOOL' && t.message?.role !== 'tool';
  if (t.message == null || t.message.content == null) return out;
  if (!Array.isArray(t.message.content)) fail('invalid', 'Invalid Evener message content');
  const texts: string[] = [];
  for (const p of t.message.content) {
    if (!object(p) || !nonempty(p.kind)) fail('invalid', 'Invalid Evener content part');
    if (p.kind === 'thinking' || p.kind === 'redacted_thinking') { out.thinking++; continue; }
    if (p.kind === 'text' && (user || assistant || marker)) {
      if (typeof p.text !== 'string') { out.unsafe = true; continue; }
      const text = p.text.trim();
      const legacyMachinery = row.machinery_flagged !== true &&
        text.startsWith('<system-notification>') && text.endsWith('</system-notification>');
      if (p.machinery === true || legacyMachinery || t.quiet_companion === true) out.ignored++;
      else if (text) texts.push(p.text);
      continue;
    }
    if (assistant && p.kind === 'tool_call' && object(p.tool_call)) {
      const c = p.tool_call, args = c.arguments ?? c.parsed_arguments;
      if (nonempty(c.id) && nonempty(c.name) && object(args)) {
        out.calls.push({ callId: c.id, name: c.name, argumentsJson: JSON.stringify(args) });
        if (c.thought_signature || c.google_interaction || c.raw_arguments || c.name === 'web_search') out.unsafe = true;
        continue;
      }
    }
    if (tool && p.kind === 'tool_result' && object(p.tool_result)) {
      const r = p.tool_result;
      if (nonempty(r.tool_call_id) && Object.hasOwn(r, 'content')) {
        out.results.push({ role: 'tool', callId: r.tool_call_id, name: nonempty(r.name) ? r.name : undefined,
          text: typeof r.content === 'string' ? r.content : JSON.stringify(r.content), isError: r.is_error === true });
        if (r.tool_state != null || r.image_data) { out.ignored++; out.unsafe = true; }
        continue;
      }
    }
    out.ignored++;
    out.unsafe = true;
  }
  out.text = texts.join('\n');
  return out;
}

export function evenerProjection(created: number) {
  const turns: CanonicalTurn[] = [], compactions: CanonicalCompaction[] = [];
  const originals = new Map<number, string>();
  const archivePending = new Map<string, { call: Call; slots: CanonicalToolCall[]; index: number }>();
  let context: CanonicalContextMessage[] | undefined;
  let markerOrdinal = -1, contextUnsafe = false, bytes = 0, thinking = 0, omitted = 0, lastTime = created;
  let contextOmitted = 0;
  const copied = new Set<number>();
  const activeCalls = new Map<string, string>();

  function add(row: RecordData, ordinal: number) {
    const t = row.turn, p = evenerPublicRow(row);
    const time = normalizeTimestamp(t.timestamp, lastTime);
    lastTime = Math.max(lastTime, time);
    const marker = p.kind === 'CHECKPOINT' || p.kind === 'SUMMARY';
    const original = t.original_ordinal;
    const signature = JSON.stringify([p.kind, t.timestamp, p.user, p.text, p.calls, p.results, p.unsafe]);
    bytes += Buffer.byteLength(signature);
    if (bytes > 64 * 1024 * 1024) fail('too-large', 'Evener public projection exceeds 64 MiB');
    const digest = createHash('sha256').update(signature).digest('hex');
    if (original != null) {
      if (!Number.isSafeInteger(original) || original < 0 || original >= ordinal || marker) {
        fail('invalid', 'Invalid Evener compaction replay ordinal');
      }
      if (original >= markerOrdinal || copied.has(original) || originals.get(original) !== digest) contextUnsafe = true;
      copied.add(original);
    } else {
      originals.set(ordinal, digest);
      thinking += p.thinking;
      omitted += p.ignored;
      if (marker) {
        if (p.text) compactions.push({ kind: 'source-boundary', summaryText: p.text, timestamp: time, beforeTurnIndex: turns.length });
      } else if (p.user && p.text) {
        if (p.kind !== 'STEERING') archivePending.clear();
        turns.push({ index: turns.length, timestamp: time, userText: p.text, steps: [] });
      } else if (p.kind === 'ASSISTANT' && (p.text || p.calls.length) && turns.length) {
        archivePending.clear();
        const slots: CanonicalToolCall[] = [];
        turns.at(-1)!.steps.push({ assistantText: p.text, toolCalls: slots, droppedThinkingCount: p.thinking });
        const duplicates = new Set<string>();
        for (const [index, call] of p.calls.entries()) {
          if (archivePending.has(call.callId)) duplicates.add(call.callId);
          archivePending.set(call.callId, { call, slots, index });
        }
        for (const id of duplicates) archivePending.delete(id);
      } else for (const result of p.results) {
        const pending = archivePending.get(result.callId);
        if (!pending || result.name && pending.call.name !== result.name) continue;
        pending.slots[pending.index] = { ...pending.call, resultText: result.text, isError: result.isError };
        archivePending.delete(result.callId);
      }
    }

    if (marker) {
      markerOrdinal = ordinal;
      context = p.text ? [{ role: 'user', text: `[Imported Evener conversation summary]\n\n${p.text}` }] : undefined;
      contextUnsafe = p.unsafe || t.message?.role !== 'user';
      contextOmitted = p.ignored + p.thinking;
      copied.clear();
      activeCalls.clear();
      return;
    }
    if (!context) return;
    contextUnsafe ||= p.unsafe;
    contextOmitted += p.ignored + p.thinking;
    if (p.user && p.text) context.push({ role: 'user', text: p.text });
    if (p.kind === 'ASSISTANT' && (p.text || p.calls.length)) {
      context.push({ role: 'assistant', text: p.text, calls: p.calls });
      for (const call of p.calls) activeCalls.set(call.callId, call.name);
    }
    for (const { name, ...result } of p.results) {
      const expected = activeCalls.get(result.callId);
      if (!expected || name && name !== expected) contextUnsafe = true;
      activeCalls.delete(result.callId);
      context.push(result);
    }
  }

  return {
    add,
    result(allowNative: boolean) {
      for (const turn of turns) for (const step of turn.steps) {
        // Tool results may arrive out of call order. Vacant slots are unpaired.
        let count = 0;
        for (const call of step.toolCalls) if (call) step.toolCalls[count++] = call;
        step.toolCalls.length = count;
      }
      return { turns, compactions, thinking, omitted, lastTime,
        activeContext: allowNative && !contextUnsafe && context ? portableSnapshot(context, contextOmitted, 'native-resume') : undefined };
    },
  };
}
