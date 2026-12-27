import { createHash } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { Session, SessionId, SessionLogOffset, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session';
import { createSessionFormatCatalogWithChildren, sessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog';
import { currentSessionMessageProjections } from '@deepseek-ai/dsh-session-format-catalog/message-projections';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { restoredContextSource, restoredContextProvider } from '../compiler/context-projection.ts';
import { titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, ImporterError, type CanonicalContextMessage, type CanonicalToolCall, type DiscoveredSession,
  type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const agent = 'deepseek-harness', name = 'DeepSeek Harness (offline)';
const note = 'Read-only DSH log import. Only own observed dialogue and portable text context are migrated.';
const logName = /^session(?:\.v([1-9]\d*))?\.jsonl(?:\.zstd)?$/;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const str = (value: unknown) => typeof value === 'string' && !value.includes('\0') ? value : '';
const stamp = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
function generation(path: string) {
  const match = logName.exec(basename(path));
  return match ? BigInt(match[1] ?? 0) : undefined;
}
export const isDshOfflineLog = (path: string) => generation(path) !== undefined;

async function newest(directory: string) {
  let best: bigint | undefined;
  let selected: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const version = generation(entry.name);
    if (version === undefined) continue;
    if (best === undefined || version > best) { best = version; selected = []; }
    if (version === best) selected.push(entry.isFile() ? join(directory, entry.name) : '');
  }
  if (selected.length > 1 || selected.includes('')) fail('conflict', 'Ambiguous or non-regular DSH log generation');
  return best !== undefined && best <= 4n ? selected[0] : undefined;
}

type Source = { path: string; profile: string; expectedId?: string };
async function *sources(roots: readonly string[]): AsyncGenerator<Source> {
  const seen = new Set<string>();
  const scan = async function *(root: string, directory: string, depth: number): AsyncGenerator<Source> {
    if (depth > 2 && basename(dirname(directory)) !== 'subagents') return;
    if (depth > 6) return;
    const path = await newest(directory).catch(() => undefined);
    if (path) yield { path, profile: root, ...(depth > 0 ? { expectedId: basename(directory) } : {}) };
    if (path || depth >= 2) {
      const children = join(directory, 'subagents');
      if (!(await lstat(children).catch(() => undefined))?.isDirectory()) return;
      for (const child of await readdir(children, { withFileTypes: true })) if (child.isDirectory()) {
        yield* scan(root, join(children, child.name), depth + 2);
      }
      return;
    }
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'subagents') yield* scan(root, join(directory, entry.name), depth + 1);
    }
  };
  const resolved = await resolveExistingRoots(roots, true);
  // Prefer the encompassing export root when both a tree and a member are registered.
  for (const root of resolved.sort((a, b) => a.length - b.length)) {
    if ((await lstat(root)).isFile()) {
      if (!seen.has(root) && isDshOfflineLog(root) && root === await newest(dirname(root)).catch(() => undefined)) {
        seen.add(root); yield { path: root, profile: dirname(root) };
      }
    } else for await (const entry of scan(root, root, 0)) if (!seen.has(entry.path)) {
      seen.add(entry.path); yield entry;
    }
  }
}

// The native codec uses the persistence backend's reversible UTF-16 segment escaping.
function encodedId(id: string) {
  if (id === '.' || id === '..') return '~002E'.repeat(id.length);
  return id.replace(/[^A-Za-z0-9._-]/g, c => '~' + c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0'));
}

const childlessCatalog = createSessionFormatCatalogWithChildren([]);
async function load(path: string) {
  if (await newest(dirname(path)) !== path) fail('conflict', 'DSH log generation changed; refresh the catalog');
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || await realpath(path) !== path) fail('invalid', 'DSH offline log requires a regular local file');
  const hash = createHash('sha256'), counts = { malformedLines: 0 };
  let reader: ReturnType<typeof sessionFormatCatalog.createRestore> | undefined, bytes = 0, rows = 0;
  for await (const row of rolloutJsonRows(path, hash, counts, name, true)) {
    if (counts.malformedLines) fail('invalid', 'Malformed DSH offline log');
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes > 64 * 1024 * 1024 || ++rows > 250_000) fail('too-large', 'DSH offline log exceeds its decode limit');
    if (!reader) {
      if (row.type !== 'session' || row.version !== Number(generation(path))) fail('invalid', 'DSH log header does not match its generation');
      reader = (row.version === 4 ? sessionFormatCatalog : childlessCatalog).createRestore(row, { recovery: 'strict', validation: 'current' });
    } else {
      if (Number(generation(path)) < 4 && (row.type === 'subagent/descriptor' || row.type === 'subagent/catalog')) {
        fail('invalid', 'Historical DSH log requires child migration evidence; export it as v4 first');
      }
      reader.decodeRow(row);
    }
  }
  if (counts.malformedLines || !reader) fail('invalid', 'Malformed DSH offline log');
  const artifact = reader.finish();
  if (stamp(before) !== stamp(await lstat(path, { bigint: true })) || await newest(dirname(path)) !== path) {
    fail('conflict', 'DSH offline log changed while reading');
  }
  return { artifact, hash: hash.digest('hex'), size: Number(before.size) };
}

function messageOf(event: { readonly type: string; readonly data: unknown }): unknown {
  const data: unknown = event.data;
  return event.type === 'user/message' ? data : object(data) ? data.message : undefined;
}
function contentText(content: unknown) {
  return portableText(Array.isArray(content) ? content.filter(b => object(b) && b.type === 'text') : undefined);
}
function portableMessage(raw: unknown, context: boolean): CanonicalContextMessage | undefined {
  if (!object(raw) || !object(raw.source) || !Array.isArray(raw.content)) return;
  const kind = raw.source.kind, blocks = raw.content.filter(object), text = contentText(blocks);
  if (raw.role === 'user') {
    if (!text.trim() || !['user', ...(context ? ['compact-checkpoint', restoredContextSource.kind] : [])].includes(String(kind))) return;
    return { role: 'user', text: kind === 'compact-checkpoint' ? `[Imported DSH context checkpoint]\n\n${text}` : text };
  }
  if (raw.role === 'assistant' && kind === 'model') {
    const calls: Omit<CanonicalToolCall, 'resultText' | 'isError'>[] = [];
    for (const block of blocks) if (block.type === 'tool-call') {
      const callId = str(block.id), name = str(block.name), argumentsJson = str(block.arguments);
      if (callId && name && argumentsJson) calls.push({ callId, name, argumentsJson });
      else if (context) return;
    }
    if (text.trim() || calls.length) return { role: 'assistant', text, calls };
  }
  if (raw.role === 'tool' && kind === 'tool' && str(raw.toolCallId) && raw.source.callId === raw.toolCallId) {
    return { role: 'tool', callId: str(raw.toolCallId), text, isError: raw.isError === true };
  }
}

function project(artifact: Awaited<ReturnType<typeof load>>['artifact'], context = false) {
  // The catalog validates the logical artifact before handing it to this adapter.
  const { header, events } = artifact;
  const rows: RecordData[] = [], pending = new Map<string, string>();
  let seen = false, title: string | undefined, updated = header.createdAt;
  for (const event of events.slice(artifact.inheritedEventCount)) {
    updated = Math.max(updated, event.time);
    const data: unknown = event.data;
    if (event.type === 'session/title' && object(data)) title = titleCandidateFromUserText(str(data.title)) ?? title;
    if (!['user/message', 'assistant/message', 'tool/result'].includes(event.type)) continue;
    const raw = messageOf(event);
    if (object(raw) && object(raw.source)) {
      if (raw.role === 'user' && raw.source.kind === restoredContextSource.kind) { seen = false; pending.clear(); continue; }
      if (raw.role === 'assistant' && raw.source.provider === restoredContextProvider) continue;
    }
    if (event.surfaceOp !== 'append') continue;
    const m = portableMessage(raw, false);
    if (!m) continue;
    if (m.role === 'user') {
      seen = true; pending.clear();
      rows.push({ role: 'user', content: m.text, timestamp: event.time });
    } else if (m.role === 'assistant' && seen) {
      rows.push({ role: 'assistant', content: m.text, timestamp: event.time, tool_calls: (m.calls ?? []).map((call, i) => {
        const id = `dsh-${event.seq}-${i}`;
        pending.set(call.callId, id);
        return { type: 'function', id, function: { name: call.name, arguments: call.argumentsJson } };
      }) });
    } else if (m.role === 'tool' && seen) {
      const id = pending.get(m.callId);
      if (id) {
        pending.delete(m.callId);
        rows.push({ role: 'tool', toolCallId: id, isError: m.isError, content: m.text, timestamp: event.time });
      }
    }
  }
  // Even a replacement summary may describe inherited content, so a fork continues from its own archive only.
  if (!context || header.isSeeded) return { header, rows, title, updated };
  const session = Session.fromRestore(SessionId(header.id), events as unknown as readonly SessionEvent[],
    header as unknown as SessionHeader, SessionLogOffset(artifact.inheritedEventCount), 'detached', currentSessionMessageProjections);
  const messages: CanonicalContextMessage[] = [];
  let exact = true;
  for (const m of session.deriveMessages()) {
    if (m.role === 'system' || m.role === 'developer') continue;
    const portable = portableMessage(m, true);
    if (!portable) { exact = false; break; }
    messages.push(portable);
  }
  return { header, rows, title, updated, activeContext: exact ? portableSnapshot(messages) : undefined };
}

export class DeepSeekHarnessAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = name;
  readonly vendor = 'DeepSeek';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const roots = [];
    for (const root of await resolveExistingRoots([process.env.DEEPSEEK_HARNESS_SESSIONS_DIR ?? '', ...overrides], true)) {
      for await (const _ of sources([root])) { roots.push(root); break; }
    }
    return { agentId: agent, displayName: name, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for await (const { path, profile, expectedId } of sources(roots)) try {
      const { artifact, size } = await load(path), { header, rows, title, updated } = project(artifact);
      if (expectedId && expectedId !== encodedId(header.id)) fail('conflict', 'DSH directory and header identity differ');
      const cwd = header.cwd && isAbsolute(header.cwd) ? header.cwd : undefined;
      const projectInfo = localProject(agent, cwd ? 'cwd' : 'fallback', JSON.stringify([profile, cwd ?? null]), cwd ?? null, cwd ? undefined : name);
      const prompt = rows.find(row => row.role === 'user')?.content;
      sessions.push({ agentId: agent, sessionId: header.id, sourcePath: path, sourceProfile: profile, workspacePath: cwd,
        project: projectInfo, projectSource: projectInfo.projectSource, title: title ?? titleCandidateFromUserText(prompt) ?? header.id,
        createdAt: header.createdAt, updatedAt: updated, sizeBytes: size, archived: false, bodyAvailable: !!prompt,
        ...(header.parentSession ? { parentSessionId: header.parentSession, relation: header.origin === 'subagent' ? 'subagent' as const : 'fork' as const } : {}) });
    } catch { warning ??= 'A DSH offline log could not be inspected safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, previous = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.path ?? p.id, displayName: p.displayName, sourceRoot: s.sourceProfile!,
        sourceRoots: roots, existsOnDisk: !!p.path && (previous?.existsOnDisk ?? await isDirectory(p.path)),
        sessionCount: (previous?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(previous?.lastActiveAt ?? 0, s.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath;
    if (ref.agentId !== agent || !isAbsolute(path) || normalize(path) !== path || !isDshOfflineLog(path)) fail('invalid', 'Invalid DSH offline log reference');
    try {
      const { artifact, hash } = await load(path), { header, rows, title, updated, activeContext } = project(artifact, true);
      const cwd = header.cwd && isAbsolute(header.cwd) ? header.cwd : undefined;
      if (header.id !== ref.sessionId || ref.workspacePath !== undefined && ref.workspacePath !== cwd) fail('conflict', 'DSH offline log identity changed');
      if (!rows.some(row => row.role === 'user')) fail('missing', 'DSH offline log has no own readable user turns');
      const source = await sessionFromRecords({ agent, id: header.id, path, cwd, title, rows,
        created: header.createdAt, updated, sourceHash: hash, warnings: [note] });
      return { ...source, ...(activeContext ? { activeContext } : {}),
        ...(header.parentSession ? { parentSessionId: header.parentSession, relation: header.origin === 'subagent' ? 'subagent' as const : 'fork' as const } : {}) };
    } catch (error) {
      if (error instanceof ImporterError) throw error;
      fail('invalid', 'DSH offline log could not be decoded safely by the released catalog');
    }
  }
}
