import { basename } from 'node:path';

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const filename = new RegExp(`^rollout-\\d{4}-\\d\\d-\\d\\dT\\d\\d-\\d\\d-\\d\\d-(${uuid})(?:_(${uuid}))?\\.jsonl(?:\\.zst)?$`);
const identifier = new RegExp(`^${uuid}$`);
type Row = Record<string, unknown>;
const object = (v: unknown): Row | undefined => v && typeof v === 'object' && !Array.isArray(v) ? v as Row : undefined;
const within = (v: unknown, min: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min;

export function codexPageName(path: string) {
  const match = filename.exec(basename(path));
  return match && { threadId: match[1]!, rolloutId: match[2] ?? match[1]! };
}

type Boundary = { ordinal: number; bytes: number };
export type CodexPage = {
  threadId: string; rolloutId: string; start: number;
  base?: Boundary & { rolloutId: string };
};
export type CodexPageSegment = { path: string; page: CodexPage; end?: Boundary };

/** A replacement page is not an ordinary chronological continuation segment. */
export function codexPageHeader(path: string, row: Row): CodexPage | null | undefined {
  const p = object(row.payload ?? row);
  const name = codexPageName(path);
  if (p?.history_mode !== 'paginated') {
    return p?.history_base != null || (p?.history_mode != null && p.history_mode !== 'legacy') ||
      (name && name.threadId !== name.rolloutId && (p?.id !== name.threadId || row.ordinal != null)) ? null : undefined;
  }
  if (row.type !== 'session_meta' || !name || p.id !== name.threadId ||
      p.attached_thread || p.subagent_history_start_ordinal != null) return null;
  if (p.history_base == null) return row.ordinal === 0 ? { ...name, start: 0 } : null;
  const base = object(p.history_base);
  if (!base || typeof base.thread_id !== 'string' || !identifier.test(base.thread_id) ||
      !within(base.end_ordinal_exclusive, 1) || !within(base.end_byte_offset, 1) ||
      row.ordinal !== base.end_ordinal_exclusive) return null;
  return { ...name, start: row.ordinal, base: {
    rolloutId: base.thread_id, ordinal: base.end_ordinal_exclusive, bytes: base.end_byte_offset,
  } };
}

export function codexPageChain(leaf: CodexPageSegment, inventory: ReadonlyMap<string, readonly CodexPageSegment[]>) {
  const chain: CodexPageSegment[] = [];
  const seen = new Set<string>();
  let current = leaf;
  for (;;) {
    const { page } = current;
    if (seen.has(page.rolloutId) || seen.size >= 512) return;
    seen.add(page.rolloutId);
    chain.push(current);
    if (!page.base) return chain.reverse();
    const candidates = inventory.get(page.base.rolloutId);
    if (candidates?.length !== 1 || candidates[0]!.page.start >= page.base.ordinal) return;
    current = { ...candidates[0]!, end: { ordinal: page.base.ordinal, bytes: page.base.bytes } };
  }
}
