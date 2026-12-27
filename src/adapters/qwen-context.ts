import type { CanonicalContextMessage } from '../ir/types.ts';
import type { RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';

export const isQwenInjectedPart = (part: RecordData) =>
  part.partMetadata?.['qwen-code:memory-catalog-snapshot'] === true ||
  (typeof part.text === 'string' && /^\s*<system-reminder\b/i.test(part.text));

export function qwenBranchCheckpoint(row: RecordData) {
  const payload = row.systemPayload;
  const id = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
  if (row.type !== 'system' || row.subtype !== 'branch_checkpoint' || row.message != null ||
    !id(row.uuid) || !id(row.parentUuid) || payload?.v !== 1 ||
    (payload.startExclusiveRecordUuid !== null && !id(payload.startExclusiveRecordUuid)) ||
    !id(payload.assistantRecordUuid)) return;
  return { start: payload.startExclusiveRecordUuid as string | null, answer: payload.assistantRecordUuid };
}

// Called after each journal has independently selected its ordered records.
// Unsupported material tail operations must not produce a stale window.
export function qwenActiveContext(branch: RecordData[], kind: 'native-snapshot' | 'native-resume' = 'native-snapshot') {
  let at = branch.length - 1;
  while (at >= 0 && branch[at]!.subtype !== 'chat_compression') at--;
  if (at < 0) return;
  const marker = branch[at]!;
  const snapshot = marker.systemPayload?.compressedHistory;
  if (marker.type !== 'system' || !Array.isArray(snapshot) || !snapshot.length) return;
  const directory = marker.systemPayload.directoryContextIndices;
  if (directory !== undefined && (!Array.isArray(directory) ||
    directory.some(index => !Number.isSafeInteger(index) || index < 0 || index >= snapshot.length))) return;
  const omittedContext = new Set<number>(directory);
  const messages: CanonicalContextMessage[] = [];
  let omitted = 0;
  const project = (content: RecordData): boolean => {
    if (!content || !['user', 'model'].includes(content.role) || !Array.isArray(content.parts)) return false;
    const texts: string[] = [], calls = [], results: CanonicalContextMessage[] = [];
    for (const p of content.parts) {
      if (!p || typeof p !== 'object') return false;
      if (p.thought === true || p.thoughtSignature) continue;
      if (isQwenInjectedPart(p)) { omitted++; continue; }
      if (p.inlineData || p.fileData) { omitted++; continue; }
      if (typeof p.text === 'string') {
        const text = portableText(p.text);
        if (text.trim()) texts.push(text);
      } else if (p.functionCall && content.role === 'model') {
        const { id, name, args = {} } = p.functionCall;
        if (typeof id !== 'string' || typeof name !== 'string' || !args || typeof args !== 'object' || Array.isArray(args)) return false;
        calls.push({ callId: id, name, argumentsJson: JSON.stringify(args) });
      } else if (p.functionResponse && content.role === 'user') {
        const { id, response, parts } = p.functionResponse;
        if (typeof id !== 'string' || parts !== undefined || !response || typeof response !== 'object') return false;
        results.push({ role: 'tool', callId: id, text: JSON.stringify(response), isError: Object.hasOwn(response, 'error') });
      } else return false;
    }
    if (results.length && texts.length) return false;
    const text = texts.join('\n');
    if (content.role === 'model' && (text || calls.length)) messages.push({ role: 'assistant', text, calls });
    if (content.role === 'user' && text) messages.push({ role: 'user', text });
    messages.push(...results);
    return true;
  };
  for (const [index, content] of snapshot.entries()) {
    if (omittedContext.has(index)) { omitted++; continue; }
    if (!project(content)) return;
  }
  let positions: Map<string, number> | undefined;
  for (let index = at + 1; index < branch.length; index++) {
    const row = branch[index]!;
    if (row.subtype === 'branch_checkpoint') {
      // A branch point is navigation metadata, not a compression or rewind.
      const point = qwenBranchCheckpoint(row);
      if (!point || branch[index - 1]?.uuid !== row.parentUuid) return;
      positions ??= new Map(branch.map((record, i) => [record.uuid, i]));
      const start = point.start === null ? -1 : positions.get(point.start);
      const answer = positions.get(point.answer);
      if (start === undefined || start >= index - 1 || answer === undefined || answer <= start || answer >= index ||
        branch[answer]?.type !== 'assistant') return;
      continue;
    }
    if (row.type === 'system' && ['permission_context_snapshot', 'memory_catalog_snapshot'].includes(row.subtype)) {
      omitted++;
      continue;
    }
    if (row.type === 'system' && ['turn_result', 'turn_attempt'].includes(row.subtype) && !row.message) continue;
    if (!['user', 'assistant', 'tool_result'].includes(row.type) ||
      (row.subtype !== undefined && !(row.type === 'tool_result' && row.subtype === 'tool_loop_end'))) return;
    if (!project(row.message)) return;
  }
  return portableSnapshot(messages, omitted, kind);
}
