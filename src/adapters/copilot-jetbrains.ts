import { createHash } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { home } from './file-adapter.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { readHeadLines, resolveExistingRoots } from './utils.ts';

const agent = 'copilot-jetbrains', displayName = 'GitHub Copilot (JetBrains export)';
const note = 'JetBrains Copilot offline JSONL export. Project paths, deleted turns, and the native model window are not available.';
const fileName = /^([a-zA-Z0-9_-]{1,160})\.jsonl$/;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
export const isJetBrainsCopilotExport = (path: string) => fileName.test(basename(path)) && basename(path) !== 'events.jsonl';
const info = (path: string) => lstat(path, { bigint: true }).catch(error => {
  if (error?.code !== 'ENOENT') throw error;
  return undefined;
});
const stamp = (s: NonNullable<Awaited<ReturnType<typeof info>>>) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const timestampOf = (value: unknown) => typeof value === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value) ? Date.parse(value) : NaN;
function header(row: Record<string, unknown>, id: string) {
  const data = row.data;
  return row.type === 'session.start' && !Object.hasOwn(row, 'id') && object(data) && data.sessionId === id &&
    typeof data.title === 'string' && object(data.context) && data.context.cwd === '' && data.context.branch === '' ? data.title : undefined;
}

async function *sources(roots: readonly string[]) {
  const seen = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    const stat = await info(root);
    const state = join(root, 'session-state');
    const dir = stat?.isDirectory() && (await info(state))?.isDirectory() ? state : root;
    const paths = stat?.isFile() ? [root] : stat?.isDirectory() ? (await readdir(dir, { withFileTypes: true }))
      .filter(entry => entry.isFile()).map(entry => join(dir, entry.name)) : [];
    for (const path of paths) if (!seen.has(path) && isJetBrainsCopilotExport(path)) { seen.add(path); yield path; }
  }
}

async function scan(path: string, archive: boolean) {
  if (!isAbsolute(path) || normalize(path) !== path || !isJetBrainsCopilotExport(path)) fail('invalid', 'Invalid JetBrains Copilot export path');
  const id = fileName.exec(basename(path))![1]!, before = await info(path);
  if (!before?.isFile() || await realpath(path) !== path) fail('invalid', 'JetBrains Copilot export must be a regular file');
  const hash = createHash('sha256'), counts = { malformedLines: 0 };
  let title: string | undefined, createdAt: number | undefined, updatedAt = 0, turns = 0, orphaned = 0, bytes = 0;
  let requestAt: string | undefined;
  const rows: RecordData[] = [];
  for await (const row of rolloutJsonRows(path, hash, counts, 'JetBrains Copilot export', true)) {
    const timestamp = timestampOf(row.timestamp);
    if (counts.malformedLines || !Number.isSafeInteger(timestamp) || timestamp < 0 || !object(row.data) || Object.hasOwn(row, 'id')) {
      fail('invalid', 'Unsupported JetBrains Copilot export event');
    }
    const data = row.data;
    if (createdAt === undefined) {
      const titleHint = header(row, id);
      if (titleHint === undefined) fail('invalid', 'Invalid JetBrains Copilot export header or session identity');
      title = titleCandidateFromUserText(titleHint);
      createdAt = updatedAt = timestamp;
      continue;
    }
    const role = row.type === 'user.message' ? 'user' : row.type === 'assistant.message' ? 'assistant' : undefined;
    if (!role || typeof data.content !== 'string') fail('invalid', 'Unsupported JetBrains Copilot export message');
    updatedAt = Math.max(updatedAt, timestamp);
    const text = portableText(data.content);
    if (role === 'user') {
      requestAt = text.trim() ? row.timestamp as string : undefined;
      if (!requestAt) continue;
      if (++turns > 100_000) fail('too-large', 'JetBrains Copilot export exceeds its turn limit');
      title ??= titleCandidateFromUserText(text);
    } else {
      // The exporter writes the same timestamp on both halves of a turn,
      // and may omit either half. Do not attach unmatched replies to a prior prompt.
      if (!requestAt || requestAt !== row.timestamp) { orphaned++; requestAt = undefined; continue; }
      requestAt = undefined;
    }
    if (archive && text.trim()) {
      bytes += Buffer.byteLength(text);
      if (bytes > 64 * 1024 * 1024) fail('too-large', 'JetBrains Copilot public history exceeds 64 MiB');
      rows.push({ role, content: text, timestamp });
    }
  }
  const after = await info(path);
  if (!after || stamp(before) !== stamp(after) || await realpath(path) !== path) fail('conflict', 'JetBrains Copilot export changed during read');
  if (counts.malformedLines || createdAt === undefined) fail('invalid', 'Incomplete or malformed JetBrains Copilot export');
  const parent = dirname(path), profile = basename(parent) === 'session-state' ? dirname(parent) : parent;
  const project = localProject(agent, 'fallback', profile, null, basename(profile) || 'JetBrains Copilot Export');
  const summary: DiscoveredSession = { agentId: agent, sourcePath: path, sessionId: id, sourceProfile: profile, project,
    projectSource: project.projectSource, title: title || id, createdAt, updatedAt, sizeBytes: Number(before.size),
    estimatedTurns: turns, bodyAvailable: turns > 0, archived: false };
  return { summary, rows, sourceHash: hash.digest('hex'), orphaned };
}

export class JetBrainsCopilotAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = displayName;
  readonly vendor = 'GitHub';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const roots: string[] = [];
    for (const root of await resolveExistingRoots([process.env.COPILOT_JETBRAINS_EXPORT_DIR ?? '', home('.copilot/jetbrains-sessions'), ...overrides], true)) {
      for await (const path of sources([root])) try {
        if (await realpath(path) !== path) continue;
        const [line] = await readHeadLines(path, 1, 32 * 1024);
        const row: unknown = JSON.parse(line ?? 'null');
        if (object(row) && Number.isSafeInteger(timestampOf(row.timestamp)) && header(row, basename(path, '.jsonl')) !== undefined) {
          roots.push(root);
          break;
        }
      } catch { /* Not a compatible export header. */ }
    }
    return { agentId: agent, displayName, vendor: this.vendor, storageKind: this.storageKind, detected: roots.length > 0, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for await (const path of sources(roots)) try { sessions.push((await scan(path, false)).summary); }
    catch { warning ??= 'A JetBrains Copilot export could not be verified.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, prior = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.id, displayName: p.displayName, sourceRoot: s.sourceProfile!,
        sourceRoots: roots, existsOnDisk: false, sessionCount: (prior?.sessionCount ?? 0) + 1,
        lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, s.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    if (ref.agentId !== agent || ref.workspacePath !== undefined) fail('invalid', 'Invalid JetBrains Copilot export reference');
    const { summary: s, rows, sourceHash, orphaned } = await scan(ref.sourcePath, true);
    if (s.sessionId !== ref.sessionId || ref.sourceProfile !== undefined && s.sourceProfile !== ref.sourceProfile) {
      fail('conflict', 'JetBrains Copilot export identity changed');
    }
    if (!s.bodyAvailable) fail('missing', 'JetBrains Copilot export has no readable user messages');
    return sessionFromRecords({ agent, id: s.sessionId, path: s.sourcePath, title: s.title, created: s.createdAt, updated: s.updatedAt,
      rows, sourceHash, warnings: [note, ...(orphaned ? ['Assistant replies without a verifiable matching prompt were omitted.'] : [])] });
  }
}
