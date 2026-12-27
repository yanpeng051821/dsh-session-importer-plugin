import { createHash } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { cleanTitleText, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { home } from './file-adapter.ts';
import { factoryArchiveRecords, factoryContextRecord, factoryDiskContext, factoryPrompt } from './factory-context.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const idPattern = /^[A-Za-z0-9_-]{1,200}$/;
const idOf = (path: string) => path.endsWith('.jsonl') && idPattern.test(basename(path, '.jsonl')) ? basename(path, '.jsonl') : undefined;
export const isFactorySessionFile = (path: string) => !!idOf(path);
const revision = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

async function scan(path: string, body: boolean) {
  const id = idOf(path), info = await lstat(path, { bigint: true });
  if (!id || !info.isFile() || await realpath(path) !== path) fail('invalid', 'Factory requires a regular, non-linked session file');
  const hash = createHash('sha256'), counts = { malformedLines: 0 };
  const records: RecordData[] = [], context: RecordData[] = [];
  let header: { title?: unknown; cwd?: unknown; parent?: unknown } | undefined;
  let first = '', prompts = 0, created = 0, updated = 0, bytes = 0;
  for await (const row of rolloutJsonRows(path, hash, counts, 'Factory', true)) {
    if (row.type === 'session_start') {
      if (header || row.id !== id || row.callingSessionId === id) fail('invalid', 'Factory transcript header does not match its session identity');
      header = { title: row.title, cwd: row.cwd, parent: row.callingSessionId };
    } else if (!header) fail('invalid', 'Factory transcript has no leading session header');
    const timestamp = normalizeTimestamp(row.timestamp, 0);
    if (timestamp) {
      created = created ? Math.min(created, timestamp) : timestamp;
      updated = Math.max(updated, timestamp);
    }
    const prompt = factoryPrompt(row);
    if (prompt.trim()) {
      prompts++;
      first ||= titleCandidateFromUserText(prompt) ?? '';
    }
    if (!body) continue;
    const archive = factoryArchiveRecords([row]), projected = factoryContextRecord(row);
    bytes += Buffer.byteLength(JSON.stringify(archive)) + (projected ? Buffer.byteLength(JSON.stringify(projected)) : 0);
    if (bytes > 64 * 1024 * 1024 || records.length + context.length + archive.length + Number(!!projected) > 250_000) {
      fail('too-large', 'Factory public transcript exceeds its projection limit');
    }
    if (prompts || row.type === 'compaction_state') records.push(...archive);
    if (projected) context.push(projected);
  }
  if (revision(info) !== revision(await lstat(path, { bigint: true })) || await realpath(path) !== path) {
    fail('conflict', 'Factory source changed while reading; preview again');
  }
  if (!header) fail('invalid', 'Factory transcript has no leading session header');
  const cwd = typeof header.cwd === 'string' && !header.cwd.includes('\0') && isAbsolute(header.cwd) ? header.cwd : undefined;
  const parent = typeof header.parent === 'string' && idPattern.test(header.parent) ? header.parent : undefined;
  const title = truncateTitle(cleanTitleText(typeof header.title === 'string' ? header.title : '') || first) || id;
  return { id, cwd, title, parent, created: created || Number(info.birthtimeMs), updated: updated || Number(info.mtimeMs),
    size: Number(info.size), prompts, records, context, malformed: counts.malformedLines, hash: hash.digest('hex') };
}

async function pathsIn(roots: readonly string[]) {
  const result = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    const s = await lstat(root).catch(() => undefined);
    if (s?.isFile() && idOf(root)) { result.add(root); continue; }
    if (!s?.isDirectory()) continue;
    const sessions = join(root, 'sessions');
    const hasSessions = (await lstat(sessions).catch(() => undefined))?.isDirectory();
    const container = hasSessions ? sessions : root;
    const entries = await readdir(container, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = join(container, entry.name);
      if (!hasSessions && entry.isFile() && idOf(path)) result.add(path);
      if (!entry.isDirectory()) continue;
      for (const file of await readdir(path, { withFileTypes: true }).catch(() => [])) {
        const transcript = join(path, file.name);
        if (file.isFile() && idOf(transcript)) result.add(transcript);
      }
    }
  }
  return result;
}

export class FactoryDroidAdapter implements ProviderAdapter {
  readonly id = 'factory-droid';
  readonly displayName = 'Factory Droid';
  readonly vendor = 'Factory';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'Factory JSONL public transcript and verified ID-anchored compaction. Private runtime state is omitted.';

  async detect(overrides: string[] = []) {
    const roots = await resolveExistingRoots([process.env.FACTORY_HOME ?? '', home('.factory'), ...overrides], true);
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of await pathsIn(roots)) try {
      const s = await scan(path, false), bucket = dirname(path);
      const project = localProject(this.id, 'native', bucket, s.cwd ?? null,
        s.cwd ? undefined : basename(bucket));
      sessions.push({ agentId: this.id, sourcePath: path, sessionId: s.id, sourceProfile: bucket,
        workspacePath: s.cwd, title: s.title, createdAt: s.created, updatedAt: s.updated, sizeBytes: s.size,
        bodyAvailable: s.prompts > 0 && !s.malformed, archived: false, project, projectSource: project.projectSource,
        ...(s.parent ? { parentSessionId: s.parent, relation: 'subagent' as const } : {}) });
      if (s.malformed) warning ??= 'Some Factory transcripts contain malformed JSONL records and cannot be imported.';
    } catch { warning ??= 'A Factory transcript could not be read safely.'; }
    const locations = new Map<string, Set<string>>();
    for (const row of sessions) if (row.workspacePath) {
      const paths = locations.get(row.sourceProfile!) ?? new Set<string>();
      paths.add(row.workspacePath);
      locations.set(row.sourceProfile!, paths);
    }
    return { sessions: sessions.map(row => {
      const paths = locations.get(row.sourceProfile!) ?? new Set();
      const path = paths.size === 1 ? [...paths][0]! : null;
      return { ...row, project: localProject(this.id, 'native', row.sourceProfile!, path,
        path ? undefined : basename(row.sourceProfile!)) };
    }), warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const row of (await this.discoverLocal(roots)).sessions) {
      const p = row.project!, existing = groups.get(p.id), path = p.path ?? '';
      groups.set(p.id, { agentId: this.id, id: p.id, displayName: p.displayName, path,
        sourceRoot: dirname(row.sourcePath), sourceRoots: roots, existsOnDisk: !!path && (existing?.existsOnDisk ?? await isDirectory(path)),
        sessionCount: 1 + (existing?.sessionCount ?? 0), lastActiveAt: Math.max(existing?.lastActiveAt ?? 0, row.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(row => row.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath;
    if (!isAbsolute(path) || ref.agentId !== this.id || ref.sessionId !== idOf(path) ||
        ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(path)) fail('invalid', 'Invalid Factory session reference');
    const s = await scan(path, true);
    if (ref.workspacePath !== undefined && ref.workspacePath !== s.cwd) fail('conflict', 'Factory workspace changed; preview again');
    if (s.malformed) fail('invalid', 'Malformed Factory transcript; no partial history was imported');
    if (!s.prompts) fail('missing', 'Factory session has no readable public user messages');
    const source = await sessionFromRecords({ agent: this.id, id: s.id, path, cwd: s.cwd, title: s.title,
      created: s.created, updated: s.updated, rows: s.records, sourceHash: s.hash, warnings: [this.formatNote] });
    const activeContext = factoryDiskContext(s.context);
    return { ...source, ...(activeContext ? { activeContext } : {}),
      ...(s.parent ? { parentSessionId: s.parent, relation: 'subagent' as const } : {}) };
  }
}
