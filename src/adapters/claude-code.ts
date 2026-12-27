import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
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
import {
  cleanTitleText,
  computeFileHash,
  computeContentHash,
  deriveTitle,
  extractChangedFiles,
  flattenContentBlocks,
  normalizeTimestamp,
  safeJsonStringify,
  titleCandidateFromUserText,
  truncateTitle,
} from '../ir/normalize.ts';
import {
  isDirectory,
  readHeadSample,
  readJsonlFile,
  resolveExistingRoots,
  workspaceDisplayName,
} from './utils.ts';
import { readTranscriptNames, readTranscriptTitle } from './titles.ts';
import { catalogName } from '../catalog-title.ts';
import { fromCwd, localProject } from './local-project.ts';
import { fail } from '../ir/types.ts';
import { claudeActiveContext } from './claude-context.ts';
import {
  checkClaudeSubagentRow,
  claudeSubagentDescription,
  claudeSubagentPath,
  findClaudeSubagentPaths,
  isClaudeSubagentTree,
  verifyClaudeSubagentFile,
} from './claude-subagent.ts';

function defaultClaudeRoots(): string[] {
  const homes = [process.env.CLAUDE_CONFIG_DIR, ...['.claude', '.claude-internal', '.tclaude'].map(name => join(homedir(), name))];
  return homes.filter((home): home is string => !!home).map(home => join(home, 'projects'));
}

function isLocalSystemNoise(text: string): boolean {
  const t = text.trim();
  return (
    t.startsWith('<local-command-caveat>') ||
    t.startsWith('<command-name>') ||
    t.startsWith('<local-command-stdout>')
  );
}

/**
 * Decode Claude Code project slug (e.g. `-Users-alice-repo`) as a fallback
 * when no `cwd` field is found in the JSONL head.
 */
function decodeSlugFallback(slug: string): string {
  if (slug.startsWith('-')) {
    return '/' + slug.slice(1).replace(/-/g, '/');
  }
  return slug;
}

interface IndexedEntry {
  projectPath?: string;
  customTitle?: string;
  aiTitle?: string;
  title?: string;
  summary?: string;
  created?: string;
  modified?: string;
}

function claudeCatalogName(names: IndexedEntry | undefined, sessionId: string) {
  if (!names) return;
  for (const value of [names.customTitle, names.title, names.aiTitle, names.summary]) {
    const name = catalogName(cleanTitleText(value), sessionId);
    if (name) return truncateTitle(name);
  }
}

async function peekClaudeSessionHead(filePath: string, subagent = claudeSubagentPath(filePath)): Promise<{
  cwd?: string;
  sessionId: string;
  sourceClient?: ExternalSessionSummary['sourceClient'];
  title?: string;
  promptTitle?: string;
  createdAt?: number;
  bodyAvailable: boolean;
}> {
  const { lines, complete } = await readHeadSample(filePath, 30, 96 * 1024);
  let bodyAvailable = !complete;
  let cwd: string | undefined;
  let sessionId = basename(filePath, '.jsonl');
  let title: string | undefined;
  let createdAt: number | undefined;
  let verifiedChild = false;
  let headerComplete = false;
  let observedId: string | undefined;
  // undefined means no evidence yet. Any unknown or contradictory value vetoes the label.
  let sourceClient: ExternalSessionSummary['sourceClient'] | null;

  for (const line of lines) {
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    if (subagent) {
      if (!checkClaudeSubagentRow(row, subagent)) continue;
      verifiedChild = true;
    } else if (row.isSidechain === true) continue;
    const id = typeof row.sessionId === 'string' ? row.sessionId.trim() : '';
    if (id) {
      if (observedId && observedId !== id) sourceClient = null;
      observedId = id;
    }
    const marker = row.entrypoint;
    if (marker !== undefined) {
      const known = marker === 'desktop' || marker === 'cli' || marker === 'ide';
      sourceClient = known && (sourceClient === undefined || sourceClient === marker) ? marker : null;
    }
    // Check the rest of the existing head sample without changing the chosen session or project.
    if (headerComplete) continue;
    if (!cwd && typeof row.cwd === 'string' && row.cwd.trim()) {
      cwd = row.cwd.trim();
    }
    if (id) sessionId = id;
    if (createdAt === undefined && row.timestamp !== undefined) {
      createdAt = normalizeTimestamp(row.timestamp);
    }
    if (row.isCompactSummary !== true && row.subtype !== 'compact_boundary') {
      const msg = (row.message ?? row) as Record<string, unknown>;
      if (row.type === 'user' && row.isMeta !== true) {
        const flat = flattenContentBlocks(msg.content);
        if (flat.text && !isLocalSystemNoise(flat.text)) {
          bodyAvailable = true;
          title ??= titleCandidateFromUserText(flat.text);
        }
      } else if (row.type === 'assistant') {
        bodyAvailable ||= !!flattenContentBlocks(msg.content).text || Array.isArray(msg.content) &&
          msg.content.some(block => block?.type === 'tool_use' && typeof block.name === 'string');
      }
    }
    if (!subagent && cwd && title && createdAt !== undefined && bodyAvailable) headerComplete = true;
  }

  // Claude Code persists the name shown in `/resume` as title records.
  if (subagent && !verifiedChild) fail('invalid', 'Claude subagent transcript has no verified identity');
  const names = await readTranscriptNames(filePath, lines, subagent ? undefined : sessionId);
  // A rejected native label must not reveal a previously hidden user prompt.
  const promptTitle = Object.keys(names).length ? undefined : title;
  return { cwd, sessionId: subagent?.id ?? sessionId, title: claudeCatalogName(names, sessionId), promptTitle,
    createdAt, bodyAvailable, sourceClient: sourceClient ?? undefined };
}

export class ClaudeCodeAdapter implements ProviderAdapter {
  readonly id = 'claude-code';
  readonly displayName = 'Claude Code';
  readonly vendor = 'Anthropic';
  readonly storageKind = 'jsonl' as const;

  async detect(overrides?: string[]): Promise<DetectResult> {
    const candidates = [...defaultClaudeRoots(), ...(overrides ?? [])];
    const roots = await resolveExistingRoots(candidates);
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
    const workspaces = new Map<string, ExternalWorkspace>();

    for (const root of roots) {
      let entries;
      try {
        entries = await readdir(root, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const projectDir = join(root, entry.name);
        const files = await this.discoverProject(projectDir);
        if (!files.length) continue;
        const resolvedPath = files.find(s => s.relation !== 'subagent' && s.workspacePath)?.workspacePath ??
          files.find(s => s.project?.path)?.project?.path;
        const lastActiveAt = files.reduce((max, row) => Math.max(max, row.updatedAt), 0);

        const wsPath = resolvedPath ?? decodeSlugFallback(entry.name);
        const existsOnDisk = await isDirectory(wsPath);
        const id = projectDir;

        workspaces.set(id, {
          agentId: this.id,
          id,
          path: wsPath,
          displayName: workspaceDisplayName(wsPath),
          sourceRoot: projectDir,
          existsOnDisk,
          sessionCount: files.length,
          lastActiveAt,
        });
      }
    }

    return [...workspaces.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async discoverLocal(roots: string[]) {
    const sessions: DiscoveredSession[] = [];
    for (const root of roots) {
      for (const dir of await readdir(root,{withFileTypes:true}).catch(() => [])) {
        if (!dir.isDirectory()) continue;
        sessions.push(...await this.discoverProject(join(root, dir.name)));
      }
    }
    return { sessions };
  }

  private async discoverProject(base: string) {
    const sessions: DiscoveredSession[] = [];
    const fallback = localProject(this.id, 'fallback', base, null, basename(base));
    let projectPath: string | undefined;
    const entries = new Map<string, IndexedEntry>();
    try {
      const index = JSON.parse(await readFile(join(base, 'sessions-index.json'), 'utf8'));
      if (typeof index.originalPath === 'string' && isAbsolute(index.originalPath)) projectPath = index.originalPath;
      if (Array.isArray(index.entries)) for (const entry of index.entries) {
        if (typeof entry?.sessionId === 'string' && entry.sessionId) entries.set(entry.sessionId, entry);
      }
    } catch { /* Old projects have only per-session transcripts. */ }

    const nativeProject = (id: string) => {
      const path = entries.get(id)?.projectPath;
      const native = projectPath ?? (typeof path === 'string' && isAbsolute(path) ? path : undefined);
      return native && localProject(this.id, 'native', native, native);
    };
    const makeSession = (summary: ExternalSessionSummary & { bodyAvailable: boolean }) => {
      const project = nativeProject(summary.parentSessionId ?? summary.sessionId);
      return { ...fromCwd({ ...summary, sourceProfile: base }, fallback),
        ...(project ? { project, projectSource: 'native' as const } : {}) };
    };
    const seen = new Set<string>();
    const parents = new Map<string, DiscoveredSession>();
    const files = await readdir(base, { withFileTypes: true }).catch(() => []);
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.jsonl') || file.name.startsWith('agent-')) continue;
      const path = join(base, file.name);
      try {
        const head = await peekClaudeSessionHead(path), info = await stat(path);
        const session = makeSession({
          agentId: this.id, sessionId: head.sessionId, sourcePath: path, workspacePath: head.cwd,
          ...(head.sourceClient && { sourceClient: head.sourceClient }),
          title: head.title ?? claudeCatalogName(entries.get(head.sessionId), head.sessionId) ?? head.promptTitle ?? head.sessionId,
          createdAt: head.createdAt ?? Math.round(info.birthtimeMs), updatedAt: Math.round(info.mtimeMs),
          sizeBytes: info.size, bodyAvailable: head.bodyAvailable,
        });
        sessions.push(session);
        seen.add(head.sessionId);
        if (file.name === `${head.sessionId}.jsonl`) parents.set(head.sessionId, session);
      } catch { /* An indexed row can still be returned below. */ }
    }
    for (const [id, entry] of entries) if (!seen.has(id)) {
      const session = makeSession({
        agentId: this.id, sessionId: id, sourcePath: '', title: claudeCatalogName(entry, id) ?? id,
        createdAt: normalizeTimestamp(entry.created, 0), updatedAt: normalizeTimestamp(entry.modified, 0),
        sizeBytes: 0, bodyAvailable: false,
      });
      sessions.push(session);
      parents.set(id, session);
    }

    // Claude can retain a child transcript after its parent JSONL is gone.
    for (const file of files) {
      if (!file.isDirectory() || !/^[a-zA-Z0-9_-]+$/.test(file.name)) continue;
      for await (const { path, location } of findClaudeSubagentPaths(join(base, file.name, 'subagents'))) {
        try {
          await verifyClaudeSubagentFile(path, location);
          const head = await peekClaudeSessionHead(path, location), info = await stat(path);
          const meta = await claudeSubagentDescription(path);
          const session = makeSession({
            agentId: this.id, sessionId: location.id, sourcePath: path, workspacePath: head.cwd,
            ...(head.sourceClient && { sourceClient: head.sourceClient }),
            parentSessionId: location.parent, relation: 'subagent', agentLabel: meta.label,
            title: meta.title ?? head.title ?? head.promptTitle ?? location.id,
            createdAt: head.createdAt ?? Math.round(info.birthtimeMs), updatedAt: Math.round(info.mtimeMs),
            sizeBytes: info.size, bodyAvailable: head.bodyAvailable,
          });
          const parent = parents.get(location.parent);
          sessions.push(parent ? { ...session, project: parent.project, projectSource: parent.projectSource } : session);
        } catch { /* Do not list foreign or unreadable child transcripts. */ }
      }
    }
    return sessions;
  }

  async listSessions(workspace: ExternalWorkspace): Promise<ExternalSessionSummary[]> {
    return (await this.discoverProject(workspace.sourceRoot)).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef): Promise<CanonicalSession> {
    if (!ref.sourcePath) fail('missing','Claude session has metadata but no local transcript');
    const child = claudeSubagentPath(ref.sourcePath);
    if (!child && isClaudeSubagentTree(ref.sourcePath)) fail('invalid', 'Unsupported Claude subagent transcript layout');
    if (child) {
      if (ref.sessionId !== child.id || ref.sourceProfile !== undefined && ref.sourceProfile !== child.project) {
        fail('conflict', 'Claude subagent selection identity changed');
      }
      await verifyClaudeSubagentFile(ref.sourcePath, child);
    }
    const st = await stat(ref.sourcePath);
    const sourceHash = await computeFileHash(ref.sourcePath);
    const { rows, malformedLines } = await readJsonlFile(ref.sourcePath);
    if (child && malformedLines) fail('invalid', 'Malformed Claude subagent transcript');

    const warnings: string[] = [];
    if (malformedLines > 0) {
      warnings.push(`Skipped ${malformedLines} malformed JSONL line(s).`);
    }

    let originalCwd = ref.workspacePath;
    let sourceSessionId = child?.id ?? (ref.sessionId || basename(ref.sourcePath, '.jsonl'));
    let createdAt = Math.round(st.birthtimeMs || st.mtimeMs);
    let updatedAt = Math.round(st.mtimeMs);
    let firstTsSet = false;

    const compactions: CanonicalCompaction[] = [];
    const changedFilesSet = new Set<string>();
    let totalDroppedThinking = 0;
    let totalDroppedSystemInjections = 0;

    interface MutableTurn {
      timestamp: number;
      userText: string;
      steps: Array<{
        assistantText: string;
        toolCalls: Array<{
          callId: string;
          name: string;
          argumentsJson: string;
          resultText?: string;
          isError?: boolean;
        }>;
        droppedThinkingCount: number;
      }>;
    }

    const mutableTurns: MutableTurn[] = [];
    const toolCallIndex = new Map<string, { resultText?: string; isError?: boolean }>();

    for (const row of rows) {
      if (child ? !checkClaudeSubagentRow(row, child) : row.isSidechain === true) continue;
      if (typeof row.cwd === 'string' && row.cwd.trim() && !originalCwd) {
        originalCwd = row.cwd.trim();
      }
      if (!child && typeof row.sessionId === 'string' && row.sessionId.trim()) {
        sourceSessionId = row.sessionId.trim();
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

      // Skip non-conversation system records except compaction boundaries/summaries
      if (
        rowType === 'file-history-snapshot' ||
        rowType === 'progress' ||
        rowType === 'queue-operation'
      ) {
        continue;
      }

      if (rowType === 'summary' || row.subtype === 'compact_boundary' || row.isCompactSummary === true) {
        const msg = row.message as Record<string, unknown> | undefined;
        const summaryText =
          typeof row.summary === 'string'
            ? row.summary
            : flattenContentBlocks(msg?.content ?? row.content).text;
        if (summaryText.trim()) {
          compactions.push({
            timestamp: ts,
            summaryText: summaryText.trim(),
            beforeTurnIndex: mutableTurns.length,
            kind: 'source-boundary',
          });
        }
        continue;
      }

      if (rowType === 'system') {
        totalDroppedSystemInjections += 1;
        continue;
      }

      if (rowType === 'user') {
        if (row.isMeta === true) {
          totalDroppedSystemInjections += 1;
          continue;
        }
        const msg = (row.message ?? row) as Record<string, unknown>;
        const content = msg.content;

        // Attach tool_result blocks back to their preceding tool_use calls
        let hasToolResult = false;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (!block || typeof block !== 'object') continue;
            const b = block as Record<string, unknown>;
            if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
              hasToolResult = true;
              const target = toolCallIndex.get(b.tool_use_id);
              const resultFlat = flattenContentBlocks(b.content);
              const resultText = resultFlat.text || safeJsonStringify(b.content ?? '');
              if (target) {
                target.resultText = resultText;
                target.isError = b.is_error === true;
              }
            }
          }
        }

        const flat = flattenContentBlocks(content);
        if (flat.text && isLocalSystemNoise(flat.text)) {
          totalDroppedSystemInjections += 1;
          continue;
        }
        if (flat.text) {
          mutableTurns.push({
            timestamp: ts,
            userText: flat.text,
            steps: [],
          });
        } else if (!hasToolResult) {
          // Empty non-tool user record
          continue;
        }
        continue;
      }

      if (rowType === 'assistant') {
        const msg = (row.message ?? row) as Record<string, unknown>;
        const content = msg.content;
        const flat = flattenContentBlocks(content);
        totalDroppedThinking += flat.droppedThinkingCount;

        const toolCalls: Array<{
          callId: string;
          name: string;
          argumentsJson: string;
          resultText?: string;
          isError?: boolean;
        }> = [];

        if (Array.isArray(content)) {
          for (const block of content) {
            if (!block || typeof block !== 'object') continue;
            const b = block as Record<string, unknown>;
            if (b.type === 'tool_use' && typeof b.name === 'string') {
              const callId = typeof b.id === 'string' && b.id ? b.id : `call-${toolCallIndex.size + 1}`;
              const argumentsJson = safeJsonStringify(b.input ?? {});
              const entry: {
                callId: string;
                name: string;
                argumentsJson: string;
                resultText?: string;
                isError?: boolean;
              } = { callId, name: b.name, argumentsJson };
              toolCalls.push(entry);
              toolCallIndex.set(callId, entry);
              for (const f of extractChangedFiles(b.name, argumentsJson)) {
                changedFilesSet.add(f);
              }
            }
          }
        }

        if (!flat.text && toolCalls.length === 0) continue;

        let currentTurn = mutableTurns.at(-1);
        if (!currentTurn) {
          currentTurn = {
            timestamp: ts,
            userText: '(Continued conversation)',
            steps: [],
          };
          mutableTurns.push(currentTurn);
        }

        currentTurn.steps.push({
          assistantText: flat.text,
          toolCalls,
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

    let activeContext: CanonicalSession['activeContext'];
    if (!child && !malformedLines && rows.some(row => row.subtype === 'compact_boundary')) {
      try { activeContext = await claudeActiveContext(rows, sourceSessionId, originalCwd); }
      catch { warnings.push('Claude local context reader was unavailable.'); }
      if (!activeContext) warnings.push('Claude active context could not be verified; use a budgeted continuation if needed.');
    }
    const childMeta = child ? await claudeSubagentDescription(ref.sourcePath) : undefined;
    const title = childMeta?.title ?? (await readTranscriptTitle(ref.sourcePath)) ?? deriveTitle(turns, sourceSessionId);
    const after = await stat(ref.sourcePath);
    if (st.ino !== after.ino || st.size !== after.size || st.mtimeMs !== after.mtimeMs || st.ctimeMs !== after.ctimeMs) {
      fail('conflict', 'Claude source changed while reading; preview again');
    }
    return {
      sourceAgent: this.id,
      sourceSessionId,
      sourcePath: ref.sourcePath,
      sourceHash: child ? computeContentHash(JSON.stringify([sourceHash, title, childMeta?.label])) : sourceHash,
      ...(child ? { parentSessionId: child.parent, relation: 'subagent' as const, agentLabel: childMeta?.label } : {}),
      title,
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
