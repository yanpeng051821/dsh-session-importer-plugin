import { createHash } from 'node:crypto';
import { fail } from '../ir/types.ts';

type Obj = Record<string, unknown>;
export const vibeObject = (value: unknown): Obj | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Obj : undefined;

const digestField = Buffer.from(',"record_sha256":"');
const digestPattern = /^[a-f0-9]{64}$/;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const publicTypes = new Set(['projection_advanced', 'projection_delta', 'session_relocated']);
const runtimeTypes = new Set([
  'command_reserved', 'core_input', 'action_intent', 'action_result', 'process_operation_dispatched',
  'process_state_changed', 'process_notification_submitted', 'callback_registered', 'callback_resolved',
  'receipt_succeeded', 'receipt_failed',
]);

export function readVibeJournal(data: Buffer, first: number) {
  const publicRecords: { type: string; payload: Obj }[] = [];
  let sequence = first, previous: string | null = null;
  for (let start = 0; start < data.length;) {
    const end = data.indexOf(10, start);
    if (end === -1) break; // Match the upstream reader: an incomplete final record is not committed.
    const line = data.subarray(start, end);
    start = end + 1;
    let row: Obj | undefined;
    try { row = vibeObject(JSON.parse(decoder.decode(line))); }
    catch { fail('invalid', 'Invalid Vibe Unified recovery journal record'); }
    const payload = vibeObject(row?.payload), type = row?.type, stored = row?.record_sha256;
    if (!payload || typeof type !== 'string' || (!publicTypes.has(type) && !runtimeTypes.has(type)) ||
      (row?.recovery_journal_record_version ?? 1) !== 1 || !Number.isSafeInteger(sequence)) {
      fail('invalid', 'Unsupported Vibe Unified recovery journal record');
    }
    if (row?.sequence !== sequence++) fail('invalid', 'Vibe Unified recovery journal sequence gap');
    if (row.previous_record_sha256 !== previous) fail('invalid', 'Vibe Unified recovery journal chain mismatch');
    const field = line.lastIndexOf(digestField), begin = field + digestField.length, stop = begin + 64;
    if (field < 0 || typeof stored !== 'string' || !digestPattern.test(stored) ||
      line[stop] !== 34 || line.toString('ascii', begin, stop) !== stored ||
      createHash('sha256').update(line.subarray(0, field)).update(line.subarray(stop + 1)).digest('hex') !== stored) {
      fail('invalid', 'Vibe Unified recovery journal digest mismatch');
    }
    previous = stored;
    if (publicTypes.has(type)) publicRecords.push({ type, payload });
  }
  return { publicRecords, lastDigest: previous };
}

export function vibeHistory(snapshot: unknown, id: string): unknown[] {
  const value = vibeObject(snapshot), history = vibeObject(value?.history);
  if ((value?.format !== undefined && value.format !== 'harness.public-session-state/v1') ||
    vibeObject(value?.session)?.id !== id || history?.range !== 'latest' || !Array.isArray(history.entries)) {
    fail('invalid', 'Invalid Vibe Unified public history or session binding');
  }
  return history.entries;
}

export function applyVibePublicJournal(entries: unknown[], watermark: unknown, id: string,
  records: ReturnType<typeof readVibeJournal>['publicRecords']) {
  if (typeof watermark !== 'number' || !Number.isSafeInteger(watermark) || watermark < 0) {
    fail('invalid', 'Invalid Vibe Unified projection watermark');
  }
  let currentWatermark = watermark;
  // Positions preserve row order and the upstream first-match replacement/all-match removal.
  const positions = new Map<string, Set<number>>();
  const append = (value: unknown) => {
    const entry = vibeObject(value);
    if (!entry || entry.sessionId !== id) fail('invalid', 'Vibe Unified journal history names another session');
    if (typeof entry.id === 'string') {
      const indices = positions.get(entry.id) ?? new Set<number>();
      indices.add(entries.length);
      positions.set(entry.id, indices);
    }
    entries.push(entry);
    if (entries.length > 1_000_000) fail('too-large', 'Vibe Unified journal history exceeds the entry limit');
  };
  const reset = (values: unknown[]) => {
    entries = [];
    positions.clear();
    for (const value of values) append(value);
  };
  reset(entries);
  for (const { type, payload } of records) {
    const next = payload.watermark;
    if (typeof next !== 'number' || !Number.isSafeInteger(next) || next < currentWatermark) {
      fail('invalid', 'Vibe Unified projection watermark moved backwards or is invalid');
    }
    if (type === 'projection_advanced') {
      reset(vibeHistory(payload.snapshot, id));
      currentWatermark = next;
      continue;
    }
    if (!Array.isArray(payload.delta)) fail('invalid', 'Invalid Vibe Unified projection delta');
    if (payload.delta.length) currentWatermark = next;
    for (const value of payload.delta) {
      const op = vibeObject(value);
      if (op?.op === 'append_entry') append(op.entry);
      else if (op?.op === 'set_history_entries' && Array.isArray(op.entries)) reset(op.entries);
      else if (op?.op === 'set_envelope') {
        if (vibeHistory(op.state, id).length) fail('invalid', 'Vibe Unified journal envelope contains history entries');
      } else if (op?.op === 'remove_entry' || op?.op === 'replace_entry') {
        const key = op.id, indices = typeof key === 'string' ? positions.get(key) : undefined;
        if (typeof key !== 'string' || !indices?.size) fail('invalid', 'Vibe Unified journal references an absent entry');
        if (op.op === 'remove_entry') {
          for (const i of indices) entries[i] = undefined;
          positions.delete(key);
        } else {
          let first = Infinity;
          for (const i of indices) first = Math.min(first, i);
          const replacement = vibeObject(op.entry);
          if (replacement?.sessionId !== id || replacement.id !== key) {
            fail('invalid', 'Vibe Unified journal replacement changes entry identity');
          }
          entries[first] = replacement;
        }
      } else fail('invalid', 'Unsupported Vibe Unified projection operation');
    }
  }
  return entries.filter(entry => entry !== undefined);
}
