import { fail } from '../ir/types.ts';
import type { RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';

export const kimiWorkText = (value: unknown) => {
  const text = portableText(Array.isArray(value) ? value.filter(p => p?.type === 'text') : value);
  return /^\s*(?:<(?:system|system-reminder)(?:\s|>)|\[Imported context from )/i.test(text) ? '' : text;
};

const supportedVersion = (v: unknown) => typeof v === 'string' && /^1\.[0-5]$/.test(v);

export function checkKimiWorkMetadata(row: RecordData) {
  if (!supportedVersion(row.protocol_version) ||
      row.min_protocol_version !== undefined && !supportedVersion(row.min_protocol_version)) {
    fail('invalid', 'Unsupported Kimi Work journal version');
  }
}

const idOf = (value: unknown) => typeof value === 'string' && value.trim() ? value : undefined;
const turnKey = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : idOf(value);
const realInput = (origin: RecordData | undefined) => origin === undefined || origin?.kind === 'user';

/** Project the displayed event history, not the runtime's model-message fold. */
export function kimiWorkNativeJournal() {
  const records: RecordData[] = [];
  let inTurn = false, turnId: string | undefined, step: RecordData | undefined, stepId: string | undefined;
  let thinking = 0, omitted = 0, bytes = 0;
  const calls = new Set<string>(), pending = new Set<string>();
  const charge = (text: string) => {
    bytes += Buffer.byteLength(text);
    if (bytes > 64 * 1024 * 1024) fail('too-large', 'Kimi Work public history exceeds 64 MiB');
    return text;
  };
  const flush = () => {
    if (step && (step.content || step.tool_calls.length)) records.push(step);
    step = undefined;
    stepId = undefined;
  };
  const assistant = (time: unknown) => step ??= { role: 'assistant', content: '', tool_calls: [], timestamp: time };
  function add(row: RecordData) {
    if (row.message?.type) fail('invalid', 'Mixed Kimi Work journal encodings');
    const time = row.time ?? row.timestamp;
    switch (row.type) {
      case 'turn.prompt': case 'turn.steer': {
        flush();
        if (row.type === 'turn.prompt') pending.clear();
        const content = realInput(row.origin) ? kimiWorkText(row.input) : '';
        if (content) records.push({ role: 'user', content: charge(content), timestamp: time });
        else omitted++;
        if (row.type === 'turn.prompt' || content) {
          inTurn = !!content;
          turnId = row.type === 'turn.prompt' ? turnKey(row.turnId) : turnKey(row.turnId) ?? turnId;
        }
        break;
      }
      case 'turn.cancel':
        // Cancellation can be aimed at a future queued prompt. Only the
        // explicit terminal record closes the current displayed turn.
        break;
      case 'turn.ended':
        if (turnId !== undefined && row.turnId != null && turnId !== turnKey(row.turnId)) break;
        flush();
        pending.clear();
        inTurn = false;
        turnId = undefined;
        break;
      case 'context.clear':
        inTurn = false;
        turnId = undefined;
        flush();
        pending.clear();
        break;
      case 'context.undo': case 'context.spliced':
        // The native edit is in source message coordinates, not displayed
        // prompt coordinates. Do not guess which recorded turn was undone.
        fail('invalid', 'Kimi Work undo requires an independently verified edited transcript');
      case 'context.apply_compaction': {
        flush();
        pending.clear();
        const summary = kimiWorkText(row.contextSummary ?? row.summary?.content ?? row.summary);
        if (summary) records.push({ type: 'compaction', sourceBoundary: true, summary: charge(summary), timestamp: time });
        break;
      }
      case 'context.append_message':
        // The durable model message is another representation of the prompt
        // and may include system-injected context. The prompt event owns UI history.
        omitted++;
        break;
      case 'context.append_loop_event': {
        const e = row.event;
        if (!e || typeof e.type !== 'string') fail('invalid', 'Invalid Kimi Work loop event');
        if (!inTurn) break;
        if (turnId !== undefined && e.turnId != null && turnId !== turnKey(e.turnId)) break;
        if (e.type === 'step.begin') { flush(); stepId = idOf(e.uuid); break; }
        if (e.type === 'step.end') { if (!stepId || !e.uuid || stepId === e.uuid) flush(); break; }
        if (e.type !== 'tool.result' && stepId && e.stepUuid && stepId !== e.stepUuid) break;
        if (e.type === 'content.part') {
          if (['think', 'thinking', 'reasoning'].includes(e.part?.type)) thinking++;
          else if (e.part?.type === 'text' && typeof e.part.text === 'string' &&
              (!/^\s*<(?:system|system-reminder)(?:\s|>)/i.test(e.part.text))) {
            assistant(time).content += charge(e.part.text);
          }
        } else if (e.type === 'tool.call') {
          const id = idOf(e.toolCallId), name = idOf(e.name);
          if (!id || !name || calls.has(id) || !e.args || typeof e.args !== 'object' || Array.isArray(e.args)) break;
          calls.add(id);
          pending.add(id);
          const step = assistant(time);
          step.tool_calls.push({ type: 'function', id, function: { name, arguments: charge(JSON.stringify(e.args)) },
            order: Number.isSafeInteger(e.callIndex) && e.callIndex >= 0 ? e.callIndex : step.tool_calls.length });
          break;
        } else if (e.type === 'tool.result' && pending.has(e.toolCallId) && e.result &&
          (typeof e.result.output === 'string' || Array.isArray(e.result.output))) {
          pending.delete(e.toolCallId);
          flush();
          records.push({ role: 'tool', tool_call_id: e.toolCallId, isError: e.result.isError === true,
            timestamp: time, content: charge(kimiWorkText(e.result.output)) });
        }
        break;
      }
    }
  }
  return { add, finish() {
    flush();
    for (const row of records) row.tool_calls?.sort((a: RecordData, b: RecordData) => a.order - b.order);
    return { records, thinking, omitted };
  } };
}
