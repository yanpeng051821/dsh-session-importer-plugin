import { createHash } from 'node:crypto';
import { basename, dirname } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, type CanonicalCompaction } from '../ir/types.ts';
import type { RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';

export const mateKey = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(v);
export const mateObject = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
export const isMateCli = (path: string) => path.endsWith('.jsonl') && mateKey(basename(path, '.jsonl')) &&
  !basename(path).startsWith('agent-') && basename(dirname(path)) !== 'subagents' && basename(path) !== 'sessions-index.jsonl';
const body = (value: unknown) => {
  const s = portableText(value);
  return /^\s*<(?:system-reminder|local-command-(?:caveat|stdout)|command-name)\b/i.test(s) ? '' : s;
};

type Entry = { id?: string; parent?: string | null; role: 'user' | 'assistant' | 'summary' | 'marker';
  stamp: number; text: string; blocks: RecordData[]; snapshot?: string };

export async function mateCli(path: string, fallback: number) {
  const id = basename(path, '.jsonl'), hash = createHash('sha256').update('icodemate-cli-v1\0');
  const counts = { malformedLines: 0 }, entries: Entry[] = [], mediaTypes = ['image', 'document'];
  let created = 0, cwd: unknown, bytes = 0;
  let custom: string | undefined, generated: string | undefined, name: string | undefined, rename: string | undefined;
  for await (const row of rolloutJsonRows(path, hash, counts, 'iCodeMate CLI', true) as AsyncIterable<RecordData>) {
    if (row.isSidechain === true) continue;
    if (row.sessionId != null && row.sessionId !== id) fail('conflict', 'iCodeMate CLI identity differs from filename');
    if (row.type === 'custom-title') custom = titleCandidateFromUserText(row.customTitle) ?? custom;
    if (row.type === 'ai-title') generated = titleCandidateFromUserText(row.aiTitle) ?? generated;
    name = titleCandidateFromUserText(row.sessionName) ?? name;
    if (row.type === 'system' && typeof row.content === 'string') {
      const m = /^<command-name>\/rename<\/command-name>\s*<command-args>([^<]+)<\/command-args>/.exec(row.content);
      if (m) rename = titleCandidateFromUserText(m[1]) ?? rename;
    }
    const include = row.type === 'user' || row.type === 'assistant' || row.isCompactSummary === true ||
      row.subtype === 'compact_boundary';
    if (!include) continue;
    if (entries.length >= 250_000) fail('too-large', 'iCodeMate CLI history exceeds its record limit');
    const stamp = normalizeTimestamp(row.timestamp, fallback);
    created ||= stamp;
    cwd ??= row.cwd;
    const role = row.isCompactSummary === true ? 'summary' : row.type === 'user' || row.type === 'assistant' ? row.type : 'marker';
    const raw = row.message?.content ?? row.content, blocks: RecordData[] = [];
    const text = row.isMeta === true || row.isVisibleInTranscriptOnly === true && role !== 'summary' ? '' :
      body(Array.isArray(raw) ? raw.filter(p => p?.type === 'text' && !/^\s*<system-reminder\b/i.test(p.text ?? '')) : raw);
    if (!row.isMeta && !row.isVisibleInTranscriptOnly && Array.isArray(raw)) {
      for (const part of raw) {
        if (!mateObject(part) || mediaTypes.includes(part.type)) continue;
        if (role === 'assistant' && part.type === 'tool_use' && mateKey(part.id) && typeof part.name === 'string' && mateObject(part.input)) {
          blocks.push({ type: 'tool_use', id: part.id, name: part.name, input: part.input });
        } else if (role === 'user' && part.type === 'tool_result' && mateKey(part.tool_use_id)) {
          blocks.push({ type: 'tool_result', tool_use_id: part.tool_use_id, content: body(part.content), is_error: part.is_error === true });
        } else if (role === 'assistant' && ['thinking', 'redacted_thinking'].includes(part.type)) blocks.push({ type: 'thinking' });
      }
    }
    bytes += Buffer.byteLength(text) + Buffer.byteLength(JSON.stringify(blocks));
    if (bytes > 64 * 1024 * 1024) fail('too-large', 'iCodeMate CLI public history exceeds 64 MiB');
    if (!row.uuid && !row.parentUuid && !text && !blocks.length && role === 'user' && row.sessionName) continue;
    entries.push({ id: mateKey(row.uuid) ? row.uuid : undefined, parent: row.parentUuid === '' ? null : row.parentUuid,
      role, text, blocks, stamp, snapshot: role === 'assistant' && mateKey(row.message?.id) ? row.message.id : undefined });
  }
  if (counts.malformedLines) fail('invalid', 'Malformed iCodeMate CLI JSONL');
  const index = new Map<string, Entry>(), parents = new Set<string>();
  for (const entry of entries) {
    if (entry.parent != null) {
      if (!mateKey(entry.parent) || !index.has(entry.parent)) fail('invalid', 'Unverified iCodeMate CLI parent chain');
      parents.add(entry.parent);
    }
    if (entry.id) {
      if (index.has(entry.id)) fail('invalid', 'Duplicate iCodeMate CLI record identity');
      index.set(entry.id, entry);
    }
  }
  const linked = parents.size > 0;
  if (linked && entries.some((e, i) => !e.id || e.parent == null && i > 0)) {
    fail('invalid', 'Disconnected iCodeMate CLI history');
  }
  const leaves = linked ? entries.filter(e => !parents.has(e.id!)) : [];
  if (leaves.length > 128) fail('too-large', 'Too many iCodeMate CLI branches');
  const pathTo = (leaf: Entry) => {
    const chain = [leaf];
    for (let n = leaf; n.parent != null;) { n = index.get(n.parent)!; chain.push(n); }
    return chain.reverse();
  };
  const branches = leaves.length > 1 ? leaves.map(leaf => ({ key: `${id}:${leaf.id}`, history: pathTo(leaf) })) :
    [{ key: id, history: linked && leaves[0] ? pathTo(leaves[0]) : entries }];
  return { id, branches, hash: hash.digest('hex'), cwd, created: created || fallback, title: custom ?? generated ?? name ?? rename };
}

export function mateCliRecords(history: Entry[]) {
  const rows: RecordData[] = [], compactions: CanonicalCompaction[] = [], calls = new Set<string>(), waiting = new Set<string>();
  let users = 0, lastSnapshot: string | undefined;
  for (const entry of history) {
    const { role, text, stamp, snapshot } = entry;
    if (role === 'marker' || role === 'summary') {
      if (role === 'summary' && text) compactions.push({ kind: 'source-boundary', beforeTurnIndex: users, timestamp: stamp, summaryText: text });
      waiting.clear(); lastSnapshot = undefined; continue;
    }
    if (role === 'user') {
      lastSnapshot = undefined;
      if (!users && !text) continue;
      const blocks = entry.blocks.filter(block => waiting.delete(block.tool_use_id));
      if (text) { blocks.push({ type: 'text', text }); users++; waiting.clear(); }
      if (blocks.length) rows.push({ role, timestamp: stamp, content: blocks });
    } else if (users) {
      const previous = rows.at(-1);
      const replaces = !!snapshot && snapshot === lastSnapshot && previous?.role === 'assistant';
      if (replaces) for (const b of previous.content) if (b.type === 'tool_use') { calls.delete(b.id); waiting.delete(b.id); }
      const blocks = entry.blocks.filter(b => {
        if (b.type !== 'tool_use') return true;
        if (calls.has(b.id)) return false;
        calls.add(b.id); waiting.add(b.id); return true;
      });
      if (text) blocks.unshift({ type: 'text', text });
      if (replaces) rows.pop();
      if (text || blocks.some(b => b.type === 'tool_use')) rows.push({ role, timestamp: stamp, content: blocks });
      lastSnapshot = snapshot;
    }
  }
  return { rows, compactions, users };
}
