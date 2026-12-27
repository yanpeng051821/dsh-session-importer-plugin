import type { RecordData } from './message-records.ts';
import { projectEditorApiContext } from './editor-api-context.ts';

function userText(input: string) {
  const value = input.trim();
  if (/^\[(?:TASK RESUMPTION|Continue assisting the user!)\]/.test(value) ||
    /^<(?:environment_details|hook_context|system-reminder|explicit_instructions)\b/i.test(value) ||
    /^The user has accepted the condensed conversation summary you generated\./.test(value) ||
    /^\(The user did not provide a new message\./.test(value)) return '';
  const wrapped = /^<task>\s*([\s\S]*?)\s*<\/task>\s*$/.exec(value) ??
    /^(?:New instructions for task continuation|New message to respond to with plan_mode_respond tool \(be sure to provide your response in the <response> parameter\)):\s*<user_message>\s*([\s\S]*?)\s*<\/user_message>\s*$/.exec(value);
  return wrapped?.[1] ?? input;
}

/** Keep one slot per source block so context edits still address the right block. */
export function clinePublicRow(row: RecordData): RecordData {
  const content = typeof row.content === 'string' ? (row.role === 'user' ? userText(row.content) : row.content)
    : Array.isArray(row.content) ? row.content.map((part: RecordData | null): RecordData => {
      if (['thinking', 'reasoning', 'redacted_thinking', 'thought'].includes(part?.type) ||
        part?.thought === true || (part && (Object.hasOwn(part, 'thoughtSignature') || Object.hasOwn(part, 'signature')))) return { type: 'thinking' };
      if (part?.type === 'text' && typeof part.text === 'string') {
        return { type: 'text', text: row.role === 'user' ? userText(part.text) : part.text };
      }
      if (part?.type === 'image') return { type: 'image' };
      if (row.role === 'assistant' && part?.type === 'tool_use' && typeof part.id === 'string' && part.id &&
        typeof part.name === 'string' && part.name && part.input && typeof part.input === 'object' && !Array.isArray(part.input)) {
        return { type: 'tool_use', id: part.id, name: part.name, input: part.input };
      }
      if (row.role === 'user' && part?.type === 'tool_result' && typeof part.tool_use_id === 'string' && part.tool_use_id) {
        const result = part.content ?? '';
        if (typeof result === 'string' || Array.isArray(result)) return {
          type: 'tool_result', tool_use_id: part.tool_use_id, is_error: part.is_error === true,
          content: typeof result === 'string' ? result : result.map(block =>
            block?.type === 'text' && typeof block.text === 'string' && !block.thought && !block.thoughtSignature && !Object.hasOwn(block, 'signature')
              ? { type: 'text', text: block.text } : { type: block?.type === 'image' ? 'image' : 'unsupported' }),
        };
      }
      return { type: 'unsupported' };
    }) : null;
  return { role: row.role, content, timestamp: row.ts ?? row.timestamp,
    ...(row.reasoning_content || row.reasoning_details || row.reasoning ? { reasoning: true } : {}) };
}

/** Saved Cline edits target API array indexes, not canonical turn indexes. */
export function clineActiveContext(rows: RecordData[], range: unknown, edits: unknown) {
  if (!Array.isArray(edits)) return;
  let cut = 2;
  if (range !== undefined) {
    if (!Array.isArray(range) || range.length !== 2 || range[0] !== 2 ||
      !Number.isSafeInteger(range[1]) || range[1] < 2 || range[1] >= rows.length) return;
    cut = range[1] + 1;
  } else if (!edits.length) return;
  if (rows[0]?.role !== 'user' || rows[1]?.role !== 'assistant') return;
  const selected = new Map(rows.flatMap((row, i) => i < 2 || i >= cut ? [[i, row] as const] : []));
  const firstTail = selected.get(cut);
  if (cut > 2 && firstTail?.role === 'user' && Array.isArray(firstTail.content)) {
    selected.set(cut, { ...firstTail, content: firstTail.content.filter(block => block?.type !== 'tool_result') });
  }
  const visited = new Set<number>();
  for (const entry of edits as unknown[]) {
    if (!Array.isArray(entry) || entry.length !== 2 || !Number.isSafeInteger(entry[0]) ||
      entry[0] < 0 || entry[0] >= rows.length || visited.has(entry[0]) ||
      !Array.isArray(entry[1]) || entry[1].length !== 2 || !Array.isArray(entry[1][1])) return;
    const [index, [, blocks]] = entry;
    visited.add(index);
    const row = selected.get(index);
    if (!row) continue;
    if (!Array.isArray(row.content)) return;
    const content = [...row.content], seenBlocks = new Set<number>();
    for (const blockEdit of blocks) {
      if (!Array.isArray(blockEdit) || blockEdit.length !== 2 || !Number.isSafeInteger(blockEdit[0]) ||
        blockEdit[0] < 0 || seenBlocks.has(blockEdit[0]) || !Array.isArray(blockEdit[1])) return;
      const [blockIndex, changes] = blockEdit;
      seenBlocks.add(blockIndex);
      const last = changes.at(-1);
      if (!Array.isArray(last) || last[1] !== 'text' || typeof last[2]?.[0] !== 'string') return;
      const block = content[blockIndex], text = last[2][0];
      if (block?.type === 'text') {
        if (row.role === 'user' && !block.text) continue;
        content[blockIndex] = { ...block, text };
      }
      else if (block?.type === 'tool_result' && block.content?.[0]?.type === 'text') {
        content[blockIndex] = { ...block, content: [{ ...block.content[0], text }, ...block.content.slice(1)] };
      } else return;
    }
    selected.set(index, { ...row, content });
  }
  return projectEditorApiContext([...selected.values()].map(row => clinePublicRow(row)));
}
