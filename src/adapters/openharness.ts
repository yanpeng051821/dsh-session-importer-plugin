import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { cleanTitleText, isCodexSystemInjection, normalizeTimestamp, truncateTitle } from '../ir/normalize.ts';
import { fail, ImporterError, type CanonicalContextMessage, type CanonicalToolCall, type DiscoveredSession,
  type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { fromCwd, localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableSnapshot } from './portable-context.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const idPattern = /^[A-Za-z0-9_-]{1,128}$/;
const named = /^session-([A-Za-z0-9_-]{1,128})\.json$/;
const latest = 'latest.json';
const maxBytes = 64 * 1024 * 1024;
const boundary = '[Compact boundary marker]';
const boundaryLine = 'Earlier conversation was compacted. Use the summary and preserved assets below as the continuity boundary.';
const summaryPrefixes = [
  '[conversation summary]\n',
  'Session memory summary from earlier in this conversation:\n',
  'Session memory checkpoint from earlier in this conversation:\n',
  'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\n',
];
const object = (value: unknown): value is RecordData => !!value && typeof value === 'object' && !Array.isArray(value);
const safeText = (text: string) => isCodexSystemInjection(text) ? '' : text;
const absentSnapshot = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' ||
  error instanceof ImporterError && error.code === 'invalid';
type Call = Omit<CanonicalToolCall, 'resultText' | 'isError'>;
type Result = Extract<CanonicalContextMessage, { role: 'tool' }>;

function compactMarker(text: string) {
  return !!text && (text.startsWith(boundary) || text.startsWith('[Compact attachment:') ||
    summaryPrefixes.some(prefix => text.startsWith(prefix.trimEnd())));
}

function summaryText(text: string) {
  const prefix = summaryPrefixes.find(candidate => text.startsWith(candidate));
  if (!prefix) return;
  return safeText(text.slice(prefix.length)
    .replace(/\nContinue the conversation from where it left off without asking the user any further questions\.[\s\S]*$/, '')
    .replace(/\n\nRecent messages are preserved verbatim\.\s*$/, '').trim());
}

function stamp(info: { dev: bigint; ino: bigint; size: bigint; ctimeNs: bigint; mtimeNs: bigint }) {
  return `${info.dev}:${info.ino}:${info.size}:${info.ctimeNs}:${info.mtimeNs}`;
}

async function readSnapshot(path: string, hash = false) {
  const name = basename(path), filenameId = named.exec(name)?.[1];
  if (!filenameId && name !== latest) fail('invalid', 'Not an OpenHarness snapshot path');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) fail('invalid', 'OpenHarness snapshot must be a regular file');
    if (info.size > maxBytes) fail('too-large', 'OpenHarness snapshot exceeds 64 MiB');
    const bytes = Buffer.alloc(Number(info.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) fail('conflict', 'OpenHarness snapshot changed while reading; preview again');
      offset += bytesRead;
    }
    const after = await lstat(path, { bigint: true }).catch(() => undefined);
    if (!after?.isFile() || stamp(info) !== stamp(after) || stamp(info) !== stamp(await handle.stat({ bigint: true }))) {
      fail('conflict', 'OpenHarness snapshot changed while reading; preview again');
    }
    let data: unknown;
    try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { fail('invalid', 'OpenHarness snapshot is not valid UTF-8 JSON'); }
    if (!object(data) || typeof data.session_id !== 'string' || !idPattern.test(data.session_id) ||
      typeof data.cwd !== 'string' || !data.cwd || data.cwd.includes('\0') ||
      typeof data.created_at !== 'number' || !Number.isFinite(data.created_at) ||
      !Array.isArray(data.messages) || (data.message_count !== undefined && data.message_count !== data.messages.length)) {
      fail('invalid', 'Unsupported OpenHarness snapshot structure');
    }
    if (filenameId && data.session_id !== filenameId) fail('conflict', 'OpenHarness snapshot identity changed');
    const updated = Number(info.mtimeMs);
    return { id: data.session_id, cwd: isAbsolute(data.cwd) ? data.cwd : undefined, created: normalizeTimestamp(data.created_at, updated),
      updated, sizeBytes: bytes.length, messages: data.messages as unknown[], summary: data.summary,
      sourceHash: hash ? createHash('sha256').update(bytes).digest('hex') : undefined };
  } finally { await handle.close(); }
}

function messageText(message: unknown) {
  if (!object(message) || !Array.isArray(message.content)) return '';
  return safeText(message.content.filter(block => object(block) && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text as string).join(''));
}

function realPrompt(message: unknown) {
  if (!object(message) || message.role !== 'user') return '';
  const text = messageText(message);
  return compactMarker(text) ? '' : text;
}

function titleOf(snapshot: Awaited<ReturnType<typeof readSnapshot>>) {
  const summary = typeof snapshot.summary === 'string' && !compactMarker(snapshot.summary) ? snapshot.summary : '';
  return truncateTitle(cleanTitleText(summary)) ||
    truncateTitle(cleanTitleText(snapshot.messages.map(realPrompt).find(text => text.trim()))) || snapshot.id;
}

function projectMessages(messages: readonly unknown[]) {
  const rows: RecordData[] = [], active: CanonicalContextMessage[] = [];
  const seen = new Set<string>();
  let verified = true, omitted = 0, hasPrompt = false, needsSummary = false, priorSummary = false;
  let pending: { text: string; calls: Call[] } | undefined;
  const addAssistant = (text: string, calls: Call[] = [], results: Result[] = []) => {
    if (!text.trim() && !calls.length) return;
    active.push({ role: 'assistant', text, calls }, ...results);
    if (!hasPrompt) return;
    rows.push({ role: 'assistant', content: text, toolCalls: calls.map(call =>
      ({ id: call.callId, type: 'function', function: { name: call.name, arguments: call.argumentsJson } })) });
    for (const result of results) rows.push({ role: 'tool', toolCallId: result.callId, content: result.text, isError: result.isError });
  };
  for (const raw of messages) {
    if (!object(raw) || (raw.role !== 'user' && raw.role !== 'assistant') || !Array.isArray(raw.content)) {
      verified = false;
      if (pending) { addAssistant(pending.text); pending = undefined; }
      continue;
    }
    const text = messageText(raw);
    const calls: Call[] = [], results: Result[] = [];
    for (const block of raw.content) {
      if (object(block) && block.type === 'text' && typeof block.text === 'string') continue;
      if (raw.role === 'assistant' && object(block) && block.type === 'tool_use' &&
        typeof block.id === 'string' && block.id && typeof block.name === 'string' && block.name && object(block.input)) {
        if (seen.has(block.id)) { verified = false; continue; }
        seen.add(block.id);
        calls.push({ callId: block.id, name: block.name, argumentsJson: JSON.stringify(block.input) });
      } else if (raw.role === 'user' && object(block) && block.type === 'tool_result' &&
        typeof block.tool_use_id === 'string' && block.tool_use_id && typeof block.content === 'string' &&
        (block.is_error === undefined || typeof block.is_error === 'boolean')) {
        results.push({ role: 'tool', callId: block.tool_use_id, text: safeText(block.content), isError: block.is_error === true });
      } else {
        omitted++;
        if (!object(block) || !['thinking', 'reasoning', 'redacted_thinking'].includes(block.type)) verified = false;
      }
    }
    if (pending) {
      const replies = new Map(results.map(result => [result.callId, result]));
      const pairs = replies.size === results.length && results.length === pending.calls.length &&
        pending.calls.every(call => replies.has(call.callId));
      if (pairs) addAssistant(pending.text, pending.calls, results);
      else { verified = false; addAssistant(pending.text); }
      pending = undefined;
    } else if (results.length) verified = false;
    if (raw.role === 'assistant') {
      if (needsSummary) verified = false;
      if (calls.length) pending = { text, calls };
      else addAssistant(text);
      continue;
    }
    if (!text.trim()) continue;
    if (compactMarker(text)) {
      const summary = summaryText(text);
      if (summary) {
        if (priorSummary || active.length) verified = false;
        priorSummary = true;
        needsSummary = false;
        rows.push({ type: 'compaction', summary, sourceBoundary: true });
        active.push({ role: 'user', text: `[Imported OpenHarness conversation summary]\n\n${summary}` });
      } else if (text.startsWith(`${boundary}\n${boundaryLine}`)) {
        if (needsSummary || priorSummary || active.length) verified = false;
        needsSummary = true;
        omitted++;
      } else {
        if (!text.startsWith('[Compact attachment:') || !priorSummary) verified = false;
        omitted++;
      }
      continue;
    }
    if (needsSummary) verified = false;
    hasPrompt = true;
    rows.push({ role: 'user', content: text });
    active.push({ role: 'user', text });
  }
  if (pending) { verified = false; addAssistant(pending.text); }
  return { rows, hasPrompt, activeContext: verified && !needsSummary ? portableSnapshot(active, omitted, 'native-resume') : undefined };
}

async function sessionDirectories(roots: readonly string[]) {
  const candidates = [...new Set(roots.flatMap(root => [root, join(root, 'sessions'), join(root, 'data', 'sessions')]))];
  const dirs = new Map<string, string[]>();
  const inspect = async (dir: string, includeChildren: boolean) => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const files = entries.filter(entry => entry.isFile() && (entry.name === latest || named.test(entry.name)));
    if (files.length) dirs.set(dir, files.map(entry => entry.name).sort());
    if (includeChildren) await Promise.all(entries.filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
      .map(entry => inspect(join(dir, entry.name), false)));
  };
  for (const candidate of candidates) await inspect(candidate, true);
  return dirs;
}

export class OpenHarnessAdapter implements ProviderAdapter {
  readonly id = 'openharness';
  readonly displayName = 'OpenHarness';
  readonly vendor = 'HKUDS';
  readonly storageKind = 'json' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'Native OpenHarness disk snapshots. Earlier messages removed by the source are not recoverable from a snapshot.';

  async detect(overrides: string[] = []) {
    const home = join(homedir(), '.openharness'), config = process.env.OPENHARNESS_CONFIG_DIR || home;
    const data = process.env.OPENHARNESS_DATA_DIR || join(config, 'data');
    const roots = await resolveExistingRoots([...overrides, join(data, 'sessions'), join(home, 'data', 'sessions')]);
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind,
      detected: roots.length > 0, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const [dir, names] of await sessionDirectories(roots)) {
      const known = new Set<string>(), uncertain = new Set<string>();
      // The named file is authoritative for a specific ID even if the latest mirror differs.
      for (const name of [...names.filter(name => name !== latest), ...names.filter(name => name === latest)]) {
        try {
          const path = join(dir, name), snapshot = await readSnapshot(path);
          if (known.has(snapshot.id) || uncertain.has(snapshot.id)) continue;
          known.add(snapshot.id);
          sessions.push(fromCwd({ agentId: this.id, sessionId: snapshot.id, sourcePath: path, workspacePath: snapshot.cwd,
            title: titleOf(snapshot), createdAt: snapshot.created, updatedAt: snapshot.updated, sizeBytes: snapshot.sizeBytes,
            bodyAvailable: snapshot.messages.some(message => !!realPrompt(message).trim()) },
          localProject(this.id, 'fallback', dir, null, basename(dir))));
        } catch (error) {
          const id = named.exec(name)?.[1];
          if (id && !absentSnapshot(error)) uncertain.add(id);
          warning = 'An OpenHarness snapshot was unreadable, had an inconsistent identity, or used an unsupported format.';
        }
      }
    }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const entry of (await this.discoverLocal(roots)).sessions) {
      const project = entry.project!, path = project.path ?? '';
      const prior = groups.get(project.id);
      groups.set(project.id, { agentId: this.id, id: project.id, path: path || project.id, displayName: project.displayName,
        sourceRoot: dirname(entry.sourcePath), sourceRoots: roots, existsOnDisk: !!path && (prior?.existsOnDisk ?? await isDirectory(path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, entry.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(entry => entry.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const snapshot = await readSnapshot(ref.sourcePath, true);
    if (snapshot.id !== ref.sessionId) fail('conflict', 'OpenHarness snapshot identity changed');
    if (basename(ref.sourcePath) === latest) {
      const namedSnapshot = await readSnapshot(join(dirname(ref.sourcePath), `session-${snapshot.id}.json`)).catch(error => {
        if (absentSnapshot(error)) return;
        throw error;
      });
      if (namedSnapshot) fail('conflict', 'An OpenHarness named snapshot is now available; preview again');
    }
    const { rows, hasPrompt, activeContext } = projectMessages(snapshot.messages);
    if (!hasPrompt) fail('missing', 'OpenHarness snapshot has no readable user messages');
    const session = await sessionFromRecords({ ...snapshot, agent: this.id, path: ref.sourcePath, title: titleOf(snapshot),
      rows, warnings: [this.formatNote] });
    return { ...session, ...(activeContext ? { activeContext } : {}) };
  }
}
