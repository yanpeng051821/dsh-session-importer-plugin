type Row = Record<string, unknown>;

export function isCodeBuddyCheckpoint(row: Row): boolean {
  const provider = row.providerData as Row | undefined;
  return row.type === 'message' && row.role === 'user' &&
    provider?.isCompacted === true && provider.isCompactInternal === true;
}

const conversationTypes = new Set(['message', 'reasoning', 'thinking', 'function_call', 'function_call_result']);
const metadataTypes = new Set(['session-meta', 'ai-title', 'file-history-snapshot', 'acp-terminal-state', 'context-usage']);

function callId(row: Row): unknown {
  return row.callId ?? row.call_id;
}

/** Prove a linear active suffix; don't guess which fork wins when the suffix branches. */
export function codeBuddyActiveCheckpoint(rows: readonly Row[]): Row | undefined {
  let position = rows.length - 1;
  while (position >= 0 && !isCodeBuddyCheckpoint(rows[position]!)) position--;
  if (position < 0) return;
  const checkpoint = rows[position]!;
  if (typeof checkpoint.id !== 'string' || !checkpoint.id || checkpoint.parentId != null ||
      typeof checkpoint.logicalParentId !== 'string') return;

  const seen = new Set<string>();
  const duplicates = new Set<string>();
  let hasLogicalParent = false;
  for (const [index, row] of rows.entries()) {
    if (typeof row.id !== 'string') continue;
    if (index < position && row.id === checkpoint.logicalParentId && conversationTypes.has(String(row.type))) hasLogicalParent = true;
    if (seen.has(row.id)) duplicates.add(row.id);
    seen.add(row.id);
  }
  if (!hasLogicalParent || duplicates.has(checkpoint.id) || duplicates.has(checkpoint.logicalParentId)) return;

  const pending = new Set<string>();
  const calls = new Set<string>();
  let parent: unknown = checkpoint.id;
  let hasUser = false;
  for (let i = position + 1; i < rows.length; i++) {
    const row = rows[i]!;
    const type = String(row.type);
    if (metadataTypes.has(type)) continue;
    if (!conversationTypes.has(type) || typeof row.id !== 'string' || !row.id ||
        duplicates.has(row.id) || row.parentId !== parent) return;
    parent = row.id;
    const role = row.role ?? (row.message as Row | undefined)?.role;
    if (type === 'message' && role === 'user') {
      if (pending.size > 0) return;
      hasUser = true;
    } else if (!hasUser || (type === 'message' && role !== 'assistant')) {
      return;
    } else if (type === 'function_call') {
      const id = callId(row);
      if (typeof id !== 'string' || !id || calls.has(id)) return;
      calls.add(id);
      pending.add(id);
    } else if (type === 'function_call_result') {
      const id = callId(row);
      if (typeof id !== 'string' || !pending.delete(id)) return;
    }
  }
  return hasUser && pending.size === 0 ? checkpoint : undefined;
}

export function codeBuddyUserContent(content: unknown): { content: unknown; omitted: number } {
  if (!Array.isArray(content)) return { content, omitted: 0 };
  const kept = content.filter(block => typeof block?.text !== 'string' ||
    !/^\s*<system-reminder data-role=(?:"[^"]+"|'[^']+')>[\s\S]*<\/system-reminder>\s*$/u.test(block.text));
  return { content: kept, omitted: content.length - kept.length };
}
