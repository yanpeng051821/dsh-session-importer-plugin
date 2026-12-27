import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { cleanTitleText, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef } from '../ir/types.ts';
import { clineSdkIndexPath, isClineSdkId, readClineSdkIndex, type ClineIndexEntry } from './cline-sdk-index.ts';
import { projectEditorApiContext } from './editor-api-context.ts';
import { fromCwd } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { walkFiles } from './utils.ts';

const maxMetadata = 1024 * 1024, maxDocument = 64 * 1024 * 1024;
const stamp = (s: { dev: bigint; ino: bigint; size: bigint; ctimeNs: bigint; mtimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.ctimeNs}:${s.mtimeNs}`;
const object = (v: unknown): RecordData | undefined => v && typeof v === 'object' && !Array.isArray(v) ? v as RecordData : undefined;
const text = (v: unknown): string | undefined => typeof v === 'string' ? v : undefined;

export function isClineSdkManifest(path: string) {
  const id = basename(dirname(path));
  return isClineSdkId(id) && basename(path) === `${id}.json`;
}

export function clineSdkChildLocation(path: string) {
  const folder = dirname(path), parent = basename(folder);
  const match = /^([a-z0-9][a-z0-9._-]{0,179})\.messages\.json$/i.exec(basename(path));
  if (!match || !isClineSdkId(parent) || match[1] === parent) return;
  return { folder, parent, stem: match[1]!, profile: dirname(folder) };
}

class SessionFiles {
  private readonly observed = new Map<string, string | undefined>();
  private readonly revision = createHash('sha256').update('cline-sdk-v1\n');

  async read(path: string, cap: number, optional = false, strict = !optional) {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      if (!optional) fail('missing', 'Cline SDK session file is missing');
    });
    if (!handle) { this.observed.set(path, undefined); return; }
    try {
      const before = await handle.stat({ bigint: true });
      if (!before.isFile()) fail('invalid', 'Cline SDK artifacts must be regular files');
      if (before.size > BigInt(cap)) fail('too-large', 'Cline SDK artifact exceeds its read limit');
      const bytes = Buffer.alloc(Number(before.size));
      for (let i = 0; i < bytes.length;) {
        const { bytesRead } = await handle.read(bytes, i, bytes.length - i, i);
        if (!bytesRead) fail('conflict', 'Cline SDK artifact changed while reading');
        i += bytesRead;
      }
      if (stamp(before) !== stamp(await handle.stat({ bigint: true }))) fail('conflict', 'Cline SDK artifact changed while reading');
      this.observed.set(path, stamp(before));
      this.revision.update(`${basename(path)}:${bytes.length}\n`).update(bytes);
      try {
        const parsed = object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
        if (parsed || !strict) return parsed;
      } catch { /* A corrupt optional compaction does not prevent archive import. */ }
      if (strict) fail('invalid', 'Invalid Cline SDK session JSON');
    } finally { await handle.close(); }
  }

  async confirm(index?: ClineIndexEntry) {
    for (const [path, expected] of this.observed) {
      const actual = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if ((actual && (!actual.isFile() || stamp(actual) !== expected)) || (!actual && expected !== undefined)) {
        fail('conflict', 'Cline SDK source changed while reading; preview again');
      }
    }
    if (index) this.revision.update(JSON.stringify(index));
    return this.revision.digest('hex');
  }
}

function metadata(value: RecordData | undefined, id: string, index?: ClineIndexEntry) {
  if (!value && !index) fail('missing', 'Cline SDK session file is missing');
  if (value && (value.version !== 1 || typeof value.source !== 'string' || typeof value.started_at !== 'string')) {
    fail('invalid', 'Unsupported Cline SDK manifest');
  }
  if (value && (value.session_id !== id || (index && value.source !== index.source))) {
    fail('conflict', 'Cline SDK manifest and index disagree on session identity');
  }
  if (index?.child) fail('invalid', 'Cline SDK child session is not an independent transcript');
  const absolutePath = (...values: unknown[]) => values.find((path): path is string => typeof path === 'string' && isAbsolute(path));
  const cwd = absolutePath(index?.cwd, value?.cwd);
  const workspaceRoot = absolutePath(index?.workspaceRoot, value?.workspace_root);
  return { cwd: cwd ?? workspaceRoot, workspacePath: workspaceRoot ?? cwd,
    source: value?.source ?? index?.source,
    title: truncateTitle(cleanTitleText(text(value?.metadata?.title)) || cleanTitleText(index?.title)),
    created: normalizeTimestamp(index?.startedAt ?? value?.started_at, 0),
    updated: normalizeTimestamp(index?.updatedAt ?? value?.ended_at ?? index?.startedAt ?? value?.started_at, 0) };
}

// Match the SDK's display normalization before hashing v2 durable prefix fields.
function displayInput(input: string) {
  let out = input.trim();
  for (const tag of ['user_input', 'user_command']) {
    const matches = out.matchAll(new RegExp(`<${tag}\\b[^>]*>|</${tag}>`, 'g'));
    const parts: string[] = [];
    let opening: RegExpMatchArray | undefined, cursor = 0;
    for (const match of matches) {
      if (match[0][1] !== '/') { opening ??= match; continue; }
      if (!opening) continue;
      parts.push(out.slice(cursor, opening.index), out.slice(opening.index! + opening[0].length, match.index));
      cursor = match.index! + match[0].length;
      opening = undefined;
    }
    out = (cursor ? parts.join('') + out.slice(cursor) : out.replace(new RegExp(`<${tag}[^>]*>`, 'g'), '')).trim();
  }
  const parts: string[] = [];
  let cursor = 0;
  for (let open = out.indexOf('<mode_notice>'); open !== -1; open = out.indexOf('<mode_notice>', cursor)) {
    const end = out.indexOf('</mode_notice>', open + '<mode_notice>'.length);
    if (end < 0) break;
    parts.push(out.slice(cursor, open));
    cursor = end + '</mode_notice>'.length;
  }
  out = (parts.join('') + out.slice(cursor)).trim();
  const trimmed = input.trim();
  const command = trimmed.toLowerCase().endsWith('</user_command>') ? /^<user_command\b([^>]*)>/i.exec(trimmed) : null;
  const slash = command && /slash="([^"]+)"/i.exec(command[1]!)?.[1]?.trim();
  if (!slash) return out;
  const team = 'spawn a team of agents for the following task:';
  if (slash.toLowerCase() === 'team') {
    const task = out.toLowerCase().startsWith(team) ? out.slice(team.length).trim() : out;
    return task ? `/team ${task}` : '/team';
  }
  return out ? `/${slash} ${out}` : `/${slash}`;
}

function messageArray(value: unknown): RecordData[] | undefined {
  if (!Array.isArray(value) || !value.every(r => object(r) && (r.role === 'user' || r.role === 'assistant') &&
    (typeof r.content === 'string' || Array.isArray(r.content) && r.content.every((b: unknown) => object(b) &&
      (object(b)?.type !== 'text' || typeof object(b)?.text === 'string'))))) return;
  return value as RecordData[];
}

function prefixDigest(rows: RecordData[], count: number) {
  const hash = createHash('sha256').update(`cline-session-compaction-source-v2\n${count}\n`);
  for (let i = 0; i < count; i++) {
    const row = rows[i]!;
    const content = row.role !== 'user' ? row.content : typeof row.content === 'string' ? displayInput(row.content) :
      row.content.map((block: RecordData) => block.type === 'text' ? { ...block, text: displayInput(block.text) } : block);
    hash.update(JSON.stringify([['role', row.role], ['content', content],
      ...['agent', 'sessionId', 'metadata', 'modelInfo', 'metrics'].map(key => [key, row[key] ?? null])])).update('\n');
  }
  return `sha256:${hash.digest('hex')}`;
}

function normalized(row: RecordData): RecordData {
  const content = typeof row.content === 'string' ? [{ type: 'text', text: row.content }] : row.content;
  return { role: row.role, timestamp: row.ts, content: content.flatMap((block: RecordData) => {
    if (block.type === 'text') {
      if (row.role === 'user' && /^\s*<(?:environment_details|system-reminder)\b/i.test(block.text)) return [];
      return [{ ...block, text: row.role === 'user' ? displayInput(block.text) : block.text }];
    }
    // The SDK stores file content from local attachments; don't turn it into a prompt.
    if (block.type === 'file') return [{ type: 'image' }];
    return [block];
  }) };
}

const summary = (row: RecordData) => row.role === 'user' &&
  (row.metadata?.kind === 'compaction_summary' || row.metadata?.kind === 'compaction');
function summaryText(row: RecordData): string {
  return row.content.filter((b: RecordData) => b.type === 'text').map((b: RecordData) => b.text).join('\n').trim();
}

function archiveMessages(rows: RecordData[]) {
  return rows.filter(row => row.metadata?.displayOnly !== true).flatMap(row => {
    const message = normalized(row);
    if (!summary(row)) return [message];
    const value = summaryText(message);
    return value ? [{ type: 'compaction', timestamp: row.ts, summary: value, sourceBoundary: true }] : [];
  });
}

type ChildLocation = NonNullable<ReturnType<typeof clineSdkChildLocation>>;

async function loadChild(files: SessionFiles, path: string, loc: ChildLocation, parentSource: string,
  getEntry: (id: string) => ClineIndexEntry | undefined) {
  const body = await files.read(path, maxDocument);
  const id = text(body?.sessionId), origin = object(body?.origin), label = text(origin?.subagent);
  if (!id || !label || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(label) || body?.version !== 1 ||
      origin?.sessionId !== id || origin.parentThreadId !== loc.parent || origin.source !== parentSource) {
    fail('invalid', 'Cline SDK child transcript identity is unsupported');
  }
  // The SDK derives artifact names from the native run ID, not the index's stored path.
  const base = `${loc.parent}__teamtask__${label}__`;
  const suffix = id.startsWith(base) ? id.slice(base.length) : '';
  const verified = (body.agent === 'teammate' && body.taskType === 'team' && /^[\w-]{1,32}$/.test(suffix) &&
        loc.stem === `${label}__${suffix}`) ||
    (body.agent === 'subagent' && body.taskType === 'subagent_task' && id === `${loc.parent}__${label}` && loc.stem === label);
  if (!verified) fail('conflict', 'Cline SDK child transcript does not match the file identity');
  const index = getEntry(id);
  if (index && (!index.child || index.parentSessionId !== loc.parent || index.source !== origin.source ||
      index.agentId !== undefined && index.agentId !== label)) fail('conflict', 'Cline SDK child index disagrees on identity');
  const rows = messageArray(body.messages);
  if (!rows || rows.some(row => row.sessionId !== undefined && row.sessionId !== id)) fail('invalid', 'Invalid Cline SDK child messages');
  const archive = archiveMessages(rows);
  const prompt = archive.find(row => row.role === 'user' && summaryText(row));
  const title = titleCandidateFromUserText(index?.title) ?? (prompt && titleCandidateFromUserText(summaryText(prompt))) ?? label;
  return { id, label, archive, index, title, bodyAvailable: !!prompt,
    created: normalizeTimestamp(index?.startedAt ?? rows[0]?.ts, 0),
    updated: normalizeTimestamp(index?.updatedAt ?? body.updated_at, 0) };
}

export async function readClineSdkChild(ref: ExternalSessionRef, loc: ChildLocation) {
  if (ref.agentId !== 'cline' || ref.sourceProfile !== undefined && ref.sourceProfile !== loc.profile ||
      !isAbsolute(ref.sourcePath) || await realpath(ref.sourcePath) !== ref.sourcePath) {
    fail('invalid', 'Invalid Cline SDK child source identity');
  }
  const indexPath = await clineSdkIndexPath(loc.profile);
  const parentIndex = readClineSdkIndex(indexPath, loc.parent).get(loc.parent);
  const files = new SessionFiles();
  const parent = metadata(await files.read(join(loc.folder, `${loc.parent}.json`), maxMetadata, true, true), loc.parent, parentIndex);
  const child = await loadChild(files, ref.sourcePath, loc, parent.source, id => readClineSdkIndex(indexPath, id).get(id));
  if (ref.sessionId !== child.id || ref.workspacePath !== undefined && ref.workspacePath !== parent.workspacePath) {
    fail('conflict', 'Cline SDK child selection identity changed');
  }
  if (!child.bodyAvailable) fail('missing', 'Cline SDK child has no readable user messages');
  const unchanged = (id: string, expected?: ClineIndexEntry) =>
    JSON.stringify(readClineSdkIndex(indexPath, id).get(id)) === JSON.stringify(expected);
  if (!unchanged(loc.parent, parentIndex) || !unchanged(child.id, child.index)) fail('conflict', 'Cline SDK index changed while reading');
  const sourceHash = createHash('sha256').update(await files.confirm(child.index)).update(JSON.stringify(parentIndex ?? null)).digest('hex');
  const source = await sessionFromRecords({ agent: 'cline', id: child.id, path: ref.sourcePath, cwd: parent.cwd,
    title: child.title, created: child.created || parent.created, updated: child.updated || parent.updated,
    rows: child.archive, sourceHash, warnings: ['Cline SDK child archive only; no verified native continuation window.'] });
  return { ...source, relation: 'subagent' as const, parentSessionId: loc.parent, rootSessionId: loc.parent, agentLabel: child.label };
}

export async function readClineSdk(ref: ExternalSessionRef) {
  const path = ref.sourcePath, folder = dirname(path), id = ref.sessionId;
  if (!isClineSdkManifest(path) || basename(folder) !== id) fail('invalid', 'Invalid Cline SDK session selection');
  const folderInfo = await lstat(folder).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!folderInfo) fail('missing', 'Cline SDK session body is missing');
  if (!folderInfo.isDirectory()) fail('invalid', 'Cline SDK session directory must not be a symbolic link');
  const indexPath = await clineSdkIndexPath(dirname(folder));
  const index = readClineSdkIndex(indexPath, id).get(id);
  const files = new SessionFiles();
  const manifest = await files.read(path, maxMetadata, true, true);
  const meta = metadata(manifest, id, index);
  const bodyPath = join(folder, `${id}.messages.json`);
  const snapshotPath = join(folder, `${id}.compaction.json`);
  // Never follow manifest links outside this session (including stale links from another device).
  const body = await files.read(bodyPath, maxDocument);
  if (body?.version !== 1 || body.sessionId !== id || (body.agent !== undefined && body.agent !== 'lead') ||
    (body.origin !== undefined && (body.origin?.sessionId !== id || body.origin?.parentThreadId ||
      body.origin?.subagent))) fail('invalid', 'Cline SDK transcript version or identity is unsupported');
  const rows = messageArray(body.messages);
  if (!rows) fail('invalid', 'Invalid Cline SDK transcript messages');
  const publicRows = rows.filter(row => row.metadata?.displayOnly !== true);
  const state = !manifest?.compaction_path || resolve(folder, String(manifest.compaction_path)) === resolve(snapshotPath)
    ? await files.read(snapshotPath, maxDocument, true) : undefined;
  const count = state?.source_message_count;
  const saved = messageArray(state?.messages);
  const verified = state?.version === 1 && typeof state.updated_at === 'string' && Number.isFinite(Date.parse(state.updated_at)) &&
    (state.conversation_id === undefined || state.conversation_id === id) && !!saved?.length &&
    Number.isSafeInteger(count) && count > 0 && count <= publicRows.length && prefixDigest(publicRows, count) === state.source_prefix_hash;
  const activeContext = verified && saved ? projectEditorApiContext(
    [...saved.filter(row => row.metadata?.displayOnly !== true), ...publicRows.slice(count)].map(row => {
      const message = normalized(row);
      return summary(row) ? { ...message, isSummary: true } : message;
    }), { summaryLabel: 'Cline SDK' }) : undefined;

  const archive = archiveMessages(publicRows);
  if (!archive.some(row => row.role === 'user' && summaryText(row))) fail('missing', 'Cline SDK has no readable public user messages');
  if (JSON.stringify(readClineSdkIndex(indexPath, id).get(id)) !== JSON.stringify(index)) {
    fail('conflict', 'Cline SDK index entry changed while reading; preview again');
  }
  const session = await sessionFromRecords({ ...meta, agent: 'cline', id, path, rows: archive, sourceHash: await files.confirm(index),
    warnings: [activeContext ? 'Cline SDK continuation uses a prefix-verified portable snapshot.' :
      'Cline SDK archive only; no matching portable compaction state.'] });
  return activeContext ? { ...session, activeContext } : session;
}

export async function discoverClineSdk(roots: readonly string[]): Promise<DiscoveredSession[]> {
  const result: DiscoveredSession[] = [];
  for (const root of roots) {
    const indexed = readClineSdkIndex(await clineSdkIndexPath(root));
    const candidates = new Map([...indexed.keys()].map(id => [id, join(root, id, `${id}.json`)]));
    for (const path of await walkFiles(root, (_, path) => isClineSdkManifest(path), 1)) candidates.set(basename(dirname(path)), path);
    for (const [sessionId, path] of candidates) try {
      const entry = indexed.get(sessionId);
      if (entry?.child) continue;
      const folder = dirname(path);
      const folderInfo = await lstat(folder).catch(() => undefined);
      if (folderInfo && !folderInfo.isDirectory()) continue;
      const meta = metadata(await new SessionFiles().read(path, maxMetadata, true, true), sessionId, entry);
      const info = await lstat(join(folder, `${sessionId}.messages.json`)).catch(() => undefined);
      const sizeBytes = info?.isFile() ? info.size : 0;
      const parent = fromCwd({ agentId: 'cline', sessionId, sourcePath: path, workspacePath: meta.workspacePath, title: meta.title || sessionId,
        createdAt: meta.created, updatedAt: meta.updated, sizeBytes, bodyAvailable: sizeBytes > 0 && sizeBytes <= maxDocument });
      result.push(parent);
      if (!folderInfo || await realpath(folder) !== folder) continue;
      for (const file of await readdir(folder, { withFileTypes: true })) {
        const childPath = join(folder, file.name), loc = clineSdkChildLocation(childPath);
        if (!file.isFile() || !loc) continue;
        try {
          const child = await loadChild(new SessionFiles(), childPath, loc, meta.source, id => indexed.get(id));
          result.push({ ...parent, sessionId: child.id, sourcePath: childPath, sourceProfile: loc.profile, title: child.title,
            sizeBytes: (await lstat(childPath)).size, bodyAvailable: child.bodyAvailable, parentSessionId: sessionId, rootSessionId: sessionId,
            relation: 'subagent', agentLabel: child.label, createdAt: child.created || meta.created, updatedAt: child.updated || meta.updated });
        } catch { /* Unverified siblings do not hide the parent or another child. */ }
      }
    } catch { /* Invalid metadata or disagreeing source identities are not catalog entries. */ }
  }
  return result;
}
