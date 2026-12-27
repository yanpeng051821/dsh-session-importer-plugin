import { BinaryReader, WireType } from '@bufbuild/protobuf/wire';
import { fail } from '../ir/types.ts';
import { portableText } from './portable-context.ts';

// Public projection of Warp multi_agent/v1 Task at 15e79fce. Unknown wire
// fields are skipped; opaque payloads and private blocks are never decoded.
type Field = { kind: WireType.LengthDelimited; bytes: Uint8Array } | { kind: WireType.Varint; n: bigint };
type Fields = Map<number, Field[]>;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const empty = new Uint8Array();
function fields(bytes: Uint8Array, wanted: readonly number[]): Fields {
  const reader = new BinaryReader(bytes), selected: Fields = new Map(), mask = new Set(wanted);
  while (reader.pos < reader.len) {
    const [no, wire] = reader.tag();
    if (wire === WireType.StartGroup || wire === WireType.EndGroup) fail('invalid', 'Unexpected group in Warp task protobuf');
    if (!mask.has(no)) { reader.skip(wire, no); continue; }
    let f: Field;
    if (wire === WireType.LengthDelimited) f = { kind: wire, bytes: reader.bytes() };
    else if (wire === WireType.Varint) f = { kind: wire, n: BigInt(reader.int64()) };
    else fail('invalid', 'Unexpected Warp task protobuf wire type');
    const list = selected.get(no) ?? [];
    if (list.length >= 100_000) fail('too-large', 'Warp protobuf field count exceeded');
    list.push(f);
    selected.set(no, list);
  }
  return selected;
}
function all(fs: Fields, no: number): Uint8Array[] {
  return (fs.get(no) ?? []).map(field => {
    if (field.kind !== WireType.LengthDelimited) fail('invalid', 'Invalid Warp protobuf bytes field');
    return field.bytes;
  });
}
function one(fs: Fields, no: number): Uint8Array {
  const list = all(fs, no);
  if (list.length > 1) fail('invalid', 'Repeated singular Warp protobuf field');
  return list[0] ?? empty;
}
const string = (fs: Fields, no: number) => utf8.decode(one(fs, no));
const nest = (fs: Fields, no: number, wanted: readonly number[]) => fields(one(fs, no), wanted);
function number(fs: Fields, no: number) {
  const list = fs.get(no) ?? [];
  if (!list.length) return 0;
  if (list.length !== 1 || list[0]!.kind !== WireType.Varint) fail('invalid', 'Invalid Warp protobuf integer field');
  return Number(list[0]!.n);
}
function choice(fs: Fields, options: readonly number[]) {
  const found = options.filter(no => fs.has(no));
  if (found.length > 1) fail('invalid', 'Ambiguous Warp protobuf variant');
  return found[0];
}
function time(fs: Fields) {
  const value = nest(fs, 14, [1, 2]), secs = number(value, 1), ns = number(value, 2);
  const ms = secs * 1000 + Math.floor(ns / 1e6);
  return Number.isSafeInteger(ms) && ms > 0 && ns >= 0 && ns <= 999_999_999 ? ms : undefined;
}
const cwd = (fs: Fields, no: number) => string(nest(nest(fs, no, [1]), 1, [1]), 1);

type ToolName = 'run_shell_command' | 'read_files' | 'search_codebase';
type Call = { callId: string; name: ToolName; args: object };
type Result = { callId: string; name?: ToolName; text: string; isError: boolean };
type Entry =
  | { kind: 'prompt'; text: string; cwd: string }
  | { kind: 'answer' | 'summary'; text: string }
  | { kind: 'call'; call: Call }
  | { kind: 'result'; result: Result }
  | { kind: 'private' | 'non-user-query' };
const tool = [2, 3, 5] as const;
const toolName = { 2: 'run_shell_command', 3: 'search_codebase', 5: 'read_files' } as const;
function call(data: Uint8Array): Entry {
  const fs = fields(data, [1, ...tool]), callId = string(fs, 1), kind = choice(fs, tool) as typeof tool[number] | undefined;
  if (!callId || !kind) return { kind: 'private' };
  const body = nest(fs, kind, kind === 3 ? [1, 2, 3] : [1]);
  const args = kind === 2 ? { command: string(body, 1) } : kind === 3 ? {
    query: string(body, 1), pathFilters: all(body, 2).map(b => utf8.decode(b)), codebasePath: string(body, 3),
  } : { paths: all(body, 1).map(file => string(fields(file, [1]), 1)) };
  return { kind: 'call', call: { callId, name: toolName[kind], args } };
}

function result(data: Uint8Array): Entry {
  const variants = [...tool, 14, 43];
  const fs = fields(data, [1, ...variants]), callId = string(fs, 1), kind = choice(fs, variants);
  if (!callId || !kind) return { kind: 'private' };
  if (kind === 14 || kind === 43) return { kind: 'result', result: { callId, text: kind === 14 ? '[Cancelled in Warp]' : '[Denied by a Warp hook]', isError: true } };
  const name = toolName[kind as typeof tool[number]], body = nest(fs, kind, kind === 2 ? [1, 2, 4, 5, 6, 7] : [1, 2, 3]);
  if (kind === 2) {
    const state = choice(body, [4, 5, 6, 7]);
    if (state === 4) return { kind: 'private' }; // Running snapshots are not final results.
    if (state === 6 || state === 7) return { kind: 'result', result: { callId, name, text: state === 6 ?
      '[Warp denied the command]' : '[Warp terminal was busy]', isError: true } };
    const completed = state === 5 ? nest(body, 5, [1, 2]) : body;
    if (state === undefined && !completed.has(1) && !completed.has(2)) return { kind: 'private' };
    return { kind: 'result', result: { callId, name, text: portableText(string(completed, 1)), isError: (number(completed, 2) | 0) !== 0 } };
  }
  const state = choice(body, kind === 5 ? [1, 2, 3] : [1, 2]);
  if (state === 2) return { kind: 'result', result: { callId, name, text: portableText(string(nest(body, 2, [1]), 1)), isError: true } };
  if (!state) return { kind: 'private' };
  const files = all(nest(body, state, [1]), 1).flatMap(bytes => {
    const file = state === 3 ? nest(fields(bytes, [2]), 2, [1, 2]) : fields(bytes, [1, 2]);
    const path = string(file, 1), content = portableText(string(file, 2));
    return path || content ? [`${path}\n${content}`.trim()] : [];
  });
  if (state === 3 && !files.length) return { kind: 'private' };
  return { kind: 'result', result: { callId, name, text: files.join('\n\n'), isError: false } };
}

export function warpTask(bytes: Uint8Array) {
  const fs = fields(bytes, [1, 2, 3, 5]);
  return { id: string(fs, 1), title: string(fs, 2), parent: string(nest(fs, 3, [1]), 1), messages: all(fs, 5) };
}

export function warpMessage(bytes: Uint8Array): Entry & { id: string; taskId: string; time?: number } {
  const kinds = [2, 3, 4, 5, 6, 9, 10, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 30];
  const fs = fields(bytes, [1, 11, 14, ...kinds]), kind = choice(fs, kinds);
  let entry: Entry = { kind: 'private' };
  if (kind === 2) {
    const body = nest(fs, 2, [1, 2, 6]), origins = [1, 2, 3, 4, 5, 6, 7, 8];
    const origin = choice(nest(body, 6, origins), origins);
    entry = !body.has(6) || origin === 1 ? { kind: 'prompt', text: portableText(string(body, 1)), cwd: cwd(body, 2) } :
      { kind: 'non-user-query' };
  } else if (kind === 3) entry = { kind: 'answer', text: portableText(string(nest(fs, 3, [1]), 1)) };
  else if (kind === 4) entry = call(one(fs, 4));
  else if (kind === 5) entry = result(one(fs, 5));
  else if (kind === 16) {
    const body = nest(fs, 16, [1, 3]);
    if (choice(body, [1, 3]) === 1) entry = { kind: 'summary', text: portableText(string(nest(body, 1, [1]), 1)) };
  } else if (kind === 9) entry = { kind: 'non-user-query' };
  return { ...entry, id: string(fs, 1), taskId: string(fs, 11), time: time(fs) };
}
