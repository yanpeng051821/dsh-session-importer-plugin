import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { close, constants, fstat, open } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { promisify } from 'node:util';
import { crc32 } from 'node:zlib';
import yauzl, { type Entry, type ZipFile } from 'yauzl';
import { normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, ImporterError, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { resolveExistingRoots } from './utils.ts';

const agent = 'augment-ide', name = 'Augment Code (IDE export)';
const note = 'Augment IDE offline export. Exported exchanges may be incomplete; native model context is not available.';
const indexSchema = 'augment-thread-export/1', bodySchema = 'augment-thread-projection/4';
const openFd = promisify(open), closeFd = promisify(close), statFd = promisify(fstat);
const threadPath = /^threads\/([A-Za-z0-9._-]{1,240})\.json$/;
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const key = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 4096 && !v.includes('\0');
const stamp = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
export const isAugmentIdeZip = (path: string) => /\.zip$/i.test(path);

async function *sources(roots: readonly string[]) {
  const seen = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    const paths = (await lstat(root)).isFile() ? [root] : (await readdir(root, { withFileTypes: true }))
      .filter(e => e.isFile() && /^augment-threads-.*\.zip$/i.test(e.name)).map(e => join(root, e.name));
    for (const path of paths) if (isAugmentIdeZip(path) && !seen.has(path)) { seen.add(path); yield path; }
  }
}

async function entryJson(zip: ZipFile, entry: Entry, limit: number) {
  const type = (entry.externalFileAttributes >>> 16) & 0o170000;
  if (entry.isEncrypted() || (type && type !== 0o100000) || ![0, 8].includes(entry.compressionMethod)) {
    fail('invalid', 'Unsupported Augment ZIP member');
  }
  if (entry.uncompressedSize > limit) fail('too-large', 'Augment ZIP member exceeds its read limit');
  let crc = 0, size = 0;
  const chunks: Buffer[] = [];
  try {
    const stream = await zip.openReadStreamPromise(entry);
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > limit) fail('too-large', 'Augment ZIP member exceeds its read limit');
      crc = crc32(chunk, crc);
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof ImporterError) throw error;
    fail('invalid', 'Unreadable Augment ZIP member');
  }
  if (size !== entry.uncompressedSize || crc !== entry.crc32) fail('invalid', 'Augment ZIP member failed integrity checks');
  const bytes = Buffer.concat(chunks, size);
  let data: unknown;
  try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { fail('invalid', 'Invalid Augment export JSON'); }
  if (!object(data)) fail('invalid', 'Invalid Augment export record');
  return { data, bytes };
}

async function withArchive<T>(path: string, visit: (zip: ZipFile, entries: Map<string, Entry>, index: RecordData[]) => Promise<T>) {
  if (!isAbsolute(path) || normalize(path) !== path || !isAugmentIdeZip(path) || await realpath(path) !== path) {
    fail('invalid', 'Invalid Augment IDE export path');
  }
  const fd = await openFd(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let zip: ZipFile | undefined;
  try {
    const before = await statFd(fd, { bigint: true });
    if (!before.isFile()) fail('invalid', 'Augment export must be a regular file');
    if (before.size > 512n * 1024n * 1024n) fail('too-large', 'Augment ZIP exceeds 512 MiB');
    try { zip = await yauzl.fromFdPromise(fd, { autoClose: false, strictFileNames: true }); }
    catch { fail('invalid', 'Invalid Augment ZIP archive'); }
    if (zip.entryCount > 8192) fail('too-large', 'Augment ZIP has too many entries');
    const entries = new Map<string, Entry>();
    for await (const entry of zip.eachEntry()) {
      if (entries.has(entry.fileName)) fail('invalid', 'Duplicate Augment ZIP member');
      entries.set(entry.fileName, entry);
    }
    const manifest = entries.get('index.json');
    if (!manifest) fail('invalid', 'Missing Augment IDE export index');
    const { data } = await entryJson(zip, manifest, 4 * 1024 * 1024);
    if (data.schema !== indexSchema || !Array.isArray(data.threads)) fail('invalid', 'Unsupported Augment IDE export index');
    const ids = new Set<string>(), files = new Set<string>();
    for (const row of data.threads) {
      if (!object(row) || !key(row.threadId) || ids.has(row.threadId) ||
        typeof row.file !== 'string' || !threadPath.test(row.file) || files.has(row.file) ||
        !object(row.stats) || !Number.isSafeInteger(row.stats.exchanges) || row.stats.exchanges < 0 ||
        !Number.isSafeInteger(row.stats.truncations) || row.stats.truncations < 0) fail('invalid', 'Invalid Augment thread index entry');
      ids.add(row.threadId);
      files.add(row.file);
    }
    const result = await visit(zip, entries, data.threads);
    if (stamp(before) !== stamp(await statFd(fd, { bigint: true })) || stamp(before) !== stamp(await lstat(path, { bigint: true })) ||
      await realpath(path) !== path) fail('conflict', 'Augment IDE export changed during review');
    return result;
  } finally {
    if (zip) { const closed = once(zip, 'close'); zip.close(); await closed; }
    else await closeFd(fd);
  }
}

function partsOf(entries: Map<string, Entry>, file: string) {
  const stem = file.replace(/\.json$/, '').replace(/\.part1$/, '');
  const whole = entries.get(`${stem}.json`), first = entries.get(`${stem}.part1.json`);
  const parts: Entry[] = [];
  for (const [member, entry] of entries) {
    if (!member.startsWith(`${stem}.part`)) continue;
    if (/^[1-9]\d*\.json$/.test(member.slice(stem.length + 5))) parts.push(entry);
  }
  if (whole && file === whole.fileName && !parts.length) return [whole];
  if (whole || !first || file !== first.fileName || parts.length < 2 || parts.length > 512) return [];
  const ordered: Entry[] = [];
  for (let ordinal = 1; ordinal <= parts.length; ordinal++) {
    const entry = entries.get(`${stem}.part${ordinal}.json`);
    if (!entry) return [];
    ordered.push(entry);
  }
  return ordered;
}

function describe(path: string, row: RecordData, parts: Entry[]): DiscoveredSession {
  const sourceProfile = dirname(path);
  // The recorded root belongs to the exporting machine, not a local DSH cwd.
  const root = key(row.workspaceRoot) ? row.workspaceRoot : undefined;
  const label = root?.split(/[\\/]/).filter(Boolean).at(-1) ?? 'Augment IDE Export';
  const project = localProject(agent, 'fallback', JSON.stringify([path, root]), null, label);
  const createdAt = normalizeTimestamp(row.createdAt, 0), updatedAt = Math.max(createdAt, normalizeTimestamp(row.updatedAt, 0));
  return { agentId: agent, sessionId: row.threadId, sourcePath: path, sourceProfile, project, projectSource: project.projectSource,
    title: titleCandidateFromUserText(typeof row.title === 'string' ? row.title : undefined) ?? row.threadId,
    createdAt, updatedAt, sizeBytes: parts.reduce((n, part) => n + part.uncompressedSize, 0),
    bodyAvailable: parts.length > 0 && row.stats.exchanges > 0, archived: false };
}

function dialogue(exchanges: RecordData[], warnings: string[]) {
  const rows: RecordData[] = [], pending = new Map<string, string>();
  let started = false, ordinal = 0, elided = false;
  for (const exchange of exchanges) {
    if (exchange.request_id === '__turns_elided__') {
      pending.clear(); started = false; elided = true; continue;
    }
    for (const item of Array.isArray(exchange.tool_results) ? exchange.tool_results : []) {
      if (!object(item) || !key(item.toolUseId) || typeof item.content !== 'string') continue;
      const callId = pending.get(item.toolUseId);
      if (!callId) continue;
      pending.delete(item.toolUseId);
      rows.push({ role: 'tool', toolCallId: callId, content: item.content, isError: item.isError === true, timestamp: exchange.timestamp });
    }
    const ask = portableText(exchange.request_message);
    if (ask.trim()) { started = true; rows.push({ role: 'user', content: ask, timestamp: exchange.timestamp }); }
    pending.clear();
    if (!started) continue;
    const answer = portableText(exchange.response_text), calls = [];
    for (const item of Array.isArray(exchange.tool_calls) ? exchange.tool_calls : []) {
      if (!object(item) || !key(item.toolUseId) || !key(item.name) || item.argsTruncated !== false ||
        typeof item.args !== 'string' || pending.has(item.toolUseId)) continue;
      let args: unknown;
      try { args = JSON.parse(item.args); } catch { continue; }
      if (!object(args)) continue;
      const id = `augment-ide-${++ordinal}`;
      pending.set(item.toolUseId, id);
      calls.push({ type: 'function', id, function: { name: item.name, arguments: item.args } });
    }
    if (answer.trim() || calls.length) rows.push({ role: 'assistant', content: answer, tool_calls: calls, timestamp: exchange.timestamp });
  }
  if (elided) warnings.push('The source export explicitly elided some exchanges.');
  return rows;
}

export class AugmentIdeAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = name;
  readonly vendor = 'Augment Code';
  readonly storageKind = 'json' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const roots: string[] = [];
    for (const root of await resolveExistingRoots([process.env.AUGMENT_IDE_EXPORT_DIR ?? '', ...overrides], true)) {
      for await (const path of sources([root])) try {
        await withArchive(path, async () => undefined); roots.push(root); break;
      } catch { /* Not a supported offline export. */ }
    }
    return { agentId: agent, displayName: name, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for await (const path of sources(roots)) try {
      sessions.push(...await withArchive(path, async (_zip, entries, rows) => rows.map(row => describe(path, row, partsOf(entries, row.file)))));
    } catch { warning ??= 'An Augment IDE export could not be verified.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, prior = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.id, displayName: p.displayName, sourceRoot: s.sourcePath,
        sourceRoots: roots, existsOnDisk: false, sessionCount: (prior?.sessionCount ?? 0) + 1,
        lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, s.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal([workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    if (ref.agentId !== agent || !key(ref.sessionId) || ref.workspacePath !== undefined ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(ref.sourcePath)) fail('invalid', 'Invalid Augment IDE session reference');
    return withArchive(ref.sourcePath, async (zip, entries, index) => {
      const row = index.find(row => row.threadId === ref.sessionId);
      if (!row) fail('missing', 'Augment thread is not in the export index');
      const parts = partsOf(entries, row.file);
      if (!parts.length) fail('invalid', 'Augment thread has missing or ambiguous parts');
      if (parts.reduce((n, p) => n + p.uncompressedSize, 0) > 64 * 1024 * 1024) fail('too-large', 'Augment thread exceeds 64 MiB');
      const info = describe(ref.sourcePath, row, parts);
      const hash = createHash('sha256').update(JSON.stringify(row)), exchanges: RecordData[] = [];
      for (const [i, part] of parts.entries()) {
        const { data, bytes } = await entryJson(zip, part, 32 * 1024 * 1024);
        if (data.schema !== bodySchema || data.threadId !== row.threadId || data.workspaceRoot !== row.workspaceRoot ||
          data.title !== row.title || !Array.isArray(data.exchanges) ||
          (parts.length === 1 ? data.part !== undefined || data.partCount !== undefined : data.part !== i + 1 || data.partCount !== parts.length)) {
          fail('invalid', 'Augment thread part does not match the index');
        }
        if (exchanges.length + data.exchanges.length > 100_000) fail('too-large', 'Augment thread has too many exchanges');
        for (const item of data.exchanges) {
          if (!object(item) || typeof item.request_message !== 'string') fail('invalid', 'Invalid Augment thread exchange');
          exchanges.push(item);
        }
        hash.update('\0').update(bytes);
      }
      const elided = exchanges.filter(e => e.request_id === '__turns_elided__');
      const omitted = elided.length === 1 ? Number(/^\[([1-9]\d*) turns elided\]$/.exec(elided[0]!.request_message)?.[1]) : 0;
      if (elided.length > 1 || !Number.isSafeInteger(omitted) ||
        row.stats.exchanges !== exchanges.length - elided.length + omitted) {
        fail('invalid', 'Augment thread exchange count does not match its index');
      }
      const warnings = [note];
      if (row.stats.truncations) warnings.push('The source export truncated some tool payloads.');
      const rows = dialogue(exchanges, warnings);
      if (!rows.some(r => r.role === 'user')) fail('missing', 'Augment thread has no readable user messages');
      return sessionFromRecords({ agent, id: info.sessionId, path: info.sourcePath, title: info.title === info.sessionId ? undefined : info.title,
        created: info.createdAt, updated: info.updatedAt, rows, sourceHash: hash.digest('hex'), warnings });
    });
  }
}
