import type { CanonicalSession, CanonicalStep, CanonicalToolCall, CanonicalTurn } from '../ir/types.ts';
import { fail } from '../ir/types.ts';
import { computeFileHash, deriveTitle, extractChangedFiles, flattenContentBlocks, normalizeTimestamp, safeJsonStringify } from '../ir/normalize.ts';

export type RecordData = Record<string, any>;

export function activeBranch(rows: RecordData[], idKey: string, parentKey: string): RecordData[] {
  const entries = rows.filter(r => typeof r[idKey] === 'string' && r.type !== 'session');
  if (!entries.some(r => Object.hasOwn(r, parentKey))) return rows;
  const index = new Map(entries.map(r => [r[idKey], r]));
  if (index.size !== entries.length) fail('invalid', 'Duplicate branch record IDs; cannot reconstruct history safely');
  const active = new Set<string>();
  let current = entries.at(-1);
  while (current) {
    const id = current[idKey];
    if (active.has(id)) fail('invalid', 'Cyclic conversation branch');
    active.add(id);
    const parent = current[parentKey];
    if (typeof parent !== 'string') break;
    current = index.get(parent);
    if (!current) fail('invalid', 'Conversation branch has a missing parent; export from the original Agent instead');
  }
  return rows.filter(r => !index.has(r[idKey]) || active.has(r[idKey]));
}

function blocksOf(message: RecordData): unknown {
  return message.content ?? message.parts ?? message.text ?? '';
}

export function recordText(message: RecordData): string {
  const content = blocksOf(message);
  const safe = Array.isArray(content) ? content.filter(b => !b?.thought && !b?.thoughtSignature) : content;
  return flattenContentBlocks(safe).text;
}

/** Normalize public conversation blocks, keeping tool results out of user prompts. */
export async function sessionFromRecords(input: {
  agent: string; id: string; path: string; cwd?: string; title?: string;
  created: number; updated: number; rows: RecordData[]; warnings?: string[]; sourceHash?: string;
}): Promise<CanonicalSession> {
  const turns: CanonicalTurn[] = [], compactions: CanonicalSession['compactions'] = [];
  const calls = new Map<string, { callId: string; name: string; argumentsJson: string; resultText?: string; isError?: boolean }>();
  let dropped = 0, system = 0, unmatched = 0;
  const ensureTurn = (time: number) => {
    if (!turns.length) turns.push({ index: 0, timestamp: time, userText: '(Continued conversation)', steps: [] });
    return turns.at(-1)!;
  };
  for (const row of input.rows) {
    if (row.type === 'compaction' && typeof row.summary === 'string') {
      compactions.push({ timestamp: normalizeTimestamp(row.timestamp, input.updated), summaryText: row.summary, beforeTurnIndex: turns.length,
        ...(row.sourceBoundary === true ? { kind: 'source-boundary' } : {}) });
      continue;
    }
    if (row.subtype || row.type === 'session' || row.type === 'session_start') continue;
    const message: RecordData = row.message && typeof row.message === 'object' ? row.message : row;
    const role = message.role ?? row.role ?? row.speaker ?? (['user', 'assistant'].includes(row.type) ? row.type : '');
    if (role === 'system' || role === 'developer') { system++; continue; }
    if (!['user', 'assistant', 'tool', 'toolResult', 'model'].includes(role)) continue;
    const time = normalizeTimestamp(row.timestamp ?? message.timestamp ?? row.createdAt, input.created);
    const content = blocksOf(message);
    const blocks: RecordData[] = Array.isArray(content) ? content.filter(b => b && typeof b === 'object') : [];
    const publicBlocks = blocks.filter(b => !b.thought && !b.thoughtSignature);
    dropped += blocks.length - publicBlocks.length + flattenContentBlocks(publicBlocks).droppedThinkingCount;
    if (message.reasoning_content || message.reasoning) dropped++;
    const text = recordText(message);
    const results = blocks.filter(b => b.type === 'tool_result' || b.type === 'tool-result' || b.functionResponse);
    if ((role === 'tool' || role === 'toolResult') && !results.length) results.push({ tool_use_id: message.tool_call_id ?? message.toolCallId, content });
    for (const result of results) {
      const id = result.tool_use_id ?? result.toolCallId ?? result.callId ?? result.functionResponse?.id;
      const target = calls.get(id);
      if (target) {
        const body = result.functionResponse?.parts ?? result.functionResponse?.response ?? result.result ?? result.content ?? result.output;
        target.resultText = flattenContentBlocks(body).text || (typeof body === 'string' ? body : safeJsonStringify(body));
        target.isError = result.is_error === true || result.isError === true || message.isError === true;
      } else unmatched++;
    }
    if (role === 'user') {
      if (text) turns.push({ index: turns.length, timestamp: time, userText: text, steps: [] });
      continue;
    }
    if (role !== 'assistant' && role !== 'model') continue;
    const tools: CanonicalToolCall[] = [];
    for (const block of [...publicBlocks, ...(message.tool_calls ?? message.toolCalls ?? [])]) {
      if (!['tool_use', 'toolCall', 'tool-call', 'function'].includes(block.type) && !block.functionCall && !block.function) continue;
      const fn = block.functionCall ?? block.function ?? block;
      const id = String(block.id ?? block.toolCallId ?? fn.id ?? `call-${turns.length}-${calls.size}`);
      if (calls.has(id)) fail('invalid', 'Duplicate tool call ID; cannot pair results safely');
      const args = fn.input ?? fn.arguments ?? fn.args ?? {};
      const call = { callId: id, name: String(fn.name ?? fn.toolName ?? 'tool'), argumentsJson: typeof args === 'string' ? args : safeJsonStringify(args) };
      calls.set(id, call); tools.push(call);
    }
    if (text || tools.length) ensureTurn(time).steps.push({ assistantText: text, toolCalls: tools, droppedThinkingCount: 0 } satisfies CanonicalStep);
  }
  if (!turns.length) fail('invalid', 'No supported public conversation messages were found');
  const warnings = [...input.warnings ?? []];
  if (unmatched) warnings.push(`${unmatched} unmatched tool results were omitted; unavailable tool calls were not invented.`);
  return { sourceAgent: input.agent, sourceSessionId: input.id, sourcePath: input.path, sourceHash: input.sourceHash ?? await computeFileHash(input.path),
    originalCwd: input.cwd, title: input.title || deriveTitle(turns, input.id), createdAt: input.created, updatedAt: input.updated,
    turns, compactions, changedFiles: [...new Set([...calls.values()].flatMap(c => extractChangedFiles(c.name, c.argumentsJson)))],
    droppedThinkingCount: dropped, droppedSystemInjections: system, warnings };
}
