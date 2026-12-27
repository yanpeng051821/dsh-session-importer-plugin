import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { checkKimiWorkMetadata, kimiWorkNativeJournal, kimiWorkText } from './kimi-work-wire.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { walkFiles } from './utils.ts';

const agent = 'kimi-cli';
const note = 'Kimi Code CLI wire records provide an observed archive, not a verified native continuation window.';
const cliKinds = new Set(['cli', 'cli/web', 'cli/rc']);
const agentId = (v: unknown): v is string => typeof v === 'string' && /^(?:main|agent-[a-zA-Z0-9_-]{1,100})$/.test(v);
const sessionId = (v: unknown): v is string => typeof v === 'string' && /^(?:session_|ses_)[a-zA-Z0-9_-]{1,120}$/.test(v);
const abs = (v: unknown): string | undefined => typeof v === 'string' && !v.includes('\0') && isAbsolute(v) ? v : undefined;

export function kimiCodeLocation(path: string) {
  if (!abs(path) || normalize(path) !== path || basename(path) !== 'wire.jsonl') return;
  const member = basename(dirname(path)), agents = dirname(dirname(path)), dir = dirname(agents);
  const session = basename(dir), workspace = basename(dirname(dir)), sessions = dirname(dirname(dir));
  if (basename(agents) !== 'agents' || basename(sessions) !== 'sessions' || !agentId(member) ||
      !sessionId(session) || !/^(?:wd_|wm_)[a-zA-Z0-9_-]{1,180}$/.test(workspace)) return;
  return { dir, session, member, workspace, profile: dirname(sessions),
    id: member === 'main' ? session : `${session}:subagent:${member}` };
}

type Location = NonNullable<ReturnType<typeof kimiCodeLocation>>;
type Info = Awaited<ReturnType<typeof fileInfo>>;
const signature = (s: Info) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

async function fileInfo(path: string) {
  const s = await lstat(path, { bigint: true });
  if (!s.isFile() || await realpath(path) !== path) fail('invalid', 'Kimi Code source must be a regular, non-linked file');
  return s;
}

async function readBytes(path: string, before: Info, limit: number, prefix = false) {
  if (!prefix && before.size > BigInt(limit)) fail('too-large', 'Kimi Code metadata exceeds the read limit');
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (signature(await fd.stat({ bigint: true })) !== signature(before)) fail('conflict', 'Kimi Code source changed; preview again');
    const bytes = Buffer.alloc(Number(before.size < BigInt(limit) ? before.size : BigInt(limit)));
    for (let i = 0; i < bytes.length;) {
      const { bytesRead } = await fd.read(bytes, i, bytes.length - i, i);
      if (!bytesRead) fail('conflict', 'Kimi Code source changed; preview again');
      i += bytesRead;
    }
    if (signature(await fileInfo(path)) !== signature(before)) fail('conflict', 'Kimi Code source changed; preview again');
    return bytes;
  } finally { await fd.close(); }
}

function decode(bytes: Buffer) { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }

function record(text: string): RecordData {
  const row: unknown = JSON.parse(text);
  if (!row || typeof row !== 'object' || Array.isArray(row)) fail('invalid', 'Invalid Kimi Code record');
  return row as RecordData;
}

async function readIndex(profile: string) {
  const path = join(profile, 'session_index.jsonl');
  const info = await fileInfo(path).catch(error => {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  });
  const rows = new Map<string, RecordData>();
  if (info) for (const line of decode(await readBytes(path, info, 16 * 1024 * 1024)).split('\n')) {
    if (!line.trim()) continue;
    const row = record(line);
    if (sessionId(row.sessionId) && (row.deleted === true || typeof row.sessionDir === 'string')) rows.set(row.sessionId, row);
  }
  return { rows, path, revision: info && signature(info) };
}

async function metadata(loc: Location, index: Awaited<ReturnType<typeof readIndex>>) {
  const path = join(loc.dir, 'state.json'), info = await fileInfo(path);
  const state = record(decode(await readBytes(path, info, 4 * 1024 * 1024)));
  if (state.id !== loc.session || state.version !== 2) fail('invalid', 'Unsupported or mismatched Kimi Code session state');
  const entry = index.rows.get(loc.session);
  if (entry?.deleted === true) fail('missing', 'Kimi Code session is deleted');
  if (entry && entry.sessionDir !== loc.dir) fail('conflict', 'Kimi Code index location differs from the selected session');
  if ([state.clientKind, entry?.clientKind].some(kind => kind !== undefined && !cliKinds.has(kind))) {
    fail('invalid', 'Kimi Code session belongs to a different client');
  }
  const member = state.agents?.[loc.member];
  if (loc.member !== 'main' && member?.type !== 'sub' || loc.member === 'main' && member?.type !== undefined && member.type !== 'main') {
    fail('invalid', 'Kimi Code agent is not registered for this session');
  }
  if (typeof member?.homedir === 'string' && member.homedir !== join(loc.dir, 'agents', loc.member)) {
    fail('conflict', 'Kimi Code agent location differs from the selected journal');
  }
  const cwd = abs(state.cwd) ?? abs(entry?.workDir);
  const projectPath = abs(entry?.projectRoot) ?? abs(entry?.workDir);
  const title = loc.member === 'main' && typeof state.title === 'string' ? titleCandidateFromUserText(state.title) : undefined;
  const parent = loc.member === 'main' ? undefined : member?.parentAgentId ?? 'main';
  if (parent && (!agentId(parent) || parent === loc.member || parent !== 'main' && state.agents?.[parent]?.type !== 'sub')) {
    fail('invalid', 'Invalid Kimi Code agent parent');
  }
  return { title, cwd, projectPath, created: state.createdAt, updated: state.updatedAt, archived: state.archived === true,
    parentId: parent === 'main' ? loc.session : parent ? `${loc.session}:subagent:${parent}` : undefined,
    path, revision: signature(info) };
}

function header(row: RecordData, loc: Location) {
  if (row.type !== 'metadata' || row.session_id !== undefined && row.session_id !== loc.session) {
    fail('invalid', 'Invalid Kimi Code wire header');
  }
  checkKimiWorkMetadata(row);
}

function checkEvent(row: RecordData, loc: Location) {
  if (row.type === 'agent.switched' || row.type === 'context.undone') fail('invalid', 'Unverified history edit in Kimi Code wire');
  if ((typeof row.type === 'string' && /^(?:turn|context)\./.test(row.type)) &&
      row.agentId !== undefined && row.agentId !== loc.member) fail('conflict', 'Kimi Code wire event belongs to a different agent');
}

export async function discoverKimiCodeCli(roots: readonly string[]) {
  const paths = new Set<string>();
  for (const root of roots) {
    if (kimiCodeLocation(root)) paths.add(root);
    else for (const path of await walkFiles(root, name => name === 'wire.jsonl', 5)) {
      if (kimiCodeLocation(path)) paths.add(path);
    }
  }
  const indexes = new Map<string, ReturnType<typeof readIndex>>();
  const sessions: DiscoveredSession[] = [];
  for (const path of paths) {
    const loc = kimiCodeLocation(path)!;
    try {
      let index = indexes.get(loc.profile);
      if (!index) { index = readIndex(loc.profile); indexes.set(loc.profile, index); }
      const s = await fileInfo(path), meta = await metadata(loc, await index);
      const bytes = await readBytes(path, s, 256 * 1024, true), cut = s.size > BigInt(bytes.length);
      const lines = decode(cut ? bytes.subarray(0, Math.max(0, bytes.lastIndexOf(10))) : bytes).split('\n').filter(line => line.trim());
      if (!lines[0]) continue;
      header(record(lines[0]), loc);
      let title: string | undefined, wireCwd: string | undefined, body = false;
      for (const line of lines.slice(1)) {
        const row = record(line);
        checkEvent(row, loc);
        if (row.type === 'config.update') wireCwd ??= abs(row.cwd);
        const text = row.type === 'turn.prompt' && (row.origin === undefined || row.origin?.kind === 'user') ? kimiWorkText(row.input) : '';
        if (text) { body = true; title ??= titleCandidateFromUserText(text); }
      }
      const project = localProject(agent, 'native', JSON.stringify([loc.profile, loc.workspace]), meta.projectPath ?? null,
        meta.projectPath ? undefined : loc.workspace);
      const updatedAt = normalizeTimestamp(meta.updated, Number(s.mtimeMs));
      sessions.push({ agentId: agent, sessionId: loc.id, sourcePath: path, sourceProfile: loc.profile,
        workspacePath: meta.cwd ?? wireCwd, title: meta.title ?? title ?? loc.id, project, projectSource: 'native',
        createdAt: normalizeTimestamp(meta.created, updatedAt), updatedAt, sizeBytes: Number(s.size),
        archived: meta.archived, bodyAvailable: body || cut, parentSessionId: meta.parentId,
        relation: meta.parentId ? 'subagent' : undefined, agentLabel: meta.parentId ? loc.member : undefined });
    } catch { /* Unverified journals are not cataloged. */ }
  }
  return sessions;
}

export async function readKimiCodeCli(ref: ExternalSessionRef, loc: Location) {
  if (ref.agentId !== agent || ref.sessionId !== loc.id || ref.sourceProfile !== undefined && ref.sourceProfile !== loc.profile) {
    fail('conflict', 'Kimi Code source identity changed; preview again');
  }
  const path = ref.sourcePath, before = await fileInfo(path), index = await readIndex(loc.profile);
  const meta = await metadata(loc, index), hash = createHash('sha256').update('kimi-code-cli-v1\0');
  const counts = { malformedLines: 0 }, journal = kimiWorkNativeJournal();
  let created: unknown, cwd: string | undefined, n = 0;
  for await (const row of rolloutJsonRows(path, hash, counts, 'Kimi Code CLI', true) as AsyncIterable<RecordData>) {
    if (++n > 1_000_000) fail('too-large', 'Kimi Code wire exceeds the record limit');
    if (n === 1) { header(row, loc); created = row.created_at; continue; }
    if (row.type === 'metadata' || typeof row.type !== 'string') fail('invalid', 'Malformed Kimi Code wire record');
    checkEvent(row, loc);
    if (row.type === 'config.update') cwd ??= abs(row.cwd);
    journal.add(row);
  }
  if (counts.malformedLines) fail('invalid', 'Malformed Kimi Code wire');
  const parsed = journal.finish();
  if (!parsed.records.some(row => row.role === 'user' && row.content)) fail('missing', 'Kimi Code wire has no readable prompt');
  cwd = meta.cwd ?? cwd;
  if (ref.workspacePath !== undefined && ref.workspacePath !== cwd) fail('conflict', 'Kimi Code workspace changed; preview again');
  const indexRevision = await fileInfo(index.path).then(signature, error => {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  });
  if (signature(before) !== signature(await fileInfo(path)) || meta.revision !== signature(await fileInfo(meta.path)) ||
      indexRevision !== index.revision) fail('conflict', 'Kimi Code source changed; preview again');
  const updated = normalizeTimestamp(meta.updated, Number(before.mtimeMs));
  const sourceHash = hash.update('\0').update(JSON.stringify([meta.title, cwd, meta.parentId, meta.created, meta.updated])).digest('hex');
  const source = await sessionFromRecords({ agent, id: loc.id, path, cwd, title: meta.title, sourceHash, updated,
    created: normalizeTimestamp(meta.created ?? created, updated), rows: parsed.records, warnings: [note] });
  return { ...source, droppedThinkingCount: source.droppedThinkingCount + parsed.thinking,
    droppedSystemInjections: source.droppedSystemInjections + parsed.omitted,
    ...(meta.parentId ? { parentSessionId: meta.parentId, rootSessionId: loc.session, relation: 'subagent' as const, agentLabel: loc.member } : {}) };
}
