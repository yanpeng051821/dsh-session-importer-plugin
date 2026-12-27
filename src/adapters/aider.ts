import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { computeContentHash } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { fromCwd, localProject } from './local-project.ts';
import { sessionFromRecords } from './message-records.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const historyName = '.aider.chat.history.md';
const launchHeader = /^# aider chat started at (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})[ \t]*$/;
const maxBytes = 32 * 1024 * 1024;
const skippedDirs = new Set(['node_modules', 'vendor', 'dist', 'build']);
export const isAiderHistoryPath = (path: string) => /\.md$/i.test(path);

type Transcript = {
  header?: string;
  start: number;
  end: number;
  occurrence: number;
  rows: Array<{ role: 'user' | 'assistant'; content: string }>;
};

function transcripts(text: string) {
  const result: Transcript[] = [], counts = new Map<string, number>();
  let current: Transcript = { start: 0, end: 0, occurrence: 0, rows: [] };
  let role: 'user' | 'assistant' | 'terminal' = 'terminal', lines: string[] = [];
  let fence: string | undefined;
  const flush = () => {
    const content = lines.join('\n').trim();
    if (role !== 'terminal' && content && !(role === 'user' && content === '<blank>')) {
      if (role === 'user' || current.rows.length) current.rows.push({ role, content });
    }
    lines = [];
  };
  const finish = (end: number) => {
    flush();
    current.end = end;
    if (current.rows.some(row => row.role === 'user')) result.push(current);
  };
  for (const match of text.matchAll(/[^\r\n]*(?:\r\n|[\r\n]|$)/g)) {
    if (!match[0]) continue;
    const line = match[0].replace(/\r?\n$|\r$/, '');
    if (fence) {
      lines.push(line);
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = undefined;
      continue;
    }
    const header = launchHeader.exec(line)?.[1];
    if (header) {
      finish(match.index);
      const occurrence = counts.get(header) ?? 0;
      counts.set(header, occurrence + 1);
      current = { header, occurrence, start: match.index, end: 0, rows: [] };
      role = 'terminal';
    } else if (line.startsWith('#### ') && line.endsWith('  ')) {
      if (role !== 'user') { flush(); role = 'user'; }
      const value = line.slice(5, -2);
      lines.push(value.trim() ? value : '');
    } else if (line.startsWith('> ')) {
      flush();
      role = 'terminal';
    } else if (!line.trim()) {
      if (role !== 'assistant') { flush(); role = 'assistant'; }
      else lines.push('');
    } else if (role !== 'terminal') {
      if (role === 'user') { flush(); role = 'assistant'; }
      lines.push(line);
      fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    }
  }
  finish(text.length);
  return result;
}

function stamp(info: { dev: bigint; ino: bigint; size: bigint; ctimeNs: bigint; mtimeNs: bigint }) {
  return `${info.dev}:${info.ino}:${info.size}:${info.ctimeNs}:${info.mtimeNs}`;
}

async function readLog(path: string) {
  if (!isAiderHistoryPath(path)) fail('invalid', 'Aider requires a Markdown history file');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) fail('invalid', 'Aider requires a regular history file');
    if (info.size > maxBytes) fail('too-large', 'Aider history exceeds 32 MiB');
    const bytes = Buffer.alloc(Number(info.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) fail('conflict', 'Aider history changed while reading; preview again');
      offset += bytesRead;
    }
    const current = await lstat(path, { bigint: true }).catch(() => undefined);
    if (!current?.isFile() || stamp(current) !== stamp(info) || stamp(await handle.stat({ bigint: true })) !== stamp(info)) {
      fail('conflict', 'Aider history changed while reading; preview again');
    }
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { fail('invalid', 'Aider history is not UTF-8'); }
    return { text, created: Number(info.birthtimeMs), updated: Number(info.mtimeMs) };
  } finally { await handle.close(); }
}

function sessionId(path: string, part: Transcript) {
  return `aider-${computeContentHash(JSON.stringify([path, part.header, part.occurrence])).slice(0, 32)}`;
}

function launchTitle(part: Transcript, path: string) {
  if (!part.header) return `Aider - ${basename(path)}`;
  return `Aider - ${part.header}${part.occurrence ? ` (#${part.occurrence + 1})` : ''}`;
}

function createdAt(part: Transcript, fallback: number) {
  const time = part.header && Date.parse(part.header.replace(' ', 'T'));
  return typeof time === 'number' && Number.isFinite(time) ? time : fallback;
}

async function projectLogs(dir: string, depth: number): Promise<string[]> {
  const paths: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, entry.name);
    if (entry.isFile() && entry.name === historyName) paths.push(path);
    else if (depth > 0 && entry.isDirectory() && !entry.name.startsWith('.') && !skippedDirs.has(entry.name)) {
      paths.push(...await projectLogs(path, depth - 1));
    }
  }
  return paths;
}

export class AiderAdapter implements ProviderAdapter {
  readonly id = 'aider';
  readonly displayName = 'Aider';
  readonly vendor = 'Aider';
  readonly storageKind = 'markdown' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'Aider Markdown launch logs, not a verified model context.';

  async detect(overrides: string[] = []) {
    const candidates = [...overrides, process.env.AIDER_CHAT_HISTORY_FILE ?? ''];
    for (let dir = process.cwd();;) {
      candidates.push(join(dir, historyName));
      if (dirname(dir) === dir) break;
      dir = dirname(dir);
    }
    const roots = (await Promise.all((await resolveExistingRoots(candidates, true)).map(async path => {
      const info = await lstat(path).catch(() => undefined);
      return info?.isDirectory() || (info?.isFile() && isAiderHistoryPath(path)) ? path : undefined;
    }))).filter((path): path is string => path !== undefined);
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind,
      detected: roots.length > 0, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const paths = new Set<string>();
    for (const root of roots) {
      const info = await lstat(root).catch(() => undefined);
      if (info?.isFile() && isAiderHistoryPath(root)) paths.add(root);
      else if (info?.isDirectory()) for (const path of await projectLogs(root, 4)) paths.add(path);
    }
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of [...paths].sort()) {
      try {
        const log = await readLog(path);
        const dir = dirname(path), project = localProject(this.id, 'fallback', dir, dir);
        for (const part of transcripts(log.text)) {
          const created = createdAt(part, log.created);
          sessions.push(fromCwd({ agentId: this.id, sessionId: sessionId(path, part), sourcePath: path,
            title: launchTitle(part, path),
            createdAt: created, updatedAt: part.end === log.text.length ? log.updated : created,
            sizeBytes: Buffer.byteLength(log.text.slice(part.start, part.end)), bodyAvailable: true }, project));
        }
      } catch { warning = 'An Aider history file was unreadable, too large, or changed during discovery.'; }
    }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const entry of (await this.discoverLocal(roots)).sessions) {
      const project = entry.project!, path = project.path!;
      const previous = groups.get(project.id);
      groups.set(project.id, { agentId: this.id, id: project.id, path, displayName: project.displayName,
        sourceRoot: entry.sourcePath, sourceRoots: roots, existsOnDisk: previous?.existsOnDisk ?? await isDirectory(path),
        sessionCount: (previous?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(previous?.lastActiveAt ?? 0, entry.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(entry => entry.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const log = await readLog(ref.sourcePath);
    const part = transcripts(log.text).find(candidate => sessionId(ref.sourcePath, candidate) === ref.sessionId);
    if (!part) fail('conflict', 'Selected Aider launch identity changed or no public turns remain');
    const created = createdAt(part, log.created);
    // A later launch appends a blank separator before its header.
    let end = part.end;
    while (end > part.start && (log.text[end - 1] === '\n' || log.text[end - 1] === '\r')) end--;
    const sourceHash = computeContentHash(log.text.slice(part.start, end));
    return sessionFromRecords({ agent: this.id, id: ref.sessionId, path: ref.sourcePath, created,
      title: launchTitle(part, ref.sourcePath),
      updated: part.end === log.text.length ? log.updated : created,
      rows: part.rows, warnings: [this.formatNote], sourceHash });
  }
}
