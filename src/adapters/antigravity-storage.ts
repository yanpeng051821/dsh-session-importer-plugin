import { BinaryReader, WireType } from '@bufbuild/protobuf/wire';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { cleanTitleText, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { fromCwd, localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { isDirectory } from './utils.ts';

const cap = 64 * 1024 * 1024;
const maxRows = 100_000;
const summaryDb = 'conversation_summaries.db';
const note = 'Antigravity local archive. The source model window cannot be verified from the saved trajectory.';
const identity = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && !v.includes('\0');
const title = (v: unknown) => str(v) ? truncateTitle(cleanTitleText(v)) : '';
const localFile = (path: string) => lstat(path, { bigint: true }).catch(error => {
  if (error?.code !== 'ENOENT') throw error;
});
const stamp = (s: Awaited<ReturnType<typeof localFile>>) => s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
export type AntigravitySource = { root: string; path: string; id: string; kind: 'db' | 'brain' | 'trajectory' | 'encrypted' };
type Source = AntigravitySource;

export function antigravityPath(path: string): Source | undefined {
  const folder = dirname(path), container = basename(folder), name = basename(path);
  const m = /^(.+)\.(db|pb|trajectory\.json)$/.exec(name);
  if (container === 'conversations' && m && identity.test(m[1]!)) {
    return { path, id: m[1]!, root: dirname(folder), kind: m[2] === 'db' ? 'db' : m[2] === 'pb' ? 'encrypted' : 'trajectory' };
  }
  if (container === 'implicit' && m && m[2] !== 'db' && identity.test(m[1]!)) {
    return { path, id: `implicit-${m[1]!}`, root: dirname(folder), kind: m[2] === 'pb' ? 'encrypted' : 'trajectory' };
  }
  if (name === 'transcript.jsonl' && container === 'logs' && basename(dirname(folder)) === '.system_generated') {
    const dir = dirname(dirname(folder)), brain = dirname(dir), id = basename(dir);
    if (basename(brain) === 'brain' && identity.test(id)) return { path, id, root: dirname(brain), kind: 'brain' };
  }
}
export function antigravitySurface(root: string): 'cli' | 'ide' | undefined {
  const name = basename(root);
  if (['antigravity-cli', 'antigravity-acp'].includes(name) ||
    root.split(sep).some((part, i, parts) => part === 'antigravity' && parts[i - 1] === 'providers')) return 'cli';
  if (name === 'antigravity-ide' || name === 'antigravity-backup' || (name === 'antigravity' && basename(dirname(root)) === '.gemini')) return 'ide';
}
const brainPath = (root: string, id: string) => join(root, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
const exists = async (path: string) => (await localFile(path))?.isFile() === true;
const rawId = (id: string) => id.replace(/^implicit-/, '');
const rank = { db: 0, brain: 1, trajectory: 2, encrypted: 3 };

export async function preferredAntigravitySource(source: Source) {
  // An export can survive the carrier or lag it; never silently choose it over native history.
  const { root, id, kind } = source, bare = rawId(id);
  const variants = id === bare
    ? [join(root, 'conversations', `${bare}.db`), brainPath(root, bare), join(root, 'conversations', `${bare}.trajectory.json`)]
    : [join(root, 'implicit', `${bare}.trajectory.json`)];
  for (const path of variants) {
    const candidate = antigravityPath(path)!;
    if (rank[candidate.kind] < rank[kind] && await exists(path)) return candidate;
  }
  return source;
}

export async function antigravityDirectory(path: string) {
  if (!(await localFile(path))?.isDirectory()) return [];
  return readdir(path, { withFileTypes: true });
}

export async function antigravityStoreSources(store: string, includeImplicit: boolean) {
  const found = new Map<string, Source>();
  const add = (path: string) => {
    const s = antigravityPath(path);
    if (!s) return;
    const key = JSON.stringify([s.root, s.id]);
    const prior = found.get(key);
    if (!prior || rank[s.kind] < rank[prior.kind]) found.set(key, s);
  };
  for (const kind of includeImplicit ? ['conversations', 'implicit'] : ['conversations']) {
    const dir = join(store, kind);
    for (const item of await antigravityDirectory(dir)) if (item.isFile()) add(join(dir, item.name));
  }
  for (const item of await antigravityDirectory(join(store, 'brain'))) if (item.isDirectory() && identity.test(item.name)) {
    const path = brainPath(store, item.name);
    if (await exists(path)) add(path);
  }
  return [...found.values()];
}

type Catalog = { title: string; cwd?: string; uri?: string; parent?: string };
function workspace(value: unknown) {
  if (typeof value !== 'string') return {};
  let all: unknown;
  try { all = JSON.parse(value); } catch { return {}; }
  if (!Array.isArray(all) || !all.length || all.some(item => !str(item))) return {};
  const uris = [...new Set(all as string[])];
  if (uris.length !== 1) return { uri: JSON.stringify(uris) };
  const uri = uris[0]!;
  try {
    const url = new URL(uri);
    if (url.protocol === 'file:' && (!url.hostname || url.hostname === 'localhost') &&
      (process.platform === 'win32' || !/^\/[a-z]:/i.test(url.pathname))) {
      const cwd = fileURLToPath(url);
      if (str(cwd) && isAbsolute(cwd)) return { cwd, uri };
    }
  } catch {}
  return { uri };
}
async function catalog(root: string, only?: string) {
  const rows = new Map<string, Catalog>(), path = join(root, summaryDb);
  if (!await exists(path)) return rows;
  const db = openReadOnly(path);
  try {
    const cols = columns(db, 'conversation_summaries');
    if (!cols.has('conversation_id')) return rows;
    const select = (name: string) => cols.has(name) ? `CASE WHEN length(CAST(${name} AS BLOB))<=1048576 THEN ${name} END` : 'NULL';
    const stmt = db.prepare(`SELECT conversation_id, ${select('title')} AS name,
      ${select('workspace_uris')} AS workspace, ${select('parent_conversation_id')} AS parent FROM conversation_summaries
      ${only ? 'WHERE conversation_id=?' : ''} LIMIT ${maxRows + 1}`);
    const seen = new Set<string>();
    for (const row of stmt.iterate(...(only ? [only] : []))) {
      if (typeof row.conversation_id !== 'string' || !identity.test(row.conversation_id)) continue;
      const id = row.conversation_id;
      if (seen.has(id)) { rows.delete(id); continue; }
      if (seen.size >= maxRows) fail('too-large', 'Antigravity CLI catalog exceeds the row limit');
      seen.add(id);
      rows.set(id, { title: title(row.name), ...workspace(row.workspace), parent: typeof row.parent === 'string' &&
        identity.test(row.parent) && row.parent.toLowerCase() !== id.toLowerCase() ? row.parent : undefined });
    }
    return rows;
  } finally { db.close(); }
}

// Selected fields from the CLI step descriptors documented by the AgentsView reader.
type Proto = { bytes?: Uint8Array; value?: number };
function pick(bytes: Uint8Array | undefined, wanted: number[]) {
  const out = new Map<number, Proto[]>();
  if (!bytes) return out;
  const reader = new BinaryReader(bytes);
  while (reader.pos < reader.len) {
    const [n, w] = reader.tag();
    if (w === WireType.StartGroup || w === WireType.EndGroup) fail('invalid', 'Unexpected group in Antigravity step');
    if (!wanted.includes(n)) { reader.skip(w, n); continue; }
    const f: Proto = w === WireType.LengthDelimited ? { bytes: reader.bytes() } : w === WireType.Varint ?
      { value: Number(reader.int64()) } : fail('invalid', 'Invalid Antigravity wire field');
    const list = out.get(n) ?? [];
    if (list.length >= maxRows) fail('too-large', 'Antigravity step field limit exceeded');
    list.push(f);
    out.set(n, list);
  }
  return out;
}
type FieldMap = ReturnType<typeof pick>;
function single(fields: FieldMap, n: number) {
  const values = fields.get(n) ?? [];
  if (values.length > 1) fail('invalid', 'Repeated singular Antigravity field');
  return values[0];
}
const utf8 = new TextDecoder('utf-8', { fatal: true });
const msg = (fields: FieldMap, n: number, wanted: number[]) => pick(single(fields, n)?.bytes, wanted);
function string(fields: FieldMap, n: number) {
  const v = single(fields, n);
  if (!v) return '';
  if (!v.bytes) fail('invalid', 'Invalid Antigravity string field');
  return utf8.decode(v.bytes);
}
function human(value: unknown) {
  const content = portableText(value);
  const wrapper = /^<USER_REQUEST>([\s\S]*)<\/USER_REQUEST>\s*<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>\s*(?:<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>\s*)?$/.exec(content.trim());
  return wrapper ? wrapper[1]!.replace(/^\r?\n|\r?\n$/g, '') : content;
}
function output(value: unknown) {
  let content = portableText(value);
  for (;;) {
    const header = /^(?:Created|Completed) At: ([^\r\n]*)\r?(?:\n|$)/.exec(content);
    if (!header || !/^\d{4}-\d\d-\d\dT/.test(header[1]!) || !Number.isFinite(Date.parse(header[1]!))) return content;
    content = content.slice(header[0].length);
  }
}
type Call = { id: string; name: string; args: object };
function call(id: unknown, name: unknown, value: unknown): Call | undefined {
  if (!str(id) || !str(name)) return;
  try {
    const args: unknown = typeof value === 'string' ? JSON.parse(value || '{}') : value;
    if (object(args)) return { id, name, args };
  } catch {}
}
type Step = { time?: number; thinking?: boolean } & (
  { kind: 'user' | 'summary'; text: string } |
  { kind: 'assistant'; text: string; calls: Call[] } |
  { kind: 'result'; id?: string; text: string; error: boolean } |
  { kind: 'other' }
);
function decode(bytes: Uint8Array, type: number, status: number | undefined): Step {
  const fields = pick(bytes, [1, 4, 5, 19, 20, 30, 31, 140]), meta = msg(fields, 5, [1, 4]), time = msg(meta, 1, [1, 2]);
  const seconds = single(time, 1)?.value ?? 0, ns = single(time, 2)?.value ?? 0;
  const timestamp = seconds >= 946684800 && seconds < 4102444800 && ns >= 0 && ns <= 999999999 ?
    seconds * 1000 + Math.floor(ns / 1e6) : undefined;
  const protoType = single(fields, 1)?.value ?? type, effectiveStatus = single(fields, 4)?.value ?? status;
  if (type && protoType !== type) fail('invalid', 'Antigravity step type does not match its row');
  if ([19, 20, 30, 140].filter(n => fields.has(n)).length > 1) fail('invalid', 'Ambiguous Antigravity step body');
  if (protoType === 14 && fields.has(19)) {
    const input = msg(fields, 19, [2, 3]);
    const typed = (input.get(3) ?? []).map(item => string(pick(item.bytes, [1]), 1)).find(s => s.trim());
    return { kind: 'user', text: human(typed ?? string(input, 2)), time: timestamp };
  }
  if (protoType === 15 && fields.has(20)) {
    const planner = msg(fields, 20, [1, 3, 7, 8]);
    const calls = (planner.get(7) ?? []).flatMap(item => {
      const f = pick(item.bytes, [1, 2, 3]);
      return call(string(f, 1), string(f, 2), string(f, 3)) ?? [];
    });
    return { kind: 'assistant', text: portableText(string(planner, 1) || string(planner, 8)), calls,
      thinking: planner.has(3), time: timestamp };
  }
  if (fields.has(30)) return { kind: 'summary', text: portableText(string(msg(fields, 30, [5]), 5)), time: timestamp };
  const callId = string(msg(meta, 4, [1]), 1), error = string(msg(fields, 31, [1]), 1);
  const result = msg(msg(fields, 140, [2]), 2, [1]);
  if (str(callId) && (error || (result.has(1) && (effectiveStatus === undefined || effectiveStatus === 3)))) {
    return { kind: 'result', id: callId, text: output(error || string(result, 1)), error: !!error, time: timestamp };
  }
  if (protoType === 14 || protoType === 15) fail('invalid', 'Missing Antigravity conversation step body');
  return { kind: 'other', time: timestamp };
}

type Transcript = { steps: Step[]; hash: string; size: number; updated: number; sourceNote?: string; parent?: string };
async function sqlite(source: Source): Promise<Transcript> {
  const file = await localFile(source.path);
  if (!file?.isFile()) fail('invalid', 'Antigravity trajectory must be a regular database file');
  const hash = createHash('sha256'), steps: Step[] = [];
  let total = 0, prior: number | undefined;
  const db = openReadOnly(source.path);
  try {
    const cols = columns(db, 'steps'), meta = columns(db, 'trajectory_meta');
    if (!['idx', 'step_type', 'step_payload'].every(c => cols.has(c))) fail('invalid', 'Unsupported Antigravity CLI database');
    if (meta.has('cascade_id')) {
      for (const row of db.prepare('SELECT cascade_id FROM trajectory_meta LIMIT 2').iterate()) {
        if (str(row.cascade_id) && row.cascade_id.toLowerCase() !== source.id.toLowerCase()) fail('conflict', 'Antigravity database identity differs from its file');
      }
    }
    const statement = db.prepare(`SELECT idx, step_type, ${cols.has('status') ? 'status' : 'NULL'} AS status,
      typeof(step_payload) AS kind, CASE WHEN length(step_payload) <= ${cap} AND typeof(step_payload)='blob'
        THEN step_payload END AS body FROM steps ORDER BY idx LIMIT ${maxRows + 1}`);
    for (const row of statement.iterate()) {
      const { idx, step_type: type, status } = row;
      if (typeof idx !== 'number' || !Number.isSafeInteger(idx) || idx < 0 || (prior !== undefined && idx <= prior) ||
        typeof type !== 'number' || !Number.isSafeInteger(type) || steps.length >= maxRows) fail('invalid', 'Invalid Antigravity step order');
      prior = idx;
      const body = row.body;
      if (row.kind === 'null' && type !== 14 && type !== 15) {
        hash.update(JSON.stringify([idx, type, status, null]) + '\n');
        steps.push({ kind: 'other' });
        continue;
      }
      if (!(body instanceof Uint8Array) || (total += body.length) > cap) fail('too-large', 'Invalid or oversized Antigravity step payload');
      hash.update(JSON.stringify([idx, type, status, body.length]) + '\n').update(body);
      steps.push(decode(body, type, typeof status === 'number' ? status : undefined));
    }
  } finally { db.close(); }
  return { steps, hash: hash.digest('hex'), size: total, updated: Math.max(Number(file.mtimeMs), ...(steps.slice(-1).map(step => step.time ?? 0))) };
}

async function readBrain(source: Source): Promise<Transcript> {
  const file = await localFile(source.path);
  if (!file?.isFile() || file.size > cap) fail('invalid', 'Invalid or oversized Antigravity brain transcript');
  const hash = createHash('sha256'), malformed = { malformedLines: 0 }, steps = new Map<number, Step>();
  for await (const row of rolloutJsonRows(source.path, hash, malformed, 'Antigravity CLI', true)) {
    const n = row.step_index;
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0 || steps.has(n) || steps.size >= maxRows) {
      fail('invalid', 'Invalid Antigravity brain step index');
    }
    const time = normalizeTimestamp(row.created_at, 0) || undefined;
    let step: Step = { kind: 'other', time };
    if (row.source === 'USER_EXPLICIT' && row.type === 'USER_INPUT') step = { kind: 'user', text: human(row.content), time };
    else if (row.source === 'MODEL' && row.type === 'PLANNER_RESPONSE' && ['DONE', undefined].includes(row.status as string | undefined)) {
      const calls = Array.isArray(row.tool_calls) ? row.tool_calls.flatMap((value, index) =>
        object(value) ? call(`agy-brain-${n}-${index}`, value.name, value.args) ?? [] : []) : [];
      step = { kind: 'assistant', text: portableText(row.content), calls, time, thinking: str(row.thinking) };
      if (Array.isArray(row.tool_calls) && calls.length !== row.tool_calls.length) step.calls = [];
    } else if (row.source === 'MODEL' && row.type === 'GENERIC' && (row.status === 'DONE' || row.status === 'ERROR')) {
      step = { kind: 'result', text: output(row.content), time, error: row.status === 'ERROR' };
    }
    steps.set(n, step);
  }
  if (stamp(file) !== stamp(await localFile(source.path))) fail('conflict', 'Antigravity brain transcript changed; preview again');
  if (malformed.malformedLines) fail('invalid', 'Incomplete Antigravity brain transcript');
  return { steps: [...steps].sort(([a], [b]) => a - b).map(([, step]) => step), hash: hash.digest('hex'),
    size: Number(file.size), updated: Number(file.mtimeMs), sourceNote: 'Plaintext brain transcript; absent trajectory steps cannot be recovered.' };
}

function trajectoryStep(row: RecordData): Step {
  const type = row.type.slice('CORTEX_STEP_TYPE_'.length);
  const meta = object(row.metadata) ? row.metadata : {};
  const time = normalizeTimestamp(meta.createdAt, 0) || undefined;
  const status = row.status?.replace(/^CORTEX_STEP_STATUS_/, '');
  const done = status === 'DONE' || status === 'COMPLETED';
  const source = meta.source;
  if (type === 'USER_INPUT' && (source === 'CORTEX_STEP_SOURCE_USER' || source === undefined) &&
      (done || status === undefined) && object(row.userInput)) {
    const typed = Array.isArray(row.userInput.items) ? row.userInput.items.find((item: unknown) =>
      object(item) && str(item.text))?.text : undefined;
    return { kind: 'user', text: human(typed ?? row.userInput.userResponse), time };
  }
  if (type === 'PLANNER_RESPONSE' && (source === 'CORTEX_STEP_SOURCE_MODEL' || source === undefined) &&
      (done || status === undefined) && object(row.plannerResponse)) {
    const value = row.plannerResponse;
    return { kind: 'assistant', text: portableText(value.response) || portableText(value.modifiedResponse), time,
      thinking: str(value.thinking), calls: Array.isArray(value.toolCalls) ? value.toolCalls.flatMap((c: unknown) =>
        object(c) ? call(c.id, c.name, c.argumentsJson) ?? [] : []) : [] };
  }
  if (type === 'CHECKPOINT' && (done || status === undefined) && object(row.checkpoint)) {
    return { kind: 'summary', text: portableText(row.checkpoint.sessionSummary), time };
  }
  // Structured results need the declared execution ID; neither position nor tool name proves a match.
  const id = meta.executionId;
  if (str(id) && source !== 'CORTEX_STEP_SOURCE_USER' && (done || status === 'ERROR')) {
    let content: unknown;
    let error = status === 'ERROR';
    if (error) {
      const details = row.error ?? row.errorMessage?.error;
      content = details?.userErrorMessage || details?.shortError;
    } else if (type === 'RUN_COMMAND' && object(row.runCommand)) {
      const result: unknown = row.runCommand.combinedOutput;
      content = object(result) ? (str(result.full) ? result.full :
        ['stdout', 'stderr'].flatMap(k => str(result[k]) ? [result[k]] : []).join('\n') || result.output || result.text) : result;
      error = Number.isInteger(row.runCommand.exitCode) && row.runCommand.exitCode !== 0;
    } else if (type === 'VIEW_FILE' && object(row.viewFile)) content = row.viewFile.content;
    else if (type === 'GENERIC' && object(row.generic)) {
      const value: unknown = row.generic.result;
      content = object(value) ? value.text : value;
    }
    if (typeof content === 'string') return { kind: 'result', id, text: output(content), time, error };
  }
  return { kind: 'other', time };
}

async function readTrajectory(source: Source): Promise<Transcript> {
  const fd = await open(source.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile() || before.size > cap) fail('too-large', 'Invalid or oversized Antigravity trajectory JSON');
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) fail('conflict', 'Antigravity trajectory changed; preview again');
      offset += bytesRead;
    }
    if (stamp(before) !== stamp(await fd.stat({ bigint: true })) || stamp(before) !== stamp(await localFile(source.path))) {
      fail('conflict', 'Antigravity trajectory changed; preview again');
    }
    let value: unknown;
    try { value = JSON.parse(utf8.decode(bytes)); }
    catch { fail('invalid', 'Antigravity trajectory is not valid UTF-8 JSON'); }
    if (!object(value) || typeof value.cascadeId !== 'string' || !identity.test(value.cascadeId) ||
        value.cascadeId.toLowerCase() !== rawId(source.id).toLowerCase()) fail('invalid', 'Antigravity trajectory identity differs from its file');
    if (!Array.isArray(value.steps) || value.steps.length > maxRows) fail('invalid', 'Invalid Antigravity trajectory steps');
    const steps = value.steps.map((row: unknown) => {
      if (!object(row) || !str(row.type) || !row.type.startsWith('CORTEX_STEP_TYPE_') ||
          (row.status !== undefined && typeof row.status !== 'string')) fail('invalid', 'Invalid Antigravity trajectory step');
      return trajectoryStep(row);
    });
    const parent = value.agyReader?.parentCascadeId;
    return { steps, hash: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, updated: Number(before.mtimeMs),
      parent: source.id === rawId(source.id) && typeof parent === 'string' && identity.test(parent) &&
        parent.toLowerCase() !== value.cascadeId.toLowerCase() ? parent.toLowerCase() : undefined,
      sourceNote: 'Archive from an already decoded Antigravity trajectory; source completeness is not inferred.' };
  } finally { await fd.close(); }
}

function archive(body: Transcript, sequential: boolean) {
  const rows: RecordData[] = [], seen = new Set<string>(), pending = new Set<string>();
  let users = 0, omitted = 0, thinking = 0, first = '', created: number | undefined;
  for (const step of body.steps) {
    const timestamp = step.time ?? body.updated;
    if (step.thinking) thinking++;
    if (step.kind === 'user') {
      pending.clear();
      if (!step.text.trim()) continue;
      users++;
      first ||= step.text;
      created ??= timestamp;
      rows.push({ role: 'user', content: step.text, timestamp });
    } else if (step.kind === 'assistant' && users) {
      if (sequential) pending.clear();
      const calls = step.calls.flatMap(c => {
        if (seen.has(c.id)) { omitted++; return []; }
        seen.add(c.id);
        pending.add(c.id);
        return [{ type: 'toolCall', id: c.id, name: c.name, arguments: c.args }];
      });
      if (step.text.trim() || calls.length) rows.push({ role: 'assistant', content: step.text, toolCalls: calls, timestamp });
    } else if (step.kind === 'result' && users) {
      const id = step.id ?? (sequential ? pending.values().next().value : undefined);
      if (id && pending.delete(id)) rows.push({ role: 'tool', toolCallId: id, content: step.text, isError: step.error, timestamp });
      else omitted++;
    } else if (step.kind === 'summary' && step.text.trim()) {
      pending.clear();
      rows.push({ type: 'compaction', summary: step.text, timestamp, sourceBoundary: true });
    } else { if (sequential) pending.clear(); omitted++; }
  }
  return { ...body, rows, users, omitted, thinking, first, created: created ?? body.updated };
}

async function load(source: Source) {
  if (source.kind === 'encrypted') return;
  const body = source.kind === 'db' ? await sqlite(source) :
    source.kind === 'trajectory' ? await readTrajectory(source) : await readBrain(source);
  return archive(body, source.kind === 'brain');
}

export abstract class AntigravityStorageAdapter implements ProviderAdapter {
  abstract readonly id: string;
  abstract readonly displayName: string;
  abstract detect(overrides?: string[]): ReturnType<ProviderAdapter['detect']>;
  protected abstract owns(source: Source): boolean;
  protected abstract sources(roots: readonly string[]): Promise<Source[]>;
  readonly vendor = 'Google';
  readonly storageKind = 'sqlite' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [], metadata = new Map<string, Map<string, Catalog>>();
    let warning: string | undefined, encrypted = false;
    const agent = this.id;
    for (const s of await this.sources(roots)) {
      let index = metadata.get(s.root);
      if (!index) {
        index = await catalog(s.root).catch(() => { warning = `${this.displayName} catalog could not be read.`; return new Map(); });
        metadata.set(s.root, index);
      }
      const meta = index.get(s.id);
      try {
        const file = await localFile(s.path);
        const data = await load(s).catch(() => {
          warning = `A ${this.displayName} transcript could not be read safely.`;
          return undefined;
        });
        encrypted ||= s.kind === 'encrypted';
        if (!file?.isFile()) continue;
        const updated = data?.updated ?? Number(file.mtimeMs);
        const parent = meta?.parent ?? data?.parent;
        const item = fromCwd({ agentId: agent, sessionId: s.id, sourcePath: s.path, sourceProfile: s.root, workspacePath: meta?.cwd,
          title: meta?.title || titleCandidateFromUserText(data?.first) || s.id, createdAt: data?.created ?? updated, updatedAt: updated,
          sizeBytes: data?.size ?? Number(file.size), estimatedTurns: data?.users, bodyAvailable: !!data?.users,
          parentSessionId: parent, relation: parent ? 'subagent' : undefined },
        meta?.uri ? localProject(agent, 'native', JSON.stringify([s.root, meta.uri]), null, meta.uri) :
          localProject(agent, 'fallback', s.root, null, basename(s.root)));
        sessions.push(meta?.uri ? { ...item, projectSource: 'native',
          project: localProject(agent, 'native', JSON.stringify([s.root, meta.uri]), meta.cwd ?? null, meta.cwd ? undefined : meta.uri) } : item);
      } catch { warning = `A ${this.displayName} transcript could not be read safely.`; }
    }
    return { sessions, warning: [warning, encrypted ? `部分 ${this.displayName} 会话仅有加密记录，暂无可读正文。` : undefined].filter(Boolean).join(' ') || undefined };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, prior = groups.get(p.id);
      groups.set(p.id, { agentId: this.id, id: p.id, path: p.path ?? '', displayName: p.displayName,
        sourceRoot: s.sourceProfile!, sourceRoots: roots, existsOnDisk: !!p.path && (prior?.existsOnDisk ?? await isDirectory(p.path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(s.updatedAt, prior?.lastActiveAt ?? 0) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }
  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }
  async readSession(ref: ExternalSessionRef) {
    const agent = this.id, s = isAbsolute(ref.sourcePath) ? antigravityPath(ref.sourcePath) : undefined;
    if (!s || !this.owns(s) || ref.agentId !== agent || ref.sessionId !== s.id || (ref.sourceProfile !== undefined && ref.sourceProfile !== s.root)) {
      fail('invalid', 'Invalid Antigravity session reference');
    }
    if (s.kind === 'encrypted') fail('missing', 'Antigravity encrypted data is not an importable transcript');
    if ((await preferredAntigravitySource(s)).path !== s.path) fail('conflict', 'A higher priority Antigravity source exists; refresh the source list');
    const meta = (await catalog(s.root, s.id)).get(s.id);
    if (ref.workspacePath !== undefined && ref.workspacePath !== meta?.cwd) fail('conflict', 'Antigravity workspace changed; refresh the source list');
    const data = await load(s);
    if (!data?.users) fail('missing', 'No readable user turns in the Antigravity source');
    const current = (await catalog(s.root, s.id)).get(s.id);
    if (JSON.stringify(meta) !== JSON.stringify(current) || (await preferredAntigravitySource(s)).path !== s.path) {
      fail('conflict', 'Antigravity source changed; preview again');
    }
    const session = await sessionFromRecords({ agent, id: s.id, path: s.path, cwd: meta?.cwd,
      title: meta?.title || titleCandidateFromUserText(data.first) || s.id, created: data.created, updated: data.updated,
      rows: data.rows, sourceHash: createHash('sha256').update(JSON.stringify([s.kind, s.id, data.hash, meta])).digest('hex'),
      warnings: [note, ...(data.sourceNote ? [data.sourceNote] : []),
        ...(data.omitted ? [`${data.omitted} non-public or unsupported Antigravity records were omitted.`] : [])] });
    const parent = meta?.parent ?? data.parent;
    return { ...session, droppedThinkingCount: data.thinking, parentSessionId: parent,
      relation: parent ? 'subagent' as const : undefined };
  }
}
