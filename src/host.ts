import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { readdir, rm, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fail, ImporterError, type ExternalSessionRef, type ExternalSessionSummary, type LocalIndexResponse } from './ir/types.ts';
import { isOfficeExportId, validateOfficeExport } from './adapters/office-export.ts';
import { isLocalAgent } from './adapters/local-agent-ids.ts';
import { isQwenPawFile } from './adapters/qwenpaw.ts';
import { isMimoStore } from './adapters/mimocode.ts';
import { AdapterRegistry } from './adapters/registry.ts';
import { isOpenClawLegacyName } from './adapters/openclaw-legacy.ts';
import { isGooseSessionPath } from './adapters/goose.ts';
import { isCrushDatabase } from './adapters/crush.ts';
import { isZedDatabase } from './adapters/zed.ts';
import { isZedSavedContext } from './adapters/zed-saved-context.ts';
import { isAiderHistoryPath } from './adapters/aider.ts';
import { isAiderDeskContext } from './adapters/aider-desk.ts';
import { isJcodeSnapshot } from './adapters/jcode.ts';
import { isKoduTranscript } from './adapters/kodu.ts';
import { isStepCodeSessionPath } from './adapters/stepcode.ts';
import { isCodewhaleSessionPath } from './adapters/codewhale.ts';
import { isOhMyPiSessionPath } from './adapters/oh-my-pi.ts';
import { isPiHistoryFile } from './adapters/pi-agent.ts';
import { isIFlowJournal } from './adapters/iflow-cli.ts';
import { isCommandCodeSessionPath } from './adapters/command-code.ts';
import { isOmoSessionPath } from './adapters/omo.ts';
import { isGptmeSessionPath } from './adapters/gptme.ts';
import { isWarpDatabase } from './adapters/warp.ts';
import { isOpenClaudeSessionPath } from './adapters/openclaude.ts';
import { isAntigravityCliPath } from './adapters/antigravity-cli.ts';
import { isAntigravityIdePath } from './adapters/antigravity-ide.ts';
import { isDevinDatabase } from './adapters/devin.ts';
import { isCodebuffTranscript } from './adapters/codebuff.ts';
import { isInterpreterSource } from './adapters/open-interpreter.ts';
import { isForgeDatabase } from './adapters/forge.ts';
import { isReasonixSource } from './adapters/reasonix.ts';
import { isZCodeDatabase } from './adapters/zcode.ts';
import { isEvenerTranscript } from './adapters/evener.ts';
import { isKiroIdeSession } from './adapters/kiro-ide.ts';
import { isTraeModularFile } from './adapters/trae-modular.ts';
import { isWindsurfDatabase } from './adapters/windsurf.ts';
import { isCodySourceFile } from './adapters/sourcegraph-cody.ts';
import { isPlandexManifest } from './adapters/plandex.ts';
import { isQoderTranscript } from './adapters/qoder.ts';
import { isContinueExportFile } from './adapters/continue.ts';
import { isRooHistoryFile } from './adapters/roo-code.ts';
import { isKiloLegacyHistoryFile } from './adapters/kilo-code-legacy.ts';
import { isClineLegacyHistory } from './adapters/cline-legacy.ts';
import { isVsCodeChatExportFile } from './adapters/vscode-chat.ts';
import { isKiroDatabase } from './adapters/kiro-sqlite.ts';
import { isKiroV1Journal } from './adapters/kiro-v1.ts';
import { isKimiWorkWire } from './adapters/kimi-work.ts';
import { kimiCodeLocation } from './adapters/kimi-code-cli.ts';
import { isKimiLegacyContext } from './adapters/kimi-legacy.ts';
import { isCortexSessionFile } from './adapters/cortex.ts';
import { isIcodeMateFile } from './adapters/icodemate.ts';
import { isZencoderSession } from './adapters/zencoder.ts';
import { isPositAssistantManifest } from './adapters/posit-assistant.ts';
import { isPositronSession } from './adapters/positron.ts';
import { isPoolsideTrajectory } from './adapters/poolside.ts';
import { isOmnigentDatabase } from './adapters/omnigent.ts';
import { isPiebaldDatabase } from './adapters/piebald.ts';
import { isTauTranscript } from './adapters/tau.ts';
import { isPrimeAgentTranscript } from './adapters/prime-agent.ts';
import { isFxTranscript } from './adapters/fx.ts';
import { isAugureCodeRollout } from './adapters/augure-code.ts';
import { isQClawSessionPath } from './adapters/qclaw.ts';
import { isCoworkFile } from './adapters/cowork.ts';
import { isAugureDesktopDatabase } from './adapters/augure-desktop.ts';
import { isVisualStudioCopilotFile } from './adapters/visualstudio-copilot.ts';
import { isOpenCodeReviewFile } from './adapters/opencodereview.ts';
import { isMuseCodeLog } from './adapters/muse.ts';
import { isMusePersonalTranscript } from './adapters/muse-personal.ts';
import { isDshOfflineLog } from './adapters/deepseek-harness.ts';
import { isCodexCloudMirror } from './adapters/codex-cloud.ts';
import { isMastraCodeDatabase } from './adapters/mastracode.ts';
import { isSenpiJournal } from './adapters/senpi.ts';
import { isAuggieSessionFile } from './adapters/auggie.ts';
import { isAugmentIdeZip } from './adapters/augment-ide.ts';
import { isGeminiAppsTakeout } from './adapters/gemini-apps.ts';
import { isGeminiSessionPath } from './adapters/gemini-cli.ts';
import { isChatGptExport } from './adapters/chatgpt-export.ts';
import { isClaudeAiExport } from './adapters/claude-ai-export.ts';
import { isGrokWebExport } from './adapters/grok-web.ts';
import { isHermesSourceFile } from './adapters/hermes.ts';
import { isDockerAgentDatabase } from './adapters/docker-agent.ts';
import { isAmazonQSourceFile } from './adapters/amazon-q.ts';
import { isFactorySessionFile } from './adapters/factory-droid.ts';
import { isAmazonQIdeHistory } from './adapters/amazon-q-ide.ts';
import { isJetBrainsCopilotExport } from './adapters/copilot-jetbrains.ts';
import { LocalSessionIndex } from './local-index.ts';
import { IndexDb } from './index-db.ts';
import {
  SessionImporterService,
  publicManifest,
  type ConflictStrategy,
  type ImportRequest,
  type DshSessionPersistence,
  type DshWorkspaceRegistry,
  type TargetWorkspaceSpec,
} from './importer.ts';
import { validateAbsolutePath } from './adapters/utils.ts';
import { assertEmptyMirrorDir, requireGithubPrivateRepo, detectGitRemoteOrigin, ensureMirrorRepo, withMirrorLock, initializeSessionRepository, findCommitForPath, testRelayConnection } from './relay/git-ops.ts';
import { MachineArchiveService } from './relay/archive-updates.ts';
import { GitRelayPublisher } from './relay/git-publisher.ts';
import { localSessionLineage, relaySessionDirectory, sanitizeSessionForRelay } from './relay/format.ts';
import { readRelayHead } from './relay/snapshot-store.ts';
import type { CompileMode, SessionLineage } from './ir/types.ts';
import { GithubWebLogin } from './relay/github-login.ts';
import { githubStatus, createPrivateRepository, discoverSessionRepositories, githubAccount, validateRepositoryName } from './relay/github-account.ts';
import { DEFAULT_SESSION_REPOSITORY_NAME, requireRepositoryContract, SESSION_REPOSITORY_FILE } from './relay/repository-contract.ts';
import { computeContentHash } from './ir/normalize.ts';
import { resumeTokenBudget } from './compiler/budget.ts';
import { activeContextKinds } from './compiler/coverage.ts';

export const name = 'session-importer';
export const inject = ['connection', 'workspaceRegistry', 'sessionPersistence', 'llm', 'agentDefaultModel'] as const;

export interface HostContext {
  readonly connection: {
    readonly fetch: {
      register(spec: {
        readonly path: string;
        readonly methods: readonly string[];
        readonly requestBody?: 'buffered' | 'stream';
        fetch(request: Request): Promise<Response>;
      }): unknown;
    };
  };
  readonly workspaceRegistry: DshWorkspaceRegistry;
  readonly sessionPersistence: DshSessionPersistence;
  readonly agentDefaultModel?: { currentSelection(): { provider?: string; model?: string } };
  readonly llm?: { resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<{
    context?: { contextWindow: number }; defaultMaxTokens?: number;
  }> };
  effect(fn: () => (() => void | Promise<void>) | void, label?: string): void;
}

export interface HostConfig {
  readonly directory?: string;
}

function importMode(value: unknown) {
  if (value === undefined || value === 'full-fidelity') return 'full-fidelity';
  if (value === 'resume-lite') return 'resume-lite';
  return fail('invalid', 'Unknown import mode');
}

function reviewedContext(value: unknown): ImportRequest['expectedActiveContext'] {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('invalid', 'Invalid reviewed continuation settings');
  const { kind, budgetTokens, excerptFrom } = value as Record<string, unknown>;
  const known = activeContextKinds.find(candidate => candidate === kind);
  if (!known || (budgetTokens !== null && (typeof budgetTokens !== 'number' || !Number.isSafeInteger(budgetTokens) || budgetTokens < 0))) {
    fail('invalid', 'Invalid reviewed continuation settings');
  }
  if (excerptFrom !== undefined && (known !== 'bounded-history' || (excerptFrom !== 'source-window' && excerptFrom !== 'archive'))) {
    fail('invalid', 'Invalid reviewed continuation excerpt origin');
  }
  return { kind: known, budgetTokens, ...(excerptFrom === 'source-window' || excerptFrom === 'archive' ? { excerptFrom } : {}) };
}

async function continuationBudget(ctx: HostContext, mode: CompileMode) {
  const selected = ctx.agentDefaultModel?.currentSelection();
  if (!selected?.provider || !selected.model || !ctx.llm) return undefined;
  const info = await ctx.llm.resolveModelInfo(selected.provider, selected.model, AbortSignal.timeout(3000)).catch(() => undefined);
  const current = ctx.agentDefaultModel?.currentSelection();
  if (current?.provider !== selected.provider || current.model !== selected.model) {
    fail('conflict', 'The DSH default model changed while checking its continuation budget; preview again');
  }
  const window = info?.context?.contextWindow;
  if (typeof window !== 'number' || !Number.isSafeInteger(window) || window <= 0) return undefined;
  const output = info?.defaultMaxTokens ?? Math.ceil(window / 4);
  if (!Number.isSafeInteger(output) || output < 0) return undefined;
  if (mode === 'full-fidelity') {
    // Leave room for DSH instructions, tool definitions and the next user turn.
    return { nativeMaxTokens: Math.max(0, window - output - Math.max(4096, Math.ceil(window * 0.05))) };
  }
  const maxTokens = Math.floor(Math.min(resumeTokenBudget(), (window - output) * 0.3));
  if (maxTokens < 256) fail('invalid', 'The current DSH model leaves too little input capacity for continuation');
  return { maxTokens };
}

function errorStatusCode(code?: string): number {
  switch (code) {
    case 'conflict':
      return 409;
    case 'forbidden':
      return 403;
    case 'missing':
      return 404;
    case 'too-large':
      return 413;
    case 'read-back-failed':
      return 422;
    case 'invalid':
      return 400;
    default:
      return 500;
  }
}

export function apply(ctx: HostContext, config: HostConfig = {}): void {
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh');
  const directory = config.directory || join(dshHome, 'session-importer');
  if (!isAbsolute(directory)) {
    throw new Error(`Session importer directory must be absolute, got "${directory}"`);
  }

  const defaultMirrorDir = join(directory, 'relay-mirror');
  const indexDb = new IndexDb(join(directory, 'index.sqlite'));
  const registry = new AdapterRegistry();
  const localIndex = new LocalSessionIndex(registry, () => indexDb.getCustomRootsMap());
  const archiveUpdates = new MachineArchiveService(registry, localIndex, indexDb, requireSelectedFile);
  const publisher = new GitRelayPublisher();
  const githubLogin = new GithubWebLogin();
  const relayTests = new Map<string, {
    login: string; remoteUrl: string; mirrorDir: string; repositoryId: string; expiresAt: number;
  }>();
  const repositoryPreviews = new Map<string, { login: string; name: string; mirrorDir: string; expires: number }>();
  const publicationPreviews = new Map<string, {
    refKey: string;
    selectionId?: string;
    sourceHash: string;
    configKey: string;
    documentHash: string;
    publishedAt: number;
    expires: number;
    machine: { id: string; name: string };
    lineage: SessionLineage;
    repositoryId: string;
    expectedHeadHash: string | null;
  }>();
  const importer = new SessionImporterService(registry, indexDb, {
    workspaceRegistry: ctx.workspaceRegistry,
    sessionPersistence: ctx.sessionPersistence,
  });

  ctx.effect(() => () => {
    githubLogin.dispose();
    indexDb.close();
  }, 'session-importer lifecycle');

  const withImport = <T extends ExternalSessionSummary>(s: T) => {
    const imported = indexDb.findImport(s.originalAgent ?? s.agentId, s.sessionId, s.lineage?.id, s.sourcePath);
    return { ...s, importedDshSessionId: imported?.dshSessionId ?? null,
      importedWorkspaceId: imported?.workspaceId ?? null, importedAt: imported?.importedAt ?? null };
  };

  const getRootsForAgent = (agentId: string): string[] => {
    const roots = indexDb.listCustomRoots(agentId).map((r) => r.path);
    if (agentId === 'github-relay') {
      const relayCfg = indexDb.getRelayConfig();
      if (relayCfg?.mirrorDir && !roots.includes(relayCfg.mirrorDir)) {
        roots.unshift(relayCfg.mirrorDir);
      }
    }
    return roots;
  };

  const route = (
    subpath: string,
    method: 'GET' | 'POST' | readonly ('GET' | 'POST')[],
    handler: (body: Record<string, unknown>, url: URL, method: string) => Promise<unknown> | unknown,
  ) => {
    ctx.connection.fetch.register({
      path: `/api/session-importer/${subpath}`,
      methods: typeof method === 'string' ? [method] : method,
      requestBody: 'buffered',
      async fetch(request: Request): Promise<Response> {
        try {
          let body: Record<string, unknown> = {};
          if (request.method === 'POST') {
            const raw = await request.text();
            if (raw.length > 2 * 1024 * 1024) {
              fail('too-large', 'Request body exceeds 2 MB limit');
            }
            if (raw.trim().length > 0) {
              const parsed: unknown = JSON.parse(raw);
              if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                fail('invalid', 'Request body must be a JSON object');
              }
              body = parsed as Record<string, unknown>;
            }
          }
          const url = new URL(request.url);
          const result = await handler(body, url, request.method);
          return Response.json(result, { headers: { 'cache-control': 'no-store' } });
        } catch (error: unknown) {
          const isImporterErr = error instanceof ImporterError;
          const code = isImporterErr ? error.code : 'internal';
          const message = isImporterErr
            ? error.message
            : error instanceof Error
              ? error.message
              : 'Internal session importer error';
          return Response.json(
            { error: { code, message, details: isImporterErr ? error.details : undefined } },
            {
              status: errorStatusCode(code),
              headers: { 'cache-control': 'no-store' },
            },
          );
        }
      },
    });
  };

  route('local-index', 'GET', async (_body, url): Promise<LocalIndexResponse> => {
    const page = await localIndex.query(url.searchParams);
    return { ...page, machine:indexDb.getMachine(), sessions:page.sessions.map(withImport) };
  });

  // The picker lists capabilities without probing unselected stores or reading files.
  route('source-options', 'GET', async () => ({
    sources: registry.list().filter(a => a.id !== 'github-relay').map(a => ({
      agentId: a.id, displayName: a.displayName, vendor: a.vendor,
      mode: isLocalAgent(a.id) ? 'auto' : isOfficeExportId(a.id) ? 'office' : 'path',
    })),
    customRoots: indexDb.listCustomRoots().filter(root => root.agentId !== 'github-relay'),
  }));

  // Bind confirmation to the selection itself. Removing and re-adding a file
  // creates a new id even if its spelling and contents have stayed the same.
  function requireSelectedFile(ref: ExternalSessionRef, expectedId?: string) {
    if (!isOfficeExportId(ref.agentId)) return;
    const selected = indexDb.listCustomRoots(ref.agentId).find(root => root.path === ref.sourcePath);
    if (!selected) fail('forbidden', '请先在「添加扫描路径」中选择这份对话文件。');
    if (expectedId && selected.id !== expectedId) fail('forbidden', '对话文件已重新添加，请重新预览。');
    return selected.id;
  }

  // GET /api/session-importer/providers
  route('providers', 'GET', async () => {
    const { providers } = await localIndex.snapshot();
    const localAgents = new Set(providers.map(provider => provider.agentId));
    return {
      providers,
      customRoots: indexDb.listCustomRoots().filter(root => localAgents.has(root.agentId)),
    };
  });

  const listTargets = async () => (await ctx.workspaceRegistry.list()).map(w => ({
    id: w.id, path: w.path, title: w.title, sessionCount: w.sessionIds.length,
  }));
  route('targets', 'GET', async () => ({ dshWorkspaces: await listTargets() }));

  // GET /api/session-importer/workspaces?agent=<id>
  route('workspaces', 'GET', async (_body, url) => {
    const agentId = url.searchParams.get('agent') ?? '';
    const adapter = registry.get(agentId);
    if (!adapter) {
      fail('missing', `Unknown agent: "${agentId}"`);
    }
    const customRoots = getRootsForAgent(agentId);
    const detection = await adapter.detect(customRoots);
    const externalWorkspaces = detection.detected
      ? await adapter.listWorkspaces(detection.roots)
      : [];
    const dshWorkspaces = await listTargets();

    return {
      agentId,
      roots: detection.roots,
      workspaces: externalWorkspaces,
      dshWorkspaces,
    };
  });

  // GET /api/session-importer/sessions?agent=<id>&workspaceId=<id>&q=<search>&page=<n>&pageSize=<n>
  route('sessions', 'GET', async (_body, url) => {
    const agentId = url.searchParams.get('agent') ?? '';
    const workspaceId = url.searchParams.get('workspaceId') ?? '';
    const query = (url.searchParams.get('q') ?? '').trim().toLowerCase();
    const page = Math.max(1, Number(url.searchParams.get('page') ?? 1) || 1);
    const pageSize = Math.min(200, Math.max(1, Number(url.searchParams.get('pageSize') ?? 50) || 50));

    const adapter = registry.get(agentId);
    if (!adapter) {
      fail('missing', `Unknown agent: "${agentId}"`);
    }

    const customRoots = getRootsForAgent(agentId);
    const detection = await adapter.detect(customRoots);
    const workspaces = detection.detected ? await adapter.listWorkspaces(detection.roots) : [];
    let workspace = workspaces.find((w) => w.id === workspaceId);
    if (!workspace) {
      const matches = workspaces.filter((w) => w.path === workspaceId);
      if (matches.length > 1) fail('conflict', 'Multiple source workspaces use this path; select a workspace by its ID');
      workspace = matches[0];
    }
    if (!workspace) {
      fail('missing', `External workspace not found: "${workspaceId}"`);
    }

    let sessions = await adapter.listSessions(workspace);
    // Subagent and background-child sessions stay available, but the list hides
    // them by default. Forks are independent threads and stay visible.
    if (url.searchParams.get('children') === 'roots') {
      sessions = sessions.filter((s) => s.relation !== 'subagent' && s.relation !== 'child');
    }
    if (query) {
      sessions = sessions.filter(
        (s) =>
          s.title.toLowerCase().includes(query) ||
          s.sessionId.toLowerCase().includes(query) ||
          (s.workspacePath ?? '').toLowerCase().includes(query),
      );
    }

    const total = sessions.length;
    const start = (page - 1) * pageSize;
    const paged = sessions.slice(start, start + pageSize).map(withImport);

    return {
      agentId,
      workspace,
      total,
      page,
      pageSize,
      sessions: paged,
    };
  });

  // POST /api/session-importer/sessions/delete
  // Deletes an imported DSH session: registry reference, persisted directory and
  // ledger row. Source transcripts (Codex/Claude/...) are never touched.
  route('sessions/delete', 'POST', async (body) => {
    const dshSessionId = typeof body.dshSessionId === 'string' ? body.dshSessionId.trim() : '';
    if (!dshSessionId) fail('invalid', 'dshSessionId is required');
    if (dshSessionId.startsWith('cognitive-secretary-')) {
      fail('forbidden', 'Secretary sessions cannot be deleted from the importer');
    }

    const registry = ctx.workspaceRegistry as unknown as {
      unarchiveSession?(id: string): Promise<void>;
    };
    try {
      await registry.unarchiveSession?.(dshSessionId);
    } catch {
      // Not archived is the common case.
    }

    let detached = false;
    for (const workspace of await ctx.workspaceRegistry.list()) {
      if (!workspace.sessionIds.includes(dshSessionId)) continue;
      const entity = workspace as unknown as { detachSession?(id: string): Promise<void> };
      if (typeof entity.detachSession !== 'function') continue;
      await entity.detachSession(dshSessionId);
      detached = true;
    }

    const sessionsRoot = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'sessions');
    let removedDir = false;
    let entries: Array<{ isDirectory(): boolean; name: string }> = [];
    try {
      entries = await readdir(sessionsRoot, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const target = join(sessionsRoot, entry.name, dshSessionId);
      try {
        if (!(await stat(target)).isDirectory()) continue;
        await rm(target, { recursive: true, force: true });
        removedDir = true;
      } catch {
        // Missing directory per unit is expected.
      }
    }

    const ledgerRows = indexDb.deleteImportsByDshSessionId(dshSessionId);
    if (!removedDir && !detached && ledgerRows === 0) {
      fail('missing', `Imported session not found: ${dshSessionId}`);
    }
    return { dshSessionId, removedDir, detached, ledgerRows };
  });

  // POST /api/session-importer/preview
  route('preview', 'POST', async (body) => {
    const ref = body.ref as ExternalSessionRef | undefined;
    if (!ref || typeof ref.agentId !== 'string' || typeof ref.sourcePath !== 'string') {
      fail('invalid', 'Missing required ref { agentId, sessionId, sourcePath }');
    }
    requireSelectedFile(ref);
    const mode = importMode(body.mode);
    const redactSecrets = body.redactSecrets !== false;
    const budget = await continuationBudget(ctx, mode);
    return importer.preview({ ref, mode, redactSecrets, budget });
  });

  // POST /api/session-importer/import
  route('import', 'POST', async (body) => {
    const mode = importMode(body.mode);
    const redactSecrets = body.redactSecrets !== false;
    const conflictStrategy: ConflictStrategy =
      body.conflictStrategy === 'fork' ? 'fork' : 'skip';
    const target = body.target as TargetWorkspaceSpec | undefined;
    if (!target || (target.kind !== 'existing-workspace' && target.kind !== 'new-workspace')) {
      fail('invalid', 'Invalid target workspace specification');
    }

    // Support both single { ref } and batch { refs: [...] }
    const refs = Array.isArray(body.refs)
      ? (body.refs as ExternalSessionRef[])
      : body.ref
        ? [body.ref as ExternalSessionRef]
        : [];
    if (refs.length === 0) {
      fail('invalid', 'At least one session ref must be provided');
    }

    const budget = await continuationBudget(ctx, mode);
    const relayConfig = indexDb.getRelayConfig();
    refs.forEach(ref => requireSelectedFile(ref));
    const relayProvenance = await Promise.all(refs.map(async ref => {
      if (ref.agentId !== 'github-relay' || !relayConfig?.repositoryId || !relayConfig.mirrorDir) return undefined;
      const absolute = isAbsolute(ref.sourcePath) ? ref.sourcePath : join(relayConfig.mirrorDir, ref.sourcePath);
      const normalized = resolve(absolute);
      if (!normalized.startsWith(`${resolve(relayConfig.mirrorDir)}/`)) return undefined;
      const relativePath = relative(relayConfig.mirrorDir, normalized).replace(/\\/g, '/');
      const commitSha = await findCommitForPath(relayConfig.mirrorDir, relativePath);
      const adapter = registry.get('github-relay');
      let revisionHash: string | undefined;
      try { revisionHash = (await adapter?.readSession({ ...ref, sourcePath: normalized }))?.sourceHash; } catch { /* Metadata-only snapshots remain importable. */ }
      return { repositoryId: relayConfig.repositoryId, relativePath, revisionHash, commitSha };
    }));
    if (mode === 'resume-lite' && body.expectedResumeBudgetTokens !== undefined &&
      body.expectedResumeBudgetTokens !== resumeTokenBudget(budget)) {
      fail('conflict', 'The DSH continuation budget changed; preview again before importing');
    }

    if (refs.length === 1 && !Array.isArray(body.refs)) {
      return importer.importSession({
        ref: refs[0]!,
        target,
        mode,
        budget,
        redactSecrets,
        conflictStrategy,
        requestId: typeof body.requestId === 'string' ? body.requestId : undefined,
        expectedSourceHash: typeof body.expectedSourceHash === 'string' ? body.expectedSourceHash : undefined,
        expectedActiveContext: reviewedContext(body.expectedActiveContext),
        relayProvenance: relayProvenance[0],
      });
    }

    const results: Array<{
      readonly ref: ExternalSessionRef;
      readonly ok: boolean;
      readonly result?: unknown;
      readonly error?: string;
    }> = [];
    for (let i = 0; i < refs.length; i += 1) {
      const ref = refs[i]!;
      try {
        const res = await importer.importSession({
          ref,
          target,
          mode,
          budget,
          redactSecrets,
          conflictStrategy,
          requestId: typeof body.requestId === 'string' ? `${body.requestId}:${i}` : undefined,
          relayProvenance: relayProvenance[i],
        });
        results.push({ ref, ok: true, result: res });
      } catch (err: unknown) {
        results.push({
          ref,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { batch: true, results };
  });

  // POST /api/session-importer/custom-roots
  route('custom-roots', 'POST', async (body) => {
    const action = body.action === 'remove' ? 'remove' : 'add';
    const agentId = typeof body.agentId === 'string' ? body.agentId : '';
    const rawPath = typeof body.path === 'string' ? body.path : '';
    if (!registry.get(agentId)) {
      fail('missing', `Unknown agent: "${agentId}"`);
    }

    let normalizedPath: string;
    try {
      normalizedPath = validateAbsolutePath(rawPath);
    } catch (err: unknown) {
      fail('invalid', err instanceof Error ? err.message : 'Invalid path');
    }

    if (action === 'add') {
      if (agentId === 'github-relay') fail('invalid', '请到「Git 同步设置」连接共享仓库。');
      const office = isOfficeExportId(agentId);
      if (office) await validateOfficeExport(normalizedPath, agentId);
      try {
        const st = await stat(normalizedPath);
        if (!st.isDirectory() && !(st.isFile() && (office ||
          (agentId === 'qwenpaw' && isQwenPawFile(normalizedPath)) ||
          (agentId === 'mimocode' && isMimoStore(normalizedPath)) ||
          ['custom-jsonl', 'opencode', 'kilo-cli'].includes(agentId) ||
          (agentId === 'factory-droid' && isFactorySessionFile(normalizedPath)) ||
          (agentId === 'openclaw' && (basename(normalizedPath) === 'openclaw-agent.sqlite' ||
            isOpenClawLegacyName(basename(normalizedPath), true))) ||
          (agentId === 'kiro-cli' && (/\.zip$/i.test(normalizedPath) || isKiroDatabase(normalizedPath) || isKiroV1Journal(normalizedPath))) ||
          (agentId === 'kiro-ide' && isKiroIdeSession(normalizedPath)) ||
          (agentId === 'kimi-work' && isKimiWorkWire(normalizedPath)) ||
          (agentId === 'kimi-cli' && (!!kimiCodeLocation(normalizedPath) || isKimiLegacyContext(normalizedPath))) ||
          (agentId === 'cortex' && isCortexSessionFile(normalizedPath)) ||
          (agentId === 'icodemate' && isIcodeMateFile(normalizedPath)) ||
          (agentId === 'zencoder' && isZencoderSession(normalizedPath)) ||
          (agentId === 'posit-assistant' && isPositAssistantManifest(normalizedPath)) ||
          (agentId === 'positron' && isPositronSession(normalizedPath)) ||
          (agentId === 'poolside' && isPoolsideTrajectory(normalizedPath)) ||
          (agentId === 'omnigent' && isOmnigentDatabase(normalizedPath)) ||
          (agentId === 'piebald' && isPiebaldDatabase(normalizedPath)) ||
          (agentId === 'tau' && isTauTranscript(normalizedPath)) ||
          (agentId === 'prime-agent' && isPrimeAgentTranscript(normalizedPath)) ||
          (agentId === 'fx' && isFxTranscript(normalizedPath)) ||
          (agentId === 'augure-code' && isAugureCodeRollout(normalizedPath)) ||
          (agentId === 'qclaw' && isQClawSessionPath(normalizedPath)) ||
          (agentId === 'cowork' && isCoworkFile(normalizedPath)) ||
          (agentId === 'augure-desktop' && isAugureDesktopDatabase(normalizedPath)) ||
          (agentId === 'visualstudio-copilot' && isVisualStudioCopilotFile(normalizedPath)) ||
          (agentId === 'opencodereview' && isOpenCodeReviewFile(normalizedPath)) ||
          (agentId === 'muse' && isMuseCodeLog(normalizedPath)) ||
          (agentId === 'muse-personal' && isMusePersonalTranscript(normalizedPath)) ||
          (agentId === 'deepseek-harness' && isDshOfflineLog(normalizedPath)) ||
          (agentId === 'codex-cloud' && isCodexCloudMirror(normalizedPath)) ||
          (agentId === 'mastracode' && isMastraCodeDatabase(normalizedPath)) ||
          (agentId === 'senpi' && isSenpiJournal(normalizedPath)) ||
          (agentId === 'auggie' && isAuggieSessionFile(normalizedPath)) ||
          (agentId === 'augment-ide' && isAugmentIdeZip(normalizedPath)) ||
          (agentId === 'gemini-apps' && isGeminiAppsTakeout(normalizedPath)) ||
          (agentId === 'gemini-cli' && isGeminiSessionPath(normalizedPath)) ||
          (agentId === 'chatgpt' && isChatGptExport(normalizedPath)) ||
          (agentId === 'claude-ai' && isClaudeAiExport(normalizedPath)) ||
          (agentId === 'grok-web' && isGrokWebExport(normalizedPath)) ||
          (agentId === 'amp' && /\.json$/i.test(normalizedPath)) ||
          (agentId === 'stepcode' && isStepCodeSessionPath(normalizedPath)) ||
          (agentId === 'codewhale' && isCodewhaleSessionPath(normalizedPath)) ||
          (agentId === 'oh-my-pi' && isOhMyPiSessionPath(normalizedPath)) ||
          (agentId === 'pi' && isPiHistoryFile(normalizedPath)) ||
          (agentId === 'iflow-cli' && isIFlowJournal(normalizedPath)) ||
          (agentId === 'commandcode' && isCommandCodeSessionPath(normalizedPath)) ||
          (agentId === 'omo' && isOmoSessionPath(normalizedPath)) ||
          (agentId === 'gptme' && isGptmeSessionPath(normalizedPath)) ||
          (agentId === 'warp' && isWarpDatabase(normalizedPath)) ||
          (agentId === 'openclaude' && isOpenClaudeSessionPath(normalizedPath)) ||
          (agentId === 'antigravity-cli' && isAntigravityCliPath(normalizedPath)) ||
          (agentId === 'antigravity' && isAntigravityIdePath(normalizedPath)) ||
          (agentId === 'devin' && isDevinDatabase(normalizedPath)) ||
          (agentId === 'codebuff' && isCodebuffTranscript(normalizedPath)) ||
          (agentId === 'open-interpreter' && isInterpreterSource(normalizedPath)) ||
          (agentId === 'forge' && isForgeDatabase(normalizedPath)) ||
          (agentId === 'reasonix' && isReasonixSource(normalizedPath)) ||
          (agentId === 'zcode' && isZCodeDatabase(normalizedPath)) ||
          (agentId === 'evener' && isEvenerTranscript(normalizedPath)) ||
          (agentId === 'aider' && isAiderHistoryPath(normalizedPath)) ||
          (agentId === 'aider-desk' && isAiderDeskContext(normalizedPath)) ||
          (agentId === 'jcode' && isJcodeSnapshot(normalizedPath)) ||
          (agentId === 'kodu' && isKoduTranscript(normalizedPath)) ||
          (agentId === 'goose' && isGooseSessionPath(normalizedPath)) ||
          (agentId === 'crush' && isCrushDatabase(normalizedPath)) ||
          (agentId === 'zed' && (isZedDatabase(normalizedPath) || isZedSavedContext(normalizedPath))) ||
          (agentId === 'hermes' && isHermesSourceFile(normalizedPath)) ||
          (agentId === 'docker-agent' && isDockerAgentDatabase(normalizedPath)) ||
          (agentId === 'amazon-q' && isAmazonQSourceFile(normalizedPath)) ||
          (agentId === 'amazon-q-ide' && isAmazonQIdeHistory(normalizedPath)) ||
          (agentId === 'copilot-jetbrains' && isJetBrainsCopilotExport(normalizedPath)) ||
          (agentId === 'trae' && (/[/\\]state\.vscdb$/.test(normalizedPath) || isTraeModularFile(normalizedPath))) ||
          (agentId === 'windsurf' && isWindsurfDatabase(normalizedPath)) ||
          (agentId === 'sourcegraph-cody' && isCodySourceFile(normalizedPath)) ||
          (agentId === 'plandex' && isPlandexManifest(normalizedPath)) ||
          (agentId === 'qoder' && isQoderTranscript(normalizedPath)) ||
          (agentId === 'continue' && isContinueExportFile(normalizedPath)) ||
          (agentId === 'roo-code' && isRooHistoryFile(normalizedPath)) ||
          (agentId === 'kilo-code-legacy' && isKiloLegacyHistoryFile(normalizedPath)) ||
          (agentId === 'cline' && isClineLegacyHistory(normalizedPath)) ||
          (agentId === 'vscode-chat' && isVsCodeChatExportFile(normalizedPath)) ||
          (agentId === 'codex' && /[/\\]state(?:_\d+)?\.sqlite$/.test(normalizedPath))))) {
          fail('invalid', `Path must be a directory: "${normalizedPath}"`);
        }
      } catch (err: unknown) {
        if (err instanceof ImporterError) throw err;
        fail('missing', `Path does not exist: "${normalizedPath}"`);
      }
      const record = indexDb.addCustomRoot(agentId, normalizedPath);
      localIndex.invalidate();
      return { action: 'added', record, customRoots: indexDb.listCustomRoots() };
    }

    const removed = indexDb.removeCustomRoot(agentId, normalizedPath);
    localIndex.invalidate();
    return { action: 'removed', removed, customRoots: indexDb.listCustomRoots() };
  });

  function relayTarget(body: Record<string, unknown>) {
    const remoteUrl = typeof body.remoteUrl === 'string' ? body.remoteUrl.trim() : '';
    if (!remoteUrl) {
      fail('invalid', 'remoteUrl is required');
    }
    const rawMirror =
      typeof body.mirrorDir === 'string' && body.mirrorDir.trim()
        ? body.mirrorDir.trim()
        : defaultMirrorDir;

    try {
      return { remoteUrl, mirrorDir: validateAbsolutePath(rawMirror) };
    } catch {
      fail('invalid', '本机镜像目录必须是绝对路径。');
    }
  }

  route('relay/test', 'POST', async body => {
    const { remoteUrl, mirrorDir } = relayTarget(body);
    const { login } = await githubAccount();
    if (login !== body.login) fail('conflict', 'GitHub 账号已改变，请刷新账号后重新测试。');
    const { repoSlug, repositoryId } = await testRelayConnection(remoteUrl, mirrorDir);
    const testToken = randomUUID();
    const expiresAt = Date.now() + 5 * 60 * 1000;
    for (const [key, test] of relayTests) if (test.expiresAt <= Date.now()) relayTests.delete(key);
    if (relayTests.size >= 20) relayTests.delete(relayTests.keys().next().value!);
    relayTests.set(testToken, { remoteUrl, mirrorDir, repositoryId, login, expiresAt });
    return { testToken, repoSlug, repositoryId, login, expiresAt };
  });

  // DSH owns Fetch routes by exact path, so both methods share one registration.
  route('relay/config', ['GET', 'POST'], async (body, _url, method) => {
    if (method === 'GET') {
      return {
        config: indexDb.getRelayConfig() ?? null,
        defaultMirrorDir,
        defaultRepositoryName: DEFAULT_SESSION_REPOSITORY_NAME,
        contractFile: SESSION_REPOSITORY_FILE,
      };
    }
    const token = typeof body.testToken === 'string' ? body.testToken : '';
    const tested = relayTests.get(token);
    relayTests.delete(token);
    const { remoteUrl, mirrorDir } = relayTarget(body);
    if (!tested || tested.expiresAt <= Date.now() || tested.remoteUrl !== remoteUrl || tested.mirrorDir !== mirrorDir ||
      (body.login !== undefined && body.login !== tested.login) || body.requirePrivateCheck === false) {
      fail('forbidden', '请先对当前设置进行连通性测试。');
    }

    const { login } = await githubAccount();
    if (login !== tested.login) fail('conflict', 'GitHub 账号已改变，请刷新账号后重新测试。');
    await requireGithubPrivateRepo(remoteUrl);
    return withMirrorLock(mirrorDir, async () => {
      const sync = await ensureMirrorRepo(remoteUrl, mirrorDir, true);
      const contract = await requireRepositoryContract(mirrorDir);
      if (sync.emptyRemote || tested.repositoryId !== contract.repositoryId) {
        fail('conflict', '仓库声明已改变，请重新测试。');
      }
      const config = indexDb.saveRelayConfig({
        remoteUrl, mirrorDir, requirePrivateCheck: true,
        repositoryId: contract.repositoryId, declaredAt: contract.createdAt,
      });
      return { config, sync };
    });
  });

  route('machine', ['GET', 'POST'], body => {
    if (body.name !== undefined) {
      if (typeof body.name !== 'string') fail('invalid', 'Machine name must be a string');
      indexDb.setMachineName(body.name);
    }
    return indexDb.getMachine();
  });

  route('github/status', 'GET', () => githubStatus());
  route('github/login', 'POST', body => githubLogin.handle(body));
  route('github/account', 'GET', () => githubAccount());
  route('github/repositories', 'GET', async () => {
    const { login } = await githubAccount();
    return { account: login, repositories: await discoverSessionRepositories(undefined, { login }) };
  });
  route('github/repository/preview', 'POST', async body => {
    const name = validateRepositoryName(body.name);
    const mirrorDir = validateAbsolutePath(typeof body.mirrorDir === 'string' && body.mirrorDir.trim() ? body.mirrorDir : defaultMirrorDir);
    await assertEmptyMirrorDir(mirrorDir);
    const { login } = await githubAccount();
    for (const [key, value] of repositoryPreviews) if (value.expires < Date.now()) repositoryPreviews.delete(key);
    if (repositoryPreviews.size >= 20) fail('conflict', 'Too many pending repository creation previews');
    const confirmationToken = randomUUID();
    repositoryPreviews.set(confirmationToken, { login, name, mirrorDir, expires: Date.now() + 10 * 60 * 1000 });
    return { confirmationToken, repoSlug: `${login}/${name}`, visibility: 'private', mirrorDir };
  });
  route('github/repository/create', 'POST', async body => {
    const token = typeof body.confirmationToken === 'string' ? body.confirmationToken : '';
    const reviewed = repositoryPreviews.get(token);
    if (!reviewed || reviewed.expires < Date.now()) fail('forbidden', 'Preview and confirm private repository creation first');
    repositoryPreviews.delete(token);
    await assertEmptyMirrorDir(reviewed.mirrorDir);
    const created = await createPrivateRepository(reviewed.login, reviewed.name);
    try {
      await initializeSessionRepository(created.remoteUrl, reviewed.mirrorDir);
      return { ...created, mirrorDir: reviewed.mirrorDir };
    } catch { fail('conflict', `Private repository ${created.repoSlug} was created, but local connection failed. Connect the existing repository instead of creating it again.`, created); }
  });

  route('imports', 'GET', async (_body, url) => {
    const titleOf = await localIndex.cachedTitleLookup();
    const params = url.searchParams;
    const query = (params.get('q') ?? '').trim().toLowerCase();
    const paged = params.has('page') || params.has('pageSize');
    const positive = (key: string, fallback: number) => {
      const n = Number(params.get(key));
      return Number.isSafeInteger(n) && n > 0 ? n : fallback;
    };
    // Keep the original response shape and response limit for older clients.
    const pageSize = paged ? Math.min(200, positive('pageSize', 12)) : 2000;
    const page = Math.min(Math.floor(Number.MAX_SAFE_INTEGER / pageSize), positive('page', 1));
    const result = indexDb.importPage((page - 1) * pageSize, pageSize, query ? (agent, sessionId, path, workspace) =>
      `${agent} ${sessionId} ${workspace}`.toLowerCase().includes(query) ||
      !!titleOf(agent, sessionId, path)?.toLowerCase().includes(query) : undefined);
    const records = result.records.map(record => ({
      ...record, displayTitle: titleOf(record.sourceAgent, record.sourceSessionId, record.sourcePath),
      manifest: publicManifest(record.manifest),
    }));
    return paged ? { records, page, pageSize, total: result.total } : { records };
  });

  route('relay/sync', 'POST', async () => {
    const saved = indexDb.getRelayConfig();
    if (!saved) fail('invalid', 'Configure a private sharing repository first');
    await requireGithubPrivateRepo(saved.remoteUrl);
    const sync = await withMirrorLock(saved.mirrorDir, () => ensureMirrorRepo(saved.remoteUrl, saved.mirrorDir, true));
    const contract = await requireRepositoryContract(saved.mirrorDir);
    if (saved.repositoryId && saved.repositoryId !== contract.repositoryId) fail('conflict', 'Session archive identity changed; reconnect with the original repository');
    indexDb.saveRelayConfig({ ...saved, repositoryId: contract.repositoryId, declaredAt: contract.createdAt });
    return sync;
  });

  route('archive/status', 'GET', async (_body, url) => archiveUpdates.status(
    (url.searchParams.get('agents') ?? '').split(',').map(value => value.trim()).filter(Boolean)));
  route('archive/preview', 'POST', async body => archiveUpdates.preview(
    Array.isArray(body.agents) ? body.agents.filter((value): value is string => typeof value === 'string') : []));
  route('archive/publish', 'POST', async body => {
    const token = typeof body.confirmationToken === 'string' ? body.confirmationToken : '';
    return archiveUpdates.publish(token);
  });

  route('relay/preview', 'POST', async body => {
    const ref = body.ref as ExternalSessionRef | undefined;
    if (!ref || typeof ref.agentId !== 'string' || typeof ref.sourcePath !== 'string' || typeof ref.sessionId !== 'string') fail('invalid', 'Missing session ref');
    const selectionId = requireSelectedFile(ref);
    const adapter = registry.get(ref.agentId);
    const fork = body.mode === 'fork';
    if (!adapter || (ref.agentId === 'github-relay' && !fork)) fail('invalid', 'Select a local session to publish, or explicitly fork a shared snapshot');
    if (fork && ref.agentId !== 'github-relay') fail('invalid', 'Only shared snapshots can be independently forked');
    const saved = indexDb.getRelayConfig();
    if (!saved) fail('invalid', 'Configure a private sharing repository first');
    const contract = await requireRepositoryContract(saved.mirrorDir);
    if (saved.repositoryId && saved.repositoryId !== contract.repositoryId) fail('forbidden', 'Session archive identity changed; review repository settings');
    const canonical = await adapter.readSession(ref);
    const machine = indexDb.getMachine();
    const base = localSessionLineage(canonical, machine);
    const lineage: SessionLineage = fork ? { id: randomUUID(), originMachine: machine.id, originAgent: canonical.sourceAgent,
      originSessionId: canonical.sourceSessionId, parentId: base.id, baseHash: canonical.sourceHash } : base;
    const repoRemote = canonical.originalCwd && isAbsolute(canonical.originalCwd) ? await detectGitRemoteOrigin(canonical.originalCwd) : undefined;
    const sanitized = sanitizeSessionForRelay(canonical, { repoRemote, machine, lineage,
      publishedAt: undefined, repositoryId: contract.repositoryId });
    const head = await readRelayHead(saved.mirrorDir, relaySessionDirectory(sanitized.document));
    for (const [key, value] of publicationPreviews) if (value.expires < Date.now()) publicationPreviews.delete(key);
    if (publicationPreviews.size >= 100) fail('conflict', 'Too many pending publication previews');
    const confirmationToken = randomUUID();
    publicationPreviews.set(confirmationToken, { selectionId, refKey: JSON.stringify(ref), sourceHash: canonical.sourceHash,
      configKey: JSON.stringify(saved), documentHash: computeContentHash(JSON.stringify(sanitized.document)),
      publishedAt: sanitized.document.publishedAt, repositoryId: contract.repositoryId, expires: Date.now() + 10 * 60 * 1000,
      machine, lineage, expectedHeadHash: head?.revisionHash ?? null });
    return { confirmationToken, document: sanitized.document, remoteUrl: saved.remoteUrl,
      repositoryId: contract.repositoryId, contractFile: SESSION_REPOSITORY_FILE,
      relativePath: join(relaySessionDirectory(sanitized.document), 'revisions', `${sanitized.document.revisionHash}.canonical.json`),
      expectedHeadHash: head?.revisionHash ?? null, mode: fork ? 'fork' : 'snapshot',
      redactedSecretsCount: sanitized.redactedSecretsCount, truncatedToolResultsCount: sanitized.truncatedToolResultsCount };
  });

  // Publish only the source/configuration explicitly reviewed in the preview.
  route('relay/publish', 'POST', async (body) => {
    const ref = body.ref as ExternalSessionRef | undefined;
    if (!ref || typeof ref.agentId !== 'string' || typeof ref.sourcePath !== 'string') {
      fail('invalid', 'Missing required ref { agentId, sessionId, sourcePath }');
    }
    const token = typeof body.confirmationToken === 'string' ? body.confirmationToken : '';
    const reviewed = publicationPreviews.get(token);
    if (!reviewed || reviewed.expires < Date.now()) fail('forbidden', 'Preview redacted content and explicitly confirm before publication');
    if (reviewed.refKey !== JSON.stringify(ref)) fail('conflict', 'Session selection changed; preview again');

    requireSelectedFile(ref, reviewed.selectionId);
    const adapter = registry.get(ref.agentId);
    if (!adapter) {
      fail('missing', `Unknown agent adapter: "${ref.agentId}"`);
    }

    const saved = indexDb.getRelayConfig();
    if (!saved) fail('invalid', 'Configure a private sharing repository first');
    if (reviewed.configKey !== JSON.stringify(saved)) fail('conflict', 'Repository configuration changed; preview again');
    const contract = await requireRepositoryContract(saved.mirrorDir);
    if (!saved.repositoryId || saved.repositoryId !== contract.repositoryId) fail('forbidden', 'Session archive identity changed; preview again');
    if (reviewed.repositoryId !== contract.repositoryId) fail('conflict', 'Publication was reviewed for another session archive; preview again');
    if (['remoteUrl','mirrorDir','requirePrivateCheck','maxToolResultChars','machine','lineage','expectedHeadHash','publishedAt','reviewedDocumentHash'].some(k => Object.hasOwn(body,k))) fail('invalid', 'Publication settings must match the reviewed configuration');
    const remoteUrl =
      typeof body.remoteUrl === 'string' && body.remoteUrl.trim()
        ? body.remoteUrl.trim()
        : saved?.remoteUrl;
    if (!remoteUrl) {
      fail('invalid', 'GitHub relay is not configured yet. Configure remoteUrl first.');
    }

    const rawMirror =
      typeof body.mirrorDir === 'string' && body.mirrorDir.trim()
        ? body.mirrorDir.trim()
        : saved?.mirrorDir ?? defaultMirrorDir;

    let normalizedMirrorDir: string;
    try {
      normalizedMirrorDir = validateAbsolutePath(rawMirror);
    } catch (err: unknown) {
      fail('invalid', err instanceof Error ? err.message : 'Invalid mirrorDir');
    }

    const requirePrivateCheck = true;

    const maxToolResultChars =
      typeof body.maxToolResultChars === 'number' && body.maxToolResultChars > 0
        ? body.maxToolResultChars
        : undefined;

    publicationPreviews.delete(token);
    requireSelectedFile(ref, reviewed.selectionId);
    const canonical = await adapter.readSession(ref);
    requireSelectedFile(ref, reviewed.selectionId);
    if (canonical.sourceHash !== reviewed.sourceHash) fail('conflict', 'Source conversation changed after preview; review the updated content');
    return publisher.publish(canonical, {
      remoteUrl,
      mirrorDir: normalizedMirrorDir,
      requirePrivateCheck,
      maxToolResultChars,
      reviewedDocumentHash: reviewed.documentHash,
      publishedAt: reviewed.publishedAt,
      machine: reviewed.machine,
      lineage: reviewed.lineage,
      expectedHeadHash: reviewed.expectedHeadHash,
      repositoryId: contract.repositoryId,
    });
  });
}
