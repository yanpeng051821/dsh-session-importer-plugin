import { createHash } from 'node:crypto';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { fail } from '../ir/types.ts';
import type { RecordData } from './message-records.ts';
import { reasonixMessage, reasonixStamp, reasonixStat, record } from './reasonix-v4.ts';

export const reasonixJournalPath = (path: string) => path.slice(0, -6) + '.events.jsonl';
const linearSchemas = new Set([1, 3, 4, 5]);
export function isReasonixJournalHeader(row: unknown) {
  return record(row) && (row.schema_version === 2 && row.type === 'log' ||
    linearSchemas.has(row.schema_version) && row.type === 'replace');
}

export async function readReasonixJournal(path: string) {
  const before = await reasonixStat(path);
  if (!before?.isFile()) fail('invalid', 'Invalid Reasonix event ledger');
  if (before.size > 512n * 1024n * 1024n) fail('too-large', 'Reasonix event ledger exceeds 512 MiB');
  const counts = { malformedLines: 0 }, hash = createHash('sha256');
  type Head = { leaf: string; time: number; order: number; retired: boolean };
  const heads = new Map<string, Head>(), nodes = new Map<string, { parent: string; msg: RecordData }>();
  const patches = new Map<string, RecordData>(), redactions = new Map<string, RecordData>();
  let selected = '', order = 0, bytes = 0, title = '', linear: RecordData[] | undefined, revision: number | undefined;
  const headOf = (id: unknown) => {
    const key = typeof id === 'string' && id ? id : 'main';
    let head = heads.get(key);
    if (!head) { head = { leaf: '', time: 0, order: 0, retired: false }; heads.set(key, head); }
    return head;
  };
  const payload = (value: unknown) => {
    if (!Array.isArray(value) || value.length !== 1) fail('invalid', 'Invalid Reasonix journal message payload');
    const msg = reasonixMessage(value[0]);
    bytes += Buffer.byteLength(JSON.stringify(msg));
    if (bytes > 64 * 1024 * 1024) fail('too-large', 'Reasonix journal messages exceed the read limit');
    return msg;
  };
  const touch = (head: Head, item: RecordData, leaf: string) => {
    head.leaf = leaf;
    head.time = typeof item.at === 'string' ? Date.parse(item.at) || 0 : 0;
    head.order = order;
  };
  headOf('main');
  for await (const item of rolloutJsonRows(path, hash, counts, 'Reasonix journal', true)) {
    const schema = item.schema_version;
    const isLinear = typeof schema === 'number' && linearSchemas.has(schema);
    if (!order) {
      if (!isReasonixJournalHeader(item)) fail('invalid', 'Unsupported Reasonix journal version');
      if (isLinear) linear = [];
    }
    if (++order > 250_000) fail('too-large', 'Reasonix journal has too many records');
    if (linear) {
      const base = item.base_revision ?? 0, next = item.revision;
      if (!isLinear || item.type !== 'replace' && item.type !== 'append' ||
          item.messages !== undefined && !Array.isArray(item.messages) ||
          typeof next !== 'number' || !Number.isSafeInteger(next) || next < 1 ||
          typeof base !== 'number' || !Number.isSafeInteger(base) || next !== base + 1 ||
          revision !== undefined && base !== revision ||
          item.type === 'append' && (item.message_index ?? 0) !== linear.length) fail('invalid', 'Invalid Reasonix linear journal revision or boundary');
      if (item.type === 'replace') { linear.length = 0; bytes = 0; }
      for (const value of item.messages ?? []) {
        if (linear.length >= 100_000) fail('too-large', 'Reasonix linear journal has too many messages');
        linear.push(payload([value]));
      }
      revision = next;
      continue;
    }
    if (item.schema_version !== 2) fail('invalid', 'Unsupported Reasonix journal version');
    const head = headOf(item.head);
    switch (item.type) {
      case 'message': {
        if (typeof item.id !== 'string' || !item.id || item.parent !== undefined && typeof item.parent !== 'string') {
          fail('invalid', 'Invalid Reasonix journal identity');
        }
        if (nodes.has(item.id)) break;
        const msg = payload(item.msgs);
        nodes.set(item.id, { parent: item.parent ?? '', msg });
        touch(head, item, item.id);
        break;
      }
      case 'patch':
        if (typeof item.target === 'string' && nodes.has(item.target)) patches.set(item.target, payload(item.msgs));
        break;
      case 'redact':
        if (!record(item.targets)) fail('invalid', 'Invalid Reasonix journal redaction');
        for (const [id, msgs] of Object.entries(item.targets)) redactions.set(id, payload(msgs));
        break;
      case 'fork':
        if (typeof item.new_head !== 'string' || !item.new_head || item.from !== undefined && typeof item.from !== 'string') {
          fail('invalid', 'Invalid Reasonix journal fork');
        }
        if (!heads.has(item.new_head)) touch(headOf(item.new_head), item, item.from ?? '');
        break;
      case 'rewind':
        if (item.to !== undefined && typeof item.to !== 'string') fail('invalid', 'Invalid Reasonix rewind target');
        touch(head, item, item.to ?? '');
        break;
      case 'select': selected = typeof item.head === 'string' && item.head ? item.head : 'main'; break;
      case 'retire': head.retired = true; break;
      case 'rename': if (typeof item.name === 'string') title = item.name; break;
      case 'log': case 'writer': case 'turn_begin': case 'turn_end': case 'compaction': case 'checkpoint': case 'system': break;
      default: fail('invalid', 'Unsupported Reasonix journal record type');
    }
  }
  if (reasonixStamp(before) !== reasonixStamp(await reasonixStat(path))) fail('conflict', 'Reasonix journal changed; preview again');
  if (!order || counts.malformedLines) fail('invalid', 'Incomplete or damaged Reasonix event journal');
  if (linear) return { rows: linear, title, sourceHash: hash.digest('hex'), pending: false, updated: Number(before.mtimeMs) };
  const ordered = [...heads.values()].sort((a,b) => Number(a.retired) - Number(b.retired) || b.time - a.time || b.order - a.order);
  const target = heads.get(selected), current = target && !target.retired ? target : ordered[0];
  const rows: RecordData[] = [], seen = new Set<string>();
  let missingPrefix = false;
  for (let id = current?.leaf; id;) {
    if (seen.has(id)) fail('invalid', 'Cyclic Reasonix journal history');
    const n = nodes.get(id);
    if (!n) { missingPrefix = true; break; }
    seen.add(id);
    rows.push(redactions.get(id) ?? patches.get(id) ?? n.msg);
    id = n.parent;
  }
  return { rows: rows.reverse(), title, sourceHash: hash.digest('hex'), pending: false, missingPrefix,
    updated: Number(before.mtimeMs) };
}
