import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { cleanTitleText, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, type CanonicalContextMessage, type DiscoveredSession, type ExternalSessionRef,
  type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { home } from './file-adapter.ts';
import { fromCwd, localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { isDirectory, resolveExistingRoots, walkFiles } from './utils.ts';

const id = 'omo';
const note = 'OmO Native CLI journals. Only the validated activity branch and portable context are imported.';
const record = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && !v.includes('\0');
const cwdOf = (v: unknown) => str(v) && isAbsolute(v) ? v : undefined;
export const isOmoSessionPath = (path: string) => path.endsWith('.jsonl') && !basename(path).startsWith('.');
const fileInfo = (path: string) => lstat(path, { bigint: true }).catch(error => {
  if (error?.code === 'ENOENT') return undefined;
  throw error;
});
const stamp = (v: Awaited<ReturnType<typeof fileInfo>>) => v && `${v.dev}:${v.ino}:${v.size}:${v.mtimeNs}:${v.ctimeNs}`;
const roleIsPrompt = (row: RecordData, message: RecordData) => message.role === 'user' && row.inputSource !== 'extension' &&
  message.synthetic !== true;
const privateRoles = new Set(['system', 'developer', 'custom', 'hookMessage', 'bashExecution', 'configurationUpdate']);
const metadataTypes = new Set(['thinking_level_change', 'configuration_update', 'model_change', 'model_change_rejected',
  'usage', 'custom', 'custom_message', 'context_edit', 'label', 'session_info']);
const thinkingTypes = new Set(['thinking', 'redactedThinking', 'redacted_thinking']);
const blockText = (v: unknown) => portableText(Array.isArray(v) ? v.filter(b => record(b) && b.type === 'text' &&
  b.hidden !== true && b.visible !== false) : v);

type Entry = {
  n: number; id: unknown; parent: unknown; type: string; anchor?: unknown; oldAnchor?: unknown;
  prompt?: string; editTarget?: unknown; unsafeRecovery?: boolean;
};
function branch(entries: Entry[], version: number) {
  if (version === 1) return entries;
  const byId = new Map<string, Entry>();
  for (const e of entries) {
    if (!str(e.id) || (e.parent !== null && !str(e.parent)) || byId.has(e.id)) fail('invalid', 'Invalid OmO journal entry identity');
    byId.set(e.id, e);
  }
  const path: Entry[] = [];
  let e = entries.at(-1);
  while (e) {
    path.push(e);
    if (e.parent === null) break;
    const parent = byId.get(e.parent as string);
    if (!parent || parent.n >= e.n) fail('invalid', 'Invalid OmO active parent chain');
    e = parent;
  }
  return path.reverse();
}

async function scan(path: string) {
  const info = await fileInfo(path);
  if (!info?.isFile()) fail('invalid', 'OmO source must be a regular file');
  const hash = createHash('sha256'), counts = { malformedLines: 0 }, entries: Entry[] = [];
  let head: RecordData | undefined, title = '';
  for await (const raw of rolloutJsonRows(path, hash, counts, 'OmO Native', true)) {
    const row: RecordData = raw;
    if (!head) {
      if (row.type !== 'session' || !str(row.id) || ![1, 2, 3].includes(row.version ?? 1) ||
        Object.hasOwn(row, 'storageVersion')) fail('invalid', 'Unsupported OmO Native CLI journal header');
      head = row;
      continue;
    }
    if (typeof row.type !== 'string' || row.type === 'session') fail('invalid', 'Invalid OmO journal record');
    if (row.type === 'session_info') title = typeof row.name === 'string' ? truncateTitle(cleanTitleText(row.name)) : '';
    const prompt = row.type === 'message' && record(row.message) && roleIsPrompt(row, row.message) ?
      blockText(row.message.content) : '';
    entries.push({ n: entries.length, type: row.type, id: row.id, parent: row.parentId,
      ...(prompt.trim() ? { prompt: titleCandidateFromUserText(prompt) ?? '' } : {}),
      ...(row.type === 'context_edit' ? { editTarget: row.targetId } : {}),
      ...(row.type === 'compaction' ? { anchor: row.firstKeptEntryId, oldAnchor: row.firstKeptEntryIndex,
        unsafeRecovery: row.details?.retainedMessagePolicy !== undefined } : {}) });
  }
  if (!head) fail('invalid', 'Missing OmO session header');
  if (stamp(info) !== stamp(await fileInfo(path))) fail('conflict', 'OmO transcript changed while reading; preview again');
  const version: number = head.version ?? 1, active = branch(entries, version);
  return { info, head, version, active, title: title || active.find(row => row.prompt)?.prompt || String(head.id),
    users: active.filter(row => row.prompt !== undefined).length, ...counts, hash: hash.digest('hex') };
}

function contextPlan(s: Awaited<ReturnType<typeof scan>>) {
  if (s.malformedLines || s.active.some(row => row.unsafeRecovery)) return;
  const at = s.active.reduce((i, row, n) => row.type === 'compaction' ? n : i, -1);
  const marker = s.active[at];
  let seq = s.active;
  if (marker) {
    const kept = s.version === 1 ? Number.isSafeInteger(marker.oldAnchor) ? Number(marker.oldAnchor) - 1 : -1 :
      str(marker.anchor) ? s.active.findIndex(row => row.id === marker.anchor) : -1;
    // A self-anchor is the documented retain-none sentinel. A v1 index into
    // the header or a non-ancestor is not sufficient evidence of that intent.
    if (kept < 0 || kept > at || kept === at && s.version === 1 ||
      kept < at && s.active[kept]?.type === 'compaction') return;
    seq = [marker, ...s.active.slice(kept, at).filter(row => row.type !== 'compaction'), ...s.active.slice(at + 1)];
  }
  const edits = new Map<string, number>(), byId = new Map(s.active.map(row => [row.id, row]));
  for (const row of seq) if (row.type === 'context_edit') {
    // v1 migration assigns new entry IDs; a stored edit ID cannot prove its target.
    if (s.version === 1) return;
    const target = byId.get(row.editTarget);
    if (!str(row.editTarget) || !target || target.n >= row.n || !['message', 'custom_message'].includes(target.type)) return;
    edits.set(row.editTarget, row.n);
  }
  return { seq, edits };
}

function toolKey(runtimeKey: unknown, providerId: unknown) {
  if (runtimeKey !== undefined && !str(runtimeKey) || !str(providerId)) return;
  return runtimeKey === undefined ? `omo-provider:${providerId}` : `omo-runtime:${runtimeKey}`;
}

type Projected = { messages: CanonicalContextMessage[]; omitted: number; verified: boolean };
function projectMessage(row: RecordData, replacement?: unknown): Projected {
  if (row.type !== 'message') return { messages: [], omitted: 0, verified: true };
  const m = row.message;
  if (!record(m)) return { messages: [], omitted: 0, verified: false };
  if (privateRoles.has(m.role) || m.role === 'user' && !roleIsPrompt(row, m)) return { messages: [], omitted: 1, verified: true };
  const content = replacement === undefined ? m.content : replacement;
  if (typeof content !== 'string' && !Array.isArray(content)) return { messages: [], omitted: 0, verified: false };
  const body = blockText(content), calls = [];
  let omitted = 0, verified = true;
  for (const b of Array.isArray(content) ? content : []) {
    if (!record(b)) { verified = false; continue; }
    if (b.hidden === true || b.visible === false || thinkingTypes.has(b.type) || b.type === 'image') { omitted++; continue; }
    if (b.type === 'text' && typeof b.text === 'string') continue;
    if (m.role === 'assistant' && b.type === 'toolCall') {
      const callId = toolKey(b.runtimeItemKey, b.id);
      if (callId && str(b.name) && record(b.arguments)) {
        calls.push({ callId, name: b.name, argumentsJson: JSON.stringify(b.arguments) });
        continue;
      }
    }
    verified = false;
  }
  if (m.role === 'user') return { messages: body.trim() ? [{ role: 'user', text: body }] : [], omitted, verified };
  if (m.role === 'assistant') return { messages: body.trim() || calls.length ? [{ role: 'assistant', text: body, calls }] : [], omitted, verified };
  if (m.role === 'toolResult') {
    const callId = row.callUnknown !== true && toolKey(row.runtimeItemKey, m.toolCallId);
    if (callId && (m.isError === undefined || typeof m.isError === 'boolean')) {
      return { messages: [{ role: 'tool', text: body, callId, isError: m.isError === true }], omitted, verified };
    }
  }
  return { messages: [], omitted, verified: false };
}

const summaryOf = (row: RecordData) => row.fromHook !== true && typeof row.summary === 'string' ? portableText(row.summary).trim() : '';

async function readBody(path: string, s: Awaited<ReturnType<typeof scan>>) {
  const plan = contextPlan(s), hash = createHash('sha256'), active = new Set(s.active.map(row => row.n));
  const selected = new Set(plan?.seq.map(row => row.n)), editRows = new Set(plan?.edits.values());
  const replacements = new Map<unknown, unknown>();
  const replay = new Map<number, { summary: string } | { baseline: Projected; meta: RecordData; unsafe: boolean; hasCalls: boolean }>();
  const rows: RecordData[] = [], calls = new Set<string>(), results = new Set<string>();
  let n = -2, malformedTools = 0, droppedThinkingCount = 0, droppedSystemInjections = 0, validEdits = true;
  for await (const raw of rolloutJsonRows(path, hash, { malformedLines: 0 }, 'OmO Native', true)) {
    const row: RecordData = raw, ordinal = ++n;
    if (!active.has(ordinal)) continue;
    if (editRows.has(ordinal)) {
      const edit = row.replacement;
      if (edit !== null && (!record(edit) || typeof edit.content !== 'string' && !Array.isArray(edit.content))) validEdits = false;
      else replacements.set(row.targetId, edit === null ? null : edit.content);
    }
    if (row.type === 'compaction' || row.type === 'branch_summary') {
      const summary = summaryOf(row);
      if (selected.has(ordinal)) replay.set(ordinal, { summary });
      if (summary) rows.push({ type: 'compaction', summary, timestamp: row.timestamp, sourceBoundary: true });
    } else if (row.type === 'custom_message') droppedSystemInjections++;
    else if (row.type === 'message' && record(row.message)) {
      const m = row.message, timestamp = row.timestamp ?? m.timestamp;
      if (privateRoles.has(m.role) || m.role === 'user' && !roleIsPrompt(row, m)) droppedSystemInjections++;
      if (Array.isArray(m.content)) droppedThinkingCount += m.content.filter((b: unknown) => record(b) && thinkingTypes.has(b.type)).length;
      const projection = projectMessage(row);
      if (selected.has(ordinal)) {
        replay.set(ordinal, { baseline: projection,
          meta: { type: 'message', inputSource: row.inputSource, runtimeItemKey: row.runtimeItemKey, callUnknown: row.callUnknown,
            message: { role: m.role, synthetic: m.synthetic, toolCallId: m.toolCallId, isError: m.isError } },
          // The pinned engine may drop the exchange or repair a failed batch.
          unsafe: m.role === 'assistant' && (['error', 'aborted', 'pending', 'deferred'].includes(m.stopReason) ||
            ['refusal', 'sensitive'].includes(m.stopDetails?.type)),
          hasCalls: m.role === 'assistant' && Array.isArray(m.content) &&
            m.content.some((b: unknown) => record(b) && b.type === 'toolCall') });
      }
      if (!projection.verified) malformedTools++;
      for (const message of projection.messages) {
        if (message.role === 'user') rows.push({ role: 'user', content: message.text, timestamp });
        else if (message.role === 'assistant') {
          const toolCalls = (message.calls ?? []).flatMap(c => {
            if (calls.has(c.callId)) { malformedTools++; return []; }
            calls.add(c.callId);
            return [{ type: 'toolCall', id: c.callId, name: c.name, arguments: c.argumentsJson }];
          });
          if (message.text || toolCalls.length) rows.push({ role: 'assistant', content: message.text, timestamp, toolCalls });
        } else if (calls.has(message.callId) && !results.has(message.callId)) {
          results.add(message.callId);
          rows.push({ role: 'tool', toolCallId: message.callId, content: message.text, isError: message.isError, timestamp });
        } else malformedTools++;
      }
    }
  }
  if (hash.digest('hex') !== s.hash || stamp(s.info) !== stamp(await fileInfo(path))) {
    fail('conflict', 'OmO transcript changed while reconstructing context; preview again');
  }
  const messages: CanonicalContextMessage[] = [];
  let verified = !!plan && validEdits, omitted = 0;
  for (const e of plan?.seq ?? []) {
    const row = replay.get(e.n);
    if (!row) {
      if (!metadataTypes.has(e.type)) verified = false;
      if (e.type === 'custom_message') omitted++;
      continue;
    }
    if ('summary' in row) {
      if (!row.summary) verified = false;
      else messages.push({ role: 'user', text: `[Imported OmO ${e.type === 'compaction' ? 'context' : 'branch'} summary]\n\n${row.summary}` });
      continue;
    }
    const edit = replacements.get(e.id);
    if (edit === null) continue;
    if (row.unsafe) verified = false;
    if (edit !== undefined && row.meta.message.role === 'assistant' &&
      (row.hasCalls || Array.isArray(edit) && edit.some(b => record(b) && b.type === 'toolCall'))) {
      verified = false;
    }
    const p = edit === undefined ? row.baseline : projectMessage(row.meta, edit);
    verified &&= p.verified;
    omitted += p.omitted;
    messages.push(...p.messages);
  }
  return { rows, droppedThinkingCount, droppedSystemInjections, malformedTools,
    activeContext: verified ? portableSnapshot(messages, omitted, 'native-resume') : undefined };
}

function lineage(head: RecordData) {
  const spawn = head.spawnedBy;
  if (record(spawn) && str(spawn.parentSessionId) && spawn.parentSessionId !== head.id && str(spawn.rootSessionId) && str(spawn.taskId)) {
    return { parentSessionId: spawn.parentSessionId as string, rootSessionId: spawn.rootSessionId as string, relation: 'subagent' as const };
  }
  return { relation: str(head.parentSession) || str(head.branchedFrom) ? 'fork' as const : undefined };
}

export class OmoAdapter implements ProviderAdapter {
  readonly id = id;
  readonly displayName = 'OmO Native';
  readonly vendor = 'OmO';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const override = process.env.OMO_CODING_AGENT_DIR?.trim();
    const roots = await resolveExistingRoots([home('.omo/agent/sessions'), home('.omo/sessions'),
      override ? join(override, 'sessions') : '', ...overrides], true);
    return { agentId: id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: string[]) {
    const paths = new Set<string>();
    for (const root of await resolveExistingRoots(roots, true)) {
      if ((await fileInfo(root))?.isFile()) { if (isOmoSessionPath(root)) paths.add(root); continue; }
      const stores = await resolveExistingRoots([join(root, 'agent', 'sessions'), join(root, 'sessions')]);
      for (const store of stores.length ? stores : [root]) {
        for (const path of await walkFiles(store, isOmoSessionPath, 3)) paths.add(path);
      }
    }
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of paths) try {
      const s = await scan(path), scope = dirname(path), updatedAt = Number(s.info.mtimeMs);
      sessions.push(fromCwd({ agentId: id, sessionId: s.head.id, sourcePath: path, sourceProfile: scope,
        workspacePath: cwdOf(s.head.cwd), title: s.title, createdAt: normalizeTimestamp(s.head.timestamp, updatedAt),
        updatedAt, sizeBytes: Number(s.info.size), bodyAvailable: s.users > 0, estimatedTurns: s.users, ...lineage(s.head) },
      localProject(id, 'fallback', scope, null, basename(scope))));
    } catch { warning ??= 'An OmO Native transcript could not be read safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, path = p.path ?? '', prior = groups.get(p.id);
      groups.set(p.id, { agentId: id, id: p.id, path, displayName: p.displayName, sourceRoot: s.sourceProfile!,
        sourceRoots: roots, existsOnDisk: !!path && (prior?.existsOnDisk ?? await isDirectory(path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(s.updatedAt, prior?.lastActiveAt ?? 0) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal([...(workspace.sourceRoots ?? [workspace.sourceRoot])])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath;
    if (ref.agentId !== id || !isAbsolute(path) || !isOmoSessionPath(path) ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(path)) fail('invalid', 'Invalid OmO session reference');
    const s = await scan(path);
    if (s.head.id !== ref.sessionId) fail('conflict', 'OmO transcript identity changed');
    if (!s.users) fail('invalid', 'No readable user turns on the OmO active branch');
    const body = await readBody(path, s), warnings = [note], updated = Number(s.info.mtimeMs);
    if (s.malformedLines) warnings.push(`${s.malformedLines} malformed OmO journal lines were skipped.`);
    if (body.malformedTools) warnings.push(`${body.malformedTools} OmO records contained unsupported or ambiguous content.`);
    if (!body.activeContext) warnings.push('OmO native continuation could not be verified; archive context is budgeted.');
    const session = await sessionFromRecords({ agent: id, id: ref.sessionId, path, title: s.title, cwd: cwdOf(s.head.cwd),
      created: normalizeTimestamp(s.head.timestamp, updated), updated, rows: body.rows, warnings, sourceHash: s.hash });
    return { ...session, activeContext: body.activeContext, droppedThinkingCount: body.droppedThinkingCount,
      droppedSystemInjections: body.droppedSystemInjections, ...lineage(s.head) };
  }
}
