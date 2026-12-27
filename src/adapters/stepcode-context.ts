import { createHash } from 'node:crypto';
import type { CanonicalContextMessage } from '../ir/types.ts';
import type { RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';

export const object = (value: unknown): value is RecordData => !!value && typeof value === 'object' && !Array.isArray(value);
export const liveContextType = 'step-live-context';
const textBlock = (value: unknown): value is { type: 'text'; text: string } =>
  object(value) && value.type === 'text' && typeof value.text === 'string' && value.hidden !== true &&
  value.visible !== false && !value.thought && !value.thoughtSignature && !Object.hasOwn(value, 'signature');
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** Invalid spans must not expose the stored host prefix as ordinary user text. */
function userText(text: string, skills: unknown): string {
  if (skills !== undefined && (!Array.isArray(skills) || skills.length)) {
    if (!Array.isArray(skills)) return '';
    let cursor = 0;
    for (const skill of skills) {
      if (!object(skill) || !Number.isSafeInteger(skill.start) || !Number.isSafeInteger(skill.end) ||
        skill.start < cursor || skill.end < skill.start ||
        !/^<skill name="[^"\n]+" location="[^"\n]+">\n$/.test(text.slice(cursor, skill.start)) ||
        sha(text.slice(skill.start, skill.end)) !== skill.digest ||
        text.slice(skill.end, skill.end + 9) !== '\n</skill>') return '';
      cursor = skill.end + 9;
      if (text.slice(cursor, cursor + 2) === '\n\n') cursor += 2;
    }
    return text.slice(cursor).trim();
  }
  // Older Step releases wrote a leading wrapper without structured spans.
  let tail = text;
  const wrapper = /^<skill name="[^"\n]+" location="[^"\n]+"( encoding="xml")?>\n/;
  for (let block = wrapper.exec(tail); block; block = wrapper.exec(tail)) {
    const end = tail.indexOf('\n</skill>', block[0].length);
    if (end < 0) return '';
    tail = tail.slice(end + 9);
    if (tail && !tail.startsWith('\n\n')) return '';
    tail = tail.trimStart();
    if (!block[1]) return tail.includes('\n</skill>') ? '' : tail;
  }
  return tail;
}

export function stepText(message: RecordData) {
  let text = typeof message.content === 'string' ? message.content :
    Array.isArray(message.content) ? message.content.filter(textBlock).map(block => block.text).join('\n') : '';
  if (message.role === 'user') text = userText(text, message.skills);
  return portableText(text);
}

export function stepSummary(summary: string) {
  const injected = summary.indexOf('\n\n<active_skill_instructions>\nPreviously loaded skill instructions, preserved verbatim:\n');
  return portableText(injected < 0 ? summary : summary.slice(0, injected)).trim();
}

export function stepCalls(message: RecordData) {
  return Array.isArray(message.content) ? message.content.filter(block =>
    object(block) && block.type === 'toolCall' && block.hidden !== true && block.visible !== false) : [];
}

const summaryMessage = (row: RecordData) => ({ role: row.type === 'compaction' ? 'compactionSummary' : 'branchSummary',
  summary: row.summary, ...(row.type === 'compaction' ? { tokensBefore: row.tokensBefore } : { fromId: row.fromId }),
  timestamp: new Date(row.timestamp).getTime() });

export function stepContextMessage(row: RecordData, version: number): RecordData | undefined {
  if (row.type === 'message' && object(row.message)) {
    const m = row.message;
    if (version < 3 && m.role === 'hookMessage') return { ...m, role: 'custom' };
    return ['user', 'assistant', 'toolResult'].includes(m.role) && m.content == null ? { ...m, content: [] } : m;
  }
  if (row.type === 'custom_message') return { role: 'custom', customType: row.customType, content: row.content ?? [],
    display: row.display, details: row.details, timestamp: new Date(row.timestamp).getTime() };
  if (row.type === 'compaction' || row.type === 'branch_summary' && row.summary) return summaryMessage(row);
}

function sortedJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedJson);
  if (object(value)) return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortedJson(value[key])]));
  return value;
}
const canonical = (value: unknown) => JSON.stringify(sortedJson(value));

/** Step's v1 codec hashes each canonical message plus a newline; custom timestamps are transient. */
function digest(messages: RecordData[], count: number) {
  const hash = createHash('sha256');
  for (let i = 0; i < count; i++) {
    const msg = messages[i]!;
    hash.update(canonical(msg.role === 'custom' ? { ...msg, timestamp: 0 } : msg)).update('\n');
  }
  return hash.digest('hex');
}

function applyOverlay(raw: RecordData[], saved: unknown): RecordData[] | undefined {
  if (!object(saved) || saved.version !== 1 || !Number.isSafeInteger(saved.revision) || saved.revision < 0 ||
    !Number.isSafeInteger(saved.sourceCount) || saved.sourceCount < 0 || saved.sourceCount > raw.length ||
    typeof saved.sourceDigest !== 'string' || !/^[a-f0-9]{64}$/.test(saved.sourceDigest) ||
    !Array.isArray(saved.messages) || !Array.isArray(saved.sourceIndexes) || saved.messages.length !== saved.sourceIndexes.length ||
    digest(raw, saved.sourceCount) !== saved.sourceDigest) return;
  let last = -1;
  const retained = new Set<number>();
  for (const [i, msg] of saved.messages.entries()) {
    const index = saved.sourceIndexes[i];
    if (!object(msg)) return;
    if (index === null) {
      if (msg.role !== 'custom' || msg.customType !== 'live-context-note') return;
      continue;
    }
    if (!Number.isSafeInteger(index) || index <= last || index >= saved.sourceCount) return;
    const source = raw[index]!;
    if (msg.role !== source.role) return;
    if (msg.role === 'assistant' || msg.role === 'toolResult') {
      // Recorded text edits may change output text, never tool identity or arguments.
      if (canonical({ ...msg, content: undefined }) !== canonical({ ...source, content: undefined })) return;
      if (canonical(msg.content) !== canonical(source.content)) {
        if (msg.role === 'assistant' && (stepCalls(source).length || ['tool_calls', 'reasoning', 'reasoning_content', 'thinking',
          'thinkingSignature'].some(key => source[key] != null))) return;
        const nonText = (content: unknown) => Array.isArray(content) ? content.filter(block => !textBlock(block)) : [];
        if (canonical(nonText(msg.content)) !== canonical(nonText(source.content))) return;
      }
    } else if (msg.role !== 'custom' && canonical(msg) !== canonical(source)) return;
    retained.add(index);
    last = index;
  }
  if (raw.slice(0, saved.sourceCount).some((source, i) =>
    ['user', 'compactionSummary', 'branchSummary'].includes(source.role) && !retained.has(i))) return;
  return [...saved.messages, ...raw.slice(saved.sourceCount)];
}

function portable(messages: RecordData[]) {
  const output: CanonicalContextMessage[] = [];
  let omitted = 0;
  for (const msg of messages) {
    if (msg.role === 'custom' || msg.role === 'bashExecution') { omitted++; continue; }
    if (msg.role === 'compactionSummary' || msg.role === 'branchSummary') {
      if (typeof msg.summary !== 'string') return;
      const summary = stepSummary(msg.summary);
      if (!summary) return;
      output.push({ role: 'user', text: `[Imported Step Code context summary]\n\n${summary}` });
      continue;
    }
    if (typeof msg.content !== 'string' && !Array.isArray(msg.content)) return;
    if (Array.isArray(msg.content)) for (const block of msg.content) {
      if (!object(block) || !['text', 'toolCall', 'thinking', 'image'].includes(block.type)) return;
      if (block.type === 'toolCall' && (block.hidden === true || block.visible === false)) return;
      if (block.type === 'thinking' || block.type === 'image') omitted++;
    }
    const text = stepText(msg);
    if (msg.role === 'user') {
      if (text.trim()) output.push({ role: 'user', text });
      else omitted++;
    } else if (msg.role === 'assistant') {
      const calls = [];
      for (const call of stepCalls(msg)) {
        if (typeof call.id !== 'string' || typeof call.name !== 'string' || !object(call.arguments)) return;
        calls.push({ callId: call.id, name: call.name, argumentsJson: JSON.stringify(call.arguments) });
      }
      if (text.trim() || calls.length) output.push({ role: 'assistant', text, calls });
    } else if (msg.role === 'toolResult') {
      if (typeof msg.toolCallId !== 'string' || typeof msg.isError !== 'boolean') return;
      output.push({ role: 'tool', callId: msg.toolCallId, text, isError: msg.isError });
    } else return;
  }
  return portableSnapshot(output, omitted, 'native-resume');
}

const known = new Set(['message', 'custom_message', 'branch_summary', 'compaction', 'custom',
  'model_change', 'thinking_level_change', 'label', 'session_info']);

export function planStepContext(path: RecordData[], version: number) {
  if (path.some(row => !known.has(row.type) || row.wellFormedMessage === false)) return;
  let marker = path.length - 1;
  while (marker >= 0 && path[marker]!.type !== 'compaction') marker--;
  let context = path;
  if (marker >= 0) {
    const checkpoint = path[marker]!;
    // Historical v1 indices include the header; tree logs must name an ancestor by ID.
    const start = version === 1 ? (Number.isSafeInteger(checkpoint.firstKeptEntryIndex) ? checkpoint.firstKeptEntryIndex - 1 : -1) :
      (typeof checkpoint.firstKeptEntryId === 'string' ? path.findIndex(row => row.id === checkpoint.firstKeptEntryId) : -1);
    if (start < 0 || start >= marker) return;
    context = [checkpoint, ...path.slice(start, marker), ...path.slice(marker + 1)];
  }
  let overlay: { ordinal: number; compacted: boolean } | undefined;
  for (let i = path.length - 1; i >= Math.max(0, marker); i--) {
    const row = path[i]!;
    if (row.type === 'custom' && row.liveContext) {
      if (!row.reset) overlay = { ordinal: row.ordinal, compacted: false };
      break;
    }
    if (row.type === 'compaction' && row.liveContext) {
      overlay = { ordinal: row.ordinal, compacted: true };
    }
  }
  return { ordinals: context.map(row => row.ordinal as number), overlay };
}

export function restoreStepContext(raw: RecordData[], overlay?: { saved: unknown; compacted: boolean }) {
  if (!overlay) return portable(raw);
  const applied = applyOverlay(overlay.compacted ? raw.slice(1) : raw, overlay.saved);
  if (!applied) return;
  return portable(overlay.compacted ? [raw[0]!, ...applied] : applied);
}
