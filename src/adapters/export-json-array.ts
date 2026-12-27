import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, normalize } from 'node:path';
import { pipeline } from 'node:stream/promises';
import parser, { type Token } from 'stream-json/parser.js';
import streamArray, { type StreamArrayItem } from 'stream-json/streamers/stream-array.js';
import { fail, ImporterError } from '../ir/types.ts';

const maxRecordChars = 32 * 1024 * 1024;
const stamp = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

// Bound the next record before the streamer materializes it.
async function *boundedRecords(source: AsyncIterable<Token>) {
  let root = false, depth = 0, tokens = 0, chars = 0;
  for await (const token of source) {
    const { name } = token;
    if (!root) {
      if (name !== 'startArray') fail('invalid', 'Invalid export JSON: expected a conversation array');
      root = true;
    } else if (depth === 1 && name !== 'endArray') {
      if (name !== 'startObject' && name !== 'nullValue') fail('invalid', 'Invalid export JSON: expected conversation objects');
      tokens = 0;
      chars = 0;
    }
    if (++tokens > 1_500_000 || 'value' in token && typeof token.value === 'string' && (chars += token.value.length) > maxRecordChars) {
      fail('too-large', 'Export contains a conversation above the decode limit');
    }
    if (name === 'startArray' || name === 'startObject') depth++;
    if (name === 'endArray' || name === 'endObject') depth--;
    yield token;
  }
}

// Forward one named top-level array without materializing unrelated fields.
// Continue parsing afterward so duplicate keys and truncated envelopes fail.
async function *enclosedArray(source: AsyncIterable<Token>, field: string) {
  let depth = 0, root = false, seen = false, expecting = false, inside = false;
  for await (const token of source) {
    const { name } = token;
    if (!root) {
      if (name !== 'startObject') fail('invalid', `Invalid export JSON: expected a ${field} array in an object`);
      root = true;
    } else if (expecting) {
      if (name !== 'startArray') fail('invalid', `Invalid export JSON: expected a ${field} array`);
      expecting = false;
      inside = true;
    } else if (depth === 1 && name === 'keyValue' && token.value === field) {
      if (seen) fail('invalid', `Invalid export JSON: duplicate ${field} array`);
      seen = true;
      expecting = true;
    }
    if (inside) yield token;
    if (name === 'startArray' || name === 'startObject') depth++;
    if (name === 'endArray' || name === 'endObject') depth--;
    if (inside && depth === 1) inside = false;
  }
  if (!seen) fail('invalid', `Invalid export JSON: missing ${field} array`);
}

export async function scanExportArray(path: string, visit: (record: Record<string, unknown>) => void, field?: string) {
  await scanJsonArray(path, visit, field ? source => enclosedArray(source, field) : undefined);
}

export async function scanJsonArray(
  path: string,
  visit: (record: Record<string, unknown>) => void,
  selectArray: (source: AsyncIterable<Token>) => AsyncIterable<Token> = source => source,
  rejectNull = false,
  onBytes?: (chunk: Buffer) => void,
) {
  if (!isAbsolute(path) || normalize(path) !== path || await realpath(path) !== path) fail('invalid', 'Invalid data export path');
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile()) fail('invalid', 'Data export must be a regular file');
    try {
      await pipeline(
        fd.createReadStream({ autoClose: false }),
        async function* (input: AsyncIterable<Buffer>) {
          const utf8 = new TextDecoder('utf-8', { fatal: true });
          for await (const chunk of input) {
            onBytes?.(chunk);
            yield utf8.decode(chunk, { stream: true });
          }
          yield utf8.decode();
        },
        parser.asStream({ streamKeys: false, streamStrings: false, streamNumbers: false, maxDepth: 128, maxPackedLength: 16 * 1024 * 1024 }),
        selectArray,
        boundedRecords,
        streamArray.asStream(),
        async (rows: AsyncIterable<StreamArrayItem>) => {
          for await (const { value } of rows) {
            if (value !== null) visit(value as Record<string, unknown>);
            else if (rejectNull) fail('invalid', 'Unexpected null in conversation array');
          }
        },
      );
    } catch (error) {
      if (error instanceof ImporterError) throw error;
      fail('invalid', 'Invalid or unreadable export JSON');
    }
    const after = await lstat(path, { bigint: true }).catch(() => undefined);
    if (!after || stamp(before) !== stamp(after) || stamp(before) !== stamp(await fd.stat({ bigint: true })) || await realpath(path) !== path) {
      fail('conflict', 'Data export changed while reading; preview again');
    }
    return Number(before.size);
  } finally { await fd.close(); }
}
