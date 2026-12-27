import { lstat, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, isAbsolute, sep } from 'node:path';
import type {
  CanonicalCompaction,
  CanonicalSession,
  CanonicalStep,
  CanonicalToolCall,
  CanonicalTurn,
  DetectResult,
  ExternalSessionRef,
  ExternalSessionSummary,
  ExternalWorkspace,
  ProviderAdapter,
  SessionRelation,
} from '../ir/types.ts';
import {
  deriveTitle,
  extractChangedFiles,
  flattenContentBlocks,
  isCodexSystemInjection,
  normalizeTimestamp,
  safeJsonStringify,
  titleCandidateFromUserText,
} from '../ir/normalize.ts';
import {
  isDirectory,
  readHeadSample,
  resolveExistingRoots,
  workspaceDisplayName,
} from './utils.ts';
import { nearestTitleIndex } from './titles.ts';
import { codexClientHint, codexLayout, codexRefKey, discoverCodex, plainCodexRolloutPath, type CodexHead, type CodexSourceSet } from './codex-native.ts';
import { fail } from '../ir/types.ts';
import { streamCodexRollouts } from '../compiler/codex-rollout.ts';
import { codexPageHeader, codexPageName } from '../compiler/codex-pages.ts';
import { codexCompactionMarker, codexContextProjection, codexItem, codexReplayPlan } from './codex-context.ts';

function defaultCodexRoots(): string[] {
  const homes = [process.env.CODEX_HOME, ...['.codex', '.tcodex', '.codex-internal'].map(name => join(homedir(), name))].filter(Boolean) as string[];
  return homes;
}

async function isRegularRolloutPath(path: string) {
  return (await lstat(path).catch(() => undefined))?.isFile() === true;
}

/**
 * Climb from a session file to the directory holding all of its thread segments:
 * `sessions` / `archived_sessions`, or the scan root above the `YYYY/MM/DD` nesting.
 */
function codexRootOf(filePath: string): string {
  let dir = dirname(filePath);
  let exportRoot = dir;
  // Match native discovery's walk depth, including non-date subdirectories.
  for (let depth = 0; depth <= 6; depth += 1) {
    const name = basename(dir);
    if (name === 'sessions' || name === 'archived_sessions') return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    if (dir === exportRoot && /^\d{2,4}$/.test(name)) exportRoot = parent;
    dir = parent;
  }
  return exportRoot;
}

/**
 * Read the relationship fields Codex writes into the first `session_meta`:
 * `parent_thread_id` marks a subagent, `forked_from_id` marks a fork, and
 * `session_id` is shared by every agent spawned from the same tree.
 */
function codexLineage(meta: Record<string, unknown>): Pick<CodexHead, 'rootSessionId' | 'parentSessionId' | 'relation' | 'agentLabel'> {
  const spawn = ((meta.source as Record<string, unknown> | undefined)?.subagent as Record<string, unknown> | undefined)?.thread_spawn as
    | Record<string, unknown>
    | undefined;
  const parent = typeof meta.parent_thread_id === 'string' ? meta.parent_thread_id : typeof spawn?.parent_thread_id === 'string' ? spawn.parent_thread_id : undefined;
  const forkedFrom = typeof meta.forked_from_id === 'string' ? meta.forked_from_id : undefined;
  const relation: SessionRelation | undefined = parent ? 'subagent' : forkedFrom ? 'fork' : undefined;
  const label = [meta.agent_nickname, meta.agent_role, spawn?.agent_nickname, spawn?.agent_role]
    .find(value => typeof value === 'string' && value.trim()) as string | undefined;
  return {
    rootSessionId: typeof meta.session_id === 'string' ? meta.session_id : undefined,
    parentSessionId: parent ?? forkedFrom,
    relation,
    agentLabel: label?.trim(),
  };
}

async function peekCodexSessionHead(filePath: string, maxLines = 50, maxBytes = 128 * 1024): Promise<CodexHead> {
  const { lines, complete } = await readHeadSample(filePath, maxLines, maxBytes);
  let sessionId = basename(filePath).replace(/\.jsonl(?:\.zst)?$/, '');
  let hasMetadataId = false;
  let clientHint: CodexHead['clientHint'];
  let cwd: string | undefined;
  let title: string | undefined;
  let createdAt: number | undefined;
  let hasPublicBody = false;
  let lineage: ReturnType<typeof codexLineage> = {};
  const name = codexPageName(filePath);
  let page: CodexHead['page'] = name && name.threadId !== name.rolloutId ? null : undefined;

  for (const [index, line] of lines.entries()) {
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;

    if (createdAt === undefined && row.timestamp !== undefined) {
      createdAt = normalizeTimestamp(row.timestamp);
    }

    const type = typeof row.type === 'string' ? row.type : '';
    const payload = (row.payload ?? row) as Record<string, unknown>;

    if (type === 'session_meta') {
      if (index === 0) page = codexPageHeader(filePath, row);
      else if (page !== undefined || codexPageHeader(filePath, row) !== undefined) page = null;
      if (typeof payload.id === 'string' && payload.id.trim()) {
        if (hasMetadataId && payload.id.trim() !== sessionId) {
          hasPublicBody = false;
          clientHint = undefined;
        }
        sessionId = payload.id.trim(); hasMetadataId = true;
      }
      if (!clientHint || clientHint === 'cli-source') {
        clientHint = codexClientHint(payload.originator, payload.source) ?? clientHint;
      }
      if (typeof payload.cwd === 'string' && payload.cwd.trim()) cwd = payload.cwd.trim();
      if (payload.timestamp !== undefined && createdAt === undefined) {
        createdAt = normalizeTimestamp(payload.timestamp);
      }
      // Only the first `session_meta` is the canonical identity page.
      if (!lineage.rootSessionId && !lineage.parentSessionId) lineage = codexLineage(payload);
      continue;
    }

    if (type === 'response_item') {
      const item = codexItem(payload);
      if (item?.type === 'message' && (item.role === 'user' || item.role === 'assistant')) {
        const { text } = flattenContentBlocks(item.content);
        if (text && (item.role === 'assistant' || !isCodexSystemInjection(text))) {
          hasPublicBody = true;
          if (item.role === 'user') title ??= titleCandidateFromUserText(text);
        }
      } else if (item?.type === 'function_call' || item?.type === 'custom_tool_call') {
        hasPublicBody = true;
      }
    }

    if (type === 'event_msg' && (payload.type === 'user_message' || payload.type === 'agent_message') &&
        typeof payload.message === 'string' && payload.message &&
        (payload.type === 'agent_message' || !isCodexSystemInjection(payload.message))) {
      hasPublicBody = true;
      if (payload.type === 'user_message') title ??= titleCandidateFromUserText(payload.message);
    }
  }

  return { sessionId, hasMetadataId, clientHint, cwd, title, createdAt, page, bodyAvailable: hasPublicBody || !complete, ...lineage };
}

export class CodexAdapter implements ProviderAdapter {
  readonly id = 'codex';
  readonly displayName = 'Codex';
  readonly vendor = 'OpenAI';
  readonly storageKind = 'jsonl' as const;
  private discoveredSegments = new Map<string,CodexSourceSet>();
  private generation = 0;

  async detect(overrides?: string[]): Promise<DetectResult> {
    const candidates = [...(overrides ?? [])];
    for (const home of defaultCodexRoots()) {
      const entries = await readdir(home).catch((): string[] => []);
      for (const entry of entries) {
        if (entry === '.codex-global-state.json') candidates.push(home);
        else if (entry === 'sessions' || entry === 'archived_sessions' || /^state(?:_\d+)?\.sqlite$/.test(entry)) {
          candidates.push(join(home,entry));
        }
      }
    }
    const roots = await resolveExistingRoots(candidates,true);
    return {
      agentId: this.id,
      displayName: this.displayName,
      vendor: this.vendor,
      storageKind: this.storageKind,
      detected: roots.length > 0,
      roots,
    };
  }

  discoverLocal(roots: string[]) {
    const generation = ++this.generation;
    return discoverCodex(roots,peekCodexSessionHead, refs => {
      if (generation === this.generation) this.discoveredSegments = refs;
    });
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const grouped = new Map<string,{roots:Set<string>; count:number; updated:number}>();
    const dirs = (await codexLayout(roots)).dirs;
    for (const s of (await discoverCodex(roots,peekCodexSessionHead)).sessions) {
      if (!s.bodyAvailable) continue;
      const path = s.workspacePath || '(unknown-workspace)';
      const group = grouped.get(path) ?? {roots:new Set<string>(),count:0,updated:0};
      group.roots.add(dirs.find(dir => s.sourcePath.startsWith(dir+sep)) ?? s.sourceProfile!);
      group.count++;
      group.updated = Math.max(group.updated,s.updatedAt);
      grouped.set(path,group);
    }
    const results: ExternalWorkspace[] = [];
    for (const [path,group] of grouped) {
      const sourceRoots = [...group.roots], sourceRoot = sourceRoots[0]!;
      results.push({agentId:this.id,id:`${sourceRoot}::${path}`,path,displayName:workspaceDisplayName(path),
        sourceRoot,sourceRoots,existsOnDisk:await isDirectory(path),sessionCount:group.count,lastActiveAt:group.updated});
    }

    return results.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace): Promise<ExternalSessionSummary[]> {
    const roots = workspace.sourceRoots ?? [workspace.sourceRoot];
    return (await discoverCodex([...roots],peekCodexSessionHead)).sessions
      .filter(s => s.bodyAvailable && (s.workspacePath || '(unknown-workspace)') === workspace.path)
      .sort((a,b) => b.updatedAt-a.updatedAt);
  }

  private async resolveSourceSet(ref: ExternalSessionRef): Promise<CodexSourceSet | undefined> {
    if (!ref.sourcePath) fail('missing','Codex thread has metadata but no readable local rollout');
    const key = codexRefKey(ref.sessionId,ref.sourcePath);
    let set = this.discoveredSegments.get(key);
    // The thread's selected page can switch while all of its old files still exist.
    if (set?.pages) set = undefined;
    if (set) {
      for (const path of set.paths) {
        const plain = plainCodexRolloutPath(path);
        if (!await isRegularRolloutPath(path) || (plain !== path && await isRegularRolloutPath(plain))) {
          set = undefined;
          break;
        }
      }
    }
    if (!set) {
      const root = ref.sourceProfile ?? codexRootOf(ref.sourcePath);
      const rel = relative(root,ref.sourcePath);
      if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) fail('invalid','Codex source is outside the selected profile');
      // Cold start/legacy ref: use exactly the same identity, archive and
      // ordering rules as discovery; never infer siblings from an ID substring.
      await discoverCodex([root],peekCodexSessionHead, refs => {
        set = refs.get(key);
      });
    }
    if (!set) {
      if (ref.sourceSetId || ref.sourceProfile) fail('conflict','Codex source set changed; refresh the local index');
      // Old callers can point directly at a single fixture/export without an index.
      return undefined;
    }
    if ((ref.sourceSetId && set.id !== ref.sourceSetId) || (ref.sourceProfile && set.profile !== ref.sourceProfile)) {
      fail('conflict','Codex source set changed; refresh the local index');
    }
    return set;
  }

  async readSession(ref: ExternalSessionRef): Promise<CanonicalSession> {
    const plain = plainCodexRolloutPath(ref.sourcePath);
    const threadId = ref.sessionId || basename(plain, '.jsonl');
    const source = await this.resolveSourceSet(ref);
    const segments = source?.paths ?? [plain !== ref.sourcePath && await isRegularRolloutPath(plain) ? plain : ref.sourcePath];
    const st = await stat(segments[segments.length - 1]!);
    const firstSt = segments.length > 1 ? await stat(segments[0]!) : st;
    // Some old exported logs have a provisional meta ID followed by their
    // actual ID. Validate the final identity for single-file legacy refs too.
    const contextPlan = codexReplayPlan();
    const scan = streamCodexRollouts(segments, segments.length > 1 ? threadId : '', contextPlan.observe, source?.pages);
    let contextSelection: ReturnType<typeof contextPlan.select> | null = null;
    let projection: ReturnType<typeof codexContextProjection> | undefined;
    let discardedSpan = 0;
    let lineage: ReturnType<typeof codexLineage> | undefined;
    const warnings: string[] = [];
    if (source?.pages) {
      warnings.push('Codex archive represents the selected paginated history; abandoned branches are not imported.');
    } else if (segments.length > 1) {
      warnings.push(`Merged ${segments.length} continuation segments of this Codex thread in chronological order.`);
    }

    let originalCwd = ref.workspacePath;
    let sourceSessionId = threadId;
    let createdAt = Math.round(firstSt.birthtimeMs || firstSt.mtimeMs);
    let updatedAt = Math.round(st.mtimeMs);
    let firstTsSet = false;

    const compactions: CanonicalCompaction[] = [];
    let lastCompactionTurn = 0;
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

    for await (const row of scan.rows) {
      const ts = normalizeTimestamp(row.timestamp, updatedAt);
      if (row.timestamp !== undefined) {
        if (!firstTsSet) {
          createdAt = ts;
          firstTsSet = true;
        }
        if (ts > updatedAt) updatedAt = ts;
      }

      const type = typeof row.type === 'string' ? row.type : '';
      const raw = (row.payload ?? row) as Record<string, unknown>;
      const payload = type === 'response_item' ? codexItem(raw) ?? {} : raw;
      if (contextSelection === null) contextSelection = contextPlan.select();
      if (contextSelection) {
        const pos = scan.position();
        if (pos === contextSelection.checkpoint && type === 'compacted' && Array.isArray(payload.replacement_history)) {
          projection = codexContextProjection();
          for (const item of payload.replacement_history) projection.accept(item);
        } else if (projection && pos > contextSelection.checkpoint) {
          const spans = contextSelection.discarded;
          while (spans[discardedSpan] && pos >= spans[discardedSpan]!.end) discardedSpan++;
          if (!(spans[discardedSpan] && pos >= spans[discardedSpan]!.start)) {
            if (type === 'response_item') projection.accept(raw);
            else if (type === 'inter_agent_communication' || type === 'realtime_item') projection.invalidate();
          }
        }
      }

      if (type === 'session_meta') {
        if (segments.length === 1 && lineage && typeof payload.id === 'string' && payload.id !== sourceSessionId) {
          // A legacy export can prefix the selected thread with another
          // identity's event messages. Do not import that provisional prefix.
          mutableTurns.length = 0; compactions.length = 0; toolCallIndex.clear(); changedFilesSet.clear();
          totalDroppedThinking = totalDroppedSystemInjections = lastCompactionTurn = 0;
          createdAt = ts; lineage = undefined;
        }
        if (source?.pages || !lineage) lineage = codexLineage(payload);
        if (typeof payload.id === 'string' && payload.id.trim()) sourceSessionId = payload.id.trim();
        if (typeof payload.cwd === 'string' && payload.cwd.trim()) originalCwd = payload.cwd.trim();
        continue;
      }

      if (type === 'compacted') {
        // Newer rollouts store `replacement_history` (the post-compaction model
        // view) and often leave `message` empty, so the readable summary may be
        // absent; record the boundary anyway instead of silently dropping it.
        const msg = typeof payload.message === 'string' ? payload.message : '';
        compactions.push({
          timestamp: ts,
          summaryText: msg.trim() || '(源工具在此处压缩了上下文，未保存摘要文本)',
          beforeTurnIndex: mutableTurns.length,
          kind: 'source-boundary',
        });
        lastCompactionTurn = mutableTurns.length;
        continue;
      }

      if (type === 'event_msg' && codexCompactionMarker(payload)) {
        if (mutableTurns.length > lastCompactionTurn) {
          compactions.push({
            timestamp: ts,
            summaryText: '(源工具在此处压缩了上下文，未保存摘要文本)',
            beforeTurnIndex: mutableTurns.length,
            kind: 'source-boundary',
          });
          lastCompactionTurn = mutableTurns.length;
        }
        continue;
      }

      if (type === 'response_item') {
        const itemType = typeof payload.type === 'string' ? payload.type : '';

        if (itemType === 'reasoning') {
          totalDroppedThinking += 1;
          continue;
        }

        if (itemType === 'message') {
          const role = typeof payload.role === 'string' ? payload.role : '';
          const flat = flattenContentBlocks(payload.content);
          totalDroppedThinking += flat.droppedThinkingCount;

          if (role === 'developer' || role === 'system') {
            totalDroppedSystemInjections += 1;
            continue;
          }

          if (role === 'user') {
            if (!flat.text) continue;
            if (isCodexSystemInjection(flat.text)) {
              totalDroppedSystemInjections += 1;
              continue;
            }
            mutableTurns.push({
              timestamp: ts,
              userText: flat.text,
              steps: [],
            });
            continue;
          }

          if (role === 'assistant') {
            if (!flat.text) continue;
            const turn = ensureTurn(ts);
            const lastStep = turn.steps.at(-1);
            if (lastStep && !lastStep.assistantText && lastStep.toolCalls.length === 0) {
              lastStep.assistantText = flat.text;
              lastStep.droppedThinkingCount += flat.droppedThinkingCount;
            } else {
              turn.steps.push({
                assistantText: flat.text,
                toolCalls: [],
                droppedThinkingCount: flat.droppedThinkingCount,
              });
            }
            continue;
          }
        }

        if (itemType === 'function_call' || itemType === 'custom_tool_call') {
          const name = typeof payload.name === 'string' ? payload.name : 'tool';
          const callId =
            typeof payload.call_id === 'string' && payload.call_id
              ? payload.call_id
              : `codex-call-${toolCallIndex.size + 1}`;
          const argumentsJson = safeJsonStringify(payload.arguments ?? payload.input ?? {});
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

        if (itemType === 'function_call_output' || itemType === 'custom_tool_call_output') {
          const callId = typeof payload.call_id === 'string' ? payload.call_id : '';
          const target = callId ? toolCallIndex.get(callId) : undefined;
          const outputText =
            typeof payload.output === 'string'
              ? payload.output
              : flattenContentBlocks(payload.output).text || safeJsonStringify(payload.output ?? '');
          if (target) {
            target.resultText = outputText;
            target.isError = payload.is_error === true;
          }
          continue;
        }
      }

      // Fallback for older Codex logs using event_msg without response_item
      if (type === 'event_msg') {
        const evType = typeof payload.type === 'string' ? payload.type : '';
        if (evType === 'agent_reasoning') {
          totalDroppedThinking += 1;
        }
      }
    }

    const {sourceHash,malformedLines} = scan.result();
    if (source?.pages) {
      // A revert can switch the SQLite pointer without touching the old leaf.
      await this.resolveSourceSet({ ...ref, sourceProfile: source.profile, sourceSetId: source.id });
    }
    if (ref.sessionId && sourceSessionId !== ref.sessionId) fail('conflict','Codex rollout identity changed after discovery');
    if (malformedLines) warnings.push(`Skipped ${malformedLines} malformed JSONL line(s).`);
    const active = malformedLines ? undefined : projection?.finish();
    if (compactions.length && !active) warnings.push('Codex active context could not be verified; use a budgeted continuation if needed.');
    if (active?.omitted) warnings.push(`Omitted ${active.omitted} nonportable Codex context item(s), such as media or provider-managed tool records.`);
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

    const title = source?.nativeTitle ?? (await nearestTitleIndex(dirname(ref.sourcePath))).get(sourceSessionId);
    lineage ??= {};

    return {
      sourceAgent: this.id,
      sourceSessionId,
      sourcePath: ref.sourcePath,
      sourceHash,
      title: title ?? deriveTitle(turns, sourceSessionId),
      ...(lineage.parentSessionId ? { parentSessionId: lineage.parentSessionId } : {}),
      ...(lineage.rootSessionId ? { rootSessionId: lineage.rootSessionId } : {}),
      ...(lineage.relation ? { relation: lineage.relation } : {}),
      ...(lineage.agentLabel ? { agentLabel: lineage.agentLabel } : {}),
      originalCwd,
      createdAt,
      updatedAt,
      turns,
      compactions,
      ...(active ? { activeContext: { kind: 'native-snapshot', messages: active.messages, omittedItems: active.omitted } } : {}),
      changedFiles: [...changedFilesSet],
      droppedThinkingCount: totalDroppedThinking,
      droppedSystemInjections: totalDroppedSystemInjections,
      warnings,
    };
  }
}
