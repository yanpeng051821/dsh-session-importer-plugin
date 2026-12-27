import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, readlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { parse } from 'smol-toml';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { cleanTitleText, normalizeTimestamp, truncateTitle } from '../ir/normalize.ts';
import { fail, type CanonicalContextMessage, type DiscoveredSession, type ExternalSessionRef,
  type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { fromCwd, localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const agent = 'gptme';
const mainName = 'conversation.jsonl';
const note = 'gptme main conversation and its published lossless history. Runtime context enrichment is not migrated.';
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && !v.includes('\0');
const titleOf = (v: unknown) => text(v) ? truncateTitle(cleanTitleText(v)) : '';
const component = (v: string) => !!v && v !== '.' && v !== '..' && !/[\\/\r\n\0]/.test(v);
export const isGptmeSessionPath = (path: string) => basename(path) === mainName;
const info = (path: string) => lstat(path, { bigint: true }).catch(error => {
  if (error?.code !== 'ENOENT') throw error;
});
const stamp = (s: Awaited<ReturnType<typeof info>>) => s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

class Revision {
  private readonly paths = new Map<string, Awaited<ReturnType<typeof info>>>();
  readonly digest = createHash('sha256');

  async inspect(path: string) {
    const saved = await info(path);
    if (this.paths.has(path)) {
      if (stamp(this.paths.get(path)) !== stamp(saved)) fail('conflict', 'gptme source changed while reading; preview again');
    } else this.paths.set(path, saved);
    return saved;
  }

  async sidecar(path: string, limit: number) {
    const saved = await this.inspect(path);
    if (!saved) return;
    if (!saved.isFile() || saved.size > limit) fail('invalid', 'Invalid or oversized gptme sidecar');
    const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (stamp(await fd.stat({ bigint: true })) !== stamp(saved)) fail('conflict', 'gptme sidecar changed while opening');
      const body = Buffer.alloc(Number(saved.size));
      for (let offset = 0; offset < body.length;) {
        const { bytesRead } = await fd.read(body, offset, body.length - offset, offset);
        if (!bytesRead) fail('conflict', 'gptme sidecar changed while reading');
        offset += bytesRead;
      }
      this.bind(basename(path), createHash('sha256').update(body).digest('hex'));
      return new TextDecoder('utf-8', { fatal: true }).decode(body);
    } finally { await fd.close(); }
  }

  bind(label: string, value: string | undefined) { this.digest.update(JSON.stringify([label, value]) + '\n'); }
  async verify() {
    for (const path of this.paths.keys()) await this.inspect(path);
  }
}

async function metadata(dir: string, revision: Revision) {
  let chat: RecordData = {};
  const config = await revision.sidecar(join(dir, 'config.toml'), 1024 * 1024);
  if (config !== undefined) {
    try { const parsed = parse(config); if (object(parsed.chat)) chat = parsed.chat; }
    catch { /* keep the original directory identity when config is malformed */ }
  }
  const link = join(dir, 'workspace'), entry = await revision.inspect(link);
  let cwd = text(chat.workspace) && isAbsolute(chat.workspace) ? resolve(chat.workspace) : undefined;
  if (entry?.isSymbolicLink()) {
    const target = await readlink(link);
    revision.bind('workspace-link', target);
    cwd ??= resolve(dir, target);
  } else if (entry?.isDirectory()) cwd ??= link;
  return { title: titleOf(chat.name) || basename(dir), cwd };
}

function publicAssistant(value: string) {
  return portableText(value.replace(/<think(?:ing)?(?:[ \t][^>]*)?>[\s\S]*?(?:<\/think(?:ing)?>|$)/gi, '')).trim();
}

type Call = NonNullable<Extract<CanonicalContextMessage, { role: 'assistant' }>['calls']>[number];

function assistant(content: string) {
  const calls: Call[] = [], lines: string[] = [];
  let fence = '', supported = true;
  for (const line of content.split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1]!;
      else if (marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = '';
      lines.push(line);
      continue;
    }
    const typed = !fence && /^@([^\r\n]+?)\(([\w:.-]+)\):\s*(\{.*\})\s*$/.exec(line);
    if (typed) {
      try {
        const args: unknown = JSON.parse(typed[3]!);
        if (object(args) && typed[1]!.trim()) {
          calls.push({ name: typed[1]!.trim(), callId: typed[2]!, argumentsJson: JSON.stringify(args) });
          continue;
        }
      } catch { /* malformed text is kept for the archive, not replayed as a call */ }
    }
    if (!fence && (/^@[^\r\n]+?\([\w:.-]+\):/.test(line) || /<tool-use>/.test(line))) supported = false;
    lines.push(line);
  }
  return { calls, text: lines.join('\n').trim(), supported };
}

const legacyIntro = /^Previous conversation resumed from [\s\S]+:$/;

async function journal(path: string, revision: Revision, collect = true) {
  const saved = await revision.inspect(path);
  if (!saved?.isFile()) fail('invalid', 'gptme transcript must be a regular file');
  const hash = createHash('sha256'), counts = { malformedLines: 0 };
  const rows: RecordData[] = [], messages: CanonicalContextMessage[] = [], publicKeys: string[] = [];
  const seen = new Set<string>(), pending = new Set<string>();
  let created = 0, users = 0, omitted = 0, thinking = 0, verified = true;
  let intro: 'typed' | 'legacy' | undefined;
  const observe = (...identity: unknown[]) => publicKeys.push(createHash('sha256').update(JSON.stringify(identity)).digest('hex'));
  for await (const row of rolloutJsonRows(path, hash, counts, 'gptme', true)) {
    if (typeof row.role !== 'string' || typeof row.content !== 'string') { counts.malformedLines++; intro = undefined; continue; }
    const timestamp = row.timestamp, time = normalizeTimestamp(timestamp, 0);
    if (!created && time) created = time;
    const meta = object(row.metadata) ? row.metadata : undefined;
    const wasIntro = intro;
    intro = row.role !== 'system' ? undefined : meta?.compaction_artifact === 'intro' ? 'typed' :
      legacyIntro.test(row.content) ? 'legacy' : undefined;
    if (wasIntro && row.role !== 'assistant') verified = false;
    if (row.ui_only === true || row.hide === true || row.ephemeral_ttl != null || (row.role === 'user' && meta?.skill_invocation_id)) {
      omitted++; continue;
    }
    const role = row.role;
    if (role === 'user') {
      const body = portableText(row.content);
      if (!body.trim()) continue;
      users++;
      if (collect) {
        observe(role, timestamp, body);
        if (pending.size) { verified = false; pending.clear(); }
        rows.push({ role, content: body, timestamp });
        messages.push({ role, text: body });
      }
    } else if (collect && role === 'assistant') {
      const body = publicAssistant(row.content);
      if (/<think(?:ing)?(?:[ \t]|>)/i.test(row.content)) thinking++;
      if (wasIntro) {
        const known = wasIntro === 'typed' || /^## Objective\s*$/m.test(body);
        if (!known || !body || pending.size) verified = false;
        if (known && body) {
          rows.push({ type: 'compaction', summary: body, timestamp, sourceBoundary: true });
          messages.push({ role: 'user', text: `[Imported gptme context summary]\n\n${body}` });
        }
        continue;
      }
      if (!users) { if (body) verified = false; continue; }
      if (!body) continue;
      if (pending.size) { verified = false; pending.clear(); }
      const parsed = assistant(body);
      verified &&= parsed.supported;
      const calls = parsed.calls.filter(call => {
        if (seen.has(call.callId)) { verified = false; return false; }
        seen.add(call.callId); pending.add(call.callId); return true;
      });
      if (!parsed.text && !calls.length) continue;
      observe(role, timestamp, body);
      rows.push({ role, content: parsed.text, timestamp, toolCalls: calls.map(c => ({
        type: 'toolCall', id: c.callId, name: c.name, arguments: c.argumentsJson,
      })) });
      messages.push({ role, text: parsed.text, calls });
    } else if (collect && (role === 'tool' || (role === 'system' && text(row.call_id)))) {
      const body = portableText(row.content);
      if (text(row.call_id) && pending.delete(row.call_id)) {
        observe('tool', timestamp, row.call_id, body);
        rows.push({ role: 'tool', toolCallId: row.call_id, content: body, timestamp });
        messages.push({ role: 'tool', callId: row.call_id, text: body, isError: false });
      } else {
        verified = false;
        if (role === 'tool' && users && body.trim()) {
          rows.push({ role: 'assistant', content: `[Unpaired gptme tool output]\n\n${body}`, timestamp });
        }
      }
    } else if (role === 'system') omitted++;
    else if (!['assistant', 'tool'].includes(role)) { verified = false; omitted++; }
  }
  revision.bind(basename(path), hash.digest('hex'));
  return { rows, messages, publicKeys, users, thinking, omitted, created: created || Number(saved.mtimeMs),
    updated: Number(saved.mtimeMs), size: Number(saved.size),
    verified: verified && !counts.malformedLines && !intro && !pending.size,
    malformed: counts.malformedLines };
}

async function viewOf(dir: string, revision: Revision) {
  const views = join(dir, 'views'), saved = await revision.inspect(views);
  if (!saved) return { verified: true };
  if (!saved.isDirectory()) return { verified: false };
  try {
    const marker = (await revision.sidecar(join(views, '.current'), 4096))?.trim();
    if (marker === undefined) return { verified: true };
    if (!component(marker)) return { verified: false };
    const branches = await revision.sidecar(join(views, '.branches.json'), 1024 * 1024);
    if (branches !== undefined) {
      const parsed: unknown = JSON.parse(branches);
      if (!object(parsed) || (Object.hasOwn(parsed, marker) && parsed[marker] !== 'main')) return { verified: false };
    }
    const path = join(views, `${marker}.jsonl`);
    return (await revision.inspect(path))?.isFile() ? { path, verified: true } : { verified: false };
  } catch (error) {
    if (object(error) && error.code === 'conflict') throw error;
    return { verified: false };
  }
}

function coversTail(base: Awaited<ReturnType<typeof journal>>, candidate: Awaited<ReturnType<typeof journal>>) {
  if (!candidate.users || candidate.publicKeys.at(-1) !== base.publicKeys.at(-1)) return false;
  let cursor = 0;
  for (const key of base.publicKeys) if (key === candidate.publicKeys[cursor]) cursor++;
  return cursor === candidate.publicKeys.length;
}

async function files(roots: readonly string[]) {
  const found = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    const entry = await info(root);
    if (entry?.isFile()) { if (isGptmeSessionPath(root)) found.add(root); continue; }
    const direct = join(root, mainName);
    if ((await info(direct))?.isFile()) { found.add(direct); continue; }
    for (const child of await readdir(root, { withFileTypes: true })) {
      if (!child.isDirectory() || !component(child.name) || child.name.startsWith('.')) continue;
      const path = join(root, child.name, mainName);
      if ((await info(path))?.isFile()) found.add(path);
    }
  }
  return [...found];
}

export class GptmeAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'gptme';
  readonly vendor = 'gptme';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const home = homedir(), legacy = join(home, '.local', 'share', 'gptme', 'logs');
    const xdg = process.env.XDG_DATA_HOME?.trim(), pinned = process.env.GPTME_LOGS_HOME?.trim();
    const platform = process.platform === 'darwin' ? join(home, 'Library', 'Application Support') :
      process.platform === 'win32' ? process.env.LOCALAPPDATA || join(home, 'AppData', 'Local') : join(home, '.local', 'share');
    const roots = await resolveExistingRoots([pinned ?? '', xdg && isAbsolute(xdg) ? join(xdg, 'gptme', 'logs') : '',
      legacy, join(platform, 'gptme', 'logs'), ...overrides], true);
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of await files(roots)) try {
      const dir = dirname(path), revision = new Revision(), meta = await metadata(dir, revision);
      const main = await journal(path, revision, false), archivePath = join(dir, 'lossless.jsonl');
      const archive = (await revision.inspect(archivePath))?.isFile() ? await journal(archivePath, revision, false) : undefined;
      await revision.verify();
      const observed = archive ?? main;
      sessions.push(fromCwd({ agentId: agent, sessionId: basename(dir), sourcePath: path, sourceProfile: dirname(dir),
        workspacePath: meta.cwd, title: meta.title, createdAt: observed.created, updatedAt: Math.max(main.updated, observed.updated),
        sizeBytes: main.size + (archive?.size ?? 0), estimatedTurns: observed.users, bodyAvailable: observed.users > 0 },
      localProject(agent, 'fallback', dirname(dir), null, basename(dirname(dir)))));
    } catch { warning = 'A gptme conversation could not be read safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const session of (await this.discoverLocal(roots)).sessions) {
      const p = session.project!, prior = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.path ?? '', displayName: p.displayName,
        sourceRoot: session.sourceProfile!, sourceRoots: roots, existsOnDisk: !!p.path && (prior?.existsOnDisk ?? await isDirectory(p.path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, session.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(session => session.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath, dir = dirname(path);
    if (ref.agentId !== agent || !isAbsolute(path) || !isGptmeSessionPath(path) || ref.sessionId !== basename(dir) ||
      (ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(dir))) fail('invalid', 'Invalid gptme conversation reference');
    const revision = new Revision(), meta = await metadata(dir, revision);
    if (ref.workspacePath !== undefined && ref.workspacePath !== meta.cwd) fail('conflict', 'gptme workspace changed; preview again');
    const main = await journal(path, revision), archivePath = join(dir, 'lossless.jsonl');
    const archiveFile = await revision.inspect(archivePath);
    const archive = archiveFile ? await journal(archivePath, revision) : main;
    const view = await viewOf(dir, revision);
    let selected = main, viewReadable = true;
    if (view.path) {
      try { selected = await journal(view.path, revision); }
      catch (error) {
        if (object(error) && error.code === 'conflict') throw error;
        viewReadable = false;
      }
    }
    await revision.verify();
    if (!archive.users) fail('missing', 'No readable user turns in the gptme archive');
    const boundary = view.path ? main.verified && coversTail(main, selected) && (!archiveFile || coversTail(archive, main)) :
      !archiveFile || coversTail(archive, main);
    const activeContext = view.verified && viewReadable && selected.verified && boundary ?
      portableSnapshot(selected.messages, selected.omitted, 'native-resume') : undefined;
    const warnings = [note];
    if (archive.malformed) warnings.push(`${archive.malformed} malformed gptme archive records were skipped.`);
    if (!activeContext) warnings.push('gptme continuation could not be verified; archive context is budgeted.');
    const session = await sessionFromRecords({ agent, id: ref.sessionId, path, title: meta.title, cwd: meta.cwd,
      created: archive.created, updated: Math.max(main.updated, archive.updated), rows: archive.rows,
      warnings, sourceHash: revision.digest.digest('hex') });
    return { ...session, activeContext, droppedThinkingCount: archive.thinking, droppedSystemInjections: archive.omitted };
  }
}
