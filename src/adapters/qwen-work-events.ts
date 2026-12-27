import { fail } from '../ir/types.ts';
import type { OfficeMessage } from './office-export.ts';

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const id = (v: unknown): v is string =>
  typeof v === 'string' && !!v.trim() && v.length <= 512 && !v.includes('\0');
const sequence = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
const invalid = (): never =>
  fail('invalid', '千问办公事件记录不完整或顺序冲突。请使用同一会话按顺序保存的完整历史响应。');

interface Piece extends OfficeMessage {
  turn: string;
  message: string;
  seq: number[];
}

// Offline APP EventListResponse, not raw SSE. See the history and payload definitions:
// https://help.aliyun.com/zh/qwenwork/cn-developer-app-sessions-amwez92pv6dbodgzur9m13m98xekbd6p
// https://help.aliyun.com/zh/qwenwork/cn-developer-app-sessions-6lebq413ja9bodm2iqzygggpjdongvpb
export function qwenWorkEvents(pages: unknown[]) {
  let session: string | undefined;
  let cursor = -1,
    count = 0,
    thoughts = 0;
  const parts = new Map<number, Piece>();
  const covered = new Map<number, string>();
  const owners = new Map<string, string>();
  for (const [index, page] of pages.entries()) {
    if (
      !object(page) ||
      !Array.isArray(page.items) ||
      !sequence(page.next_cursor) ||
      page.has_more !== index < pages.length - 1
    )
      return invalid();
    if (!page.items.length) {
      // An empty response does not advance or reset the last non-empty page's cursor.
      if (page.next_cursor !== 0 || page.has_more) return invalid();
      continue;
    }
    if (!page.next_cursor || page.next_cursor <= cursor) return invalid();
    let previous = -1;
    for (const event of page.items) {
      if (++count > 50_000) fail('too-large', '单个文件最多支持 50,000 条千问办公事件。');
      if (
        !object(event) ||
        !id(event.session_id) ||
        !id(event.id) ||
        !sequence(event.seq_id) ||
        !Array.isArray(event.seq_ids) ||
        event.seq_ids[0] !== event.seq_id ||
        event.seq_id < previous ||
        event.seq_id > page.next_cursor ||
        event.seq_ids.some((v, i, a) => !sequence(v) || (i > 0 && v <= a[i - 1])) ||
        event.seq_ids.at(-1) <= cursor
      )
        return invalid();
      previous = event.seq_id;
      session ??= event.session_id;
      if (event.session_id !== session) return invalid();

      // The response omits the requested cursor. Filtering can skip any sequence,
      // including the first. Only a growing aggregate for a known message can
      // reach behind the preceding cursor. Check even events we will not render.
      for (const n of event.seq_ids) {
        const prior = covered.get(n);
        if ((n <= cursor || prior !== undefined) && prior !== event.id) return invalid();
        covered.set(n, event.id);
      }

      // Ignore results, permissions, reasoning, tools, attachments and any future event type.
      if (event.type !== 'method') continue;
      if (event.sub_type === 'agent_thought_chunk') thoughts++;
      const prompt = event.method === 'session/prompt' && event.sub_type === null;
      if (!prompt && !(event.method === 'session/update' && event.sub_type === 'agent_message_chunk')) continue;
      const raw = event.raw;
      if (
        !id(event.turn_id) ||
        !object(raw) ||
        raw.jsonrpc !== '2.0' ||
        raw.method !== event.method ||
        !object(raw.params) ||
        typeof event.created_at !== 'string' ||
        !Number.isFinite(Date.parse(event.created_at))
      )
        return invalid();
      const { update } = raw.params;
      if (!prompt && (!object(update) || update.sessionUpdate !== 'agent_message_chunk')) return invalid();
      const blocks = prompt ? raw.params.prompt : [object(update) && update.content];
      if (!Array.isArray(blocks)) return invalid();
      const content = blocks
        .flatMap((b) =>
          object(b) && b.type === 'text' && typeof b.text === 'string' && b.thought !== true ? [b.text] : [],
        )
        .join('\n');
      if (prompt && !content.trim()) return invalid();
      if (!content) continue;

      const piece: Piece = {
        role: prompt ? 'user' : 'assistant',
        content,
        timestamp: event.created_at,
        turn: event.turn_id,
        message: event.id,
        seq: event.seq_ids,
      };
      const owner = JSON.stringify([piece.turn, piece.role]);
      if (owners.has(piece.message) && owners.get(piece.message) !== owner) return invalid();
      owners.set(piece.message, owner);
      // Aggregated history can replace earlier chunks of the same message. A partial overlap
      // cannot be split reliably, so reject it instead of duplicating or guessing the text.
      const overlaps = new Set<Piece>();
      for (const n of piece.seq) {
        const prior = parts.get(n);
        if (prior) overlaps.add(prior);
      }
      const incoming = new Set(piece.seq);
      for (const prior of overlaps) {
        if (
          prior.message !== piece.message ||
          !prior.seq.every((n) => incoming.has(n)) ||
          (prior.seq.length === incoming.size && prior.content !== piece.content)
        )
          return invalid();
      }
      for (const n of piece.seq) parts.set(n, piece);
    }
    // A history cursor tracks pagination, not an aggregate's SSE message boundary.
    cursor = page.next_cursor;
  }
  const rows: OfficeMessage[] = [],
    seen = new Set<string>();
  let active: string | undefined, lastMessage: string | undefined;
  // Slice by the outer turn_id. Runtime sessionId and wall-clock order are not conversation identity.
  for (const p of [...new Set(parts.values())].sort((a, b) => a.seq[0] - b.seq[0])) {
    if (p.role === 'user') {
      if (seen.has(p.turn)) return invalid();
      active = p.turn;
      seen.add(active);
    } else if (active !== p.turn) return invalid();
    const prior = rows.at(-1);
    if (p.role === 'assistant' && prior?.role === 'assistant') {
      prior.content += (lastMessage === p.message ? '' : '\n\n') + p.content;
    } else rows.push({ role: p.role, content: p.content, timestamp: p.timestamp });
    lastMessage = p.message;
  }
  if (!session || !rows.length) return invalid();
  return { rows, session, thoughts };
}
