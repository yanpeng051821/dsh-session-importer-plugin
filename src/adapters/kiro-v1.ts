import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { cleanTitleText, computeContentHash, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { resolveExistingRoots } from './utils.ts';

const agent = 'kiro-cli';
const note = 'Kiro v1 portable journal only; private session state is not a continuation boundary.';
const idOf = (v: unknown) => typeof v === 'string' && /^[a-z0-9][a-z0-9_-]{0,199}$/i.test(v) ? v : undefined;
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const stat = (path: string) => lstat(path, { bigint: true }).catch(error => {
  if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  return undefined;
});
const stamp = (s: Awaited<ReturnType<typeof stat>>) => s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
export const isKiroV1Journal = (path: string) => path.endsWith('.jsonl') && !!idOf(basename(path, '.jsonl'));
const inStore = (dir: string) => basename(dir) === 'cli' && basename(dirname(dir)) === 'sessions';
const metadataPath = (path: string) => path.slice(0, -1);

async function metadata(path: string) {
  const before = await stat(path);
  if (!before) return;
  if (!before.isFile() || before.size > 16n * 1024n * 1024n || await realpath(path) !== path) {
    fail('invalid', 'Kiro v1 metadata is not a bounded regular file');
  }
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const revision = stamp(before);
    if (revision !== stamp(await fd.stat({ bigint: true }))) fail('conflict', 'Kiro v1 metadata changed');
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) fail('conflict', 'Kiro v1 metadata changed');
      offset += bytesRead;
    }
    if (stamp(await stat(path)) !== revision || stamp(await fd.stat({ bigint: true })) !== revision) fail('conflict', 'Kiro v1 metadata changed');
    let meta: unknown;
    try { meta = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { fail('invalid', 'Invalid Kiro v1 metadata JSON'); }
    if (!object(meta)) fail('invalid', 'Invalid Kiro v1 metadata');
    const id = basename(path, '.json');
    if (meta.session_id !== undefined && meta.session_id !== id) fail('conflict', 'Kiro journal metadata names another session');
    const parent = idOf(meta.parent_session_id);
    if (parent === id) fail('invalid', 'Kiro session is its own parent');
    const cwd = typeof meta.cwd === 'string' && isAbsolute(meta.cwd) && !meta.cwd.includes('\0') ? normalize(meta.cwd) : undefined;
    return { id: meta.session_id, title: typeof meta.title === 'string' ? truncateTitle(cleanTitleText(meta.title)) : '',
      cwd, parent, subagent: meta.session_created_reason === 'subagent', created: normalizeTimestamp(meta.created_at, 0),
      updated: normalizeTimestamp(meta.updated_at, 0) };
  } finally { await fd.close(); }
}

function resultText(value: unknown) {
  if (!Array.isArray(value)) return;
  const parts = value.flatMap(part => {
    if (part?.kind === 'text' && typeof part.data === 'string') return [part.data];
    if (part?.kind !== 'json' || !object(part.data)) return [];
    // Public process streams are typed in the journal; do not serialize opaque results.
    const streams = [part.data.stdout, part.data.stderr].filter((v): v is string => typeof v === 'string');
    return streams.length ? [streams.filter(Boolean).join('\n')] : [];
  });
  return parts.length || !value.length ? parts.join('\n') : undefined;
}

async function journal(path: string, keep: boolean) {
  const before = await stat(path);
  if (!before) return;
  if (!before.isFile() || await realpath(path) !== path) fail('invalid', 'Kiro v1 journal must be a regular file');
  if (before.size > 512n * 1024n * 1024n) fail('too-large', 'Kiro v1 journal exceeds its scan limit');
  const hash = createHash('sha256'), counts = { malformedLines: 0, unterminatedMalformedLine: false };
  const rows: RecordData[] = [], seen = new Set<string>();
  let first = '', turns = 0, count = 0, bytes = 0, dropped = 0, skipped = 0, created = 0, updated = 0;
  for await (const row of rolloutJsonRows(path, hash, counts, 'Kiro v1', true)) {
    if (counts.malformedLines) fail('invalid', 'Malformed Kiro v1 record before the end');
    if (++count > 250_000) fail('too-large', 'Kiro v1 journal exceeds its record limit');
    if (row.version !== 'v1' || typeof row.kind !== 'string' || !object(row.data)) fail('invalid', 'Unsupported Kiro journal version or envelope');
    const data = row.data, messageId = data.message_id;
    if (messageId !== undefined) {
      if (!idOf(messageId) || seen.has(messageId)) fail('invalid', 'Invalid or duplicate Kiro v1 message identity');
      seen.add(messageId);
    }
    const role = row.kind === 'Prompt' ? 'user' : row.kind === 'AssistantMessage' ? 'assistant' : row.kind === 'ToolResults' ? 'tool' : undefined;
    if (!role) { skipped++; continue; }
    if (!Array.isArray(data.content)) fail('invalid', 'Kiro v1 journal message is missing content');
    const timestamp = normalizeTimestamp(data.meta?.timestamp, 0), content: RecordData[] = [];
    if (timestamp) { created ||= timestamp; updated = Math.max(updated, timestamp); }
    for (const part of data.content) {
      if (part?.kind === 'thinking') { dropped++; continue; }
      if (role !== 'tool' && part?.kind === 'text' && typeof part.data === 'string') {
        const text = portableText(part.data);
        if (text.trim()) content.push({ type: 'text', text });
      } else if (role === 'assistant' && part?.kind === 'toolUse' && typeof part.data?.toolUseId === 'string' &&
        part.data.toolUseId && typeof part.data.name === 'string' && part.data.name && object(part.data.input)) {
        content.push({ type: 'tool_use', id: part.data.toolUseId, name: part.data.name, input: part.data.input });
      } else if (role === 'tool' && part?.kind === 'toolResult' && typeof part.data?.toolUseId === 'string' && part.data.toolUseId) {
        const status = String(part.data.status ?? '').toLowerCase();
        const output = resultText(part.data.content);
        if (output === undefined || !['success', 'error'].includes(status)) continue;
        content.push({ type: 'tool_result', tool_use_id: part.data.toolUseId, content: output, is_error: status === 'error' });
      }
    }
    if (role === 'user') {
      const prompt = portableText(content);
      if (!prompt.trim()) continue;
      turns++;
      first ||= titleCandidateFromUserText(prompt) ?? '';
    }
    if (!content.length) continue;
    const projected = { role, content, timestamp: timestamp || undefined };
    bytes += Buffer.byteLength(JSON.stringify(projected));
    if (bytes > 64 * 1024 * 1024) fail('too-large', 'Kiro v1 public history exceeds its projection limit');
    if (keep) rows.push(projected);
  }
  if (counts.malformedLines && (counts.malformedLines !== 1 || !counts.unterminatedMalformedLine || !count)) fail('invalid', 'Malformed Kiro v1 journal');
  if (stamp(await stat(path)) !== stamp(before)) fail('conflict', 'Kiro v1 journal changed; preview again');
  return { hash: hash.digest('hex'), count, first, turns, rows, dropped, skipped, partial: counts.malformedLines > 0,
    created: created || Math.floor(Number(before.birthtimeMs)), updated: Math.max(updated, Math.floor(Number(before.mtimeMs))),
    size: Number(before.size) };
}

function describe(path: string, meta: Awaited<ReturnType<typeof metadata>>, body: Awaited<ReturnType<typeof journal>>): DiscoveredSession {
  const id = basename(path, '.jsonl'), profile = dirname(path), cwd = meta?.cwd;
  const project = localProject(agent, cwd ? 'cwd' : 'fallback', JSON.stringify([profile, cwd ?? null]), cwd ?? null,
    cwd ? undefined : 'Kiro CLI v1');
  return { agentId: agent, sessionId: id, sourcePath: path, sourceProfile: profile, workspacePath: cwd,
    title: meta?.title || body?.first || id, project, projectSource: project.projectSource,
    createdAt: meta?.created || body?.created || 0, updatedAt: meta?.updated || body?.updated || 0,
    sizeBytes: body?.size ?? 0, bodyAvailable: !!body?.turns, estimatedTurns: body?.turns ?? 0, archived: false,
    ...(meta?.parent ? { parentSessionId: meta.parent, relation: meta.subagent ? 'subagent' : 'child' } : {}) };
}

export async function discoverKiroV1(roots: readonly string[]) {
  const paths = new Set<string>(), sessions: DiscoveredSession[] = [];
  let warning: string | undefined;
  for (const root of await resolveExistingRoots(roots, true)) {
    const s = await stat(root);
    if (s?.isFile() && isKiroV1Journal(root)) { paths.add(root); continue; }
    if (!s?.isDirectory()) continue;
    const dir = inStore(root) ? root : basename(root) === 'sessions' ? join(root, 'cli') : join(root, 'sessions', 'cli');
    if (!(await stat(dir))?.isDirectory() || await realpath(dir) !== dir) continue;
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (!e.isFile()) continue;
      const path = join(dir, e.name);
      if (isKiroV1Journal(path)) paths.add(path);
      else if (e.name.endsWith('.json') && idOf(basename(e.name, '.json'))) paths.add(`${path}l`);
    }
  }
  for (const path of paths) try {
    const meta = await metadata(metadataPath(path));
    const body = await journal(path, false).catch(() => {
      warning ??= 'A candidate Kiro v1 journal could not be verified.';
      return undefined;
    });
    if (body?.count || meta?.id) sessions.push(describe(path, meta, body));
  } catch { warning ??= 'A candidate Kiro v1 session could not be verified.'; }
  return { sessions, warning };
}

export async function readKiroV1(ref: ExternalSessionRef) {
  const path = ref.sourcePath, metaPath = metadataPath(path);
  if (ref.agentId !== agent || !isAbsolute(path) || normalize(path) !== path || !isKiroV1Journal(path) ||
    ref.sessionId !== basename(path, '.jsonl') || ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(path)) {
    fail('conflict', 'Kiro v1 source identity changed');
  }
  const guards = [path, metaPath], before = await Promise.all(guards.map(p => stat(p).then(stamp)));
  const [meta, body] = await Promise.all([metadata(metaPath), journal(path, true)]);
  if (!body?.turns) fail('missing', 'Kiro v1 session has no readable public prompts');
  const s = describe(path, meta, body);
  if (ref.workspacePath !== undefined && ref.workspacePath !== s.workspacePath ||
    (await Promise.all(guards.map(p => stat(p).then(stamp)))).some((value, i) => value !== before[i])) {
    fail('conflict', 'Kiro v1 source changed; preview again');
  }
  const warnings = [note];
  if (body.partial) warnings.push('Kiro v1 has an unfinished final record; only the observed prefix is available.');
  if (body.skipped) warnings.push(`${body.skipped} unsupported Kiro v1 record kinds were omitted.`);
  const canonical = await sessionFromRecords({ agent, id: s.sessionId, path, cwd: s.workspacePath, title: s.title,
    created: s.createdAt, updated: s.updatedAt, rows: body.rows, sourceHash: computeContentHash(JSON.stringify([body.hash, meta])), warnings });
  return { ...canonical, droppedThinkingCount: body.dropped, ...(s.parentSessionId ? { parentSessionId: s.parentSessionId, relation: s.relation } : {}) };
}
