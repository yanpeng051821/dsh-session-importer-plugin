import { createHash } from 'node:crypto';
import { readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { cleanTitleText, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { isReasonixJournalHeader, readReasonixJournal, reasonixJournalPath } from './reasonix-journal.ts';
import { foldReasonixV4, readReasonixSmall, reasonixCachedTitle, reasonixJson, reasonixManifest, reasonixMessage,
  reasonixStamp, reasonixStat, record } from './reasonix-v4.ts';
import { isDirectory, readHeadLines, resolveExistingRoots } from './utils.ts';

const agent = 'reasonix';
const note = 'Reasonix public history. The provider projection is separately versioned and is not imported as a verified model window.';
const v4Id = /^(?:desktop-(?:manual-)?)?(?:[0-9a-f]{2}){8,32}$/;
const legacyId = /^[a-z0-9][a-z0-9_.-]{0,254}$/i;
const storeNames = ['sessions', 'sessions-v4', 'archive'];
const excluded = /\.(?:events|conflicts|guardian|wire|adjudication|execution|turns)\.jsonl$/;
const runtimeBlock = /^\s*<(response-language|reasoning-language|turn-narration|memory-update|background-jobs|active-goal|autoresearch-runtime|hook-context|available-skills|current-date|session-scratch|project-instructions|project-rules|scoped-rules|capability-route|interrupted-turn-recovery|execution-policy|workspace|scheduled-run|mcp-prompt-failure|refused-calls|session-context)(?:\s[^>]*)?>[\s\S]*?<\/\1>\s*/;
const syntheticPrompt = /^(?:Host final-answer readiness check failed|(?:Host: this|This) turn ended with work still outstanding|You are already in the executor phase|The previous assistant response (?:was interrupted|finished without any visible answer)|Continue pursuing the active goal|The agent signaled goal completion|Goal signaled complete but issues remain:|No tool calls in recent turns\.|\[Mid-turn notice from the host runtime)/;
const str = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && !v.includes('\0');
const titleOf = (v: unknown) => typeof v === 'string' ? truncateTitle(cleanTitleText(v)) : '';
const legacyPath = (p: string) => p.endsWith('.jsonl') && legacyId.test(basename(p, '.jsonl')) && !excluded.test(p) &&
  !basename(p).startsWith('subagent-');
const v4Path = (p: string) => basename(p) === 'manifest.json' && v4Id.test(basename(dirname(p))) &&
  basename(dirname(dirname(p))) === 'sessions-v4';
export const isReasonixSource = (path: string) => v4Path(path) || legacyPath(path);

function location(path: string) {
  const v4 = v4Path(path);
  let dir = dirname(path);
  if (v4 || basename(dir) === basename(path, '.jsonl') && ['sessions', 'archive'].includes(basename(dirname(dir)))) dir = dirname(dir);
  const native = storeNames.includes(basename(dir)), project = dirname(dir);
  const inProject = native && basename(dirname(project)) === 'projects';
  return { v4, id: v4 ? basename(dirname(path)) : basename(path, '.jsonl'),
    profile: inProject ? dirname(dirname(project)) : native ? project : dir,
    bucket: inProject ? project : undefined, archived: basename(dir) === 'archive' };
}

async function removed(path: string, place: ReturnType<typeof location>) {
  const stem = place.v4 ? join(dirname(dirname(dirname(path))), 'sessions', `v4-${place.id}`) : path.slice(0, -6);
  return !!(await reasonixStat(`${stem}.cleanup-pending.json`) || await reasonixStat(`${stem}.v4-removed`));
}

async function entries(path: string) {
  return (await reasonixStat(path))?.isDirectory() ? readdir(path, { withFileTypes: true }) : [];
}

async function filesAt(root: string) {
  if (isReasonixSource(root) && (await reasonixStat(root))?.isFile()) return [root];
  if (v4Path(join(root, 'manifest.json'))) return [join(root, 'manifest.json')];
  if (legacyPath(join(root, `${basename(root)}.jsonl`)) && ['sessions', 'archive'].includes(basename(dirname(root)))) {
    return [join(root, `${basename(root)}.jsonl`)];
  }
  const stores = new Set<string>();
  if (storeNames.includes(basename(root))) stores.add(root);
  else {
    for (const name of storeNames) stores.add(join(root, name));
    const projects = basename(root) === 'projects' ? root : join(root, 'projects');
    for (const e of await entries(projects)) if (e.isDirectory() && !e.name.startsWith('.')) {
      for (const name of storeNames) stores.add(join(projects, e.name, name));
    }
  }
  const paths: string[] = [];
  for (const store of stores) for (const e of await entries(store)) {
    if (basename(store) === 'sessions-v4') {
      if (e.isDirectory() && v4Id.test(e.name)) paths.push(join(store, e.name, 'manifest.json'));
    } else if (e.isFile() && legacyPath(e.name)) paths.push(join(store, e.name));
    else if (e.isFile() && e.name.endsWith('.events.jsonl')) {
      const primary = join(store, e.name.slice(0, -'.events.jsonl'.length) + '.jsonl');
      if (legacyPath(primary)) paths.push(primary);
    } else if (e.isDirectory() && legacyId.test(e.name) && !e.name.startsWith('subagent-')) {
      const path = join(store, e.name, `${e.name}.jsonl`);
      if ((await reasonixStat(path))?.isFile() || (await reasonixStat(reasonixJournalPath(path)))?.isFile()) paths.push(path);
    }
  }
  return paths;
}

async function legacyMeta(path: string, id: string) {
  const data = await readReasonixSmall(path + '.meta');
  const m = data ? reasonixJson(data.bytes) : {};
  if (m.id !== undefined && m.id !== id) fail('conflict', 'Reasonix metadata identifies a different session');
  return { revision: data?.stamp, bytes: data?.bytes,
    cwd: str(m.workspace_root) && isAbsolute(m.workspace_root) ? m.workspace_root : undefined,
    title: [m.custom_title, m.topic_title, m.name].map(titleOf).find(Boolean),
    created: m.created_at, updated: m.updated_at, archived: m.archived === true, hidden: m.superseded === true,
    preview: typeof m.preview === 'string' ? m.preview : undefined,
    parent: str(m.parent_id) && legacyId.test(m.parent_id) && m.parent_id !== id ? m.parent_id : undefined };
}

const injected = (m: RecordData) => m.host_authored === true || m.origin === 'host' || m.local_only === true;
function publicPrompt(m: RecordData) {
  if (m.role !== 'user' || injected(m)) return '';
  if (str(m.raw_content)) return portableText(m.raw_content);
  let body = portableText(m.content);
  for (let i = 0; i < 32 && runtimeBlock.test(body); i++) body = body.replace(runtimeBlock, '');
  if (runtimeBlock.test(body) || syntheticPrompt.test(body.trimStart()) || /^\s*<(?:memory-compiler-execution|compaction-summary)\b/.test(body)) return '';
  for (const tag of ['memory-recall', 'execution-policy']) {
    const trimmed = body.trimEnd();
    if (trimmed.endsWith(`</${tag}>`)) {
      const index = trimmed.lastIndexOf(`<${tag}`);
      if (index >= 0) body = trimmed.slice(0, index).trimEnd();
    }
  }
  return body;
}

async function legacyContent(path: string) {
  const source = await reasonixStat(path);
  if (!source?.isFile()) fail('missing', 'Reasonix transcript is unavailable');
  if (source.size > 512n * 1024n * 1024n) fail('too-large', 'Reasonix transcript exceeds 512 MiB');
  const counts = { malformedLines: 0 }, hash = createHash('sha256'), rows: RecordData[] = [];
  let bytes = 0;
  for await (const row of rolloutJsonRows(path, hash, counts, 'Reasonix', true)) {
    const msg = reasonixMessage(row);
    bytes += Buffer.byteLength(JSON.stringify(msg));
    if (rows.length >= 100_000 || bytes > 64 * 1024 * 1024) fail('too-large', 'Reasonix public history exceeds the read limit');
    rows.push(msg);
  }
  if (reasonixStamp(source) !== reasonixStamp(await reasonixStat(path))) fail('conflict', 'Reasonix transcript changed; preview again');
  if (counts.malformedLines) fail('invalid', 'Incomplete or damaged Reasonix transcript');
  return { rows, title: '', sourceHash: hash.digest('hex'), updated: Number(source.mtimeMs), pending: false };
}

function publicRows(messages: RecordData[]) {
  const rows: RecordData[] = [];
  const pending = new Map<string, string>(), seen = new Set<string>();
  let thinking = 0, system = 0, users = 0;
  for (const m of messages) {
    if (m.role === 'system' || injected(m)) { system++; continue; }
    if (m.role === 'user') {
      const content = publicPrompt(m);
      if (content.trim()) { users++; pending.clear(); rows.push({ role: 'user', content, timestamp: m.createdAt }); }
    } else if (m.role === 'assistant' && users) {
      const content = portableText(m.content);
      if (m.thinking) thinking++;
      const calls = (m.tool_calls ?? []).flatMap((c: RecordData) => {
        if (!str(c.id) || !str(c.name) || typeof c.arguments !== 'string' || seen.has(c.id)) return [];
        let args: unknown;
        try { args = JSON.parse(c.arguments); } catch { return []; }
        if (!record(args)) return [];
        seen.add(c.id);
        pending.set(c.id, c.name);
        return [{ type: 'toolCall', id: c.id, name: c.name, arguments: args }];
      });
      if (content.trim() || calls.length) rows.push({ role: 'assistant', content, toolCalls: calls, timestamp: m.createdAt });
    } else if (m.role === 'tool' && pending.has(m.tool_call_id) && (!m.name || pending.get(m.tool_call_id) === m.name)) {
      pending.delete(m.tool_call_id);
      const content = str(m.raw_content) ? m.raw_content : m.content;
      if (typeof content === 'string') rows.push({ role: 'tool', toolCallId: m.tool_call_id,
        content: portableText(content), isError: m.is_error === true, timestamp: m.createdAt });
    }
  }
  if (!users) fail('missing', 'No readable user turns in the Reasonix session');
  return { rows, thinking, system };
}

export class ReasonixAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'Reasonix';
  readonly vendor = 'Reasonix';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const home = process.platform === 'win32' && process.env.APPDATA ? join(process.env.APPDATA, 'reasonix') : join(homedir(), '.reasonix');
    const candidates = [process.env.REASONIX_STATE_HOME, process.env.REASONIX_HOME, process.env.REASONIX_DIR, home].filter(
      (path): path is string => !!path && isAbsolute(path));
    const roots = [];
    for (const root of await resolveExistingRoots([...candidates, ...overrides], true)) {
      const info = await reasonixStat(root);
      if (info?.isDirectory() || info?.isFile() && isReasonixSource(root)) roots.push(root);
    }
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const paths = new Set<string>(), sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const root of await resolveExistingRoots(roots, true)) try { for (const p of await filesAt(root)) paths.add(p); }
    catch { warning = 'A Reasonix store could not be inspected.'; }
    for (const path of paths) try {
      const place = location(path);
      if (await removed(path, place)) continue;
      const file = await reasonixStat(path);
      if (file && (!file.isFile() || await realpath(path) !== path)) continue;
      const meta = !place.v4 ? await legacyMeta(path, place.id) : undefined;
      if (meta?.hidden) continue;
      let created = Number(file?.birthtimeMs ?? 0), updated = Number(file?.mtimeMs ?? 0), size = Number(file?.size ?? 0);
      let title = meta?.title || '', first = meta?.preview ?? '', available = false;
      if (place.v4) {
        if (!file) continue;
        const manifest = await reasonixManifest(path), log = await reasonixStat(join(dirname(path), 'events.frames'));
        created = manifest.created; updated = Math.max(created, Number(log?.mtimeMs ?? 0)); size = Number(log?.size ?? 0);
        available = !!log?.isFile() && size > 0;
        if (available && size <= 256 * 1024) {
          const folded = await foldReasonixV4(path, manifest);
          title = titleOf(folded.title);
          first = folded.rows.map(publicPrompt).find(v => v.trim()) ?? '';
          available = !!first;
        } else if (available && log) title = titleOf(await reasonixCachedTitle(path, manifest, log).catch(() => ''));
      } else {
        const journal = await reasonixStat(reasonixJournalPath(path));
        if (journal) {
          size = Number(journal.size);
          updated = Math.max(updated, Number(journal.mtimeMs));
          available = journal.isFile() && await realpath(reasonixJournalPath(path)) === reasonixJournalPath(path) &&
            (await readHeadLines(reasonixJournalPath(path), 1, 4096))
            .some(line => { try { return isReasonixJournalHeader(JSON.parse(line)); } catch { return false; } });
          if (available && size <= 256 * 1024) {
            const folded = await readReasonixJournal(reasonixJournalPath(path));
            first = folded.rows.map(publicPrompt).find(v => v.trim()) ?? '';
            title ||= titleOf(folded.title);
            available = !!first;
          }
          if (!available) warning = 'A Reasonix event journal uses an unsupported format; its JSONL checkpoint will not be imported.';
        } else if (file && size > 0) {
          const head = (await readHeadLines(path)).flatMap(line => {
            try { const row: unknown = JSON.parse(line); return record(row) && ['user','assistant','system','tool'].includes(row.role) ? [row] : []; }
            catch { return []; }
          });
          const found = head.map(publicPrompt).find(s => s.trim());
          first ||= found ?? '';
          available = !!found || size > 128 * 1024 && head.length > 0;
        }
        if (!file && !journal) continue;
      }
      const project = place.bucket ? localProject(agent, 'native', place.bucket, meta?.cwd ?? null, meta?.cwd ? basename(meta.cwd) : basename(place.bucket)) :
        meta?.cwd ? localProject(agent, 'cwd', meta.cwd, meta.cwd) : localProject(agent, 'fallback', place.profile, null, basename(place.profile));
      sessions.push({ agentId: agent, sessionId: place.id, sourcePath: path, sourceProfile: place.profile,
        title: title || titleCandidateFromUserText(first) || place.id, workspacePath: meta?.cwd,
        createdAt: normalizeTimestamp(meta?.created, Math.max(0, created || updated)), updatedAt: normalizeTimestamp(meta?.updated, Math.max(0, updated)),
        sizeBytes: size, bodyAvailable: available, project, projectSource: project.projectSource,
        archived: place.archived || meta?.archived === true, parentSessionId: meta?.parent, relation: meta?.parent ? 'fork' : undefined });
    } catch { warning = 'A Reasonix session could not be inspected safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const row of (await this.discoverLocal(roots)).sessions) {
      const p = row.project!, prior = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.path ?? '', displayName: p.displayName, sourceRoot: row.sourceProfile!,
        sourceRoots: roots, existsOnDisk: !!p.path && (prior?.existsOnDisk ?? await isDirectory(p.path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, row.updatedAt) });
    }
    return [...groups.values()].sort((a,b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(row => row.project?.id === workspace.id).sort((a,b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath, place = location(path);
    if (ref.agentId !== agent || !isAbsolute(path) || !isReasonixSource(path) || place.id !== ref.sessionId ||
        ref.sourceProfile !== undefined && ref.sourceProfile !== place.profile) fail('invalid', 'Invalid Reasonix session reference');
    if (await removed(path, place)) fail('missing', 'Reasonix session has been removed');
    const file = await reasonixStat(path);
    if (file && (!file.isFile() || await realpath(path) !== path)) fail('invalid', 'Reasonix source is not a regular local file');
    const manifest = place.v4 ? await reasonixManifest(path) : undefined;
    const meta = !manifest ? await legacyMeta(path, place.id) : undefined;
    if (meta?.hidden) fail('missing', 'Reasonix session has been superseded');
    if (ref.workspacePath !== undefined && ref.workspacePath !== meta?.cwd) fail('conflict', 'Reasonix workspace changed; preview again');
    const journal = !manifest ? reasonixJournalPath(path) : undefined;
    const journalInfo = journal ? await reasonixStat(journal) : undefined;
    if (journal && journalInfo && (!journalInfo.isFile() || await realpath(journal) !== journal)) fail('invalid', 'Invalid Reasonix journal path');
    const data = manifest ? await foldReasonixV4(path, manifest) :
      journal && journalInfo ? await readReasonixJournal(journal) : await legacyContent(path);
    if (journal && reasonixStamp(journalInfo) !== reasonixStamp(await reasonixStat(journal)) ||
        meta && meta.revision !== reasonixStamp(await reasonixStat(path + '.meta'))) fail('conflict', 'Reasonix source changed; preview again');
    if (await removed(path, place)) fail('conflict', 'Reasonix session was removed while reading');
    const { rows, thinking, system } = publicRows(data.rows);
    const sourceHash = createHash('sha256').update(data.sourceHash).update('\0').update(meta?.bytes ?? '').digest('hex');
    const created = manifest?.created ?? normalizeTimestamp(meta?.created, Number(file?.birthtimeMs ?? Math.floor(data.updated)));
    const updated = normalizeTimestamp(meta?.updated, Math.max(created, Math.floor(data.updated)));
    const warnings = [note];
    if (data.pending) warnings.push('Uncommitted Reasonix V4 frames were not imported.');
    if ('missingPrefix' in data && data.missingPrefix) warnings.push('The selected Reasonix history has a missing prefix.');
    const result = await sessionFromRecords({ agent, id: place.id, path, cwd: meta?.cwd, title: meta?.title || titleOf(data.title),
      created, updated, rows, sourceHash, warnings });
    return { ...result, droppedThinkingCount: thinking, droppedSystemInjections: system, parentSessionId: meta?.parent,
      relation: meta?.parent ? 'fork' as const : undefined };
  }
}
