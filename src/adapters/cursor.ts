import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProviderAdapter, ExternalWorkspace, ExternalSessionRef, DiscoveredSession } from '../ir/types.ts';
import { fail } from '../ir/types.ts';
import { normalizeTimestamp } from '../ir/normalize.ts';
import { resolveExistingRoots, isDirectory, workspaceDisplayName } from './utils.ts';
import { canonicalFromMessages, openReadOnly, parseValue } from './sqlite-utils.ts';
import { localProject } from './local-project.ts';
import { isCursorTranscriptPath, listCursorTranscripts, readCursorTranscript } from './cursor-transcripts.ts';
import { discoverCursorStores, isCursorStorePath, readCursorStore } from './cursor-store.ts';

type CursorData = Record<string, any>;
const noValue = (v: unknown) => v == null || v === '' || (v instanceof Uint8Array && !v.byteLength);
function cursorDocument(v: unknown) {
  const data = noValue(v) ? undefined : parseValue(v);
  return data && typeof data === 'object' && !Array.isArray(data) ? data : undefined;
}
function nativeCwd(data: CursorData) {
  const uri = data.workspaceIdentifier?.uri;
  if (uri?.scheme && uri.scheme !== 'file') return undefined;
  return typeof uri?.fsPath === 'string' && !uri.fsPath.includes('\0') && isAbsolute(uri.fsPath) ? uri.fsPath : undefined;
}
const bubbleRole = (b: CursorData) => b.type === 1 || b.role === 'user' ? 'user' :
  b.type === 2 || b.role === 'assistant' ? 'assistant' : undefined;

function orderedText(db: ReturnType<typeof openReadOnly>, id: string, data: CursorData) {
  const get = db.prepare('SELECT value FROM cursorDiskKV WHERE key=?');
  const inline = Array.isArray(data.fullConversationHeadersOnly) && data.fullConversationHeadersOnly.length > 0;
  const log = data.headerLog;
  const chunked = !inline && log != null;
  const headers: (CursorData | null)[] = [];
  let incomplete = false, hasPrompt = false;
  if (chunked) {
    const { count, chunkCount } = log;
    if (!Number.isSafeInteger(count) || count < 0 || count > 250_000 ||
      !Number.isSafeInteger(chunkCount) || chunkCount < 0 || chunkCount > 10_000) {
      fail('invalid', 'Invalid Cursor composer header log');
    }
    for (let i = 0; i < chunkCount; i++) {
      const raw = get.get(`composerConvHeaders:${id}:${String(i).padStart(6, '0')}`)?.value;
      const part = noValue(raw) ? [] : parseValue(raw);
      if (!Array.isArray(part)) fail('invalid', 'Invalid Cursor composer header chunk');
      if (!part.length) headers.push(null);
      else for (const entry of part) {
        if (headers.length >= 250_000) fail('too-large', 'Cursor composer header log exceeds its read limit');
        headers.push(entry);
      }
    }
    incomplete = headers.reduce((n, header) => n + Number(header !== null), 0) < count;
  } else if (inline) {
    for (const header of data.fullConversationHeadersOnly) headers.push(header);
  } else if (Array.isArray(data.conversation) && data.conversation.length) {
    for (const header of data.conversation) headers.push(header);
  } else if (Array.isArray(data.tabs) && data.tabs.length) {
    for (const tab of data.tabs) for (const header of tab?.bubbles ?? []) headers.push(header);
  } else {
    for (const entry of Object.values(data.conversationMap ?? {}) as CursorData[]) {
      for (const header of entry?.bubbles ?? [entry]) headers.push(header);
    }
  }
  const messages: { role: string; text: string; time: number }[] = [];
  const gap = () => { incomplete = true; hasPrompt = false; };
  for (const header of headers) {
    if (!header || typeof header !== 'object') { gap(); continue; }
    const key = header.bubbleId ?? header.id;
    const stored = typeof key === 'string' ? get.get(`bubbleId:${id}:${key}`) : undefined;
    const b = stored ? cursorDocument(stored.value) : chunked ? undefined :
      data.conversationMap?.[key] ?? (!inline || typeof header.text === 'string' ? header : undefined);
    if (!b) { gap(); continue; }
    const role = bubbleRole(b) ?? (b.type == null && b.role == null ? bubbleRole(header) : undefined);
    const text = typeof b.text === 'string' ? b.text : '';
    if (role === 'user') {
      hasPrompt = !!text.trim();
      if (!hasPrompt) { gap(); continue; }
    }
    if (hasPrompt && role && text.trim()) messages.push({ role, text, time: normalizeTimestamp(b.createdAt, normalizeTimestamp(data.createdAt, 0)) });
  }
  return { messages, incomplete };
}

export class CursorAdapter implements ProviderAdapter {
  readonly id = 'cursor';
  readonly displayName = 'Cursor';
  readonly vendor = 'Anysphere';
  readonly storageKind = 'sqlite' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'Local composer (including chunked headers), project transcripts and CLI/ACP Store database. Native model windows are not verified.';

  async detect(overrides: string[] = []) {
    const cliRoot = process.env.CURSOR_CONFIG_DIR?.trim() || (process.env.XDG_CONFIG_HOME
      ? join(process.env.XDG_CONFIG_HOME, 'cursor') : join(homedir(), '.cursor'));
    const roots = await resolveExistingRoots([
      join(homedir(), 'Library/Application Support/Cursor/User'),
      join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'Cursor/User'),
      ...(process.env.APPDATA ? [join(process.env.APPDATA, 'Cursor/User')] : []),
      join(homedir(), '.cursor/projects'),
      join(homedir(), '.cursor/chats'),
      join(homedir(), '.cursor/acp-sessions'),
      join(cliRoot, 'projects'),
      join(cliRoot, 'chats'),
      join(cliRoot, 'acp-sessions'),
      ...overrides,
    ]);
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  private headers(root: string, reader?: ReturnType<typeof openReadOnly>) {
    const db = reader ?? openReadOnly(join(root, 'globalStorage/state.vscdb'));
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
      if (!tables.includes('cursorDiskKV')) fail('invalid', 'Cursor database schema is not supported');
      return tables.includes('composerHeaders') ? db.prepare('SELECT composerId,workspaceId,createdAt,lastUpdatedAt,value FROM composerHeaders').all().map(row => {
        try { return { ...cursorDocument(row.value), ...row }; }
        catch { return row; }
      }) : [];
    } finally { if (!reader) db.close(); }
  }

  private async workspaceIndex(root: string) {
    const result = new Map<string, { path: string; composers: Record<string, any>[] }>();
    let entries: string[] = [];
    try { entries = await readdir(join(root, 'workspaceStorage')); } catch { return result; }
    for (const id of entries) {
      const base = join(root, 'workspaceStorage', id);
      try {
        const meta = JSON.parse(await readFile(join(base, 'workspace.json'), 'utf8'));
        let cwd = `cursor-workspace:${id}`;
        if (typeof meta.folder === 'string' && meta.folder.startsWith('file:')) cwd = fileURLToPath(meta.folder);
        const db = openReadOnly(join(base, 'state.vscdb'));
        try {
          const row = db.prepare('SELECT value FROM ItemTable WHERE key=?').get('composer.composerData');
          result.set(id, { path: cwd, composers: row ? parseValue(row.value).allComposers ?? [] : [] });
        } finally { db.close(); }
      } catch { /* Stale workspace folders remain untouched. */ }
    }
    return result;
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const row of (await this.discoverLocal(roots)).sessions) {
      const id = row.project?.id ?? 'unassigned';
      const group = groups.get(id);
      const path = row.project?.path ?? `cursor-workspace:${id}`;
      groups.set(id, { agentId: this.id, id, path, displayName: row.project?.displayName ?? workspaceDisplayName(path),
        sourceRoot: roots[0]!, sourceRoots: roots, existsOnDisk: group?.existsOnDisk ?? await isDirectory(path),
        sessionCount: (group?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(group?.lastActiveAt ?? 0, row.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async discoverLocal(roots: string[]) {
    const sessions: DiscoveredSession[] = [], warnings: string[] = [];
    for (const root of roots.filter(path => !['.cursor', 'projects', 'chats', 'acp-sessions'].includes(basename(path)))) {
      const index = await this.workspaceIndex(root);
      const owners = new Map<string,string>(), composers = new Map<string,Record<string,any>>();
      for (const [owner,entry] of index) for (const c of entry.composers) {
        owners.set(String(c.composerId),owner); composers.set(String(c.composerId),c);
      }
      const path = join(root,'globalStorage/state.vscdb'), bodies = new Set<string>();
      try {
        const db = openReadOnly(path);
        try {
          for (const c of this.headers(root,db)) {
            const id = String(c.composerId);
            composers.set(id,{...composers.get(id),...c});
          }
          for (const r of db.prepare('SELECT key,value FROM cursorDiskKV WHERE key>=? AND key<?').iterate('composerData:','composerData;')) {
            const id = String(r.key).slice('composerData:'.length);
            try {
              const data = cursorDocument(r.value);
              if (!data) continue;
              const { name, title, workspaceId, workspaceIdentifier, createdAt, lastUpdatedAt, isArchived } = data;
              const fields = { name, title, workspaceId, workspaceIdentifier, createdAt, lastUpdatedAt, isArchived };
              composers.set(id, { ...composers.get(id),
                ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value != null)), composerId: id });
              if (orderedText(db, id, data).messages.length) bodies.add(id);
            } catch { /* An unreadable body does not hide the session metadata. */ }
          }
        } finally { db.close(); }
      } catch { warnings.push('Cursor global conversation index unavailable'); }
      for (const [id,c] of composers) {
        const owner = owners.get(id) ?? c.workspaceId ?? c.workspaceIdentifier?.id;
        const location = nativeCwd(c) ?? index.get(owner)?.path;
        const pathHint = location && isAbsolute(location) ? location : null;
        const project = owner && owner !== 'unassigned'
          ? localProject(this.id,'native',JSON.stringify([root,owner]),pathHint,pathHint ? undefined : String(owner))
          : pathHint ? localProject(this.id, 'cwd', JSON.stringify([root, pathHint]), pathHint) : undefined;
        sessions.push({agentId:this.id,sessionId:id,sourcePath:path,workspacePath:pathHint ?? undefined,
          title:String(c.name || c.title || id),createdAt:Number(c.createdAt ?? 0),updatedAt:Number(c.lastUpdatedAt ?? c.createdAt ?? 0),
          sizeBytes:0,sourceProfile:root,project,projectSource:project?.projectSource ?? 'unassigned',
          bodyAvailable:bodies.has(id),archived:!!c.isArchived});
      }
    }
    const matches = new Map<string, number[]>();
    for (const [i,row] of sessions.entries()) {
      const indices = matches.get(row.sessionId) ?? [];
      indices.push(i);
      matches.set(row.sessionId, indices);
    }
    const transcriptRoots = new Set(roots.flatMap(path => basename(path) === 'projects' ? [path] :
      basename(path) === '.cursor' ? [join(path, 'projects')] : []));
    type Transcript = Awaited<ReturnType<typeof listCursorTranscripts>>[number];
    const transcripts = new Map<string, { transcript: Transcript; root: string }>();
    const scopedKey = (directory: string, id: string, parent?: string) => JSON.stringify([directory, id, parent]);
    for (const root of transcriptRoots) {
      for (const transcript of await listCursorTranscripts(root)) {
        if (!transcript.candidate) continue;
        const key = scopedKey(transcript.directory, transcript.id, transcript.parent);
        if (!transcripts.has(key)) transcripts.set(key, { transcript, root });
      }
    }
    const counts = new Map<string, number>();
    for (const { transcript } of transcripts.values()) counts.set(transcript.id, (counts.get(transcript.id) ?? 0) + 1);
    const matchedIndex = (id: string) => {
      const indices = matches.get(id);
      return counts.get(id) === 1 && indices?.length === 1 ? indices[0] : undefined;
    };
    for (const { transcript, root } of transcripts.values()) {
      // Retain the child file instead of replacing it with an IDE body whose
      // storage has no evidence of the child's parent.
      const index = transcript.parent ? undefined : matchedIndex(transcript.id);
      const existing = index === undefined ? undefined : sessions[index];
      const parentIndex = transcript.parent && transcripts.has(scopedKey(transcript.directory, transcript.parent))
        ? matchedIndex(transcript.parent) : undefined;
      const parent = parentIndex === undefined ? undefined : sessions[parentIndex];
      const project = existing?.project ?? parent?.project ??
        localProject(this.id, 'fallback', transcript.directory, null, basename(dirname(transcript.directory)));
      const row: DiscoveredSession = {
        agentId: this.id, sessionId: transcript.id, title: transcript.id,
        createdAt: transcript.created, updatedAt: transcript.updated, archived: false,
        ...existing, project, projectSource: project.projectSource,
        workspacePath: existing?.workspacePath ?? parent?.workspacePath,
        sourcePath: transcript.path, sourceProfile: root, sizeBytes: transcript.size, bodyAvailable: true,
        ...(transcript.parent ? { relation: 'subagent', parentSessionId: transcript.parent, rootSessionId: transcript.parent } : {}),
        ...(existing?.bodyAvailable ? { sourcePath: existing.sourcePath, sourceProfile: existing.sourceProfile, sizeBytes: existing.sizeBytes } : {}),
      };
      if (index === undefined) sessions.push(row);
      else sessions[index] = row;
    }
    sessions.push(...await discoverCursorStores(roots));
    return { sessions, warning:warnings.length ? warnings.join('; ') : undefined };
  }

  async listSessions(workspace: ExternalWorkspace) {
    const ids = await this.discoverLocal([...(workspace.sourceRoots ?? [workspace.sourceRoot])]);
    return ids.sessions.filter(row => (row.project?.id ?? 'unassigned') === workspace.id)
      .sort((a,b) => b.updatedAt-a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    if (isCursorStorePath(ref.sourcePath)) return readCursorStore(ref);
    if (isCursorTranscriptPath(ref.sourcePath)) return readCursorTranscript(ref);
    const db = openReadOnly(ref.sourcePath);
    try {
      const row = db.prepare('SELECT value FROM cursorDiskKV WHERE key=?').get(`composerData:${ref.sessionId}`);
      if (!row) fail('missing', 'Cursor conversation body is unavailable; it may only exist in the index');
      const data = cursorDocument(row.value);
      if (!data) fail('missing', 'Cursor conversation body is unavailable; it may only exist in the index');
      const { messages, incomplete } = orderedText(db, ref.sessionId, data);
      if (!messages.length) fail('missing', 'Cursor conversation has no locally readable messages');
      const cwd = nativeCwd(data);
      if (cwd && ref.workspacePath !== undefined && cwd !== ref.workspacePath) fail('conflict', 'Cursor conversation workspace changed; refresh the local index');
      return canonicalFromMessages({ agent: this.id, id: ref.sessionId, path: ref.sourcePath, cwd: cwd ?? ref.workspacePath,
        title: data.name || data.title,
        created: normalizeTimestamp(data.createdAt, messages[0]?.time ?? 0), updated: normalizeTimestamp(data.lastUpdatedAt, messages.at(-1)?.time ?? 0), messages,
        warnings: ['Cursor imports ordered conversation text; private reasoning, IDE runtime and tool internals are not migrated.',
          ...(incomplete ? ['Cursor history has missing headers or messages. Replies across gaps were not attached to earlier questions.'] : [])] });
    } finally { db.close(); }
  }
}
