import { flattenContentBlocks } from '../ir/normalize.ts';
import type { CanonicalContextMessage, CanonicalToolCall } from '../ir/types.ts';
import type { RecordData } from './message-records.ts';
import { portableSnapshot } from './portable-context.ts';

const privateBlock = (block: RecordData | null | undefined) => !!block && (
  ['thinking', 'redacted_thinking', 'reasoning', 'thought'].includes(block.type) ||
  block.thought === true || Object.hasOwn(block, 'thoughtSignature') || Object.hasOwn(block, 'signature')
);

function publicMessage(row: RecordData, forContext: boolean) {
  if (row.type !== 'message' || (typeof row.id === 'string' && row.id.startsWith('__internal__system-notice__'))) return;
  const m = row.message;
  if (!m || !['user', 'assistant'].includes(m.role) || m.systemNotice === true ||
      m.hiddenFromUserViews === true || m.isUserVisible === false ||
      m.messageType === 'hook_execution' || m.hookEventName != null ||
      (m.visibility != null && m.visibility !== 'both' && (m.visibility !== 'user_only' || forContext))) return;
  const clean = (text: string) => m.role !== 'user' ? text : text
    .replace(/^(?:\s*<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder\s*>\s*)+/i, '')
    .replace(/^\s*<system-reminder\b[\s\S]*$/i, '');
  let content = typeof m.content === 'string' ? clean(m.content) : Array.isArray(m.content) ? m.content.map(
    (block: RecordData) => privateBlock(block) ? { type: 'thinking' } :
      block?.type === 'text' && typeof block.text === 'string' ? { type: 'text', text: clean(block.text) } : block,
  ) : m.content;
  // UI notices are not human prompts. Nested script calls can still have public tool records.
  if (m.visibility === 'user_only' && m.role === 'user') {
    content = Array.isArray(content) ? content.filter(block => block?.type === 'tool_result') : [];
  }
  return { ...m, content } as RecordData;
}

export function factoryPrompt(row: RecordData) {
  const m = publicMessage(row, false);
  return m?.role === 'user' ? flattenContentBlocks(m.content).text : '';
}

function resultBlock(block: RecordData) {
  return {
    type: 'tool_result', tool_use_id: block.toolUseId ?? block.tool_use_id,
    content: flattenContentBlocks(block.content).text,
    is_error: block.isError === true || block.is_error === true,
  };
}

function privateResult(message: RecordData, block: RecordData) {
  return block.modelOnly === true || (Array.isArray(message.modelOnlyToolResults) &&
    message.modelOnlyToolResults.includes(block.toolUseId ?? block.tool_use_id));
}

export function factoryArchiveRecords(rows: RecordData[]) {
  return rows.flatMap<RecordData>(row => {
    if (row.type === 'compaction_state' && (row.summaryKind ?? 'llm_summary') === 'llm_summary' &&
        typeof row.summaryText === 'string' && row.summaryText.trim()) {
      return [{ type: 'compaction', summary: row.summaryText, sourceBoundary: true, timestamp: row.timestamp }];
    }
    const m = publicMessage(row, false);
    if (!m) return [];
    const content = Array.isArray(m.content) ? m.content.flatMap<RecordData>(block => {
      if (privateBlock(block)) return [{ type: 'thinking' }];
      if (block?.type === 'text' && typeof block.text === 'string') return [{ type: 'text', text: block.text }];
      if (block?.type === 'tool_use' && m.role === 'assistant' && typeof block.id === 'string' && typeof block.name === 'string' &&
        block.input && typeof block.input === 'object' && !Array.isArray(block.input)) {
        return [{ type: 'tool_use', id: block.id, name: block.name, input: block.input }];
      }
      return m.role === 'user' && block?.type === 'tool_result' && !privateResult(m, block) ? [resultBlock(block)] : [];
    }) : typeof m.content === 'string' ? m.content : '';
    return [{ type: 'message', timestamp: row.timestamp, message: { role: m.role, content } }];
  });
}

export function factoryContextRecord(row: RecordData): RecordData | undefined {
  if (row.type === 'session_start') return { type: row.type };
  if (row.type === 'compaction_state') return {
    type: row.type, id: row.id, summaryKind: row.summaryKind,
    summaryText: (row.summaryKind ?? 'llm_summary') === 'llm_summary' ? row.summaryText : undefined,
    anchorMessage: { id: row.anchorMessage?.id },
  };
  if (row.type !== 'message') return;
  const original = row.message, visible = publicMessage(row, true);
  const content = Array.isArray(visible?.content) ? visible.content.map((block: RecordData) => {
    if (block?.type === 'text') return { type: block.type, text: block.text };
    if (block?.type === 'tool_use') return { type: block.type, id: block.id, name: block.name, input: block.input,
      scriptExecution: block.scriptExecution != null || block.script_execution != null ? true : undefined };
    if (block?.type === 'tool_result') return { type: block.type, toolUseId: block.toolUseId ?? block.tool_use_id,
      isError: block.isError === true || block.is_error === true, modelOnly: block.modelOnly === true,
      content: privateResult(visible, block) ? undefined : typeof block.content === 'string' ? block.content :
        Array.isArray(block.content) ? block.content.map((part: RecordData) => privateBlock(part) ? { type: 'thinking' } :
          ({ type: part?.type, text: part?.type === 'text' ? part.text : undefined })) : undefined };
    return { type: block?.type };
  }) : visible?.content;
  return { type: row.type, id: row.id, seq: row.seq, parentId: row.parentId, compactionSummaryId: row.compactionSummaryId,
    message: original && { role: original.role, visibility: original.visibility, hiddenFromUserViews: !visible, content,
      toolCalls: visible?.toolCalls != null ? true : undefined,
      toolResults: visible?.toolResults != null ? true : undefined,
      scriptCalls: visible?.scriptCalls != null ? true : undefined,
      modelOnlyToolResults: visible?.modelOnlyToolResults != null &&
        (!Array.isArray(visible.modelOnlyToolResults) || visible.modelOnlyToolResults.length) ? true : undefined } };
}

/** Factory stores the summary and the last message it covers separately from
 * the transcript. Use the ID-based path only; UI cutoffs are not model anchors. */
export function factoryDiskContext(rows: RecordData[]) {
  let compactionPosition = rows.length - 1;
  while (compactionPosition >= 0 && rows[compactionPosition]?.type !== 'compaction_state') compactionPosition--;
  const summary = rows[compactionPosition];
  if (!summary || (summary.summaryKind !== undefined && summary.summaryKind !== 'llm_summary') ||
      typeof summary.id !== 'string' || !summary.id || typeof summary.summaryText !== 'string' || !summary.summaryText.trim()) return;
  const anchorId = summary.anchorMessage?.id;
  if (typeof anchorId !== 'string' || !anchorId) return;
  const anchor = rows.findIndex(row => row.type === 'message' && row.id === anchorId);
  if (anchor < 0 || anchor >= compactionPosition || !publicMessage(rows[anchor]!, true)) return;
  if (rows.filter(row => row.type === 'session_start').length !== 1 || rows[0]?.type !== 'session_start' ||
      rows.filter(row => row.type === 'compaction_state' && row.id === summary.id).length !== 1) return;
  const ids = new Set<string>();
  let previousSeq = -1;
  let previousPublic: string | undefined;
  for (const row of rows) {
    if (row.type !== 'message') continue;
    if (typeof row.id !== 'string' || !row.id || ids.has(row.id)) return;
    ids.add(row.id);
    if (row.seq !== undefined) {
      if (!Number.isSafeInteger(row.seq) || row.seq <= previousSeq) return;
      previousSeq = row.seq;
    }
    // When a public message names a different predecessor, file order alone
    // cannot prove the active branch. Archive it, but do not replay the suffix.
    if (publicMessage(row, true)) {
      if (previousPublic !== undefined && row.parentId !== undefined && row.parentId !== previousPublic) return;
      previousPublic = row.id;
    }
  }
  const messages: CanonicalContextMessage[] = [{ role: 'user', text: `[Imported Factory Droid context summary]\n\n${summary.summaryText}` }];
  let omitted = 0, tailStarted = false;
  for (let i = anchor + 1; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.type !== 'message') continue;
    if (i > compactionPosition && row.compactionSummaryId != null && row.compactionSummaryId !== summary.id) return;
    const raw = row.message;
    if (!raw || !['user', 'assistant', 'system'].includes(raw.role) ||
        (raw.visibility != null && !['both', 'user_only', 'llm_only'].includes(raw.visibility))) return;
    const m = publicMessage(row, true);
    if (!m) { omitted++; continue; }
    if (m.toolCalls != null || m.toolResults != null || m.scriptCalls != null ||
        (m.modelOnlyToolResults != null && (!Array.isArray(m.modelOnlyToolResults) || m.modelOnlyToolResults.length))) return;
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
    if (!Array.isArray(blocks)) return;
    const text: string[] = [], calls: CanonicalToolCall[] = [], results: CanonicalContextMessage[] = [];
    for (const block of blocks) {
      if (block?.type === 'text' && typeof block.text === 'string') text.push(block.text);
      else if (['thinking', 'redacted_thinking', 'reasoning', 'image', 'document'].includes(block?.type)) omitted++;
      else if (block?.type === 'tool_use' && m.role === 'assistant') {
        if (typeof block.id !== 'string' || typeof block.name !== 'string' || !block.input ||
            typeof block.input !== 'object' || Array.isArray(block.input) ||
            block.scriptExecution != null || block.script_execution != null) return;
        calls.push({ callId: block.id, name: block.name, argumentsJson: JSON.stringify(block.input) });
      } else if (block?.type === 'tool_result' && m.role === 'user') {
        const result = resultBlock(block);
        if (typeof result.tool_use_id !== 'string' || privateResult(m, block) ||
            (typeof block.content !== 'string' && (!Array.isArray(block.content) ||
              block.content.some((part: RecordData) => part?.type !== 'text' || typeof part.text !== 'string')))) return;
        results.push({ role: 'tool', callId: result.tool_use_id, text: result.content, isError: result.is_error });
      } else return;
    }
    const joined = text.join('\n').trim();
    if (results.length) {
      if (joined || calls.length) return;
      // Droid drops leading tool results whose call is on the covered side.
      if (tailStarted) messages.push(...results);
      else omitted += results.length;
    } else if (m.role === 'assistant' && (joined || calls.length)) {
      messages.push({ role: 'assistant', text: joined, calls });
      tailStarted = true;
    } else if (m.role === 'user' && joined) {
      messages.push({ role: 'user', text: joined });
      tailStarted = true;
    }
  }
  return portableSnapshot(messages, omitted);
}
