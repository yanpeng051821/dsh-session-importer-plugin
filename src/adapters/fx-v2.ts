import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { fail } from '../ir/types.ts';

type Row = Record<string, unknown>;
type Emit = (kind: string, data: Row, seq: number, time: number) => Promise<void>;
const MiB = 1024 * 1024;
const object = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value);
const natural = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const decoder = new TextDecoder('utf-8', { fatal: true });
const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte;
  for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0x82f63b78 : 0);
  return crc;
});

function frame(line: Buffer, seq: number): Row {
  // fx checksums the original bytes before the final CRC field, not reserialized JSON.
  const end = line.length - 18, suffix = line.subarray(Math.max(0, end)).toString('ascii');
  const match = /^,"crc":"([0-9a-f]{8})"}$/.exec(suffix);
  if (end < 0 || !match) fail('invalid', 'Invalid fx v2 checksum frame');
  let crc = 0xffffffff;
  for (const byte of line.subarray(0, end)) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255]!;
  if (((~crc) >>> 0) !== Number.parseInt(match[1]!, 16)) fail('invalid', 'Invalid fx v2 checksum');
  let row: unknown;
  try { row = JSON.parse(decoder.decode(line)); } catch { fail('invalid', 'Malformed fx v2 frame'); }
  if (!object(row) || row.v !== 1 || row.seq !== seq || !natural(row.ts) ||
      !/^\{"v":1,"seq":[1-9]\d*,"ts":(?:0|[1-9]\d*),"kind":"[a-z_]{1,32}"/.test(line.subarray(0, 128).toString('ascii'))) {
    fail('invalid', 'Unsupported fx v2 frame or invalid sequence');
  }
  return row;
}

async function* frames(path: string, hash: ReturnType<typeof createHash>) {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await fd.stat()).isFile()) fail('invalid', 'Invalid fx v2 log file');
    let pieces: Buffer[] = [], size = 0, seq = 0;
    function add(piece: Buffer) {
      size += piece.length;
      if (size > 32 * MiB) fail('too-large', 'fx v2 record exceeds 32 MiB');
      if (piece.length) pieces.push(piece);
    }
    for await (const chunk of fd.createReadStream({ autoClose: false })) {
      const buffer = chunk as Buffer;
      hash.update(buffer);
      let start = 0;
      for (let end = buffer.indexOf(10); end !== -1; end = buffer.indexOf(10, start)) {
        add(buffer.subarray(start, end));
        if (++seq > 500_000) fail('too-large', 'fx v2 record limit exceeded');
        const line = pieces.length === 1 ? pieces[0]! : Buffer.concat(pieces, size);
        pieces = []; size = 0; start = end + 1;
        yield frame(line, seq);
      }
      add(buffer.subarray(start));
    }
    if (size) fail('invalid', 'Incomplete fx v2 checksum frame; preview after the source settles');
  } finally { await fd.close(); }
}

async function piece(folder: string, row: Row) {
  if (!object(row.data)) fail('invalid', 'Invalid fx v2 item body');
  if (!Object.hasOwn(row.data, '$blob')) return row.data;
  const digest = row.data.$blob;
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest) ||
      !Array.isArray(row.blobs) || !row.blobs.includes(digest)) fail('invalid', 'Invalid fx v2 blob reference');
  const path = join(folder, 'blobs', digest);
  try {
    if (await realpath(path) !== path) fail('invalid', 'Linked fx v2 blob');
    const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await fd.stat();
      if (!info.isFile() || info.size > 16 * MiB) fail('too-large', 'fx v2 blob exceeds 16 MiB or is not regular');
      const buffer = Buffer.alloc(info.size);
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await fd.read(buffer, size, buffer.length - size, size);
        if (!bytesRead) break;
        size += bytesRead;
      }
      if (size !== buffer.length || createHash('sha256').update(buffer).digest('hex') !== digest) fail('invalid', 'Corrupt fx v2 blob');
      const decoded: unknown = JSON.parse(decoder.decode(buffer));
      if (object(decoded)) return decoded;
    } finally { await fd.close(); }
  } catch { fail('invalid', 'Missing, oversized or corrupt fx v2 blob'); }
  fail('invalid', 'Invalid fx v2 blob body');
}

const visible = new Set(['user', 'assistant', 'steering', 'tool_call', 'tool_result', 'turn_end', 'interruption']);
const structural = new Set(['snapshot', 'closed', 'child_spawned', 'child_finished', 'input_accepted', 'input_delivered', 'input_withdrawn']);
const hidden = new Set(['context_note', 'runtime_context', 'toolbox_menu', 'toolbox_noted', 'turn_effort', 'model_call', 'tool_running',
  'assistant_running', 'recovery', 'own_resend', 'model_recovery', 'turn_closing', 'workspace_capture', 'mcp_bridge_call',
  'cancelled_command', 'cancelled_wait', 'subagent_started', 'opened_record', 'tool_display_output', 'file_review']);
type Piece = { type: string; data: Row; seq: number; time: number };

export async function scanFxV2(path: string, folder: string, sessionId: string, hash: ReturnType<typeof createHash>, emit?: Emit) {
  let created: Row | undefined, workspace: unknown, title: unknown, updatedAt = 0, first: string | undefined;
  let lastTurn = 0, lastEnd = 0, unknown = false;
  let openTurn: { id: number; rows: Piece[]; bytes: number; human: boolean; suppressed: boolean; continued: boolean } | undefined;
  const ends = new Map<number, number>();
  for await (const row of frames(path, hash)) {
    const time = row.ts as number, seq = row.seq as number;
    updatedAt = Math.max(updatedAt, time);
    if (!created) {
      if (row.kind !== 'session_created' || row.id !== sessionId || !['root', 'child'].includes(String(row.role))) {
        fail('invalid', 'fx v2 session identity does not match its folder');
      }
      created = row; workspace = row.workspace; continue;
    }
    if (row.kind === 'set') {
      if (row.key === 'title') title = row.value;
      else if (row.key === 'workspace') workspace = row.value;
    } else if (row.kind === 'turn_started') {
      if (openTurn || row.turn !== lastTurn + 1) fail('invalid', 'Invalid fx v2 turn order');
      openTurn = { id: ++lastTurn, rows: [], bytes: 0, human: true, suppressed: false, continued: false };
    } else if (row.kind === 'item') {
      if (!openTurn || row.turn !== openTurn.id || typeof row.type !== 'string') fail('invalid', 'Invalid fx v2 item turn');
      if (row.type === 'author') openTurn.human = (await piece(folder, row)).by === 'user';
      else if (row.type === 'child_report') {
        const latest = openTurn.rows.at(-1);
        if (latest?.type === 'steering') openTurn.rows.pop();
        else if (latest?.type === 'user') openTurn.human = false;
        else unknown = true;
      } else if (row.type === 'superseded') openTurn.suppressed = true;
      else if (row.type === 'turn_continued' || row.type === 'turn_yielded') openTurn.continued = true;
      else if (visible.has(row.type)) {
        if (emit || row.type === 'user' || row.type === 'steering' || row.type === 'turn_end' || row.type === 'interruption') {
          const data = await piece(folder, row);
          openTurn.bytes += Buffer.byteLength(JSON.stringify(data));
          if (openTurn.bytes > 64 * MiB) fail('too-large', 'fx v2 turn exceeds 64 MiB');
          openTurn.rows.push({ type: row.type, data, seq, time });
        }
      } else if (!hidden.has(row.type)) unknown = true;
    } else if (row.kind === 'turn_committed' || row.kind === 'turn_interrupted') {
      if (!openTurn || row.turn !== openTurn.id) fail('invalid', 'Invalid fx v2 turn closure');
      if (openTurn.continued && !openTurn.suppressed) fail('invalid', 'fx v2 yielded and extended turns are not yet supported');
      const last = openTurn.rows.at(-1), user = openTurn.rows[0];
      if (!openTurn.suppressed && openTurn.human && user?.type === 'user') {
        if (row.kind === 'turn_committed' && last?.type !== 'turn_end') fail('invalid', 'Missing fx v2 committed turn end');
        if (openTurn.rows.slice(1).some(p => p.type === 'user')) fail('invalid', 'Multiple fx v2 prompts in one turn');
        if (!first && typeof user.data.text === 'string' && user.data.text.trim()) first = user.data.text;
        if (emit) for (const p of openTurn.rows) {
          if (p.type !== 'turn_end' && p.type !== 'interruption') await emit(p.type, p.data, p.seq, p.time);
        }
        await emit?.(row.kind === 'turn_committed' ? 'turn_completed' : 'interrupted', last?.type === 'interruption' ? last.data : {}, seq, time);
        if (row.kind === 'turn_committed') lastEnd = seq;
      }
      ends.set(openTurn.id, lastEnd);
      openTurn = undefined;
    } else if (row.kind === 'compacted') {
      const data = row.data;
      if (!object(data) || typeof data.summary !== 'string') fail('invalid', 'Invalid fx v2 compaction');
      const keep = data.keep_from_turn;
      const whole = (data.keep_tool_steps ?? 0) === 0 && (data.keep_steering ?? 0) === 0;
      const through = openTurn || !whole || unknown ? undefined : keep == null ? lastEnd
        : natural(keep) && keep > 1 && keep <= lastTurn && ends.has(keep) ? ends.get(keep - 1) : undefined;
      await emit?.('context_checkpoint', { summary: data.summary, covers_through_seq: through }, seq, time);
    } else if (row.kind === 'session_created') fail('invalid', 'Duplicate fx v2 session header');
    else if (!structural.has(String(row.kind))) unknown = true;
  }
  if (!created) fail('invalid', 'Missing fx v2 session header');
  return { created, workspace, title, updatedAt, first, unsafeWindow: unknown || !!openTurn };
}
