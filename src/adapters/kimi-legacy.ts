import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { cleanTitleText, computeContentHash, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, ImporterError, type DiscoveredSession, type ExternalSessionRef } from '../ir/types.ts';
import { kimiActiveContext, kimiArchiveRecords } from './kimi-context.ts';
import { kimiLegacyWire, kimiWirePrompt } from './kimi-wire.ts';
import { localProject } from './local-project.ts';
import { recordText, sessionFromRecords, type RecordData } from './message-records.ts';
import { resolveExistingRoots } from './utils.ts';

const agent = 'kimi-cli';
const note = 'Legacy Kimi context. Only the current saved context supplies continuation.';
const contextFile = 'context.jsonl';
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;
const reserved = new Set(['context', 'wire']);
const validId = (value: string) => idPattern.test(value) && !reserved.has(value);
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const info = (p: string) => lstat(p, { bigint: true }).catch(error => {
  if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  return undefined;
});
const stamp = (s: Awaited<ReturnType<typeof info>>) => s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const revision = (path: string) => info(path).then(stamp);
const contextName = (p: string) => p.endsWith('.jsonl') &&
  (basename(p) === contextFile || validId(basename(p, '.jsonl')));

function location(path: string) {
  const nested = basename(path) === contextFile, dir = dirname(path);
  const project = nested ? dirname(dir) : dir, sessions = dirname(project);
  const root = basename(sessions) === 'sessions' ? dirname(sessions) : undefined;
  const id = nested ? basename(dir) : basename(path, '.jsonl');
  const profile = root ?? (nested ? project : dir);
  return { nested, dir, project, root, id, profile,
    modern: root && !nested ? join(project, id, contextFile) : undefined };
}

export const isKimiLegacyContext = (p: string) =>
  contextName(p) && (basename(p) === contextFile || !!location(p).root);

async function* contextPaths(roots: readonly string[]) {
  const found = new Set<string>();
  const entries = (p: string) => readdir(p, { withFileTypes: true }).catch(() => []);
  const addProject = async (project: string) => {
    if (!(await info(project))?.isDirectory() || await realpath(project) !== project) return;
    for (const e of await entries(project)) {
      const path = join(project, e.name);
      if (e.isDirectory() && validId(e.name) && await info(join(path, contextFile))) found.add(join(path, contextFile));
      if (e.isFile() && contextName(path) && e.name !== contextFile && !await info(join(project, basename(path, '.jsonl'), contextFile))) found.add(path);
    }
  };
  for (const root of await resolveExistingRoots(roots, true)) {
    if ((await info(root))?.isFile()) {
      if (isKimiLegacyContext(root)) {
        const loc = location(root);
        found.add(loc.modern && await info(loc.modern) ? loc.modern : root);
      }
    } else if (basename(dirname(root)) === 'sessions') await addProject(root);
    else if (basename(dirname(dirname(root))) === 'sessions') {
      const context = join(root, contextFile);
      if (await info(context)) found.add(context);
    } else {
      const sessions = basename(root) === 'sessions' ? root : join(root, 'sessions');
      if (!(await info(sessions))?.isDirectory() || await realpath(sessions) !== sessions) continue;
      for (const e of await entries(sessions)) if (e.isDirectory()) await addProject(join(sessions, e.name));
    }
  }
  yield* found;
}

async function json(path: string) {
  const before = await info(path);
  if (!before) return;
  if (!before.isFile() || before.size > 8n * 1024n * 1024n || await realpath(path) !== path) fail('invalid', 'Invalid Kimi metadata file');
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const original = stamp(before);
    if (original !== stamp(await fd.stat({ bigint: true }))) fail('conflict', 'Kimi metadata changed while reading');
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) fail('conflict', 'Kimi metadata changed while reading');
      offset += bytesRead;
    }
    if (original !== stamp(await fd.stat({ bigint: true })) || original !== await revision(path)) fail('conflict', 'Kimi metadata changed while reading');
    try {
      const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (object(value)) return value;
    } catch { /* Reports only the file format, not its contents. */ }
    fail('invalid', 'Invalid Kimi metadata JSON');
  } finally { await fd.close(); }
}

const titleOf = (v: unknown) => typeof v === 'string' ? truncateTitle(cleanTitleText(v)) : '';
const supportedRole = new Set(['user', 'assistant', 'tool', 'system', '_checkpoint', '_usage', '_system_prompt']);
const privateRoles = new Set(['system', '_system_prompt', '_checkpoint', '_usage']);
const linkBlocks = new Set(['image_url', 'video_url', 'audio_url']);
function portableRow(row: RecordData): RecordData {
  if (privateRoles.has(row.role)) return { role: row.role };
  let content: unknown = row.content;
  if (Array.isArray(content)) content = content.map((b): RecordData => {
    if (!object(b)) fail('invalid', 'Invalid Kimi content block');
    if (b.type === 'text' && !b.thought && !Object.hasOwn(b, 'thoughtSignature') && !Object.hasOwn(b, 'signature') &&
      typeof b.text === 'string') return { type: 'text', text: b.text };
    if (b.type === 'think' || b.type === 'thinking' || b.thought || Object.hasOwn(b, 'thoughtSignature') ||
      Object.hasOwn(b, 'signature')) return { type: 'think' };
    if (linkBlocks.has(b.type) || b.type === 'image') return { type: b.type === 'image' ? 'image_url' : b.type };
    if (row.role === 'assistant' && b.type === 'tool_use' && typeof b.id === 'string' && b.id &&
      typeof b.name === 'string' && b.name && object(b.input)) return { type: 'tool_use', id: b.id, name: b.name, input: b.input };
    if (row.role === 'user' && b.type === 'tool_result' && typeof b.tool_use_id === 'string' && b.tool_use_id) {
      return { type: 'tool_result', tool_use_id: b.tool_use_id,
        content: typeof b.content === 'string' ? b.content : '', is_error: b.is_error === true };
    }
    return { type: 'unsupported' };
  });
  if (typeof content !== 'string' && !Array.isArray(content)) fail('invalid', 'Invalid Kimi context message');
  const calls = row.role === 'assistant' && Array.isArray(row.tool_calls) ? row.tool_calls.map((c): RecordData => {
    if (c?.type !== 'function' || typeof c.id !== 'string' || !c.id || typeof c.function?.name !== 'string' || !c.function.name ||
      typeof c.function.arguments !== 'string') fail('invalid', 'Invalid Kimi function call');
    return { type: 'function', id: c.id, function: { name: c.function.name, arguments: c.function.arguments } };
  }) : undefined;
  if (row.role === 'assistant' && row.tool_calls != null && !calls) fail('invalid', 'Invalid Kimi function calls');
  return { role: row.role, content, timestamp: row.timestamp, ...(calls ? { tool_calls: calls } : {}),
    ...(row.role === 'tool' && typeof row.tool_call_id === 'string' ? { tool_call_id: row.tool_call_id,
      is_error: row.is_error === true, isError: row.is_error === true } : {}) };
}

async function firstWirePrompt(path: string) {
  const before = await info(path);
  if (!before?.isFile() || await realpath(path) !== path) return;
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (stamp(await fd.stat({ bigint: true })) !== stamp(before)) return;
    const limit = 256n * 1024n, bytes = Buffer.alloc(Number(before.size < limit ? before.size : limit));
    const { bytesRead } = await fd.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== bytes.length || stamp(before) !== await revision(path)) return;
    const end = before.size > limit ? Math.max(0, bytes.lastIndexOf(10)) : bytes.length;
    const lines = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end)).split('\n').filter(s => s.trim());
    for (const [i, line] of lines.entries()) {
      const row: unknown = JSON.parse(line);
      if (!object(row)) return;
      if (i === 0 && row.type === 'metadata' && /^1\.(?:[0-9]|10)$/.test(row.protocol_version)) continue;
      if (typeof row.message?.type !== 'string' || !Number.isFinite(row.timestamp)) return;
      if (row.message.type === 'TurnBegin') return kimiWirePrompt(row.message.payload?.user_input);
    }
  } finally { await fd.close(); }
}

async function inspect(path: string, catalog = false) {
  const loc = location(path), before = await info(path);
  if (!validId(loc.id) || !before?.isFile() || await realpath(path) !== path) fail('invalid', 'Invalid Kimi context file');
  if (before.size > 1024n * 1024n * 1024n) fail('too-large', 'Kimi context exceeds its scan limit');
  if (loc.modern && await info(loc.modern)) fail('conflict', 'Kimi context layout changed; refresh the local index');
  const paths = [...(loc.root ? [join(loc.root, 'kimi.json')] : []), ...(loc.nested ? [join(loc.dir, 'state.json'), join(loc.dir, 'metadata.json')] : [])];
  const revisions = await Promise.all(paths.map(revision));
  const [index, state, legacy] = await Promise.all([
    loc.root ? json(join(loc.root, 'kimi.json')) : undefined,
    loc.nested ? json(join(loc.dir, 'state.json')) : undefined,
    loc.nested ? json(join(loc.dir, 'metadata.json')) : undefined,
  ]);
  if (state?.version !== undefined && state.version !== 1) fail('invalid', 'Unsupported legacy Kimi state');
  const explicitTitle = titleOf(state?.custom_title ?? (legacy?.title === 'Untitled' ? undefined : legacy?.title));
  const wirePath = loc.nested && loc.root ? join(loc.dir, 'wire.jsonl') : undefined;
  const wireRevision = wirePath ? await revision(wirePath) : undefined;
  const wireTitle = !explicitTitle && wirePath && wireRevision
    ? titleCandidateFromUserText(await firstWirePrompt(wirePath).catch(() => undefined)) : undefined;
  const bucket = basename(loc.project);
  const candidates = (Array.isArray(index?.work_dirs) ? index.work_dirs : []).flatMap(w => {
    if (!object(w) || typeof w.path !== 'string' || !w.path || w.path.includes('\0')) return [];
    const kaos = w.kaos ?? 'local', digest = createHash('md5').update(w.path).digest('hex');
    return typeof kaos === 'string' && bucket === (kaos === 'local' ? digest : `${kaos}_${digest}`) ? [{ kaos, path: w.path }] : [];
  });
  const unique = new Map(candidates.map(v => [JSON.stringify(v), v]));
  if (unique.size > 1) fail('conflict', 'Ambiguous Kimi project mapping');
  const work = unique.values().next().value;
  const cwd = work?.kaos === 'local' && isAbsolute(work.path) ? normalize(work.path) : undefined;
  const rows: RecordData[] = [], hash = createHash('sha256'), counts = { malformedLines: 0, unterminatedMalformedLine: false };
  // The catalog probes a small prefix. Preview/import validate the entire selected source.
  let bytes = 0, created = 0, n = 0, dropped = 0, capped = false;
  for await (const row of rolloutJsonRows(path, hash, counts, 'Kimi', true)) {
    if (counts.malformedLines) fail('invalid', 'Malformed Kimi context record before the end');
    if (++n > 250_000) fail('too-large', 'Kimi context exceeds its record limit');
    if (!supportedRole.has(row.role as string)) fail('invalid', 'Unsupported Kimi context role');
    if (row.sessionId !== undefined && row.sessionId !== loc.id) fail('conflict', 'Kimi context contains a foreign session');
    const clean = portableRow(row);
    if (Array.isArray(clean.content)) dropped += clean.content.filter(b => b.type === 'think').length;
    created ||= normalizeTimestamp(clean.timestamp, 0);
    bytes += Buffer.byteLength(JSON.stringify(clean));
    if (bytes > 64 * 1024 * 1024) fail('too-large', 'Kimi public context exceeds its projection limit');
    rows.push(clean);
    if (catalog && (n >= 64 || bytes >= 256 * 1024 || row.role === 'user' &&
      kimiArchiveRecords([clean]).some(r => r.role === 'user' && recordText(r).trim()))) {
      capped = true;
      break;
    }
  }
  if (counts.malformedLines && (counts.malformedLines !== 1 || !counts.unterminatedMalformedLine || !n)) fail('invalid', 'Malformed Kimi context');
  const verify = async () => {
    if (stamp(before) !== await revision(path) || (loc.modern && await info(loc.modern)) ||
      (wirePath && !explicitTitle && wireRevision !== await revision(wirePath)) ||
      (await Promise.all(paths.map(revision))).some((s, i) => s !== revisions[i])) fail('conflict', 'Kimi context changed; preview again');
  };
  await verify();
  const archive = kimiArchiveRecords(rows);
  const prompts = archive.filter(r => r.role === 'user').map(r => recordText(r)).filter(t => !!t.trim());
  const title = explicitTitle || wireTitle || titleCandidateFromUserText(prompts[0]) || loc.id;
  const archived = state?.archived === true || legacy?.archived === true;
  const updatedAt = Math.floor(Number(before.mtimeMs));
  const project = localProject(agent, cwd ? 'cwd' : 'fallback', JSON.stringify([loc.profile, bucket, work ?? null]),
    cwd ?? null, cwd ? undefined : work?.path ?? bucket);
  const summary: DiscoveredSession = { agentId: agent, sessionId: loc.id, sourcePath: path, sourceProfile: loc.profile,
    workspacePath: cwd, title, archived, project, projectSource: project.projectSource, updatedAt,
    createdAt: created || Math.floor(Number(before.birthtimeMs)), sizeBytes: Number(before.size),
    estimatedTurns: capped ? undefined : prompts.length, bodyAvailable: prompts.length > 0 || capped };
  const sourceHash = computeContentHash(JSON.stringify([hash.digest('hex'), work, title, archived]));
  return { loc, summary, archive, rows, dropped, partial: counts.malformedLines > 0, verify, sourceHash };
}

export async function discoverKimiLegacy(roots: readonly string[]) {
  const sessions: DiscoveredSession[] = [];
  let warning: string | undefined;
  for await (const path of contextPaths(roots)) try {
    const { summary } = await inspect(path, true);
    sessions.push(summary);
  } catch { warning ??= 'A candidate Kimi context could not be verified.'; }
  return { sessions, warning };
}

async function wireArchive(path: string) {
  const before = await info(path);
  if (!before?.isFile() || before.size > 1024n * 1024n * 1024n || await realpath(path) !== path) return;
  const hash = createHash('sha256'), counts = { malformedLines: 0 };
  let bytes = 0, n = 0;
  const reader = kimiLegacyWire(text => {
    bytes += Buffer.byteLength(text);
    if (bytes > 64 * 1024 * 1024) fail('too-large', 'Kimi wire exceeds its projection limit');
    return text;
  });
  let rows: RecordData[] | undefined;
  try {
    for await (const r of rolloutJsonRows(path, hash, counts, 'Kimi wire', true)) {
      if (counts.malformedLines || ++n > 250_000 || !reader.add(r)) return;
    }
    if (!counts.malformedLines) rows = reader.finish();
  } catch (error) {
    if (error instanceof ImporterError && error.code === 'conflict') throw error;
  } finally {
    if (stamp(before) !== await revision(path)) fail('conflict', 'Kimi wire changed; preview again');
  }
  if (rows) return { rows, hash: hash.digest('hex') };
}

export async function readKimiLegacy(ref: ExternalSessionRef) {
  const path = ref.sourcePath, loc = location(path);
  if (ref.agentId !== agent || !isAbsolute(path) || normalize(path) !== path || !isKimiLegacyContext(path) ||
    ref.sessionId !== loc.id || ref.sourceProfile !== undefined && ref.sourceProfile !== loc.profile) fail('conflict', 'Kimi context identity changed');
  const read = await inspect(path), s = read.summary;
  if (ref.workspacePath !== undefined && ref.workspacePath !== s.workspacePath) fail('conflict', 'Kimi project changed');
  if (!s.bodyAvailable) fail('missing', 'Kimi context has no readable public prompts');
  const args = { agent, id: s.sessionId, path, cwd: s.workspacePath, title: s.title, created: s.createdAt, updated: s.updatedAt };
  const active = await sessionFromRecords({ ...args, rows: read.archive, sourceHash: read.sourceHash,
    warnings: read.partial ? [note, 'Kimi context has an unfinished final record; only the observed prefix is available.'] : [note] });
  const activeContext = read.partial ? undefined : kimiActiveContext(read.rows);
  const current = { ...active, droppedThinkingCount: read.dropped, ...(activeContext ? { activeContext } : {}) };
  if (!loc.root || !loc.nested || !activeContext || !active.compactions.length) return current;
  const wire = await wireArchive(join(loc.dir, 'wire.jsonl'));
  await read.verify();
  if (!wire) return current;
  const prompts = wire.rows.flatMap((r, i) => r.role === 'user' ? [{ text: r.content, index: i }] : []);
  const extra = prompts.length - active.turns.length;
  // Refuse an ambiguous join when the current window starts with a repeated prompt.
  if (extra <= 0 || active.turns.some((t, i) => t.userText !== prompts[extra + i]?.text) ||
    prompts.slice(0, extra).some(p => p.text === active.turns[0]?.userText)) return current;
  const earlier = await sessionFromRecords({ ...args, created: normalizeTimestamp(wire.rows[0]?.timestamp, args.created),
    rows: wire.rows.slice(0, prompts[extra]!.index), sourceHash: wire.hash });
  const offset = earlier.turns.length;
  return { ...current, sourceHash: computeContentHash(JSON.stringify([current.sourceHash, wire.hash])), createdAt: earlier.createdAt,
    turns: [...earlier.turns, ...current.turns.map((t, i) => ({ ...t, index: offset + i }))],
    changedFiles: [...new Set([...earlier.changedFiles, ...current.changedFiles])],
    droppedThinkingCount: current.droppedThinkingCount + earlier.droppedThinkingCount,
    droppedSystemInjections: current.droppedSystemInjections + earlier.droppedSystemInjections,
    warnings: [...current.warnings, ...earlier.warnings, 'Verified Kimi wire prompt overlap supplies earlier observed history.'],
    compactions: current.compactions.map(c => ({ ...c, beforeTurnIndex: c.beforeTurnIndex === undefined ? undefined : c.beforeTurnIndex + offset })) };
}
