import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { cleanTitleText, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, ImporterError, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const agent = 'forge';
const filename = '.forge.db';
const limit = 32 * 1024 * 1024;
const catalogLimit = 256 * 1024;
const maxMessages = 100_000;
const note = 'ForgeCode stores a mutable conversation snapshot. History before compaction and the exact model request are not guaranteed by the database.';
const summaryHead = 'Use the following summary frames as the authoritative reference for all coding suggestions and decisions. Do not re-explain or revisit it unless I ask. Additional summary frames will be added as the conversation progresses.';
const summaryTail = '---\n\nProceed with implementation based on this context.';
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && !v.includes('\0');
const identity = (v: unknown): v is string => typeof v === 'string' && /^[a-z0-9][a-z0-9_.-]{0,199}$/i.test(v);
const titleOf = (v: unknown) => typeof v === 'string' ? truncateTitle(cleanTitleText(v)) : '';
const info = (path: string) => lstat(path).catch(error => {
  if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  return undefined;
});

export const isForgeDatabase = (path: string) => basename(path) === filename;

async function stores(roots: readonly string[]) {
  const candidates = await resolveExistingRoots(roots, true);
  const files = new Set<string>();
  for (const root of candidates) {
    const path = isForgeDatabase(root) ? root : join(root, filename);
    if ((await info(path))?.isFile() && await realpath(path) === path) files.add(path);
  }
  return [...files];
}

function snapshot(path: string) {
  const db = openReadOnly(path);
  try {
    const schema = columns(db, 'conversations');
    if (!['conversation_id', 'workspace_id', 'context', 'title', 'created_at', 'updated_at'].every(column => schema.has(column))) {
      fail('invalid', 'Unsupported ForgeCode conversation database');
    }
    return db;
  } catch (error) { db.close(); throw error; }
}

function select(bytes: number) {
  return `SELECT conversation_id AS id, CAST(workspace_id AS TEXT) AS workspace,
    CASE WHEN length(CAST(title AS BLOB)) <= 65536 THEN title END AS title, created_at, updated_at,
    length(CAST(context AS BLOB)) AS size,
    CASE WHEN typeof(context)='text' AND length(CAST(context AS BLOB)) <= ${bytes} THEN context END AS body
    FROM conversations`;
}

function date(v: unknown, fallback: number) {
  // Diesel stores UTC without a suffix.
  return normalizeTimestamp(typeof v === 'string' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?$/.test(v)
    ? `${v.replace(' ', 'T')}Z` : v, fallback);
}

function summaryOf(value: string) {
  const body = value.replace(/\r\n/g, '\n').trim();
  const prefix = `${summaryHead}\n\n## Summary\n`;
  return body.startsWith(prefix) && body.endsWith(summaryTail) ? body.slice(prefix.length, -summaryTail.length).trim() : undefined;
}

function cwdInSystem(body: unknown) {
  if (typeof body !== 'string' || !body.trimStart().startsWith('<system_information>')) return;
  const end = body.indexOf('</system_information>');
  if (end < 0) return;
  const block = body.slice(0, end);
  const match = [...block.matchAll(/<current_working_directory>([^<\r\n]*)<\/current_working_directory>/g)];
  const cwd = match.length === 1 ? match[0]?.[1]?.trim() : undefined;
  if (text(cwd) && isAbsolute(cwd)) return cwd;
}

function commandPrompt(value: unknown) {
  if (!object(value) || !text(value.name) || !/^\/?[a-z][a-z0-9_.:-]{0,127}$/i.test(value.name) ||
      !Array.isArray(value.parameters) || !value.parameters.every(p => typeof p === 'string')) return '';
  return [value.name.startsWith('/') ? value.name : `/${value.name}`, ...value.parameters].join(' ');
}

function resultText(value: unknown, depth = 0): string | undefined {
  if (!object(value) || depth > 8) return;
  if (typeof value.text === 'string') return value.text;
  if (typeof value.markdown === 'string') return value.markdown;
  if (Array.isArray(value.pair)) return resultText(value.pair[0], depth + 1);
}

function decode(raw: string, id: string) {
  let root: unknown;
  try { root = JSON.parse(raw); } catch { fail('invalid', 'Invalid ForgeCode conversation JSON'); }
  if (!object(root)) fail('invalid', 'Invalid ForgeCode conversation context');
  if (root.conversation_id != null && root.conversation_id !== id) fail('conflict', 'ForgeCode conversation identity does not match the database');
  if (root.messages !== undefined && (!Array.isArray(root.messages) || root.messages.length > maxMessages)) {
    fail('invalid', 'Invalid ForgeCode message array');
  }
  const rows: RecordData[] = [], directories = new Set<string>();
  const pending = new Map<string, string>(), seen = new Set<string>();
  let first = '', thinking = 0, injections = 0, invalidTools = 0, summaryCount = 0;
  for (const entry of root.messages ?? []) {
    const value: unknown = object(entry) && Object.hasOwn(entry, 'message') ? entry.message : entry;
    if (!object(value) || Object.keys(value).length !== 1) fail('invalid', 'Invalid ForgeCode message record');
    if (object(value.text)) {
      const item = value.text;
      if (!['System', 'User', 'Assistant'].includes(item.role)) fail('invalid', 'Unsupported ForgeCode message role');
      if (item.role === 'System') {
        const cwd = cwdInSystem(item.content);
        if (cwd) directories.add(cwd);
        injections++;
        continue;
      }
      if (item.droppable === true) { injections++; continue; }
      const rawText = typeof item.raw_content?.Text === 'string' ? item.raw_content.Text : undefined;
      if (item.role === 'User') {
        const command: unknown = item.raw_content?.Command;
        if (rawText === undefined && command == null && typeof item.content === 'string') {
          const summary = summaryOf(item.content);
          if (summary !== undefined) {
            summaryCount++;
            if (summary.trim()) rows.push({ type: 'compaction', summary, timestamp: item.timestamp, sourceBoundary: true });
            pending.clear();
            continue;
          }
          if (/^\s*<(?:file_content|system_information|terminal_context)\b/.test(item.content)) { injections++; continue; }
        }
        const content = portableText(command != null ? commandPrompt(command) : rawText ?? item.content);
        if (!content.trim()) continue;
        first ||= content;
        pending.clear();
        rows.push({ role: 'user', content, timestamp: item.timestamp });
      } else {
        if (item.thought_signature || item.reasoning_details?.length) thinking++;
        if (!first) continue;
        const content = portableText(item.content || rawText);
        const calls = Array.isArray(item.tool_calls) ? item.tool_calls.flatMap((call: unknown) => {
          if (!object(call) || !text(call.call_id) || !text(call.name) || !object(call.arguments)) {
            invalidTools++;
            return [];
          }
          if (seen.has(call.call_id)) fail('invalid', 'Duplicate ForgeCode tool call ID');
          seen.add(call.call_id);
          pending.set(call.call_id, call.name);
          return [{ type: 'toolCall', id: call.call_id, name: call.name, arguments: call.arguments }];
        }) : [];
        if (content.trim() || calls.length) rows.push({ role: 'assistant', content, toolCalls: calls, timestamp: item.timestamp });
      }
    } else if (object(value.tool)) {
      const item = value.tool;
      if (!text(item.call_id) || !pending.has(item.call_id) || pending.get(item.call_id) !== item.name) {
        invalidTools++;
        continue;
      }
      pending.delete(item.call_id);
      const output: unknown[] = Array.isArray(item.output?.values) ? item.output.values : [];
      const parts = output.map(v => resultText(v)).filter((v): v is string => v !== undefined);
      if (parts.length) rows.push({ role: 'tool', toolCallId: item.call_id, content: parts.join('\n'),
        isError: item.output?.is_error === true, timestamp: item.timestamp });
    } else if (!object(value.image)) fail('invalid', 'Unsupported ForgeCode message variant');
  }
  return { rows, first, cwd: directories.size === 1 ? [...directories][0] : undefined, thinking, injections, invalidTools, summaryCount };
}

export class ForgeAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'ForgeCode';
  readonly vendor = 'ForgeCode';
  readonly storageKind = 'sqlite' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const home = homedir(), configured = process.env.FORGE_CONFIG;
    const roots = await stores([configured && isAbsolute(configured) ? configured : '',
      process.env.FORGE_DIR || '', join(home, 'forge'), join(home, '.forge'), ...overrides]);
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of await stores(roots)) try {
      const file = (await info(path))!, db = snapshot(path);
      try {
        const entries = new Map<string, DiscoveredSession>(), seen = new Set<string>();
        for (const row of db.prepare(`${select(catalogLimit)} LIMIT ${maxMessages + 1}`).iterate()) {
          if (!identity(row.id) || typeof row.workspace !== 'string' || !/^-?\d+$/.test(row.workspace)) continue;
          if (seen.has(row.id)) { entries.delete(row.id); continue; }
          if (seen.size >= maxMessages) fail('too-large', 'ForgeCode catalog exceeds the row limit');
          seen.add(row.id);
          const created = date(row.created_at, Math.round(file.birthtimeMs));
          const size = Number(row.size ?? 0);
          let data: ReturnType<typeof decode> | undefined;
          if (typeof row.body === 'string') try { data = decode(row.body, row.id); }
          catch { warning = 'Some ForgeCode snapshots could not be inspected safely.'; }
          const project = localProject(agent, 'native', JSON.stringify([path, row.workspace]), null, `Workspace ${row.workspace}`);
          entries.set(row.id, { agentId: agent, sessionId: row.id, sourcePath: path, sourceProfile: path,
            project, projectSource: 'native', workspacePath: data?.cwd,
            title: titleOf(row.title) || titleCandidateFromUserText(data?.first) || row.id, createdAt: created,
            updatedAt: date(row.updated_at, created), sizeBytes: size, archived: false,
            bodyAvailable: !!data?.first || (size > catalogLimit && size <= limit) });
        }
        sessions.push(...entries.values());
      } finally { db.close(); }
    } catch { warning = 'A ForgeCode database could not be read safely.'; }
    const workspacePaths = new Map<string, Set<string>>();
    for (const row of sessions) if (row.project && row.workspacePath) {
      const paths = workspacePaths.get(row.project.id) ?? new Set<string>();
      paths.add(row.workspacePath);
      workspacePaths.set(row.project.id, paths);
    }
    return { sessions: sessions.map(row => {
      const project = row.project, paths = project && workspacePaths.get(project.id);
      const cwd = paths?.size === 1 ? paths.values().next().value : undefined;
      return project && cwd ? { ...row, project: { ...project, displayName: basename(cwd) || cwd } } : row;
    }), warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const row of (await this.discoverLocal(roots)).sessions) {
      const p = row.project!, prior = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: '', displayName: p.displayName, sourceRoot: row.sourcePath,
        sourceRoots: roots, existsOnDisk: false, sessionCount: (prior?.sessionCount ?? 0) + 1,
        lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, row.updatedAt) });
    }
    return [...groups.values()].sort((a,b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a,b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const { sourcePath: path, sessionId: id } = ref;
    if (ref.agentId !== agent || !isAbsolute(path) || !isForgeDatabase(path) || !identity(id) ||
        ref.sourceProfile !== undefined && ref.sourceProfile !== path) fail('invalid', 'Invalid ForgeCode session reference');
    const file = await info(path);
    if (!file?.isFile() || await realpath(path) !== path) fail('missing', 'ForgeCode database is unavailable');
    try {
      const db = snapshot(path);
      let entry: RecordData;
      try {
        const rows = db.prepare(`${select(limit)} WHERE conversation_id=? LIMIT 2`).all(id);
        if (rows.length !== 1) fail('missing', 'ForgeCode session is missing or ambiguous');
        entry = rows[0]!;
      } finally { db.close(); }
      if (typeof entry.workspace !== 'string' || !/^-?\d+$/.test(entry.workspace)) fail('invalid', 'Invalid ForgeCode workspace identity');
      if (Number(entry.size) > limit) fail('too-large', 'ForgeCode snapshot exceeds 32 MiB');
      if (typeof entry.body !== 'string') fail('missing', 'ForgeCode session has no readable snapshot');
      const data = decode(entry.body, id);
      if (!data.first) fail('missing', 'No readable user turns in the ForgeCode snapshot');
      if (ref.workspacePath !== undefined && ref.workspacePath !== data.cwd) fail('conflict', 'ForgeCode working directory changed; preview again');
      const created = date(entry.created_at, Math.round(file.birthtimeMs)), updated = date(entry.updated_at, created);
      const title = titleOf(entry.title);
      const sourceHash = createHash('sha256').update(JSON.stringify([id, entry.workspace, title, created, updated])).update(entry.body).digest('hex');
      const warnings = [note];
      if (data.summaryCount) warnings.push('ForgeCode compaction frames are retained as source evidence, not counted as original user turns.');
      if (data.invalidTools) warnings.push('Unkeyed, unmatched, or unsupported ForgeCode tool records were omitted.');
      const session = await sessionFromRecords({ agent, id, path, rows: data.rows, title, cwd: data.cwd, created, updated, sourceHash, warnings });
      return { ...session, droppedThinkingCount: data.thinking, droppedSystemInjections: data.injections };
    } catch (error) {
      if (error instanceof ImporterError) throw error;
      fail('invalid', 'ForgeCode database could not be read safely');
    }
  }
}
