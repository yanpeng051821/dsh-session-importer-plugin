import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { extractChangedFiles, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, ImporterError, type CanonicalCompaction, type CanonicalContextMessage, type CanonicalSession, type CanonicalStep,
  type CanonicalTurn, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { scanFxV2 } from './fx-v2.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const agent = 'fx', journal = 'events.jsonl', MiB = 1024 * 1024;
const note = 'fx v1 conversation journal. Native provider state, permissions and unverified artifacts are not imported.';
const v2Journal = 'log.jsonl';
const v2Note = 'fx v2 checksummed journal. Only closed public turns and verified context are imported.';
const id = (s: unknown): s is string => typeof s === 'string' && /^[A-Za-z0-9._-]{1,255}$/.test(s) &&
  s !== '.' && s !== '..' && s.toLowerCase() !== 'v2';
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const label = (s: unknown): s is string => typeof s === 'string' && !!s.trim() && !s.includes('\0');
const title = (s: unknown) => typeof s === 'string' ? titleCandidateFromUserText(s) : undefined;
const cwd = (s: unknown) => label(s) && isAbsolute(s) ? normalize(s) : undefined;
const integer = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isV2 = (p: string) => basename(p) === v2Journal && basename(dirname(dirname(p))).toLowerCase() === 'v2';
export const isFxTranscript = (p: string) => id(basename(dirname(p))) &&
  (isV2(p) || basename(p) === journal && basename(dirname(dirname(p))).toLowerCase() !== 'v2');
const stat = (p: string) => lstat(p, { bigint: true }).catch(error => {
  if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  return undefined;
});
type Info = NonNullable<Awaited<ReturnType<typeof stat>>>;
const revision = (s?: Info) => s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

function member(path: string) {
  const folder = dirname(path), profile = dirname(folder), sessionId = basename(folder);
  return { folder, profile: isV2(path) ? dirname(profile) : profile, sessionId };
}

async function* sources(roots: readonly string[]) {
  const seen = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    const info = await stat(root), nested = join(root, 'sessions');
    const base = info?.isDirectory() && (await stat(nested))?.isDirectory() ? nested : root;
    const paths: string[] = [];
    if (info?.isFile()) paths.push(root);
    else if (basename(dirname(base)).toLowerCase() === 'v2') paths.push(join(base, v2Journal));
    else if ((await stat(join(base, 'session.json')))?.isFile()) paths.push(join(base, journal));
    else if (info?.isDirectory()) {
      const v2 = basename(base).toLowerCase() === 'v2';
      for (const entry of await readdir(base, { withFileTypes: true })) {
        if (entry.name.toLowerCase() === 'v2' && entry.isDirectory() && !v2) {
          const next = join(base, entry.name);
          for (const child of await readdir(next, { withFileTypes: true })) {
            if (child.isDirectory() && id(child.name)) paths.push(join(next, child.name, v2Journal));
          }
        } else if (entry.isDirectory() && id(entry.name)) paths.push(join(base, entry.name, v2 ? v2Journal : journal));
      }
    }
    for (const path of paths) if (!seen.has(path) && isFxTranscript(path) && (await stat(path))?.isFile() &&
        await realpath(path) === path && (isV2(path) || (await stat(join(dirname(path), 'session.json')))?.isFile())) {
      seen.add(path);
      yield path;
    }
  }
}

async function assertV1(path: string) {
  const { folder, profile, sessionId } = member(path);
  if (basename(profile).toLowerCase() === 'v2' || await stat(join(profile, 'v2', sessionId)) ||
      await stat(join(folder, 'authority.pending.json'))) fail('invalid', 'fx session is in v2 or has a pending storage migration');
  const authority = join(folder, 'authority.json');
  if (await stat(authority)) {
    const marker = await readSmall(authority, createHash('sha256'));
    if (marker?.schema_version !== 1 || marker.storage_format !== 'event_log_v1' || marker.session_id !== sessionId) {
      fail('invalid', 'Unsupported fx journal authority');
    }
  }
}

async function readSmall(path: string, hash: ReturnType<typeof createHash>) {
  const before = await stat(path);
  if (!before) return;
  if (!before.isFile() || before.size > 65_536n || await realpath(path) !== path) fail('invalid', 'Invalid fx metadata file');
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (revision(await fd.stat({ bigint: true })) !== revision(before)) fail('conflict', 'fx metadata changed');
    const buffer = Buffer.alloc(Number(before.size) + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await fd.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (BigInt(length) !== before.size || revision(await stat(path)) !== revision(before)) fail('conflict', 'fx metadata changed');
    const bytes = buffer.subarray(0, length), body: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!object(body)) fail('invalid', 'Invalid fx metadata');
    hash.update(String(length)).update(':').update(bytes);
    return body;
  } finally { await fd.close(); }
}

async function toolArtifact(folder: string, d: Record<string, unknown>, preview: string) {
  if (typeof d.artifact_ref !== 'string' || !/^[A-Za-z0-9._-]{1,251}\.txt$/.test(d.artifact_ref) ||
      !integer(d.stored_bytes) || d.stored_bytes <= Buffer.byteLength(preview) || d.stored_bytes > 16 * MiB) return;
  const path = join(folder, 'tool-results', d.artifact_ref), before = await stat(path);
  if (!before?.isFile() || before.size !== BigInt(d.stored_bytes) || await realpath(path) !== path) return;
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (revision(await fd.stat({ bigint: true })) !== revision(before)) fail('conflict', 'fx tool result changed');
    const bytes = Buffer.alloc(d.stored_bytes);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await fd.read(bytes, size, bytes.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size !== bytes.length || revision(await stat(path)) !== revision(before) || await realpath(path) !== path) {
      fail('conflict', 'fx tool result changed');
    }
    try { return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), path, written: revision(before) }; }
    catch { /* Fall back to the saved preview for non-text artifacts. */ }
  } finally { await fd.close(); }
}

function project(folder: string) {
  const turns: CanonicalTurn[] = [], compactions: CanonicalCompaction[] = [], changedFiles = new Set<string>();
  const commands = new Map<string, { step: CanonicalStep; index: number }>();
  const seenCalls = new Set<string>(), closed = new Set<number>();
  const window: { seq: number; message: CanonicalContextMessage }[] = [];
  const artifacts = new Map<string, string>();
  let turn: CanonicalTurn | undefined, batch: CanonicalStep | undefined;
  let sourceOpen = false, bytes = 0, dropped = 0, lastUnsafe = 0;
  let checkpoint: { summary: string; through: number } | undefined, lastCoverage = 0;
  function charge(text: string) {
    bytes += Buffer.byteLength(text);
    if (bytes > 64 * MiB) fail('too-large', 'fx public history exceeds 64 MiB');
    return text;
  }
  async function add(kind: string, d: Record<string, unknown>, seq: number, timestamp: number) {
    if (kind === 'context_checkpoint') {
      const summary = charge(portableText(d.summary).trim()), through = d.covers_through_seq;
      if (summary) compactions.push({ kind: 'source-boundary', summaryText: summary, timestamp, beforeTurnIndex: turns.length });
      checkpoint = undefined;
      if (summary && integer(through) && through > 0 && through < seq && through >= lastCoverage && closed.has(through)) {
        checkpoint = { summary, through };
        lastCoverage = through;
      } else lastUnsafe = seq;
      return;
    }
    if (kind === 'user') {
      if (sourceOpen) fail('invalid', 'fx user event starts before the previous turn closes');
      sourceOpen = true;
      commands.clear();
      seenCalls.clear();
    } else if (!sourceOpen) {
      fail('invalid', 'fx event is outside a source turn');
    }
    if (kind === 'user' || kind === 'steering') {
      if (typeof d.text !== 'string') fail('invalid', 'Invalid fx user input');
      if (kind === 'steering' && d.text === 'Resuming from unexpected session interruption.') { dropped++; return; }
      if (commands.size) { lastUnsafe = seq; dropped++; return; }
      const text = charge(portableText(d.text).trim());
      batch = undefined;
      if (text) {
        turn = { index: turns.length, timestamp, userText: text, steps: [] };
        turns.push(turn);
        window.push({ seq, message: { role: 'user', text } });
      } else if (kind === 'user') turn = undefined;
      return;
    }
    if (kind === 'turn_completed' || kind === 'interrupted') {
      if (kind === 'interrupted') {
        const text = charge(portableText(d.partial_text).trim());
        if (turn && text) {
          turn.steps.push({ assistantText: text, toolCalls: [], droppedThinkingCount: 0 });
          window.push({ seq, message: { role: 'assistant', text } });
        }
        lastUnsafe = seq;
      }
      if (commands.size) lastUnsafe = seq;
      else closed.add(seq);
      commands.clear();
      batch = undefined;
      turn = undefined;
      sourceOpen = false;
      return;
    }
    if (!turn) return;
    if (kind === 'assistant') {
      if (typeof d.text !== 'string') fail('invalid', 'Invalid fx assistant event');
      const text = charge(portableText(d.text).trim());
      if (text) {
        turn.steps.push({ assistantText: text, toolCalls: [], droppedThinkingCount: 0 });
        window.push({ seq, message: { role: 'assistant', text } });
      }
      batch = undefined;
    } else if (kind === 'tool_call') {
      if (!label(d.call_id) || !label(d.tool_name) || typeof d.arguments_json !== 'string') fail('invalid', 'Invalid fx tool call');
      if (d.argument_integrity !== undefined && d.argument_integrity !== 'valid' ||
          d.final_identity !== undefined && d.final_identity !== 'valid') { lastUnsafe = seq; dropped++; return; }
      let args: unknown;
      try { args = JSON.parse(d.arguments_json); } catch { fail('invalid', 'Invalid fx tool arguments'); }
      if (!object(args) || seenCalls.has(d.call_id)) fail('invalid', 'Invalid or duplicate fx tool call');
      seenCalls.add(d.call_id);
      const call = { callId: d.call_id, name: d.tool_name, argumentsJson: charge(JSON.stringify(args)) };
      if (!batch) {
        batch = { assistantText: '', toolCalls: [], droppedThinkingCount: 0 };
        turn.steps.push(batch);
        window.push({ seq, message: { role: 'assistant', text: '', calls: batch.toolCalls } });
      }
      commands.set(call.callId, { step: batch, index: batch.toolCalls.length });
      batch.toolCalls.push(call);
      for (const path of extractChangedFiles(call.name, call.argumentsJson)) changedFiles.add(path);
    } else if (kind === 'tool_result') {
      const link = label(d.call_id) ? commands.get(d.call_id) : undefined, call = link?.step.toolCalls[link.index];
      if (!link || !call || d.tool_name !== call.name) { lastUnsafe = seq; dropped++; return; }
      commands.delete(call.callId);
      batch = undefined;
      if (d.status !== 'success' && d.status !== 'failure') { lastUnsafe = seq; return; }
      const preview = typeof d.preview === 'string' ? d.preview : '';
      const stored = await toolArtifact(folder, d, preview);
      if (stored?.written) {
        if (artifacts.has(stored.path) && artifacts.get(stored.path) !== stored.written) fail('conflict', 'fx tool result changed');
        artifacts.set(stored.path, stored.written);
      }
      if (!stored && typeof d.preview !== 'string') { lastUnsafe = seq; return; }
      if (d.completeness != null && d.completeness !== 'complete' ||
          !stored && integer(d.stored_bytes) && d.stored_bytes > Buffer.byteLength(preview)) lastUnsafe = seq;
      const text = charge(portableText(stored?.text ?? preview)), isError = d.status === 'failure';
      link.step.toolCalls[link.index] = { ...call, resultText: text, isError };
      window.push({ seq, message: { role: 'tool', callId: call.callId, text, isError } });
    }
  }
  async function finish() {
    for (const [path, written] of artifacts) {
      if (revision(await stat(path)) !== written || await realpath(path) !== path) fail('conflict', 'fx tool result changed');
    }
    const activeContext = checkpoint && checkpoint.through >= lastUnsafe && !sourceOpen ? portableSnapshot([
      { role: 'user', text: `[Source fx context summary]\n${checkpoint.summary}` },
      ...window.filter(row => row.seq > checkpoint!.through).map(row => row.message),
    ], 0, 'native-resume') : undefined;
    return { turns, compactions, changedFiles: [...changedFiles], droppedThinkingCount: 0,
      droppedSystemInjections: dropped, activeContext };
  }
  return { add, finish };
}

type Projection = Awaited<ReturnType<ReturnType<typeof project>['finish']>>;
function hashOutputs(hash: ReturnType<typeof createHash>, projection: Projection | undefined) {
  hash.update('\0projected-output\0');
  for (const turn of projection?.turns ?? []) for (const step of turn.steps) {
    for (const call of step.toolCalls) hash.update(JSON.stringify([call.callId, call.resultText ?? null]));
  }
  return hash.digest('hex');
}

async function readV2(path: string, catalog: boolean) {
  const { folder, profile, sessionId } = member(path), before = await stat(path);
  if (!before?.isFile() || await realpath(path) !== path) fail('invalid', 'fx v2 log must be a regular non-linked file');
  const hash = createHash('sha256').update('fx-v2\0'), builder = catalog ? undefined : project(folder);
  const scanned = await scanFxV2(path, folder, sessionId, hash, builder?.add);
  const projection = await builder?.finish();
  if (revision(before) !== revision(await stat(path)) || await realpath(path) !== path) fail('conflict', 'fx v2 source changed');
  const workspacePath = cwd(scanned.workspace), original = cwd(scanned.created.workspace) ?? workspacePath;
  const projectInfo = localProject(agent, original ? 'cwd' : 'fallback', JSON.stringify([profile, original ?? null]), original ?? null,
    original ? undefined : 'fx');
  const fork = object(scanned.created.forked_from) ? scanned.created.forked_from.id : undefined;
  const child = scanned.created.role === 'child';
  const parent = child ? scanned.created.parent : fork;
  const info = { agentId: agent, sourcePath: path, sourceProfile: profile, sessionId, workspacePath,
    title: title(scanned.title) ?? title(scanned.first) ?? sessionId, createdAt: scanned.created.ts as number,
    updatedAt: scanned.updatedAt, sizeBytes: Number(before.size), bodyAvailable: !!scanned.first, archived: false,
    project: projectInfo, projectSource: projectInfo.projectSource, parentSessionId: id(parent) && parent !== sessionId ? parent : undefined,
    relation: child ? 'subagent' : id(fork) && fork !== sessionId ? 'fork' : undefined } satisfies DiscoveredSession;
  return { info, history: projection && { ...projection, activeContext: scanned.unsafeWindow ? undefined : projection.activeContext },
    sourceHash: hashOutputs(hash, projection) };
}

async function read(path: string, catalog = false) {
  if (isV2(path)) return readV2(path, catalog);
  const { folder, profile, sessionId } = member(path);
  const before = await stat(path);
  if (!before?.isFile() || await realpath(path) !== path) fail('invalid', 'fx journal must be a regular non-linked file');
  await assertV1(path);
  const parts = [join(folder, 'session.json'), join(folder, 'subagent', 'owner.json'), join(folder, 'authority.json')];
  const stamps = await Promise.all(parts.map(p => stat(p).then(revision)));
  const hash = createHash('sha256').update('fx-v1\0');
  const meta = await readSmall(parts[0]!, hash), owner = await readSmall(parts[1]!, hash);
  if (!meta || meta.schema_version !== 4 || meta.id !== sessionId) fail('invalid', 'Unsupported fx metadata or mismatched session ID');
  const workspacePath = cwd(meta.workspace_root), projectPath = cwd(meta.origin_workspace_root) ?? workspacePath;
  const projectInfo = localProject(agent, projectPath ? 'cwd' : 'fallback', JSON.stringify([profile, projectPath ?? null]),
    projectPath ?? null, projectPath ? undefined : 'fx');
  const parent = owner?.schema_version === 1 && id(owner.parent_id) && owner.parent_id !== sessionId ? owner.parent_id : undefined;
  const fallback = Number(before.mtimeNs / 1_000_000n), createdAt = integer(meta.created_at_ms) ? meta.created_at_ms : fallback;
  let updatedAt = Math.max(fallback, integer(meta.updated_at_ms) ? meta.updated_at_ms : 0);
  let first: string | undefined, seq = 0;
  const history = catalog ? undefined : project(folder), counts = { malformedLines: 0 };
  hash.update('\0events\0');
  for await (const row of rolloutJsonRows(path, hash, counts, 'fx', true)) {
    if (counts.malformedLines) fail('invalid', 'Malformed fx journal');
    if (++seq > 500_000) fail('too-large', 'fx journal exceeds the event limit');
    if (row.seq !== seq) fail('invalid', 'Invalid fx journal sequence');
    if (![1, 2, 3].includes(row.schema_version as number) || !integer(row.timestamp_ms) || !object(row.event)) fail('invalid', 'Unsupported fx event frame');
    const entries = Object.entries(row.event);
    const [kind, payload] = entries[0] ?? [];
    if (entries.length !== 1 || !kind || !object(payload) ||
        !['user', 'steering', 'assistant', 'tool_call', 'tool_result', 'context_checkpoint', 'turn_completed', 'interrupted'].includes(kind)) {
      fail('invalid', 'Unsupported fx event type');
    }
    updatedAt = Math.max(updatedAt, row.timestamp_ms);
    if (!first && kind === 'user' && typeof payload.text === 'string') first = portableText(payload.text).trim() || undefined;
    await history?.add(kind, payload, seq, row.timestamp_ms);
    if (catalog && (first || seq >= 128)) break;
  }
  if (counts.malformedLines) fail('invalid', 'Malformed fx journal');
  const projection = await history?.finish();
  await assertV1(path);
  if (revision(before) !== revision(await stat(path)) || await realpath(path) !== path ||
      (await Promise.all(parts.map(p => stat(p).then(revision)))).some((v, i) => v !== stamps[i])) {
    fail('conflict', 'fx source changed; preview again');
  }
  const info = { agentId: agent, sourcePath: path, sourceProfile: profile, sessionId, workspacePath,
    title: title(meta.title) ?? title(first) ?? sessionId, createdAt, updatedAt, sizeBytes: Number(before.size),
    bodyAvailable: !!first || catalog && seq >= 128, archived: false, project: projectInfo, projectSource: projectInfo.projectSource,
    parentSessionId: parent, relation: parent || meta.subagent_child === true ? 'subagent' : undefined } satisfies DiscoveredSession;
  return { info, history: projection, sourceHash: hashOutputs(hash, projection) };
}

export class FxAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'fx';
  readonly vendor = 'Vercel Labs';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const candidates = await resolveExistingRoots([process.env.FX_SESSIONS_DIR ?? '', process.env.FX_HOME ?? '',
      join(homedir(), '.fx/sessions'), ...overrides], true);
    const roots = [];
    for (const root of candidates) for await (const _ of sources([root])) { roots.push(root); break; }
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }
  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    try {
      for await (const path of sources(roots)) {
        try {
          if (!isV2(path) && await stat(join(member(path).profile, 'v2', member(path).sessionId))) {
            warning ??= 'Some old fx journals were skipped because a v2 copy exists.';
            continue;
          }
          sessions.push((await read(path, true)).info);
        } catch { warning ??= 'Some fx journals could not be inspected safely.'; }
      }
    } catch { warning ??= 'Some fx directories could not be inspected safely.'; }
    return { sessions, warning };
  }
  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, prior = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.path ?? '', displayName: p.displayName, sourceRoot: s.sourceProfile!,
        sourceRoots: roots, existsOnDisk: !!p.path && (prior?.existsOnDisk ?? await isDirectory(p.path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, s.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }
  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions.filter(s => s.project?.id === workspace.id)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }
  async readSession(ref: ExternalSessionRef): Promise<CanonicalSession> {
    const path = ref.sourcePath, { profile, sessionId } = member(path);
    if (ref.agentId !== agent || !isAbsolute(path) || normalize(path) !== path || !isFxTranscript(path) ||
        ref.sessionId !== sessionId || ref.sourceProfile !== undefined && ref.sourceProfile !== profile) fail('invalid', 'Invalid fx session reference');
    try {
      const { info, history, sourceHash } = await read(path);
      if (ref.workspacePath !== undefined && ref.workspacePath !== info.workspacePath) fail('conflict', 'fx workspace changed; preview again');
      if (!history?.turns.length) fail('missing', 'No readable user turns in the fx journal');
      return { ...history, sourceAgent: agent, sourcePath: path, sourceSessionId: sessionId, sourceHash, title: info.title,
        originalCwd: info.workspacePath, createdAt: info.createdAt, updatedAt: info.updatedAt,
        parentSessionId: info.parentSessionId, relation: info.relation, warnings: [isV2(path) ? v2Note : note] };
    } catch (err) {
      if (err instanceof ImporterError) throw err;
      fail('invalid', 'fx journal could not be read safely');
    }
  }
}
