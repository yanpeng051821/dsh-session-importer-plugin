import { homedir } from 'node:os';
import { readdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type {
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
  resolveExistingRoots,
  walkFiles,
  workspaceDisplayName,
} from './utils.ts';
import { fromCwd, localProject } from './local-project.ts';
import { geminiProjectDirectory, geminiProjectPath, readGeminiHistory, type GeminiSessionJson } from './gemini-history.ts';
import { geminiDiskResume, geminiUserText } from './gemini-context.ts';
import { fail } from '../ir/types.ts';

function defaultGeminiRoots(): string[] {
  return [process.env.GEMINI_HOME, join(homedir(), '.gemini')].filter(Boolean).map(home => join(home!, 'tmp'));
}

export function isGeminiSessionPath(path: string): boolean {
  const name = basename(path);
  return /^session-.+\.jsonl?$/.test(name) ||
    (/^[a-z0-9_-]+\.jsonl$/i.test(name) && basename(dirname(dirname(path))) === 'chats');
}

const geminiFilenameId = (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, '_');

function childDirectory(path: string, data: GeminiSessionJson) {
  const parent = dirname(path);
  if (basename(dirname(parent)) !== 'chats') return undefined;
  if (data.kind !== 'subagent' || typeof data.sessionId !== 'string' ||
    basename(path) !== `${geminiFilenameId(data.sessionId)}.jsonl`) {
    fail('invalid', 'Gemini subagent journal does not match its recorded identity');
  }
  return parent;
}

function sourceProfile(path: string) {
  const project = geminiProjectDirectory(path);
  if (!project) return dirname(path);
  const store = dirname(project);
  return basename(store) === 'tmp' ? dirname(store) : store;
}

function preferredFiles(files: string[]) {
  const unique = new Set(files);
  return [...unique].filter(file => !file.endsWith('.json') || !unique.has(`${file}l`));
}

type GeminiParentCache = Map<string, Promise<string | undefined>>;

function findGeminiParent(childDir: string, child: GeminiSessionJson, cache: GeminiParentCache = new Map(),
  scanned: ReadonlyMap<string, GeminiSessionJson | undefined> = new Map()) {
  const chats = dirname(childDir);
  if (!child.projectHash) return Promise.resolve(undefined);
  const key = JSON.stringify([childDir, child.projectHash]);
  const existing = cache.get(key);
  if (existing) return existing;
  const pending = (async () => {
    const entries = await readdir(chats, { withFileTypes: true }).catch(() => []);
    const files = preferredFiles(entries.filter(entry => entry.isFile() && /^session-.+\.jsonl?$/.test(entry.name))
      .map(entry => join(chats, entry.name)));
    let found: string | undefined;
    const matches = (data?: GeminiSessionJson): data is GeminiSessionJson & { sessionId: string } =>
      data?.kind !== 'subagent' && typeof data?.sessionId === 'string' && data.projectHash === child.projectHash &&
      geminiFilenameId(data.sessionId) === basename(childDir);
    for (const file of files) {
      let data = scanned.get(file);
      if (!scanned.has(file)) try {
        if (file.endsWith('.jsonl')) {
          const [first] = await readHeadLines(file, 1, 96 * 1024);
          if (first) {
            const meta = JSON.parse(first) as GeminiSessionJson;
            if (typeof meta?.sessionId === 'string' && typeof meta.projectHash === 'string' && !matches(meta)) continue;
          }
        }
        data = (await readGeminiHistory(file)).data;
      } catch { continue; }
      if (!matches(data)) continue;
      if (found !== undefined) return undefined;
      found = data.sessionId;
    }
    return found;
  })();
  cache.set(key, pending);
  return pending;
}

async function historyFiles(root: string) {
  if (await isDirectory(root)) return walkFiles(root, (_, path) => isGeminiSessionPath(path), 4);
  return isGeminiSessionPath(root) ? [root] : [];
}

function recordedCwd(data: GeminiSessionJson) {
  const cwd = typeof data.cwd === 'string' ? data.cwd.trim() : '';
  return isAbsolute(cwd) ? cwd : undefined;
}

export class GeminiCliAdapter implements ProviderAdapter {
  readonly id = 'gemini-cli';
  readonly displayName = 'Gemini CLI';
  readonly vendor = 'Google';
  readonly storageKind = 'json' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'Gemini CLI local JSON snapshots and JSONL active history; not Gemini web or other Gemini products.';

  async detect(overrides?: string[]): Promise<DetectResult> {
    const candidates = [...defaultGeminiRoots(), ...(overrides ?? [])];
    const existing = await resolveExistingRoots(candidates, true);
    const roots = (await Promise.all(existing.map(async path =>
      isGeminiSessionPath(path) || await isDirectory(path) ? path : undefined)))
      .filter((path): path is string => path !== undefined);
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
    const groups = new Map<string, { project: ReturnType<typeof localProject>; cwd?: string; count: number; updated: number }>();
    for (const session of (await this.scan(roots)).sessions) {
      const project = session.project!;
      const group = groups.get(project.id) ?? { project, count: 0, updated: 0 };
      group.count++;
      group.cwd ??= session.workspacePath;
      group.updated = Math.max(group.updated, session.updatedAt);
      groups.set(project.id, group);
    }
    return Promise.all([...groups.values()].sort((a, b) => b.updated - a.updated).map(async ({ project, cwd, count, updated }) => ({
      agentId: this.id, id: project.id, path: project.path ?? cwd ?? project.id, displayName: project.displayName,
      sourceRoot: roots[0]!, sourceRoots: roots, existsOnDisk: await isDirectory(project.path ?? cwd ?? ''),
      sessionCount: count, lastActiveAt: updated,
    })));
  }

  async listSessions(workspace: ExternalWorkspace): Promise<ExternalSessionSummary[]> {
    return (await this.scan(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(session => session.project?.id === workspace.id);
  }

  discoverLocal(roots: string[]) { return this.scan(roots); }

  private async scan(roots: readonly string[]) {
    const files = preferredFiles((await Promise.all(roots.map(historyFiles))).flat());
    const summaries: DiscoveredSession[] = [];
    const scanned = new Map<string, GeminiSessionJson | undefined>();
    const children = new Map<string, { dir: string; data: GeminiSessionJson }>();
    let unreadable = false;

    for (const file of files) {
      try {
        const { info: st, data } = await readGeminiHistory(file);
        const childDir = childDirectory(file, data);
        // Parent lookup reuses verified metadata without retaining other transcripts.
        const identity = { sessionId: data.sessionId, projectHash: data.projectHash, kind: data.kind };
        scanned.set(file, identity);
        const projectPath = await geminiProjectPath(file, data);
        const profile = sourceProfile(file), cwd = recordedCwd(data);
        const nativeKey = projectPath || (typeof data.projectHash === 'string' ? data.projectHash.trim() : '');
        const kind = nativeKey ? 'native' : cwd ? 'cwd' : 'fallback';
        const storePath = geminiProjectDirectory(file) ?? dirname(file);
        const project = localProject(this.id, kind, JSON.stringify([profile, nativeKey || cwd || storePath]),
          projectPath ?? (kind === 'cwd' ? cwd! : null),
          projectPath || kind === 'cwd' ? undefined : workspaceDisplayName(storePath));

        const sessionId =
          typeof data.sessionId === 'string' && data.sessionId.trim()
            ? data.sessionId.trim()
            : basename(file).replace(/\.jsonl?$/, '');

        let title = titleCandidateFromUserText(data.summary) ?? sessionId;
        const msgs = Array.isArray(data.messages) ? data.messages : [];
        let userTurns = 0;
        for (const msg of msgs) {
          const role = typeof msg.type === 'string' ? msg.type : typeof msg.role === 'string' ? msg.role : '';
          if (role === 'user') {
            userTurns += 1;
            if (title === sessionId) {
              title = titleCandidateFromUserText(flattenContentBlocks(msg.content).text) ?? title;
            }
          }
        }

        const s = fromCwd({
          agentId: this.id,
          sessionId,
          sourcePath: file,
          sourceProfile: profile,
          workspacePath: cwd,
          title,
          createdAt: normalizeTimestamp(data.startTime, Math.round(st.birthtimeMs || st.mtimeMs)),
          updatedAt: normalizeTimestamp(data.lastUpdated, Math.round(st.mtimeMs)),
          sizeBytes: st.size,
          estimatedTurns: userTurns,
        });
        const bodyAvailable = msgs.some(m => ['user','gemini','model','assistant'].includes(String(m.type ?? m.role)) &&
          (!!flattenContentBlocks(m.content).text || Array.isArray(m.toolCalls) && !!m.toolCalls.length));
        summaries.push({ ...s, bodyAvailable, project, projectSource: kind });
        if (childDir) children.set(file, { dir: childDir, data: identity });
      } catch {
        scanned.set(file, undefined);
        unreadable = true;
      }
    }

    const parents: GeminiParentCache = new Map();
    const sessions: DiscoveredSession[] = [];
    for (const session of summaries) {
      const child = children.get(session.sourcePath);
      if (!child) { sessions.push(session); continue; }
      const parent = await findGeminiParent(child.dir, child.data, parents, scanned);
      sessions.push({ ...session, relation: 'subagent', ...(parent && parent !== session.sessionId ? { parentSessionId: parent } : {}) });
    }
    return { sessions: sessions.sort((a, b) => b.updatedAt - a.updatedAt),
      ...(unreadable ? { warning: 'Some Gemini histories could not be replayed; unverified files were not listed as importable.' } : {}) };
  }

  async readSession(ref: ExternalSessionRef): Promise<CanonicalSession> {
    if (ref.sourceProfile !== undefined && ref.sourceProfile !== sourceProfile(ref.sourcePath)) {
      fail('conflict', 'Gemini transcript source profile changed; refresh the source list');
    }
    const { info: st, data, sourceHash } = await readGeminiHistory(ref.sourcePath);
    const childDir = childDirectory(ref.sourcePath, data);

    const sourceSessionId =
      typeof data.sessionId === 'string' && data.sessionId.trim()
        ? data.sessionId.trim()
        : ref.sessionId || basename(ref.sourcePath).replace(/\.jsonl?$/, '');
    if (ref.sessionId && ref.sessionId !== sourceSessionId) fail('conflict', 'Gemini transcript identity changed; refresh the source list');
    const parent = childDir && await findGeminiParent(childDir, data);
    const originalCwd =
      recordedCwd(data) ?? (typeof data.projectPath === 'string' && isAbsolute(data.projectPath)
          ? data.projectPath.trim()
          : ref.workspacePath && isAbsolute(ref.workspacePath)
            ? ref.workspacePath
            : undefined);

    const createdAt = normalizeTimestamp(data.startTime, Math.round(st.birthtimeMs || st.mtimeMs));
    let updatedAt = normalizeTimestamp(data.lastUpdated, Math.round(st.mtimeMs));
    const changedFilesSet = new Set<string>();
    let totalDroppedThinking = 0;
    const archivedCalls = new Map<string, { callId: string; name: string; resultText?: string; isError?: boolean }>();

    interface MutableTurn {
      timestamp: number;
      userText: string;
      steps: CanonicalStep[];
    }
    const mutableTurns: MutableTurn[] = [];
    const msgs = Array.isArray(data.messages) ? data.messages : [];
    const activeContext = geminiDiskResume(msgs);

    for (const msg of msgs) {
      const ts = normalizeTimestamp(msg.timestamp, updatedAt);
      if (ts > updatedAt) updatedAt = ts;
      const role = typeof msg.type === 'string' ? msg.type : typeof msg.role === 'string' ? msg.role : '';

      if (role === 'user') {
        if (Array.isArray(msg.content)) for (const part of msg.content) {
          const response = part?.functionResponse;
          const call = typeof response?.id === 'string' ? archivedCalls.get(response.id) : undefined;
          if (call && !part.thought && response.name === call.name &&
            response.response && typeof response.response === 'object' && !Array.isArray(response.response)) {
            call.resultText = safeJsonStringify(response.response);
            call.isError = Object.hasOwn(response.response, 'error');
            archivedCalls.delete(call.callId);
          }
        }
        const userText = Array.isArray(msg.content) ? msg.content.flatMap(part => {
          if (part?.thought || part?.thoughtSignature) return [];
          const text = geminiUserText(typeof part === 'string' ? part : part?.text);
          return text ? [text] : [];
        }).join('\n') : geminiUserText(msg.content);
        if (!userText.trim()) continue;
        archivedCalls.clear();
        mutableTurns.push({
          timestamp: ts,
          userText,
          steps: [],
        });
        continue;
      }

      if (role === 'gemini' || role === 'model' || role === 'assistant') {
        archivedCalls.clear();
        const flat = flattenContentBlocks(msg.content);
        const thoughts = Array.isArray(msg.thoughts) ? msg.thoughts.length : 0;
        const droppedThinking = flat.droppedThinkingCount + thoughts;
        totalDroppedThinking += droppedThinking;

        const toolCalls: CanonicalToolCall[] = [];
        const storedTools = Array.isArray(msg.toolCalls) ? msg.toolCalls : [];
        const partCalls = Array.isArray(msg.content) ? msg.content.flatMap(part => part?.functionCall ? [part.functionCall] : []) : [];
        const byId = new Map(storedTools.flatMap(value => value?.id ? [[value.id, value] as const] : []));
        const sourceTools: unknown[] = partCalls.length ? partCalls.map(value => ({ ...byId.get(value.id), ...value })) : storedTools;
        if (sourceTools.length) {
          for (const rawTc of sourceTools) {
            if (!rawTc || typeof rawTc !== 'object') continue;
            const tc = rawTc as Record<string, unknown>;
            const name = typeof tc.name === 'string' ? tc.name : 'tool';
            const callId =
              typeof tc.id === 'string' && tc.id ? tc.id : `gemini-call-${toolCalls.length + 1}`;
            const argumentsJson = safeJsonStringify(tc.args ?? tc.arguments ?? {});
            let resultText: string | undefined;
            if (tc.result !== undefined) {
              resultText =
                typeof tc.result === 'string'
                  ? tc.result
                  : flattenContentBlocks(tc.result).text || safeJsonStringify(tc.result);
            } else if (typeof tc.resultDisplay === 'string') {
              resultText = tc.resultDisplay;
            }
            const isError = tc.status === 'error' || tc.status === 'cancelled';
            const call = { callId, name, argumentsJson, resultText, isError };
            toolCalls.push(call);
            if (typeof tc.id === 'string' && tc.id) archivedCalls.set(callId, call);
            for (const f of extractChangedFiles(name, argumentsJson)) {
              changedFilesSet.add(f);
            }
          }
        }

        if (!flat.text && toolCalls.length === 0) continue;

        let currentTurn = mutableTurns.at(-1);
        if (!currentTurn) {
          currentTurn = { timestamp: ts, userText: '(Continued conversation)', steps: [] };
          mutableTurns.push(currentTurn);
        }

        currentTurn.steps.push({
          assistantText: flat.text,
          toolCalls,
          droppedThinkingCount: droppedThinking,
        });
      }
    }

    const turns: CanonicalTurn[] = mutableTurns.map((t, index) => ({
      index,
      timestamp: t.timestamp,
      userText: t.userText,
      steps: t.steps,
    }));

    return {
      sourceAgent: this.id,
      sourceSessionId,
      sourcePath: ref.sourcePath,
      sourceHash,
      title: titleCandidateFromUserText(data.summary) ?? deriveTitle(turns, sourceSessionId),
      originalCwd,
      createdAt,
      updatedAt,
      turns,
      ...(childDir ? { relation: 'subagent' as const, ...(parent && parent !== sourceSessionId ? { parentSessionId: parent } : {}) } : {}),
      ...(activeContext ? { activeContext } : {}),
      compactions: [],
      changedFiles: [...changedFilesSet],
      droppedThinkingCount: totalDroppedThinking,
      droppedSystemInjections: 0,
      warnings: [],
    };
  }
}
