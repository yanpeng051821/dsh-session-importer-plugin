import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, sep } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, ImporterError, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { readTranscriptTitle } from './titles.ts';
import { isDirectory, readHeadLines, resolveExistingRoots, walkFiles } from './utils.ts';

const agent = 'cowork';
const localFile = /^(local_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.json$/i;
const cliId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const childFile = /^agent-[a-z0-9_-]+\.jsonl$/i;
const object = (x: unknown): x is RecordData => !!x && typeof x === 'object' && !Array.isArray(x);
const token = (x: unknown): x is string => typeof x === 'string' && !!x.trim() && !x.includes('\0');
const title = (x: unknown) => typeof x === 'string' ? titleCandidateFromUserText(x) : undefined;
const note = 'Claude Cowork public transcript. Desktop runtime and native model context are not migrated.';
const stamp = (info: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;

function metaPathFor(path: string) {
  if (localFile.test(basename(path))) return path;
  const marker = `${sep}.claude${sep}projects${sep}`;
  const i = path.lastIndexOf(marker);
  if (i < 0) return;
  const metaPath = path.slice(0, i) + '.json', parts = path.slice(i + marker.length).split(sep);
  if (!localFile.test(basename(metaPath))) return;
  if (parts.length === 2 && cliId.test(basename(parts[1]!, '.jsonl')) && parts[1]!.endsWith('.jsonl') ||
    parts.length >= 4 && cliId.test(parts[1]!) && parts[2] === 'subagents' && childFile.test(parts.at(-1)!)) return metaPath;
}

export const isCoworkFile = (path: string) => metaPathFor(path) !== undefined;

async function readMeta(path: string) {
  const id = localFile.exec(basename(path))?.[1];
  if (!id || await realpath(path) !== path) fail('invalid', 'Cowork metadata must be a local regular file');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.size > 2n * 1024n * 1024n) fail('invalid', 'Unsupported Cowork metadata file');
    const bytes = Buffer.alloc(Number(info.size));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const revision = stamp(info);
    if (bytesRead !== bytes.length || revision !== stamp(await lstat(path, { bigint: true }))) fail('conflict', 'Cowork metadata changed while reading');
    const row: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!object(row) || row.sessionId !== id || row.cliSessionId !== undefined && row.cliSessionId !== null &&
      !(typeof row.cliSessionId === 'string' && cliId.test(row.cliSessionId))) fail('invalid', 'Cowork metadata identity does not match its file');
    const folders = Array.isArray(row.userSelectedFolders)
      ? [...new Set(row.userSelectedFolders.filter((x): x is string => token(x) && isAbsolute(x)).map(x => normalize(x)))] : [];
    const profile = dirname(path), folder = folders[0];
    const projectSource = folder ? 'native' : 'fallback';
    const project = localProject(agent, projectSource, JSON.stringify([profile, folder ?? null]), folder ?? null, folder ? undefined : 'Cowork');
    return { id, cli: typeof row.cliSessionId === 'string' ? row.cliSessionId : undefined, profile, project: { ...project, roots: folders },
      folder, title: title(row.title), created: normalizeTimestamp(row.createdAt, 0) || Math.round(Number(info.birthtimeMs)),
      updated: Math.max(normalizeTimestamp(row.lastActivityAt, 0), Math.round(Number(info.mtimeMs))), revision };
  } finally { await handle.close(); }
}

const dirs = (root: string) => readdir(root, { withFileTypes: true }).catch(() => []);
async function *metadataFiles(roots: readonly string[]) {
  const seen = new Set<string>();
  async function *scan(root: string, depth: number): AsyncGenerator<string> {
    for (const d of await dirs(root)) {
      const path = join(root, d.name);
      if (d.isFile() && localFile.test(d.name)) yield path;
      else if (depth && d.isDirectory() && !/^(?:local_|\.|skills-plugin$|node_modules$)/.test(d.name)) yield* scan(path, depth - 1);
    }
  }
  for (const root of await resolveExistingRoots(roots, true)) {
    const direct = metaPathFor(root) ?? (localFile.test(basename(root) + '.json') && (await lstat(root)).isDirectory() ? root + '.json' : undefined);
    for await (const path of direct ? [direct] : scan(root, 2)) if (!seen.has(path)) { seen.add(path); yield path; }
  }
}

async function transcriptFiles(path: string, meta: Awaited<ReturnType<typeof readMeta>>) {
  if (!meta.cli) return { main: undefined, children: [] as string[] };
  const projects = join(dirname(path), meta.id, '.claude', 'projects');
  const resolved = await realpath(projects).catch(() => undefined);
  if (resolved !== projects) return { main: undefined, children: [] as string[] };
  const matches: string[] = [];
  for (const entry of await dirs(projects)) {
    if (!entry.isDirectory()) continue;
    const candidate = join(projects, entry.name, meta.cli + '.jsonl');
    if ((await lstat(candidate).catch(() => undefined))?.isFile()) matches.push(candidate);
  }
  if (matches.length > 1) fail('conflict', 'Cowork main transcript is ambiguous');
  const main = matches[0];
  const subagents = main ? join(dirname(main), meta.cli, 'subagents') : undefined;
  const children = subagents && await realpath(subagents).catch(() => undefined) === subagents
    ? (await walkFiles(subagents, name => childFile.test(name), 6)).sort() : [];
  return { main, children };
}

function identity(path: string, meta: Awaited<ReturnType<typeof readMeta>>, main?: string) {
  return path === main ? meta.id : `${meta.id}:${basename(path, '.jsonl')}`;
}

function isPublic(row: RecordData) {
  return !row.isMeta && !row.isCompactSummary && !row.isVisibleInTranscriptOnly &&
    (row.type === 'user' || row.type === 'assistant') && row.message?.role === row.type;
}

function textOf(value: unknown) {
  const blocks = typeof value === 'string' ? [{ type: 'text', text: value }] : Array.isArray(value) ? value : [];
  return portableText(blocks.filter(b => object(b) && b.type === 'text' && typeof b.text === 'string' &&
    !/^\s*<(?:system-reminder|local-command-(?:stdout|caveat)|command-name|command-args)\b/i.test(b.text)));
}

function message(row: RecordData): RecordData | undefined {
  if (!isPublic(row)) return;
  const value = row.message.content;
  const content = textOf(value);
  const blocks: RecordData[] = Array.isArray(value) ? value.filter(object) : [];
  if (row.type === 'assistant') {
    const calls = blocks.filter(b => b.type === 'tool_use' && token(b.id) && token(b.name) && object(b.input))
      .map(b => ({ type: 'tool_use', id: b.id, name: b.name, input: b.input }));
    if (content.trim() || calls.length) return { role: 'assistant', content: [{ type: 'text', text: content }, ...calls], timestamp: row.timestamp };
  } else {
    const results = blocks.filter(b => b.type === 'tool_result' && token(b.tool_use_id))
      .map(b => ({ type: 'tool_result', tool_use_id: b.tool_use_id, content: textOf(b.content), is_error: b.is_error === true }));
    if (content.trim() || results.length) return { role: 'user', content: [{ type: 'text', text: content }, ...results], timestamp: row.timestamp };
  }
}

async function readHistory(path: string, expected: string, child: boolean) {
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || await realpath(path) !== path) fail('invalid', 'Cowork transcript must be a local regular file');
  const hash = createHash('sha256'), counts = { malformedLines: 0 };
  const nodes = new Map<string, { parent: string | null; row?: RecordData }>();
  let last: string | undefined, bytes = 0, customTitle: string | undefined, aiTitle: string | undefined;
  for await (const raw of rolloutJsonRows(path, hash, counts, 'Cowork', true)) {
    if (counts.malformedLines) fail('invalid', 'Malformed Cowork transcript');
    if (raw.sessionId !== undefined && raw.sessionId !== expected) fail('conflict', 'Cowork transcript identity changed');
    if (raw.type === 'custom-title') { customTitle = title(raw.customTitle) ?? customTitle; continue; }
    if (raw.type === 'ai-title') { aiTitle = title(raw.aiTitle) ?? aiTitle; continue; }
    if ((!child && raw.isSidechain) || !['user', 'assistant', 'system'].includes(String(raw.type)) || !token(raw.uuid)) continue;
    const parent = raw.subtype === 'compact_boundary' && raw.parentUuid === null && token(raw.logicalParentUuid)
      ? raw.logicalParentUuid : raw.parentUuid;
    if (nodes.has(raw.uuid) || parent !== null && !token(parent)) fail('invalid', 'Invalid Cowork transcript branch');
    const row = message(raw);
    bytes += Buffer.byteLength(raw.uuid) + (token(parent) ? Buffer.byteLength(parent) : 0) +
      (row ? Buffer.byteLength(JSON.stringify(row)) : 0) + 128;
    if (bytes > 64 * 1024 * 1024) fail('too-large', 'Cowork public projection exceeds 64 MiB');
    nodes.set(raw.uuid, { parent, row });
    if (row) last = raw.uuid;
  }
  if (counts.malformedLines) fail('invalid', 'Malformed Cowork transcript');
  if (stamp(before) !== stamp(await lstat(path, { bigint: true }))) fail('conflict', 'Cowork transcript changed while reading');
  const rows: RecordData[] = [], seen = new Set<string>();
  for (let key: string | null | undefined = last; key; ) {
    const node = nodes.get(key);
    if (!node || seen.has(key)) fail('invalid', 'Cowork transcript branch is incomplete or cyclic');
    seen.add(key);
    if (node.row) rows.push(node.row);
    key = node.parent;
  }
  rows.reverse();
  const firstUser = rows.findIndex(row => row.role === 'user' && row.content[0]?.text.trim());
  if (firstUser < 0) fail('missing', 'No readable user turns in the Cowork transcript');
  return { rows: rows.slice(firstUser), hash, title: customTitle ?? aiTitle, updated: Math.round(Number(before.mtimeMs)) };
}

export class CoworkAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'Claude Cowork';
  readonly vendor = 'Anthropic';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const candidates = await resolveExistingRoots([process.env.COWORK_DIR ?? '', ...[
      join(homedir(), 'Library/Application Support/Claude'),
      join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'Claude'),
      join(process.env.APPDATA || join(homedir(), 'AppData/Roaming'), 'Claude'),
      join(process.env.LOCALAPPDATA || join(homedir(), 'AppData/Local'), 'Packages/Claude_pzs8sxrjxfjjc/LocalCache/Roaming/Claude'),
    ].map(dir => join(dir, 'local-agent-mode-sessions')), ...overrides], true);
    const roots = [];
    for (const root of candidates) for await (const path of metadataFiles([root])) {
      const meta = await readMeta(path).catch(() => undefined);
      if (meta) { roots.push(root); break; }
    }
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for await (const path of metadataFiles(roots)) try {
      const meta = await readMeta(path), { main, children } = await transcriptFiles(path, meta);
      for (const file of [main, ...children]) {
        const child = file !== main, id = file ? identity(file, meta, main) : meta.id;
        const head = file ? await readHeadLines(file) : [];
        const prompt = head.flatMap(line => {
          try {
            const row = JSON.parse(line);
            return row.sessionId === meta.cli && row.type === 'user' && (child || !row.isSidechain) && isPublic(row)
              ? [textOf(row.message.content)] : [];
          } catch { return []; }
        }).find(text => text.trim());
        const info = file && await lstat(file);
        sessions.push({ agentId: agent, sessionId: id, sourcePath: file ?? path, sourceProfile: meta.profile,
          workspacePath: meta.folder, project: meta.project, projectSource: meta.project.projectSource,
          title: (!child ? meta.title : undefined) ?? (file ? await readTranscriptTitle(file, head) : undefined) ?? title(prompt) ?? id,
          createdAt: meta.created, updatedAt: Math.max(meta.updated, info ? Math.round(info.mtimeMs) : 0),
          sizeBytes: info ? info.size : 0, bodyAvailable: !!file && (!!prompt || head.length === 40 || !!info && info.size > 128 * 1024),
          archived: false, ...(child ? { parentSessionId: meta.id, relation: 'subagent' as const } : {}) });
      }
    } catch { warning ??= 'A Cowork session could not be inspected safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const entry of (await this.discoverLocal(roots)).sessions) {
      const p = entry.project!, old = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.path ?? p.id, displayName: p.displayName, sourceRoot: entry.sourceProfile!,
        sourceRoots: roots, existsOnDisk: !!p.path && (old?.existsOnDisk ?? await isDirectory(p.path)),
        sessionCount: (old?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(old?.lastActiveAt ?? 0, entry.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath, metadata = metaPathFor(path);
    if (ref.agentId !== agent || !isAbsolute(path) || normalize(path) !== path || !metadata) fail('invalid', 'Invalid Cowork session reference');
    try {
      const meta = await readMeta(metadata);
      if (ref.sourceProfile !== undefined && ref.sourceProfile !== meta.profile ||
        ref.workspacePath !== undefined && ref.workspacePath !== meta.folder) fail('conflict', 'Cowork workspace identity changed');
      const files = await transcriptFiles(metadata, meta);
      const file = path === metadata ? files.main : path;
      const child = file !== files.main;
      if (!file || !meta.cli || (child && !files.children.includes(file))) fail('missing', 'Cowork transcript is unavailable');
      const id = identity(file, meta, files.main);
      if (id !== ref.sessionId) fail('conflict', 'Cowork session identity changed');
      const saved = await readHistory(file, meta.cli, child);
      if (meta.revision !== stamp(await lstat(metadata, { bigint: true }))) fail('conflict', 'Cowork metadata changed while reading');
      const source = await sessionFromRecords({ agent, id, path: file, cwd: meta.folder,
        title: (!child ? meta.title : undefined) ?? saved.title, created: meta.created, updated: Math.max(meta.updated, saved.updated),
        rows: saved.rows, warnings: [note], sourceHash: saved.hash.update('\0cowork\0')
          .update(JSON.stringify([id, meta.cli, meta.folder, meta.title, meta.created])).digest('hex') });
      return child ? { ...source, parentSessionId: meta.id, relation: 'subagent' as const } : source;
    } catch (error) {
      if (error instanceof ImporterError) throw error;
      fail('invalid', 'Cowork session could not be read safely');
    }
  }
}
