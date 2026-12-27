import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import {
  fail,
  type CompileMode,
  type ConversionManifest,
  type DshSessionEvent,
  type DshSessionHeader,
  type ExternalSessionRef,
} from './ir/types.ts';
import { AdapterRegistry } from './adapters/registry.ts';
import { compileToDshV4, previewDshV4 } from './compiler/dsh-v4.ts';
import { fingerprintEvent, verifyPersistedEvents } from './compiler/verify.ts';
import type { CoveredManifest } from './compiler/coverage.ts';
import { IndexDb, type ImportRecord } from './index-db.ts';
import { resumeTokenBudget, type BudgetOptions } from './compiler/budget.ts';

export interface DshWorkspace {
  readonly id: string;
  readonly path: string;
  readonly title: string;
  readonly sessionIds: readonly string[];
  attachSession(sessionId: string): Promise<void>;
}

export interface DshWorkspaceRegistry {
  list(): Promise<readonly DshWorkspace[]> | readonly DshWorkspace[];
  create(dir: string, title?: string): Promise<DshWorkspace>;
}

export interface DshSessionWriter {
  append(events: readonly DshSessionEvent[]): Promise<void>;
  flush(): Promise<void>;
  close(): Promise<void>;
}

export interface DshSessionReader {
  readonly header?: DshSessionHeader;
  read(): Promise<{
    readonly header?: DshSessionHeader;
    readonly meta?: DshSessionHeader;
    readonly events: readonly DshSessionEvent[];
  }>;
  close(): Promise<void>;
}

export interface DshSessionPersistence {
  create(header: DshSessionHeader): Promise<DshSessionWriter>;
  open(sessionId: string, mode: 'read'): Promise<DshSessionReader>;
}

export interface ImporterHostServices {
  readonly workspaceRegistry: DshWorkspaceRegistry;
  readonly sessionPersistence: DshSessionPersistence;
}

export interface PreviewRequest {
  readonly ref: ExternalSessionRef;
  readonly mode?: CompileMode;
  readonly redactSecrets?: boolean;
  readonly budget?: BudgetOptions;
}

export interface PreviewResponse {
  readonly session: {
    readonly sourceAgent: string;
    readonly sourceSessionId: string;
    readonly sourcePath: string;
    readonly sourceHash: string;
    readonly title: string;
    readonly originalCwd?: string;
    readonly originalCwdExists: boolean;
    readonly createdAt: number;
    readonly updatedAt: number;
  };
  readonly manifest: PublicManifest<CoveredManifest>;
  readonly existingImport?: {
    readonly sameSource: boolean;
    readonly dshSessionId: string;
    readonly workspaceId: string;
    readonly importedAt: number;
  };
}

export type TargetWorkspaceSpec =
  | { readonly kind: 'existing-workspace'; readonly workspaceId: string }
  | { readonly kind: 'new-workspace'; readonly targetDir: string; readonly title?: string };

export type ConflictStrategy = 'skip' | 'fork';

export interface ImportRequest {
  readonly ref: ExternalSessionRef;
  readonly target: TargetWorkspaceSpec;
  readonly mode?: CompileMode;
  readonly redactSecrets?: boolean;
  readonly conflictStrategy?: ConflictStrategy;
  readonly requestId?: string;
  readonly budget?: BudgetOptions;
  readonly expectedSourceHash?: string;
  readonly expectedActiveContext?: Pick<CoveredManifest['activeContext'], 'kind' | 'budgetTokens' | 'excerptFrom'>;
  readonly relayProvenance?: {
    readonly repositoryId: string;
    readonly relativePath: string;
    readonly revisionHash?: string;
    readonly commitSha?: string;
  };
}

export interface ImportResult {
  readonly status: 'imported' | 'skipped' | 'idempotent-replay';
  readonly dshSessionId: string;
  readonly workspaceId: string;
  readonly workspacePath: string;
  readonly manifest: PublicManifest<CoveredManifest>;
  readonly record: Omit<ImportRecord, 'manifest'> & { readonly manifest: PublicManifest<CoveredManifest> };
}

type PublicManifest<T extends ConversionManifest> = Omit<T, 'warnings' | 'changedFiles'> & {
  readonly changedFileCount: number;
  readonly warningCount: number;
};

export function publicManifest<T extends ConversionManifest>(manifest: T): PublicManifest<T> {
  const { changedFiles, warnings, ...stats } = manifest;
  return { ...stats, changedFileCount: changedFiles.length, warningCount: warnings.length };
}

function matchesSettings(manifest: ConversionManifest, mode: CompileMode, req: ImportRequest,
  context: ImportRequest['expectedActiveContext'] = req.expectedActiveContext): manifest is CoveredManifest {
  const known: Partial<CoveredManifest> = manifest;
  return known.mode === mode && known.coverage?.version === 1 && known.coverage.mode === mode &&
    known.coverage.source?.hash === known.sourceHash && known.redactSecrets === (req.redactSecrets !== false) &&
    known.resumeBudgetTokens === (mode === 'resume-lite' ? resumeTokenBudget(req.budget) : null) &&
    (mode !== 'resume-lite' || manifest.estimatedTokens <= resumeTokenBudget(req.budget)) &&
    (!context || (known.activeContext?.kind === context.kind && known.activeContext.budgetTokens === context.budgetTokens &&
      (context.excerptFrom === undefined || known.activeContext.excerptFrom === context.excerptFrom)));
}

async function checkDirectoryExists(dirPath: string): Promise<boolean> {
  if (!dirPath || dirPath.includes('\0') || !isAbsolute(dirPath)) return false;
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

export class SessionImporterService {
  private readonly registry: AdapterRegistry;
  private readonly indexDb: IndexDb;
  private readonly services: ImporterHostServices;

  constructor(
    registry: AdapterRegistry,
    indexDb: IndexDb,
    services: ImporterHostServices,
  ) {
    this.registry = registry;
    this.indexDb = indexDb;
    this.services = services;
  }

  async preview(req: PreviewRequest): Promise<PreviewResponse> {
    const adapter = this.registry.get(req.ref.agentId);
    if (!adapter) {
      fail('missing', `Unknown agent adapter: ${req.ref.agentId}`);
    }

    const canonical = await adapter.readSession(req.ref);
    if (!canonical.turns.length) fail('missing', 'Source has no locally readable public conversation turns');
    const mode = req.mode ?? 'full-fidelity';
    const previewCwd =
      canonical.originalCwd && isAbsolute(canonical.originalCwd)
        ? canonical.originalCwd
        : '/tmp';

    const manifest = previewDshV4(canonical, {
      sessionId: 'preview',
      cwd: previewCwd,
      mode,
      redactSecrets: req.redactSecrets !== false,
      budget: req.budget,
    });

    const existing = this.indexDb.findImport(canonical.sourceAgent, canonical.sourceSessionId, canonical.lineage?.id, canonical.sourcePath);
    const originalCwdExists = canonical.originalCwd
      ? await checkDirectoryExists(canonical.originalCwd)
      : false;

    return {
      session: {
        sourceAgent: canonical.sourceAgent,
        sourceSessionId: canonical.sourceSessionId,
        sourcePath: canonical.sourcePath,
        sourceHash: canonical.sourceHash,
        // Adapters often derive titles verbatim from the first user prompt.
        title: canonical.sourceSessionId,
        originalCwd: canonical.originalCwd,
        originalCwdExists,
        createdAt: canonical.createdAt,
        updatedAt: canonical.updatedAt,
      },
      manifest: publicManifest(manifest),
      ...(existing
        ? {
            existingImport: {
              sameSource: existing.sourceHash === canonical.sourceHash,
              dshSessionId: existing.dshSessionId,
              workspaceId: existing.workspaceId,
              importedAt: existing.importedAt,
            },
          }
        : {}),
    };
  }

  async importSession(req: ImportRequest): Promise<ImportResult> {
    const mode = req.mode ?? 'full-fidelity';
    if (req.requestId) {
      const existingByReq = this.indexDb.findByRequestId(req.requestId);
      if (existingByReq) {
        if (!matchesSettings(existingByReq.manifest, mode, req) ||
          req.ref.sourcePath !== existingByReq.sourcePath ||
          (req.expectedSourceHash !== undefined && req.expectedSourceHash !== existingByReq.sourceHash)) {
          fail('conflict', 'Request ID already belongs to another import mode, settings, source, or revision');
        }
        const manifest = publicManifest(existingByReq.manifest);
        return {
          status: 'idempotent-replay',
          dshSessionId: existingByReq.dshSessionId,
          workspaceId: existingByReq.workspaceId,
          workspacePath: existingByReq.workspacePath,
          manifest,
          record: { ...existingByReq, manifest },
        };
      }
    }

    const adapter = this.registry.get(req.ref.agentId);
    if (!adapter) {
      fail('missing', `Unknown agent adapter: ${req.ref.agentId}`);
    }

    const canonical = await adapter.readSession(req.ref);
    if (!canonical.turns.length) fail('missing', 'Source has no locally readable public conversation turns');

    if (req.expectedSourceHash !== undefined && canonical.sourceHash !== req.expectedSourceHash) {
      fail('conflict', 'Source conversation changed after preview; preview again before importing');
    }

    const conflictStrategy: ConflictStrategy = req.conflictStrategy ?? 'skip';
    const existing = this.indexDb.findImport(canonical.sourceAgent, canonical.sourceSessionId, canonical.lineage?.id, canonical.sourcePath);
    // Reject an impossible budget before creating a workspace, even for direct imports without preview.
    const tinyBudget = mode === 'full-fidelity' && req.budget?.nativeMaxTokens !== undefined && req.budget.nativeMaxTokens < 256;
    const reviewed = req.expectedActiveContext || tinyBudget || (existing && conflictStrategy === 'skip' && existing.sourceHash === canonical.sourceHash)
      ? previewDshV4(canonical, { sessionId: 'preview', cwd: '/tmp', mode, redactSecrets: req.redactSecrets, budget: req.budget }).activeContext
      : undefined;
    if (req.expectedActiveContext && (reviewed?.kind !== req.expectedActiveContext.kind ||
      reviewed.budgetTokens !== req.expectedActiveContext.budgetTokens ||
      (req.expectedActiveContext.excerptFrom !== undefined && reviewed.excerptFrom !== req.expectedActiveContext.excerptFrom))) {
      fail('conflict', 'The DSH continuation settings changed; preview again before importing');
    }
    if (existing && conflictStrategy === 'skip' && existing.sourceHash === canonical.sourceHash) {
      if (!matchesSettings(existing.manifest, mode, req, reviewed)) {
        fail('conflict', 'Existing import has different or unverified coverage or continuation settings; choose Fork for the requested history');
      }
      const manifest = publicManifest(existing.manifest);
      return {
        status: 'skipped',
        dshSessionId: existing.dshSessionId,
        workspaceId: existing.workspaceId,
        workspacePath: existing.workspacePath,
        manifest,
        record: { ...existing, manifest },
      };
    }

    const workspace = await this.resolveTargetWorkspace(req.target);

    const sessionId = `imported-${randomUUID()}`;
    const { sourceAgent, sourceSessionId, sourcePath, sourceHash, lineage } = canonical;
    const compiled = compileToDshV4(canonical, {
      sessionId,
      cwd: workspace.path,
      mode,
      redactSecrets: req.redactSecrets !== false,
      budget: req.budget,
    });

    const expected = Buffer.alloc(compiled.events.length * 32);
    const writer = await this.services.sessionPersistence.create(compiled.header);
    try {
      // The DSH writer snapshots each batch. Bound event count and serialized bytes,
      // except for a single oversize event, which must not be silently truncated.
      let start = 0;
      let bytes = 0;
      for (let i = 0; i < compiled.events.length; i++) {
        const event = compiled.events[i]!;
        const serialized = JSON.stringify(event);
        fingerprintEvent(serialized).copy(expected, i * 32);
        const size = Buffer.byteLength(serialized);
        if (i > start && (i - start >= 512 || bytes + size > 1024 * 1024)) {
          await writer.append(compiled.events.slice(start, i));
          start = i;
          bytes = 0;
        }
        bytes += size;
      }
      if (start < compiled.events.length) await writer.append(compiled.events.slice(start));
      await writer.flush();
    } finally {
      await writer.close();
    }
    compiled.events.length = 0;

    const reader = await this.services.sessionPersistence.open(sessionId, 'read');
    try {
      const persisted = await reader.read();
      const persistedHeader = reader.header ?? persisted.header ?? persisted.meta;
      if (!persistedHeader) fail('read-back-failed', 'Read-back is missing the stored header');
      verifyPersistedEvents(compiled.header, expected, persistedHeader, persisted.events);
    } finally {
      await reader.close();
    }

    await workspace.attachSession(sessionId);

    const record = this.indexDb.recordImport({
      sourceAgent, sourceSessionId, sourcePath, sourceHash,
      dshSessionId: sessionId,
      workspaceId: workspace.id,
      workspacePath: workspace.path,
      mode,
      requestId: req.requestId,
      manifest: compiled.manifest,
      lineageId: lineage?.id,
      repositoryId: req.relayProvenance?.repositoryId,
      relativePath: req.relayProvenance?.relativePath,
      revisionHash: req.relayProvenance?.revisionHash,
      commitSha: req.relayProvenance?.commitSha,
    });

    const manifest = publicManifest(compiled.manifest);
    return {
      status: 'imported',
      dshSessionId: sessionId,
      workspaceId: workspace.id,
      workspacePath: workspace.path,
      manifest,
      record: { ...record, manifest },
    };
  }

  private async checkWorkspacePath(path: string) {
    const mirror = this.indexDb.getRelayConfig()?.mirrorDir;
    if (!mirror) return;
    const [root, target] = await Promise.all([mirror, path].map(dir => realpath(dir).catch(() => resolve(dir))));
    const part = relative(root!, target!);
    if (!isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep)) {
      fail('invalid', '请选择同步仓库以外的工作区目录。');
    }
  }

  private async resolveTargetWorkspace(target: TargetWorkspaceSpec): Promise<DshWorkspace> {
    if (target.kind === 'existing-workspace') {
      const list = await this.services.workspaceRegistry.list();
      const found = list.find((w) => w.id === target.workspaceId);
      if (!found) {
        fail('missing', `Target DSH workspace not found: ${target.workspaceId}`);
      }
      await this.checkWorkspacePath(found.path);
      return found;
    }

    if (target.kind === 'new-workspace') {
      if (!target.targetDir || target.targetDir.includes('\0') || !isAbsolute(target.targetDir)) {
        fail('invalid', `New workspace targetDir must be an absolute path: "${String(target.targetDir)}"`);
      }
      const normalizedDir = resolve(target.targetDir);
      if (!(await checkDirectoryExists(normalizedDir))) {
        fail(
          'missing',
          `Target directory does not exist on disk: "${normalizedDir}". Please choose an existing local directory.`,
        );
      }
      await this.checkWorkspacePath(normalizedDir);
      return this.services.workspaceRegistry.create(normalizedDir, target.title);
    }

    fail('invalid', 'Unsupported target workspace specification');
  }
}
