import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanTitleText, computeContentHash, normalizeTimestamp, truncateTitle } from '../ir/normalize.ts';
import { fail, type CanonicalContextMessage, type DiscoveredSession, type ExternalSessionRef } from '../ir/types.ts';
import { FileAdapter, home, unchangedRecords } from './file-adapter.ts';
import { fromCwd, localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { resolveExistingRoots } from './utils.ts';

const idPattern = /^[a-zA-Z0-9_-]{1,200}$/;
const isId = (id: unknown): id is string => typeof id === 'string' && id !== 'sessions' && idPattern.test(id);
export const isContinueExportFile = (path: string) => /\.json$/i.test(path) && basename(path).toLowerCase() !== 'sessions.json';
const object = (value: unknown): value is RecordData => !!value && typeof value === 'object' && !Array.isArray(value);
const maxBodyBytes = 128 * 1024 * 1024;
const maxCatalogBytes = 16 * 1024 * 1024;
const titleOf = (value: unknown) => typeof value === 'string' ? truncateTitle(cleanTitleText(value)) : '';
const sameFile = (a: { ino: bigint; dev: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }, b: typeof a) =>
  a.ino === b.ino && a.dev === b.dev && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

function workspace(value: unknown) {
  if (typeof value !== 'string' || !value || value.includes('\0')) return;
  if (value.startsWith('file:')) {
    try { return fileURLToPath(value); } catch { return; }
  }
  return isAbsolute(value) ? value : undefined;
}

async function readSnapshot(path: string, limit: number, hash = false) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile()) fail('invalid', 'Continue history must be a regular file');
    if (before.size > limit) fail('too-large', 'Continue history exceeds the JSON read limit');
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) fail('conflict', 'Continue history changed while reading');
      offset += bytesRead;
    }
    const after = await lstat(path, { bigint: true }).catch(() => undefined);
    if (!after?.isFile() || !sameFile(before, after) || !sameFile(before, await file.stat({ bigint: true }))) {
      fail('conflict', 'Continue history changed while reading');
    }
    let value: unknown;
    try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { fail('invalid', 'Continue history is not valid JSON'); }
    return { value, sizeBytes: bytes.length, createdAt: Number(before.birthtimeMs), updatedAt: Number(before.mtimeMs),
      sourceHash: hash ? createHash('sha256').update(bytes).digest('hex') : undefined };
  } finally { await file.close(); }
}

async function readCatalog(dir: string) {
  const catalog = new Map<string, RecordData>();
  const duplicate = new Set<string>();
  const loaded = await readSnapshot(join(dir, 'sessions.json'), maxCatalogBytes).catch(() => undefined);
  for (const entry of Array.isArray(loaded?.value) ? loaded.value : []) {
    if (!object(entry) || !isId(entry.sessionId) || Object.hasOwn(entry, 'session_id') || duplicate.has(entry.sessionId)) continue;
    if (catalog.has(entry.sessionId)) {
      duplicate.add(entry.sessionId);
      catalog.delete(entry.sessionId);
    } else catalog.set(entry.sessionId, entry);
  }
  return catalog;
}

async function readBody(path: string, id?: string, kind: 'native' | 'export' | 'either' = 'native', hash = false) {
  const snapshot = await readSnapshot(path, maxBodyBytes, hash);
  const raw = snapshot.value;
  const exported = kind === 'export' || kind === 'either' && object(raw) && Object.hasOwn(raw, 'session');
  let data = raw, exportedAt = 0;
  if (exported) {
    if (!isContinueExportFile(path) || !object(raw) || raw.version !== 1 || !object(raw.session) ||
        typeof raw.exportedAt !== 'string' || !(exportedAt = normalizeTimestamp(raw.exportedAt, 0))) {
      fail('invalid', 'Unsupported Continue export');
    }
    if (await realpath(path) !== path) fail('invalid', 'Continue export requires a regular, non-linked file');
    data = raw.session;
  }
  if (!object(data) || !isId(data.sessionId) || id !== undefined && data.sessionId !== id ||
      !exported && basename(path) !== `${data.sessionId}.json`) fail('conflict', 'Continue session identity differs from its file');
  if (!Array.isArray(data.history) || data.history.some(item => !object(item) || !object(item.message) ||
    typeof item.message.role !== 'string')) fail('invalid', 'Unsupported Continue history schema');
  return { ...snapshot, data, items: data.history as RecordData[], exported, exportedAt };
}

const summaryOf = (item: RecordData) =>
  typeof item.conversationSummary === 'string' ? portableText(item.conversationSummary).trim() : '';
const textOf = (item: RecordData) => {
  const content = item.message.content;
  return portableText(Array.isArray(content) ? content.filter(part => part?.type === 'text') : content);
};
const isCliSummary = (item: RecordData) => item.message.role === 'assistant' && typeof item.message.content === 'string' &&
  item.message.content === item.conversationSummary && !!summaryOf(item) &&
  (!Array.isArray(item.message.toolCalls) || item.message.toolCalls.length === 0) &&
  (!Array.isArray(item.toolCallStates) || item.toolCallStates.length === 0) &&
  Array.isArray(item.contextItems) && item.contextItems.length === 0;

function publicHistory(items: RecordData[], options: { cli?: boolean; summaryIndex?: number; archive?: boolean } = {}) {
  const explicit = new Map<string, string>();
  const duplicate = new Set<string>();
  for (const { message } of items) {
    if (message.role !== 'tool' || typeof message.toolCallId !== 'string' || typeof message.content !== 'string') continue;
    if (explicit.has(message.toolCallId)) duplicate.add(message.toolCallId);
    else explicit.set(message.toolCallId, portableText(message.content));
  }
  const rows: RecordData[] = [], messages: CanonicalContextMessage[] = [];
  let omitted = 0, ambiguous = duplicate.size > 0;
  const recordSummary = (item: RecordData | undefined) => {
    const summary = item && summaryOf(item);
    if (summary) rows.push({ type: 'compaction', summary, sourceBoundary: true });
  };
  for (const [index, item] of items.entries()) {
    if (options.archive) {
      recordSummary(items[index - 1]);
      if (index === options.summaryIndex) continue;
    }
    const { message } = item, { role } = message;
    if (role === 'thinking') { omitted++; continue; }
    if (role === 'system') { rows.push({ role }); omitted++; continue; }
    if (!['user', 'assistant', 'tool'].includes(role)) { ambiguous = true; continue; }
    const { content } = message;
    if (Array.isArray(content)) {
      omitted += content.filter(part => part?.type === 'imageUrl').length;
      if (content.some(part => !object(part) || (part.type !== 'imageUrl' &&
        (part.type !== 'text' || typeof part.text !== 'string')))) ambiguous = true;
    } else if (typeof content !== 'string') ambiguous = true;
    if (role === 'user') {
      if (Array.isArray(item.contextItems)) omitted += item.contextItems.length;
      else if (item.contextItems !== undefined) ambiguous = true;
    }
    const text = textOf(item);
    if (role === 'user') {
      if (text.trim()) { rows.push({ role, content: text }); messages.push({ role, text }); }
      else if (Array.isArray(content) && content.length || item.contextItems?.length) ambiguous = true;
      continue;
    }
    if (role === 'tool') {
      const callId = message.toolCallId;
      if (typeof callId !== 'string' || !callId || duplicate.has(callId) || Array.isArray(content)) {
        ambiguous = true; continue;
      }
      rows.push({ role, toolCallId: callId, content: text });
      messages.push({ role, callId, text, isError: false });
      continue;
    }
    const calls: NonNullable<Extract<CanonicalContextMessage, { role: 'assistant' }>['calls']>[number][] = [];
    const ids = new Set<string>();
    for (const call of Array.isArray(message.toolCalls) ? message.toolCalls : []) {
      const { id, type, function: fn } = object(call) ? call : {};
      if (type !== 'function' || typeof id !== 'string' || !id || ids.has(id) || !object(fn) ||
        typeof fn.name !== 'string' || !fn.name || typeof fn.arguments !== 'string') { ambiguous = true; continue; }
      ids.add(id);
      calls.push({ callId: id, name: fn.name, argumentsJson: fn.arguments });
    }
    if (message.toolCalls !== undefined && !Array.isArray(message.toolCalls)) ambiguous = true;
    if (text.trim() || calls.length) {
      rows.push({ role, content: text, toolCalls: calls.map(call => ({ id: call.callId, type: 'function',
        function: { name: call.name, arguments: call.argumentsJson } })) });
      messages.push({ role, text, calls });
    }
    const seenResults = new Set<string>();
    for (const state of Array.isArray(item.toolCallStates) ? item.toolCallStates : []) {
      const callId = state?.toolCallId;
      const call = calls.find(call => call.callId === callId);
      if (!call || seenResults.has(callId) || state.toolCall?.id !== callId ||
        state.toolCall?.function?.name !== call.name || state.toolCall?.function?.arguments !== call.argumentsJson) {
        ambiguous = true; continue;
      }
      seenResults.add(callId);
      if (!['done', 'errored', 'canceled'].includes(state.status)) { ambiguous = true; continue; }
      const output: unknown = state.output;
      if (output !== undefined && (!Array.isArray(output) ||
        output.some(part => !object(part) || typeof part.content !== 'string'))) { ambiguous = true; continue; }
      if (Array.isArray(output) && output.some(part => part.hidden === true)) { ambiguous = true; continue; }
      const text = Array.isArray(output) && output.length
        ? output.map(part => portableText(part.content)).join(options.cli ? '\n' : '\n\n') : undefined;
      if (explicit.has(callId)) {
        if (text !== undefined && text !== explicit.get(callId)) ambiguous = true;
        continue;
      }
      if (text === undefined) continue;
      const isError = state.status !== 'done';
      rows.push({ role: 'tool', toolCallId: callId, content: text, isError });
      messages.push({ role: 'tool', callId, text, isError });
    }
    if (item.toolCallStates !== undefined && !Array.isArray(item.toolCallStates)) ambiguous = true;
  }
  if (options.archive) recordSummary(items.at(-1));
  return { rows, messages, omitted, ambiguous };
}

export class ContinueAdapter extends FileAdapter {
  constructor() {
    super({ id: 'continue', name: 'Continue', vendor: 'Continue', env: 'CONTINUE_GLOBAL_DIR', kind: 'json',
      roots: () => [home('.continue')], matches: () => false, records: unchangedRecords,
      metadata: () => fail('invalid', 'Use the Continue native history reader'),
      note: 'Continue IDE and CLI session JSON; only portable on-disk messages are restored.' });
  }

  override async detect(overrides: string[] = []) {
    const configured = process.env.CONTINUE_GLOBAL_DIR;
    const defaults = await resolveExistingRoots([join(configured || home('.continue'), 'sessions')]);
    const roots = new Set(defaults);
    for (const path of await resolveExistingRoots(overrides, true)) {
      const info = await lstat(path).catch(() => undefined);
      if (info?.isFile()) {
        if (isContinueExportFile(path)) roots.add(path);
        continue;
      }
      const nested = await lstat(join(path, 'sessions')).catch(() => undefined);
      if (nested?.isDirectory()) roots.add(join(path, 'sessions'));
      else roots.add(path);
    }
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind,
      detected: roots.size > 0, roots: [...roots] };
  }

  override async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const root of new Set(roots)) {
      if ((await lstat(root).catch(() => undefined))?.isFile()) {
        try {
          const { data, items, sizeBytes, exportedAt } = await readBody(root, undefined, 'export');
          const cwd = workspace(data.workspaceDirectory);
          const project = localProject(this.id, 'fallback', root, null, cwd ? basename(cwd) || 'Continue exports' : 'Continue exports');
          sessions.push({ agentId: this.id, sessionId: data.sessionId, sourcePath: root, sourceProfile: root,
            title: titleOf(data.title) || data.sessionId, createdAt: 0, updatedAt: exportedAt, sizeBytes,
            bodyAvailable: items.some(item => item.message.role === 'user' && !!textOf(item).trim()),
            archived: false, project, projectSource: project.projectSource });
        } catch { warning ??= 'A Continue export could not be read safely.'; }
        continue;
      }
      const catalog = await readCatalog(root);
      const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
      const ids = new Set(catalog.keys());
      for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith('.json') && isId(basename(entry.name, '.json'))) ids.add(basename(entry.name, '.json'));
      }
      for (const id of ids) {
        const sourcePath = join(root, `${id}.json`), entry = catalog.get(id);
        const body = await readBody(sourcePath, id).catch(() => undefined);
        if (!body && !entry) continue;
        const data = body?.data ?? entry;
        const createdAt = normalizeTimestamp(entry?.dateCreated, body?.createdAt ?? 0);
        sessions.push(fromCwd({ agentId: this.id, sessionId: id, sourcePath, title: titleOf(data?.title) || id,
          workspacePath: workspace(data?.workspaceDirectory), createdAt, updatedAt: body?.updatedAt ?? createdAt,
          sizeBytes: body?.sizeBytes ?? 0, bodyAvailable: body?.items.some(item => item.message.role === 'user' && !!textOf(item).trim()) ?? false }));
      }
    }
    return { sessions, warning };
  }

  override async readSession(ref: ExternalSessionRef) {
    if (ref.agentId !== this.id || ref.sourceProfile !== undefined && ref.sourceProfile !== ref.sourcePath) {
      fail('conflict', 'Continue source identity changed');
    }
    const { data, items, sourceHash, createdAt, updatedAt, exported, exportedAt } = await readBody(ref.sourcePath,
      ref.sessionId, ref.sourceProfile !== undefined ? 'export' : 'either', true);
    const cwd = exported ? undefined : workspace(data.workspaceDirectory);
    if (ref.workspacePath !== undefined && ref.workspacePath !== cwd) fail('conflict', 'Continue workspace changed; refresh to retry');
    if (!items.some(item => item.message.role === 'user' && textOf(item).trim())) fail('missing', 'Continue session has no readable user messages');
    const first = items.findIndex(item => item.message.role !== 'system');
    const cli = first >= 0 && isCliSummary(items[first]!);
    const markers = items.flatMap((item, i) => Object.hasOwn(item, 'conversationSummary') ? [i] : []);
    // The IDE skips empty summaries; the CLI replacement still requires an unambiguous marker.
    const boundary = cli ? first : markers.filter(i => items[i]!.conversationSummary !== '').at(-1);
    const archive = publicHistory(items, { cli, archive: true, ...(cli ? { summaryIndex: first } : {}) });
    const tail = boundary === undefined ? archive : publicHistory(items.slice(boundary + 1), { cli });
    const summary = boundary === undefined ? '' : summaryOf(items[boundary]!);
    const validBoundary = (boundary === undefined || !!summary) && (!cli || markers.length === 1);
    const activeContext = !exported && validBoundary && !tail.ambiguous ? portableSnapshot([
      ...(summary ? [{ role: 'user' as const, text: `[Imported Continue conversation summary]\n\n${summary}` }] : []), ...tail.messages,
    ], tail.omitted, 'native-resume') : undefined;
    const catalog = exported ? undefined : await readCatalog(dirname(ref.sourcePath));
    const created = exported ? 0 : normalizeTimestamp(catalog?.get(ref.sessionId)?.dateCreated, createdAt);
    const session = await sessionFromRecords({ agent: this.id, id: ref.sessionId, path: ref.sourcePath,
      sourceHash: computeContentHash(JSON.stringify([sourceHash, created])),
      cwd, title: titleOf(data.title) || ref.sessionId,
      created, updated: exported ? exportedAt : updatedAt, rows: archive.rows,
      warnings: [...(cli ? ['Continue CLI saved a replacement summary; earlier turns may no longer exist in this file.'] : []),
        ...(exported ? ['Continue offline export: continuation uses the saved public archive.'] :
          !activeContext ? ['Continue on-disk continuation could not be verified.'] : [])] });
    return { ...session, ...(activeContext ? { activeContext } : {}) };
  }
}
