import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { ProviderAdapter, ExternalWorkspace, ExternalSessionRef, CanonicalCompaction, CanonicalToolCall, LocalDiscovery, DiscoveredSession } from '../ir/types.ts';
import { fail } from '../ir/types.ts';
import { computeContentHash, flattenContentBlocks, safeJsonStringify } from '../ir/normalize.ts';
import { isDirectory, resolveExistingRoots, walkFiles, workspaceDisplayName } from './utils.ts';
import { openReadOnly, parseValue, canonicalFromMessages, columns } from './sqlite-utils.ts';
import { fromCwd, localProject } from './local-project.ts';
import { openCodeActiveContext, openCodeV2Context, type OpenCodeV2Message } from './opencode-context.ts';
import { portableText } from './portable-context.ts';
import { discoverOpenCodeExport, isOpenCodeExport, readOpenCodeExport } from './opencode-export.ts';
import { discoverOpenCodeLegacy, listOpenCodeLegacyPaths, openCodeLegacyLocation, readOpenCodeLegacy } from './opencode-legacy-store.ts';

function workspaceKey(session: DiscoveredSession) {
  return session.project?.id ?? JSON.stringify([session.agentId, session.sourcePath]);
}

function nativeProject(profile: string, id: string, path: string | null, name?: string) {
  return localProject('opencode','native',JSON.stringify([profile,id]),path,name ?? (path ? undefined : id));
}

function nativeTables(db: ReturnType<typeof openReadOnly>) {
  const supports = (table: string, fields: string[]) => {
    const known = columns(db, table);
    return fields.every(field => known.has(field));
  };
  const sessionFields = ['id','directory','title','time_created','time_updated'];
  const messageFields = ['id','session_id','time_created','data'];
  const partFields = ['message_id','data'];
  const modern = supports('session_v2',sessionFields) &&
    supports('session_message',[...messageFields,'type','seq']) &&
    supports('session_part',[...partFields,'type','ordinal','call_id']);
  const legacy = supports('session',sessionFields);
  if (!modern && !legacy) fail('invalid','Unsupported OpenCode session schema');
  return [
    ...(modern ? [{session:'session_v2',message:'session_message',part:'session_part',modern:true,readable:true}] : []),
    ...(legacy ? [{session:'session',message:'message',part:'part',modern:false,
      readable:supports('message',messageFields) && supports('part',[...partFields,'time_created','id'])}] : []),
  ];
}

function beforeRevert<T extends { id?: unknown; seq?: unknown }>(rows: T[], raw: unknown, modern: boolean) {
  if (raw == null) return { rows };
  let marker;
  try { marker = parseValue(raw); }
  catch { fail('invalid', 'Invalid OpenCode revert state'); }
  const messageId: unknown = marker?.messageID, partId: unknown = marker?.partID;
  if (typeof messageId !== 'string' || !messageId || partId !== undefined && (typeof partId !== 'string' || !partId)) {
    fail('invalid', 'Invalid OpenCode revert boundary');
  }
  const at = rows.findIndex(row => row.id === messageId);
  if (at < 0) fail('invalid', 'OpenCode revert message is missing');
  const ids = new Set<string>();
  let previousSeq: number | undefined;
  for (const [index, row] of rows.entries()) {
    if (typeof row.id !== 'string' || !row.id || ids.has(row.id)) fail('invalid', 'Ambiguous OpenCode revert message identity');
    ids.add(row.id);
    if (modern) {
      if (typeof row.seq !== 'number' || !Number.isSafeInteger(row.seq) || previousSeq !== undefined && row.seq <= previousSeq) {
        fail('invalid', 'Ambiguous OpenCode sequenced revert order');
      }
      previousSeq = row.seq;
    } else if (index < at && row.id >= messageId || index > at && row.id <= messageId) {
      fail('invalid', 'OpenCode message order disagrees with its revert boundary');
    }
  }
  if (modern && partId !== undefined) fail('invalid', 'OpenCode sequenced history cannot resolve a legacy revert part');
  return { rows: rows.slice(0, partId === undefined ? at : at + 1),
    ...(partId !== undefined ? { partBoundary: { messageId, partId } } : {}) };
}

export class OpenCodeAdapter implements ProviderAdapter {
  readonly id = 'opencode';
  readonly displayName = 'OpenCode';
  readonly vendor = 'OpenCode';
  readonly storageKind = 'sqlite' as const;

  async detect(overrides: string[] = []) {
    const data = join(process.env.XDG_DATA_HOME || join(homedir(), '.local/share'), 'opencode');
    const roots = await resolveExistingRoots([
      process.env.OPENCODE_DB_PATH ?? '',
      join(data, 'opencode.db'),
      join(data, 'storage'),
      ...overrides,
    ], true);
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  private async databases(roots: readonly string[]) {
    return [...new Set((await Promise.all(roots.map(async p => {
      if (!await isDirectory(p)) return [p];
      return basename(p) === 'storage' ? [] : walkFiles(p, n => n === 'opencode.db', 3);
    }))).flat())];
  }

  async discoverLocal(roots: string[]): Promise<LocalDiscovery> {
    const sessions: DiscoveredSession[] = [], warnings: string[] = [];
    const migrated = new Map<string, number>();
    const migrationKey = (profile: string, id: string) => JSON.stringify([profile, id]);
    for (const path of await this.databases(roots)) {
      try {
        if (openCodeLegacyLocation(path)) continue;
        if (isOpenCodeExport(path)) {
          sessions.push(await discoverOpenCodeExport(this.id, path));
          continue;
        }
        const db = openReadOnly(path);
        try {
          const pCols = columns(db,'project');
          const projects = new Map<string,ReturnType<typeof localProject>>();
          if (pCols.has('id')) {
            const selected = ['id','name','worktree'].filter(k => pCols.has(k)).join(',');
            for (const p of db.prepare(`SELECT ${selected} FROM project`).all()) {
              if (!p.id || p.id === 'global') continue;
              projects.set(String(p.id), nativeProject(dirname(path),String(p.id),
                typeof p.worktree === 'string' ? p.worktree : null, typeof p.name === 'string' ? p.name : undefined));
            }
          }
          const seen = new Set<unknown>();
          for (const tables of nativeTables(db)) {
            const {session,message,part,modern,readable} = tables;
            const sCols = columns(db,session);
            const publicPart = modern ? `(p.type='tool' OR (p.type='text' AND CASE WHEN json_valid(p.data)
              THEN trim(coalesce(json_extract(p.data,'$.text'),''))<>'' END))` :
              `(CASE WHEN json_valid(p.data) THEN json_extract(p.data,'$.type')='tool' OR
                (json_extract(p.data,'$.type')='text' AND trim(coalesce(json_extract(p.data,'$.text'),''))<>'' AND
                  coalesce(json_extract(p.data,'$.synthetic'),0)=0 AND coalesce(json_extract(p.data,'$.ignored'),0)=0) END)`;
            const bodies = readable ? new Set(db.prepare(`SELECT DISTINCT m.session_id FROM ${message} m
              LEFT JOIN ${part} p ON p.message_id=m.id
              WHERE ${publicPart} ${modern ? `OR (m.type='user' AND
                CASE WHEN json_valid(m.data) THEN trim(coalesce(json_extract(m.data,'$.text'),''))<>'' END)` : ''}`)
              .all().map(m => m.session_id)) : new Set();
            const selected = ['id','directory','title','time_created','time_updated','project_id','parent_id','time_archived'].filter(k => sCols.has(k));
            for (const r of db.prepare(`SELECT ${selected.join(',')} FROM ${session}`).all()) {
              if (seen.has(r.id)) continue;
              seen.add(r.id);
              if (basename(path) === 'opencode.db') migrated.set(migrationKey(dirname(path), String(r.id)), sessions.length);
              const key = typeof r.project_id === 'string' && r.project_id !== 'global' && r.project_id;
              const project = key ? projects.get(key) ?? nativeProject(dirname(path),key,null) : undefined;
              const s = fromCwd({agentId:this.id,sessionId:String(r.id),sourcePath:path,
                workspacePath:typeof r.directory === 'string' ? r.directory : undefined, title:String(r.title || r.id),
                createdAt:Number(r.time_created),updatedAt:Number(r.time_updated),sizeBytes:0,
                ...(r.parent_id ? {parentSessionId:String(r.parent_id),relation:'child'} : {})});
              sessions.push({...s, ...(project ? {project,projectSource:'native'} : {}),
                bodyAvailable:bodies.has(r.id), archived:r.time_archived != null});
            }
          }
        } finally { db.close(); }
      } catch (error) { warnings.push(error instanceof Error ? error.message : 'OpenCode database unavailable'); }
    }
    const legacy = new Set<string>();
    const explicit = new Set(roots.filter(openCodeLegacyLocation));
    for (const root of roots) {
      const paths = await listOpenCodeLegacyPaths(root).catch(() => {
        warnings.push('OpenCode legacy session directory unavailable');
        return [];
      });
      for (const path of paths) legacy.add(path);
    }
    for (const path of legacy) try {
      const loc = openCodeLegacyLocation(path)!;
      const duplicate = explicit.has(path) ? undefined : migrated.get(migrationKey(loc.profile, loc.id));
      if (duplicate !== undefined && sessions[duplicate]?.bodyAvailable) continue;
      const session = await discoverOpenCodeLegacy(path, loc);
      if (duplicate === undefined) sessions.push(session);
      else if (session.bodyAvailable) sessions[duplicate] = session;
    } catch { warnings.push('Some OpenCode legacy sessions could not be read safely'); }
    return {sessions,warning:warnings.length ? warnings.join('; ') : undefined};
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, {s:DiscoveredSession; count:number; updated:number}>();
    const discovery = await this.discoverLocal(roots);
    if (!discovery.sessions.length && discovery.warning) fail('invalid',discovery.warning);
    for (const s of discovery.sessions) {
      const id = workspaceKey(s);
      const g = groups.get(id) ?? {s,count:0,updated:0};
      g.count++; g.updated = Math.max(g.updated,s.updatedAt); groups.set(id,g);
    }
    return Promise.all([...groups.entries()].sort((a,b) => b[1].updated-a[1].updated).map(async ([id,{s,count,updated}]) => {
      const path = s.project?.path ?? s.workspacePath ?? '';
      return {agentId:this.id,id,path,displayName:s.project?.displayName ?? workspaceDisplayName(path),sourceRoot:s.sourcePath,sourceRoots:roots,
        existsOnDisk:!!path && await isDirectory(path),sessionCount:count,lastActiveAt:updated};
    }));
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal([...(workspace.sourceRoots ?? [workspace.sourceRoot])])).sessions
      .filter(s => workspaceKey(s) === workspace.id).sort((a,b) => b.updatedAt-a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const legacy = openCodeLegacyLocation(ref.sourcePath);
    if (legacy) return readOpenCodeLegacy(ref, legacy);
    if (isOpenCodeExport(ref.sourcePath)) return readOpenCodeExport({ ...ref, agentId: this.id });
    const db = openReadOnly(ref.sourcePath);
    try {
      const match = nativeTables(db).map(t => ({t, row:db.prepare(`SELECT * FROM ${t.session} WHERE id=?`).get(ref.sessionId)}))
        .find(value => value.row);
      if (!match?.row) fail('missing', 'OpenCode session not found');
      const {row:session,t:{message,part,modern,readable}} = match;
      if (!readable) fail('missing','OpenCode conversation has no supported local message store');
      let dropped = 0;
      const partOwner = columns(db, part).has('session_id');
      const readParts = db.prepare(`SELECT ${modern ? 'type,call_id,' : 'id,'} data${partOwner ? ',session_id' : ''} FROM ${part}
        WHERE message_id=? ORDER BY ${modern ? 'ordinal' : 'id'}`);
      const stored = db.prepare(`SELECT id,data,time_created${modern ? ',type,seq' : ''} FROM ${message}
        WHERE session_id=? ORDER BY ${modern ? 'seq' : 'time_created,id'}`).all(ref.sessionId);
      const retained = beforeRevert(stored, session.revert, modern);
      const messages = retained.rows.map<OpenCodeV2Message>(row => {
        const data = parseValue(row.data), tools: CanonicalToolCall[] = [], text: string[] = [];
        let compaction = false, unsupportedCompaction = false, omittedParts = 0, unsupportedToolContext = false;
        let tailStartId: string | undefined;
        const compactedOutputIds = new Set<string>();
        const role = String(modern ? row.type : data.role);
        let unsupportedV2Context = modern && (role === 'assistant' && data.time?.completed == null ||
          role === 'user' && typeof data.text !== 'string');
        if (modern && role === 'user' && typeof data.text === 'string') text.push(data.text);
        if (modern && role === 'user') omittedParts += (Array.isArray(data.files) ? data.files.length : 0) +
          (Array.isArray(data.skills) ? data.skills.length : 0) + (Array.isArray(data.agents) ? data.agents.length : 0);
        let rawParts = readParts.all(String(row.id));
        if (partOwner && rawParts.some(part => part.session_id !== ref.sessionId)) {
          fail('invalid', 'OpenCode part ownership is inconsistent with the session or revert boundary');
        }
        const boundary = retained.partBoundary;
        if (boundary && row.id === boundary.messageId) {
          const at = rawParts.findIndex(part => part.id === boundary.partId);
          const ids = rawParts.map(part => part.id);
          if (at < 0 || ids.some(id => typeof id !== 'string' || !id) || new Set(ids).size !== ids.length) {
            fail('invalid', 'OpenCode revert part is missing or ambiguous');
          }
          rawParts = rawParts.slice(0, at);
        }
        const parts = rawParts.map(part => {
          const p = parseValue(part.data);
          return { p, type: modern ? part.type : p.type, callId: part.call_id };
        });
        if (modern && role === 'assistant' && Array.isArray(data.content)) {
          for (const p of data.content) parts.push({ p, type: p?.type, callId: null });
        }
        for (const { p, type, callId: storedCallId } of parts) {
          if (modern && (role !== 'assistant' || !p || !['text', 'tool', 'reasoning'].includes(String(type)))) {
            unsupportedV2Context = true;
            continue;
          }
          if (type === 'reasoning') { dropped++; continue; }
          if (type === 'compaction') {
            unsupportedCompaction ||= compaction || Object.keys(p).some(key =>
              !['id', 'sessionID', 'messageID', 'type', 'auto', 'overflow', 'tail_start_id'].includes(key));
            compaction = true;
            if (Object.hasOwn(p, 'tail_start_id')) {
              if (typeof p.tail_start_id === 'string' && p.tail_start_id) tailStartId = p.tail_start_id;
              else unsupportedCompaction = true;
            }
          }
          if (type === 'file' || type === 'subtask' || type === 'agent') omittedParts++;
          if (type === 'text' && typeof p.text === 'string' && !p.synthetic && !p.ignored) text.push(p.text);
          if (type === 'tool') {
            const state = p.state ?? {};
            const output = modern ? state.content ?? state.error?.message : state.output ?? state.content ?? state.error;
            const callId = String(storedCallId ?? p.callID ?? p.id ?? `${row.id}-${tools.length}`);
            if (state.status === 'completed' && state.time?.compacted) compactedOutputIds.add(callId);
            if (p.state?.status && !['completed', 'error'].includes(state.status)) unsupportedToolContext = true;
            if (modern && (p.executed === true || typeof p.name !== 'string' || !['completed', 'error'].includes(state.status) ||
              !state.input || typeof state.input !== 'object' || Array.isArray(state.input) || !(storedCallId ?? p.id) ||
              (state.content !== undefined && (!Array.isArray(state.content) ||
                state.content.some((item: { type?: unknown; text?: unknown } | null) =>
                  item?.type !== 'text' || typeof item.text !== 'string'))))) unsupportedV2Context = true;
            tools.push({ callId, name: String(p.name ?? p.tool ?? 'tool'),
              argumentsJson: safeJsonStringify(state.input ?? {}),
              resultText: modern && Array.isArray(output) ? flattenContentBlocks(output).text :
                output == null ? undefined : flattenContentBlocks(output).text || safeJsonStringify(output), isError: state.status === 'error' });
          }
        }
        const nativeWindow = modern && role === 'compaction' && (data.native?.messages != null || data.providerContext != null);
        const summary = modern && role === 'compaction' && data.status === 'completed' && !nativeWindow ? portableText(data.summary) : '';
        const keepId = data.metadata?.keepID;
        if (modern && role === 'compaction' && (!['running', 'failed', 'completed'].includes(data.status) ||
          (data.status === 'completed' && !nativeWindow && (!summary || !['auto', 'manual'].includes(data.reason))))) unsupportedV2Context = true;
        if (keepId != null && (typeof keepId !== 'string' || !keepId)) unsupportedV2Context = true;
        return { id: String(row.id), role, text: text.join('\n'), time: Number(row.time_created), tools,
          parentId: data.parentID, summary: data.summary === true, completed: typeof data.finish === 'string' && !!data.finish,
          error: data.error != null && role === 'assistant', compaction, tailStartId, unsupportedCompaction, omittedParts, compactedOutputIds, unsupportedToolContext,
          seq: row.seq, unsupportedV2Context, nativeWindow,
          ...(summary && !unsupportedV2Context ? { checkpoint: {
            summary, keepId: typeof keepId === 'string' ? keepId : undefined, hasStoredRecent: !!(data.metadata?.recent ?? data.recent),
          } } : {}) };
      });
      if (!messages.some(m => m.role === 'user' && m.text.trim() || m.role === 'assistant' && (m.text.trim() || m.tools.length))) {
        fail('missing','OpenCode conversation has no locally readable messages');
      }
      const parent = session.parent_id ? String(session.parent_id) : undefined;
      const compactions: CanonicalCompaction[] = [];
      const archiveMessages = [];
      let users = 0;
      for (const row of messages) {
        if (row.checkpoint) {
          compactions.push({ kind: 'source-boundary', summaryText: row.checkpoint.summary, timestamp: row.time, beforeTurnIndex: users });
          continue;
        }
        if (row.role === 'assistant' && row.summary && row.completed && !row.error && row.text.trim() && !row.tools.length) {
          compactions.push({ kind: 'source-boundary', summaryText: row.text, timestamp: row.time, beforeTurnIndex: users });
          continue;
        }
        if (row.role === 'user' && row.compaction && !row.text.trim()) continue;
        if (row.role === 'user') users++;
        archiveMessages.push(row);
      }
      const archive = canonicalFromMessages({ agent: this.id, id: ref.sessionId, path: ref.sourcePath, cwd: String(session.directory), title: String(session.title),
        created: Number(session.time_created), updated: Number(session.time_updated),
        messages: archiveMessages, dropped, warnings: session.revert != null
          ? ['OpenCode pending revert applied to the imported transcript; continuation is budgeted from the retained history.'] : [] });
      const activeContext = session.revert != null ? undefined : modern ? openCodeV2Context(messages) : openCodeActiveContext(messages);
      return {
        ...archive,
        compactions,
        ...(compactions.length || activeContext ? {
          sourceHash: computeContentHash(JSON.stringify([archive.sourceHash, compactions, activeContext])),
        } : {}),
        ...(activeContext ? { activeContext } : {}),
        ...(parent ? { parentSessionId: parent, relation: 'child' as const } : {}),
      };
    } finally { db.close(); }
  }
}
