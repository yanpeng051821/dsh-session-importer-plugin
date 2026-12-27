import { isDeepStrictEqual } from 'node:util';
import { fail, type CanonicalContextMessage } from '../ir/types.ts';
import { activeBranch, type RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';

export function iflowArchiveRecords(rows: RecordData[]) {
  const publicRows = rows.filter(row => !row.isSidechain);
  const events = publicRows.some(row => row.type === 'user' && row.version === '1.0.0')
    ? streamingRecords(publicRows) : activeBranch(publicRows, 'uuid', 'parentUuid');
  const positions = new Map(publicRows.map((row, i) => [row.uuid, i]));
  if (events.some(row => typeof row.parentUuid === 'string' &&
    (positions.get(row.parentUuid) ?? Infinity) >= (positions.get(row.uuid) ?? -1))) {
    fail('invalid', 'iFlow active history has a missing or forward parent');
  }
  return events.flatMap<RecordData>(row => {
    if (row.isMeta === true) return [];
    if (row.isCompactSummary === true && row.type === 'user') {
      return [{ type: 'compaction', timestamp: row.timestamp, summary: portableText(row.message?.content), sourceBoundary: true }];
    }
    return [row];
  });
}

/** The 1.0.0 transcript records successive snapshots for the same prompt. */
function streamingRecords(rows: RecordData[]) {
  const owners = new Map<string, string>();
  const calls = new Map<string, { owner: string; block: RecordData }>();
  const results = new Map<string, RecordData>();
  let prompt: string | undefined;
  let sessionId: string | undefined;
  return rows.flatMap<RecordData>(row => {
    if (row.type !== 'user' && row.type !== 'assistant') return [];
    if (row.isMeta === true) return [];
    if (row.type === 'user' && row.version !== '1.0.0' || row.type === 'assistant' &&
        row.version !== undefined && row.version !== '1.0.0') fail('invalid', 'Mixed iFlow streaming transcript versions');
    if (row.sessionId != null) {
      if (typeof row.sessionId !== 'string' || !row.sessionId || sessionId !== undefined && row.sessionId !== sessionId) {
        fail('conflict', 'Mixed iFlow streaming session identities');
      }
      sessionId = row.sessionId;
    }
    const { uuid, parentUuid, message } = row;
    if (typeof uuid !== 'string' || !uuid || owners.has(uuid) || message?.role !== row.type ||
        !(typeof message.content === 'string' || Array.isArray(message.content))) {
      fail('invalid', 'Invalid iFlow streaming message identity');
    }
    const parent = typeof parentUuid === 'string' ? owners.get(parentUuid) : undefined;
    const hasPrompt = row.type === 'user' && (row.isCompactSummary === true || !!portableText(message.content));
    if (hasPrompt) {
      if (prompt !== undefined && parent !== prompt || prompt === undefined && parentUuid != null) {
        fail('conflict', 'Ambiguous iFlow streaming prompt branch');
      }
      prompt = uuid;
    } else if (prompt === undefined || parent !== prompt) {
      fail('conflict', 'iFlow streaming message does not belong to the current prompt');
    }
    owners.set(uuid, prompt!);
    if (!Array.isArray(message.content)) return [row];
    const content = message.content.filter((block: RecordData) => {
      if (!block || typeof block !== 'object') fail('invalid', 'Invalid iFlow streaming content block');
      if (block.type === 'tool_use' && row.type === 'assistant') {
        if (typeof block.id !== 'string' || !block.id || typeof block.name !== 'string' || !block.name) {
          fail('invalid', 'Invalid iFlow tool call identity');
        }
        const existing = calls.get(block.id);
        if (existing && (existing.owner !== prompt || existing.block.name !== block.name ||
            !isDeepStrictEqual(existing.block.input, block.input))) fail('conflict', 'Conflicting iFlow tool call snapshots');
        if (existing) return false;
        calls.set(block.id, { owner: prompt!, block });
      } else if (block.type === 'tool_result' && row.type === 'user') {
        const id = block.tool_use_id;
        if (typeof id !== 'string' || calls.get(id)?.owner !== prompt) {
          fail('conflict', 'iFlow tool result has no matching call in the current prompt');
        }
        const previous = results.get(id);
        if (previous && !isDeepStrictEqual(previous, block)) fail('conflict', 'Conflicting iFlow tool result snapshots');
        if (previous) return false;
        results.set(id, block);
      }
      return true;
    });
    return [{ ...row, message: { ...message, content } }];
  });
}

/** iFlow 0.5.19 project loader sorts by timestamp, starts at the last summary,
 * and rebuilds text from public messages. Only claim the text-only subset:
 * its tool conversion does not give us reliably paired portable results. */
export function iflowDiskContext(rows: RecordData[]) {
  if (!rows.some(row => row.isCompactSummary === true) || rows.some(row => row.isSidechain === true)) return;
  if (rows.some((row, i) => i === 0 ? row.parentUuid != null : row.parentUuid !== rows[i - 1]!.uuid)) return;
  const ordered = rows.map(row => ({ row, time: typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN }));
  if (ordered.some(entry => !Number.isFinite(entry.time))) return;
  ordered.sort((a, b) => a.time - b.time);
  let index = ordered.length - 1;
  while (index >= 0 && ordered[index]!.row.isCompactSummary !== true) index--;
  const checkpoint = ordered[index]?.row;
  if (checkpoint?.type !== 'user' || checkpoint.version !== '0.5.19' || typeof checkpoint.message?.content !== 'string') return;
  const summary = portableText(checkpoint.message.content);
  if (!summary.trim()) return;
  const messages: CanonicalContextMessage[] = [{ role: 'user', text: `[Imported iFlow context summary]\n\n${summary}` }];
  let omitted = 0;
  for (const { row } of ordered.slice(index + 1)) {
    if (row.version !== '0.5.19') return;
    if (row.isMeta === true) { omitted++; continue; }
    if (row.type === 'user' && !Object.hasOwn(row, 'toolUseResult') && typeof row.message?.content === 'string') {
      const text = portableText(row.message.content);
      if (text.trim()) messages.push({ role: 'user', text });
    } else if (row.type === 'assistant' && Array.isArray(row.message?.content)) {
      if (row.message.content.some((block: RecordData) => !block || !['text', 'thinking', 'redacted_thinking'].includes(block.type))) return;
      const text = portableText(row.message.content);
      if (text.trim()) messages.push({ role: 'assistant', text });
    } else return;
  }
  return portableSnapshot(messages, omitted, 'native-resume');
}
