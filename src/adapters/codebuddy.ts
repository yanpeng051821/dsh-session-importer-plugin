import { stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { listIndexedMessageCache, readIndexedMessageCache } from './indexed-message-cache.ts';
import { CODEBUDDY_CATALOG, codeBuddyIndexPaths, isCodeBuddyIndex, readCodeBuddyIndex, type CodeBuddyIndexedSession } from './codebuddy-index.ts';
import { readTranscriptTitle, transcriptTitleFromRows } from './titles.ts';
import { fromCwd,localProject } from './local-project.ts';
import { codeBuddyActiveCheckpoint, codeBuddyUserContent, isCodeBuddyCheckpoint } from './codebuddy-context.ts';
import { codeBuddySubagentEvidence, codeBuddySubagentPath, isCodeBuddySubagentToolMode, verifyCodeBuddySubagentPath } from './codebuddy-subagent.ts';
import type {
  CanonicalCompaction,
  CanonicalSession,
  CanonicalStep,
  CanonicalToolCall,
  CanonicalTurn,
  DetectResult,
  DiscoveredSession,
  ExternalSessionRef,
  ExternalSessionSummary,
  ExternalWorkspace,
  ProviderAdapter,
} from '../ir/types.ts';
import { fail } from '../ir/types.ts';
import {
  computeFileHash,
  deriveTitle,
  extractChangedFiles,
  flattenContentBlocks,
  normalizeTimestamp,
  safeJsonStringify,
  titleCandidateFromUserText,
} from '../ir/normalize.ts';
import {
  isDirectory,
  readHeadLines,
  readJsonlFile,
  resolveExistingRoots,
  walkFiles,
} from './utils.ts';

function defaultCodeBuddyRoots(): string[] {
  const candidates: string[] = [];
  if (process.env.CODEBUDDY_HOME) {
    candidates.push(process.env.CODEBUDDY_HOME);
  }
  candidates.push(
    join(homedir(), '.codebuddy', 'projects'),
    join(homedir(), '.codebuddy', 'sessions'),
    join(homedir(), '.codebuddy-code', 'projects'),
    join(homedir(), 'Library/Application Support/CodeBuddyExtension/Data'),
  );
  return candidates;
}

async function peekCodeBuddyHead(filePath: string, child?: ReturnType<typeof codeBuddySubagentPath>): Promise<{
  sessionId: string;
  cwd?: string;
  title?: string;
  recordedTitle?: string;
  createdAt?: number;
  agentLabel?: string;
}> {
  const lines = await readHeadLines(filePath, 30, 96 * 1024);
  let sessionId = basename(filePath, '.jsonl');
  let cwd: string | undefined;
  let title: string | undefined;
  let createdAt: number | undefined;
  const rows: Record<string, unknown>[] = [];

  for (const line of lines) {
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    if (child) rows.push(row);

    if (createdAt === undefined && row.timestamp !== undefined) {
      createdAt = normalizeTimestamp(row.timestamp);
    }
    if (!cwd && typeof row.cwd === 'string' && row.cwd.trim()) {
      cwd = row.cwd.trim();
    }
    if (typeof row.sessionId === 'string' && row.sessionId.trim()) {
      sessionId = row.sessionId.trim();
    } else if (typeof row.session_id === 'string' && row.session_id.trim()) {
      sessionId = row.session_id.trim();
    }

    const msg = (row.message ?? row) as Record<string, unknown>;
    const role = typeof row.role === 'string' ? row.role : typeof msg.role === 'string' ? msg.role : '';
    if (!title && role === 'user') {
      const content = msg.content ?? row.content;
      const flat = flattenContentBlocks(child ? codeBuddyUserContent(content).content : content);
      title = titleCandidateFromUserText(flat.text);
    }

    if (!child && cwd && title && createdAt !== undefined) break;
  }

  const evidence = child && codeBuddySubagentEvidence(rows, child);
  return { sessionId: child?.id ?? sessionId, cwd, title, recordedTitle: await readTranscriptTitle(filePath, lines),
    createdAt, agentLabel: evidence?.label };
}

function matchingIndex(entries: readonly CodeBuddyIndexedSession[], cwd?: string) {
  const matching = cwd ? entries.filter(row => row.workspacePath === cwd ||
    !row.workspacePath && !entries.some(candidate => candidate.workspacePath)) :
    new Set(entries.map(row => row.workspacePath)).size <= 1 ? entries : [];
  return { current: matching.find(row => row.currentCatalog),
    legacy: matching.filter(row => !row.currentCatalog) };
}

function codeBuddyTitle(index: ReturnType<typeof matchingIndex>, recordedTitle: string | undefined, fallback: string) {
  return index.current?.customTitle ?? index.current?.registeredTitle ??
    index.legacy.find(row => row.customTitle)?.customTitle ?? recordedTitle ??
    index.legacy.find(row => row.registeredTitle)?.registeredTitle ?? fallback;
}

function transcriptCatalog(sourcePath: string) {
  const parent = dirname(sourcePath);
  const projects = basename(parent) === 'projects' ? parent : dirname(parent);
  return basename(projects) === 'projects' ? [join(dirname(projects), CODEBUDDY_CATALOG)] : [];
}

export class CodeBuddyAdapter implements ProviderAdapter {
  readonly id = 'codebuddy';
  readonly displayName = 'CodeBuddy';
  readonly vendor = 'Tencent';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'CLI JSONL, IDE session index, and message-index cache; unrecorded bodies and editor references are not migrated.';

  async detect(overrides?: string[]): Promise<DetectResult> {
    const candidates = [...defaultCodeBuddyRoots(), ...codeBuddyIndexPaths(), ...(overrides ?? [])];
    const roots = await resolveExistingRoots(candidates, true);
    return {
      agentId: this.id,
      displayName: this.displayName,
      vendor: this.vendor,
      storageKind: this.storageKind,
      detected: roots.length > 0,
      roots,
    };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const grouped = new Map<string, { project: ReturnType<typeof localProject>; count: number; updated: number }>();
    for (const session of (await this.discoverLocal(roots)).sessions) {
      const project = session.project ?? localProject(this.id,'unassigned','',null);
      const group = grouped.get(project.id) ?? {project,count:0,updated:0};
      group.count++;
      group.updated = Math.max(group.updated,session.updatedAt);
      grouped.set(project.id,group);
    }
    return Promise.all([...grouped.values()].sort((a,b) => b.updated-a.updated).map(async ({project,count,updated}) => ({
      agentId:this.id,id:project.id,path:project.path ?? project.id,displayName:project.displayName,
      sourceRoot:roots[0]!,sourceRoots:roots,existsOnDisk:!!project.path && await isDirectory(project.path),
      sessionCount:count,lastActiveAt:updated,
    })));
  }

  async listSessions(workspace: ExternalWorkspace): Promise<ExternalSessionSummary[]> {
    return (await this.discoverLocal([...(workspace.sourceRoots ?? [workspace.sourceRoot])])).sessions
      .filter(s => (s.project?.id ?? localProject(this.id,'unassigned','',null).id) === workspace.id)
      .sort((a,b) => b.updatedAt-a.updatedAt);
  }

  async discoverLocal(roots: string[]) {
    const indexed = new Map<string, CodeBuddyIndexedSession[]>();
    let unreadable = false;
    for (const path of roots.filter(isCodeBuddyIndex)) {
      try {
        for (const row of readCodeBuddyIndex(path)) {
          const entries = indexed.get(row.sessionId) ?? [];
          entries.push(row);
          indexed.set(row.sessionId, entries);
        }
      } catch { unreadable = true; }
    }
    const bodies = await this.scan(roots, indexed);
    const locations = new Map<string, Set<string | undefined>>();
    for (const s of bodies) {
      const paths = locations.get(s.sessionId) ?? new Set();
      paths.add(s.workspacePath && isAbsolute(s.workspacePath) ? s.workspacePath : undefined);
      locations.set(s.sessionId, paths);
    }
    const mainByPath = new Map(bodies.filter(s => s.relation !== 'subagent').map(s => [s.sourcePath, s]));
    const sessions = bodies.map<DiscoveredSession>(s => {
      const child = s.relation === 'subagent' ? codeBuddySubagentPath(s.sourcePath) : undefined;
      const parent = child && mainByPath.get(join(child.project, `${child.parent}.jsonl`));
      const fallback = child ? localProject(this.id, 'fallback', child.project, null, basename(child.project)) :
        localProject(this.id, 'fallback', s.workspacePath ?? dirname(s.sourcePath), null);
      const row = fromCwd(s, fallback);
      const group = child && parent?.sessionId === child.parent && parent.workspacePath && isAbsolute(parent.workspacePath)
        ? localProject(this.id, 'cwd', parent.workspacePath, parent.workspacePath) : row.project;
      return { ...row, project: group, projectSource: group?.projectSource ?? row.projectSource, archived: s.archived ?? false };
    });
    for (const [id, entries] of indexed) {
      const paths = locations.get(id);
      const current = new Set(entries.filter(row => row.currentCatalog).map(row => row.workspacePath));
      for (const { customTitle, registeredTitle, currentCatalog, ...row } of entries) {
        if ((!currentCatalog && current.has(row.workspacePath)) ||
          (row.workspacePath ? paths?.has(row.workspacePath) : paths?.size === 1)) continue;
        sessions.push({ ...fromCwd({ ...row, bodyAvailable: false }), archived: row.archived ?? false });
      }
    }
    return { sessions, warning: unreadable ? 'CodeBuddy IDE session index unavailable; available transcripts are still listed.' : undefined };
  }

  private async scan(roots: readonly string[], indexed: ReadonlyMap<string, CodeBuddyIndexedSession[]>) {
    const files = [...new Set((await Promise.all(roots.map(root =>
      walkFiles(root, (name, path) => name.endsWith('.jsonl') &&
        !/\/tool-results\//.test(path) && (!/\/subagents\//.test(path) || !!codeBuddySubagentPath(path)), 4)))).flat())];
    const summaries: Array<ExternalSessionSummary & { recordedTitle?: string; bodyAvailable?: boolean }> = [];
    const rawSessions = new Map<string, Set<string>>();

    for (const file of files) {
      try {
        const child = codeBuddySubagentPath(file);
        if (child) await verifyCodeBuddySubagentPath(file, child);
        const st = await stat(file);
        if (!st.size) continue;
        const head = await peekCodeBuddyHead(file, child);
        if (!child && head.cwd && isAbsolute(head.cwd)) {
          const locations = rawSessions.get(head.sessionId) ?? new Set<string>();
          locations.add(head.cwd);
          rawSessions.set(head.sessionId, locations);
        }
        summaries.push({
          agentId: this.id,
          sessionId: head.sessionId,
          sourcePath: file,
          workspacePath: head.cwd,
          title: head.title ?? head.sessionId,
          recordedTitle: head.recordedTitle,
          createdAt: head.createdAt ?? Math.round(st.birthtimeMs || st.mtimeMs),
          updatedAt: Math.round(st.mtimeMs),
          sizeBytes: st.size,
          ...(child ? { parentSessionId: child.parent, relation: 'subagent' as const, sourceProfile: child.project,
            agentLabel: head.agentLabel, bodyAvailable: !!head.title } : {}),
        });
      } catch {
        // skip
      }
    }

    const caches = await listIndexedMessageCache(roots, this.id);
    const cacheCounts = new Map<string, number>(), anchors = new Map<string, Set<string>>();
    for (const cache of caches) cacheCounts.set(cache.sessionId, (cacheCounts.get(cache.sessionId) ?? 0) + 1);
    const cacheTitles = new Map<string, Set<string>>();
    const locationKey = (row: ExternalSessionSummary) => JSON.stringify([row.sessionId, row.workspacePath]);
    for (const cache of caches) {
      const dir = dirname(dirname(cache.sourcePath));
      const paths = anchors.get(dir) ?? new Set<string>();
      const cwd = cache.workspacePath;
      if (cwd && isAbsolute(cwd)) paths.add(cwd);
      else {
        const raw = rawSessions.get(cache.sessionId);
        const bucket = basename(dir);
        for (const path of raw ?? []) {
          if (/^[a-f0-9]{32}$/i.test(bucket) ? createHash('md5').update(path).digest('hex') === bucket.toLowerCase() :
            cacheCounts.get(cache.sessionId) === 1) paths.add(path);
        }
      }
      anchors.set(dir, paths);
    }
    for (const cache of caches) {
      const paths = anchors.get(dirname(dirname(cache.sourcePath)));
      const path = cache.workspacePath && isAbsolute(cache.workspacePath) ? cache.workspacePath :
        paths?.size === 1 ? [...paths][0] : cache.workspacePath;
      const row = { ...cache, workspacePath: path };
      if (path && rawSessions.get(cache.sessionId)?.has(path)) {
        if (cache.title !== cache.sessionId) {
          const titles = cacheTitles.get(locationKey(row)) ?? new Set<string>();
          titles.add(cache.title);
          cacheTitles.set(locationKey(row), titles);
        }
      } else summaries.push(row);
    }
    return summaries.map(({ recordedTitle, ...row }) => {
      if (row.relation === 'subagent') return { ...row, title: recordedTitle ?? row.title };
      const ind = matchingIndex(indexed.get(row.sessionId) ?? [], row.workspacePath);
      const titles = cacheTitles.get(locationKey(row));
      return { ...row, title: codeBuddyTitle(ind, recordedTitle, titles?.size === 1 ? [...titles][0]! : row.title),
        ...(ind.current ? {updatedAt: ind.current.updatedAt || row.updatedAt, archived: ind.current.archived} : {}) };
    }).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  private async storedTitle(sourcePath: string, id: string, cwd: string | undefined, recordedTitle: string | undefined, fallback: string) {
    const entries = (await resolveExistingRoots([...transcriptCatalog(sourcePath), ...codeBuddyIndexPaths()], true)).flatMap(path => {
      try { return readCodeBuddyIndex(path).filter(row => row.sessionId === id); } catch { return []; }
    });
    return codeBuddyTitle(matchingIndex(entries, cwd), recordedTitle, fallback);
  }

  async readSession(ref: ExternalSessionRef): Promise<CanonicalSession> {
    if (ref.agentId !== this.id) fail('invalid', 'Invalid CodeBuddy source Agent');
    if (basename(ref.sourcePath) === 'index.json') {
      if (basename(dirname(ref.sourcePath)) !== ref.sessionId) fail('conflict', 'CodeBuddy cache identity changed; preview again');
      const session = await readIndexedMessageCache(ref);
      return { ...session, title: await this.storedTitle(ref.sourcePath, session.sourceSessionId, session.originalCwd, undefined, session.title) };
    }
    if (isCodeBuddyIndex(ref.sourcePath)) fail('missing', 'CodeBuddy index has no locally readable transcript for this session');
    const child = codeBuddySubagentPath(ref.sourcePath);
    if (!child && ref.sourcePath.split('/').includes('subagents')) fail('invalid', 'Unsupported CodeBuddy subagent path');
    if (child) {
      if (ref.sessionId !== child.id || ref.sourceProfile !== undefined && ref.sourceProfile !== child.project) {
        fail('conflict', 'CodeBuddy subagent selection identity changed; preview again');
      }
      await verifyCodeBuddySubagentPath(ref.sourcePath, child);
    }
    const st = await stat(ref.sourcePath);
    const sourceHash = await computeFileHash(ref.sourcePath);
    const { rows, malformedLines } = await readJsonlFile(ref.sourcePath);
    const after = await stat(ref.sourcePath);
    if (st.dev !== after.dev || st.ino !== after.ino || st.size !== after.size ||
        st.mtimeMs !== after.mtimeMs || st.ctimeMs !== after.ctimeMs) {
      fail('conflict', 'CodeBuddy conversation changed while reading; preview again');
    }
    if (child && malformedLines) fail('invalid', 'Malformed CodeBuddy subagent transcript');
    const evidence = child && codeBuddySubagentEvidence(rows, child);
    const activeCheckpoint = !child && malformedLines === 0 ? codeBuddyActiveCheckpoint(rows) : undefined;
    let activeContext: CanonicalSession['activeContext'];

    const warnings: string[] = [];
    if (malformedLines > 0) {
      warnings.push(`Skipped ${malformedLines} malformed JSONL line(s).`);
    }

    let originalCwd: string | undefined;
    let sourceSessionId: string | undefined;
    let createdAt = Math.round(st.birthtimeMs || st.mtimeMs);
    let updatedAt = Math.round(st.mtimeMs);
    let firstTsSet = false;

    const compactions: CanonicalCompaction[] = [];
    const changedFilesSet = new Set<string>();
    let totalDroppedThinking = 0;
    let totalDroppedSystemInjections = 0;

    interface MutableToolCall {
      callId: string;
      name: string;
      argumentsJson: string;
      resultText?: string;
      isError?: boolean;
    }

    interface MutableStep {
      assistantText: string;
      toolCalls: MutableToolCall[];
      droppedThinkingCount: number;
    }

    interface MutableTurn {
      timestamp: number;
      userText: string;
      steps: MutableStep[];
    }

    const mutableTurns: MutableTurn[] = [];
    const toolCallIndex = new Map<string, MutableToolCall>();

    const ensureTurn = (ts: number): MutableTurn => {
      let current = mutableTurns.at(-1);
      if (!current) {
        current = { timestamp: ts, userText: '(Continued conversation)', steps: [] };
        mutableTurns.push(current);
      }
      return current;
    };

    const ensureStep = (turn: MutableTurn): MutableStep => {
      let step = turn.steps.at(-1);
      if (!step) {
        step = { assistantText: '', toolCalls: [], droppedThinkingCount: 0 };
        turn.steps.push(step);
      }
      return step;
    };

    for (const row of rows) {
      if (child && isCodeBuddySubagentToolMode(row, child)) continue;
      if (!originalCwd && typeof row.cwd === 'string' && row.cwd.trim()) {
        originalCwd = row.cwd.trim();
      }
      const recordedId = typeof row.sessionId === 'string' ? row.sessionId : row.session_id;
      if (typeof recordedId === 'string' && recordedId.trim()) {
        if (sourceSessionId !== undefined && sourceSessionId !== recordedId.trim()) fail('conflict', 'Mixed identities in CodeBuddy transcript');
        sourceSessionId = recordedId.trim();
      }

      const ts = normalizeTimestamp(row.timestamp, updatedAt);
      if (row.timestamp !== undefined) {
        if (!firstTsSet) {
          createdAt = ts;
          firstTsSet = true;
        }
        if (ts > updatedAt) updatedAt = ts;
      }

      const rowType = typeof row.type === 'string' ? row.type : '';

      if (rowType === 'reasoning' || rowType === 'thinking') {
        totalDroppedThinking += 1;
        continue;
      }

      if (isCodeBuddyCheckpoint(row)) {
        const summaryText = flattenContentBlocks(row.content).text.trim();
        if (summaryText) {
          if (row === activeCheckpoint) activeContext = { kind: 'native-checkpoint', checkpointIndex: compactions.length };
          compactions.push({ kind: 'native-checkpoint', timestamp: ts, summaryText, beforeTurnIndex: mutableTurns.length });
        }
        continue;
      }

      if (rowType === 'summary' || rowType === 'compaction') {
        const text =
          typeof row.summary === 'string'
            ? row.summary
            : flattenContentBlocks(row.content).text;
        if (text.trim()) {
          compactions.push({
            timestamp: ts,
            summaryText: text.trim(),
            beforeTurnIndex: mutableTurns.length,
          });
        }
        continue;
      }

      if (rowType === 'function_call') {
        const name = typeof row.name === 'string' ? row.name : 'tool';
        const callId =
          typeof row.callId === 'string' && row.callId
            ? row.callId
            : typeof row.call_id === 'string' && row.call_id
              ? row.call_id
              : `cb-call-${toolCallIndex.size + 1}`;
        const argumentsJson = safeJsonStringify(row.arguments ?? {});
        const turn = ensureTurn(ts);
        const step = ensureStep(turn);
        const tc: MutableToolCall = { callId, name, argumentsJson };
        step.toolCalls.push(tc);
        toolCallIndex.set(callId, tc);
        for (const f of extractChangedFiles(name, argumentsJson)) {
          changedFilesSet.add(f);
        }
        continue;
      }

      if (rowType === 'function_call_result') {
        const callId =
          typeof row.callId === 'string'
            ? row.callId
            : typeof row.call_id === 'string'
              ? row.call_id
              : '';
        const target = callId ? toolCallIndex.get(callId) : undefined;
        const output = row.output as Record<string, unknown> | string | undefined;
        const rawText =
          typeof output === 'string'
            ? output
            : output && typeof output === 'object' && 'text' in output
              ? flattenContentBlocks(output.text).text
              : flattenContentBlocks(output).text || safeJsonStringify(output ?? '');
        if (target) {
          target.resultText = rawText;
          target.isError = row.isError === true || row.is_error === true;
        }
        continue;
      }

      // Message record: either { type: 'message', message: { role, content } } or { role, content }
      const msg = (row.message && typeof row.message === 'object' ? row.message : row) as Record<
        string,
        unknown
      >;
      const role =
        typeof row.role === 'string'
          ? row.role
          : typeof msg.role === 'string'
            ? msg.role
            : '';

      if (role === 'system' || role === 'developer') {
        totalDroppedSystemInjections += 1;
        continue;
      }

      if (role === 'user') {
        const content = codeBuddyUserContent(msg.content ?? row.content);
        totalDroppedSystemInjections += content.omitted;
        const flat = flattenContentBlocks(content.content);
        if (!flat.text && activeContext) activeContext = undefined;
        if (!flat.text) continue;
        mutableTurns.push({
          timestamp: ts,
          userText: flat.text,
          steps: [],
        });
        continue;
      }

      if (role === 'assistant') {
        const flat = flattenContentBlocks(msg.content ?? row.content);
        totalDroppedThinking += flat.droppedThinkingCount;
        if (!flat.text && flat.droppedThinkingCount === 0) continue;
        if (!flat.text) continue;

        const turn = ensureTurn(ts);
        turn.steps.push({
          assistantText: flat.text,
          toolCalls: [],
          droppedThinkingCount: flat.droppedThinkingCount,
        });
      }
    }

    const turns: CanonicalTurn[] = mutableTurns.map((t, index) => ({
      index,
      timestamp: t.timestamp,
      userText: t.userText,
      steps: t.steps.map<CanonicalStep>((s) => ({
        assistantText: s.assistantText,
        toolCalls: s.toolCalls.map<CanonicalToolCall>((tc) => ({
          callId: tc.callId,
          name: tc.name,
          argumentsJson: tc.argumentsJson,
          resultText: tc.resultText,
          isError: tc.isError,
        })),
        droppedThinkingCount: s.droppedThinkingCount,
      })),
    }));

    sourceSessionId = child?.id ?? sourceSessionId ?? basename(ref.sourcePath, '.jsonl');
    if (ref.sessionId !== sourceSessionId ||
      ref.workspacePath !== undefined && ref.workspacePath !== originalCwd) fail('conflict', 'CodeBuddy transcript identity or workspace changed; preview again');
    return {
      sourceAgent: this.id,
      sourceSessionId,
      sourcePath: ref.sourcePath,
      sourceHash,
      title: child ? transcriptTitleFromRows(rows) ?? deriveTitle(turns, sourceSessionId) :
        await this.storedTitle(ref.sourcePath, sourceSessionId, originalCwd, transcriptTitleFromRows(rows), deriveTitle(turns, sourceSessionId)),
      ...(child ? { parentSessionId: child.parent, relation: 'subagent' as const, agentLabel: evidence?.label } : {}),
      originalCwd,
      createdAt,
      updatedAt,
      turns,
      compactions,
      ...(activeContext ? { activeContext } : {}),
      changedFiles: [...changedFilesSet],
      droppedThinkingCount: totalDroppedThinking,
      droppedSystemInjections: totalDroppedSystemInjections,
      warnings,
    };
  }
}
