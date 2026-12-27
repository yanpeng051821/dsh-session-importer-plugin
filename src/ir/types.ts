/**
 * Canonical Intermediate Representation (IR), Provider Adapter contracts,
 * and DSH v4 storage-contract structural types.
 */

export const DSH_SESSION_FORMAT_VERSION = 4 as const;

export type ImporterErrorCode =
  | 'invalid'
  | 'missing'
  | 'conflict'
  | 'read-back-failed'
  | 'too-large'
  | 'forbidden'
  | 'internal';

export class ImporterError extends Error {
  readonly code: ImporterErrorCode;
  readonly details?: unknown;

  constructor(code: ImporterErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'ImporterError';
    this.code = code;
    this.details = details;
  }
}

export function fail(code: ImporterErrorCode, message: string, details?: unknown): never {
  throw new ImporterError(code, message, details);
}

// Layer 1: Provider Adapter Types
export type StorageKind = 'jsonl' | 'json' | 'sqlite' | 'markdown';

export interface DetectResult {
  readonly agentId: string;
  readonly displayName: string;
  readonly vendor: string;
  readonly storageKind: StorageKind;
  readonly detected: boolean;
  readonly roots: string[];
  readonly workspaceCount?: number;
  readonly sessionCount?: number;
  readonly warning?: string;
  readonly compatibility?: 'structured' | 'partial' | 'export-only';
  readonly formatNote?: string;
}

export interface ExternalWorkspace {
  readonly agentId: string;
  readonly id: string;
  readonly path: string;
  readonly displayName: string;
  /** Shared project labels. Keep the opaque workspace id for lookups. */
  readonly projectName?: string;
  readonly machine?: string;
  readonly originalAgent?: string;
  readonly sourceRoot: string;
  readonly sourceRoots?: readonly string[];
  readonly existsOnDisk: boolean;
  readonly sessionCount: number;
  readonly lastActiveAt: number;
}

export interface ExternalSessionRef {
  readonly agentId: string;
  readonly sessionId: string;
  readonly sourcePath: string;
  readonly workspacePath?: string;
  /** Local source profile, never a cross-machine synchronization identity. */
  readonly sourceProfile?: string;
  /** Opaque identity of the reviewed, ordered source segment paths (not a content hash). */
  readonly sourceSetId?: string;
}

/**
 * How a session relates to another one inside the source tool:
 * - `subagent`: spawned by another thread (Codex `parent_thread_id`, Claude task/Agent)
 * - `fork`: copied/referenced prefix of another thread (Codex `forked_from_id`)
 * - `child`: generic parent link (OpenCode `session.parent_id`)
 * - `revert`: new rollout continuing an earlier prefix of the same thread
 */
export type SessionRelation = 'subagent' | 'fork' | 'child' | 'revert';

export interface ExternalSessionSummary {
  readonly agentId: string;
  readonly sessionId: string;
  readonly sourcePath: string;
  readonly workspacePath?: string;
  readonly sourceProfile?: string;
  readonly sourceSetId?: string;
  readonly title: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly sizeBytes: number;
  readonly estimatedTurns?: number;
  readonly machine?: string;
  readonly originalAgent?: string;
  readonly lineage?: SessionLineage;
  readonly revisionHash?: string;
  /** Parent thread/session id when the source tool records one. */
  readonly parentSessionId?: string;
  /** Root of the agent tree (Codex shares `session_meta.session_id` across subagents). */
  readonly rootSessionId?: string;
  readonly relation?: SessionRelation;
  /** Human label of the subagent (Codex `agent_nickname`/`agent_role`). */
  readonly agentLabel?: string;
  /** Number of storage segments merged into this entry (Codex rollouts). */
  readonly segmentCount?: number;
  /** Local display only. Expose a known client category, never the raw originator. */
  readonly sourceClient?: 'desktop' | 'cli' | 'ide';
}

export type ProjectSource = 'native' | 'cwd' | 'fallback' | 'unassigned';

export interface LocalProject {
  readonly id: string;
  readonly agentId: string;
  readonly displayName: string;
  readonly path: string | null;
  readonly projectSource: ProjectSource;
  readonly roots?: readonly string[];
}

/** Provider discovery metadata, never a conversation body. */
export interface DiscoveredSession extends ExternalSessionSummary {
  readonly project?: LocalProject;
  readonly projectSource: ProjectSource;
  readonly bodyAvailable: boolean;
  readonly archived: boolean;
}

export interface LocalDiscovery {
  readonly sessions: DiscoveredSession[];
  readonly projects?: LocalProject[];
  readonly warning?: string;
}

export interface LocalIndexSession extends ExternalSessionSummary {
  /** Only generated labels may be localized. Never translate user-provided titles. */
  readonly generatedTitle?: boolean;
  readonly projectId: string;
  readonly projectSource: ProjectSource;
  readonly bodyAvailable: boolean;
  readonly archived: boolean;
  readonly importedDshSessionId: string | null;
  readonly importedWorkspaceId: string | null;
  readonly importedAt: number | null;
}

/** GET local-index: facets describe the snapshot, total counts filtered rows before pagination. */
export interface LocalIndexResponse {
  readonly machine: { readonly id: string; readonly name: string };
  readonly indexedAt: number;
  readonly providers: DetectResult[];
  readonly projects: (LocalProject & { readonly sessionCount: number })[];
  /** Only the project metadata referenced by the current page of search results. */
  readonly matchedProjects?: LocalProject[];
  /** Independent of session pagination. Includes the visible unassigned folder. */
  readonly projectTotal?: number;
  readonly projectPage?: number;
  readonly projectPageSize?: number;
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
  readonly sessions: LocalIndexSession[];
}

export interface SessionLineage {
  readonly id: string;
  readonly originMachine: string;
  readonly originAgent: string;
  readonly originSessionId: string;
  readonly parentId?: string;
  readonly baseHash?: string;
}

export interface ProviderAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly vendor: string;
  readonly storageKind: StorageKind;
  readonly compatibility?: DetectResult['compatibility'];
  readonly formatNote?: string;
  detect(overrides?: string[]): Promise<DetectResult>;
  discoverLocal?(roots: string[]): Promise<LocalDiscovery>;
  listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]>;
  listSessions(workspace: ExternalWorkspace): Promise<ExternalSessionSummary[]>;
  readSession(ref: ExternalSessionRef): Promise<CanonicalSession>;
}

// Layer 2: Canonical IR & Conversion Manifest
export interface CanonicalAttachment {
  readonly kind: 'image' | 'text' | 'file';
  readonly name?: string;
  readonly mimeType?: string;
  readonly path?: string;
  readonly text?: string;
}

export interface CanonicalToolCall {
  readonly callId: string;
  readonly name: string;
  readonly argumentsJson: string;
  readonly resultText?: string;
  readonly isError?: boolean;
}

export interface CanonicalStep {
  readonly assistantText: string;
  readonly toolCalls: CanonicalToolCall[];
  readonly droppedThinkingCount: number;
}

export interface CanonicalTurn {
  readonly index: number;
  readonly timestamp: number;
  readonly userText: string;
  readonly attachments?: CanonicalAttachment[];
  readonly steps: CanonicalStep[];
}

export interface CanonicalCompaction {
  readonly timestamp: number;
  readonly summaryText: string;
  readonly beforeTurnIndex?: number;
  readonly kind?: 'native-checkpoint' | 'source-boundary';
}

export type CanonicalContextMessage =
  | { readonly role: 'user'; readonly text: string }
  | { readonly role: 'assistant'; readonly text: string; readonly calls?: readonly Omit<CanonicalToolCall, 'resultText' | 'isError'>[] }
  | { readonly role: 'tool'; readonly callId: string; readonly text: string; readonly isError: boolean };

export type CanonicalActiveContext =
  | { readonly kind: 'native-checkpoint'; readonly checkpointIndex: number }
  | { readonly kind: 'native-snapshot' | 'native-resume'; readonly messages: readonly CanonicalContextMessage[]; readonly omittedItems?: number };

export interface CanonicalSession {
  readonly sourceAgent: string;
  readonly sourceSessionId: string;
  readonly sourcePath: string;
  readonly sourceHash: string;
  readonly title: string;
  readonly originalCwd?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly turns: CanonicalTurn[];
  readonly compactions: CanonicalCompaction[];
  /** Adapter-verified continuation, independent of the observed archive. */
  readonly activeContext?: CanonicalActiveContext;
  readonly changedFiles: string[];
  readonly droppedThinkingCount: number;
  readonly droppedSystemInjections: number;
  readonly warnings: string[];
  readonly lineage?: SessionLineage;
  readonly parentSessionId?: string;
  readonly rootSessionId?: string;
  readonly relation?: SessionRelation;
  readonly agentLabel?: string;
}

export type CompileMode = 'resume-lite' | 'full-fidelity';

export interface ConversionManifest {
  readonly sourceAgent: string;
  readonly sourceSessionId: string;
  readonly sourceHash: string;
  readonly mode: CompileMode;
  readonly totalTurns: number;
  readonly retainedTurns: number;
  readonly droppedTurns: number;
  readonly retainedToolCalls: number;
  readonly summarizedToolCalls: number;
  readonly synthesizedToolResults: number;
  readonly droppedThinkingCount: number;
  readonly droppedSystemInjections: number;
  readonly redactedSecretsCount: number;
  readonly compactionsIncluded: number;
  readonly estimatedTokens: number;
  readonly tokenWarning?: string;
  readonly changedFiles: string[];
  readonly warnings: string[];
}

// Layer 2/3: DSH v4 Storage Contract Structural Types
export interface DshSessionHeader {
  readonly version: typeof DSH_SESSION_FORMAT_VERSION;
  readonly id: string;
  readonly createdAt: number;
  readonly cwd: string;
  readonly isSeeded: false;
  /** Required by DSH's v4 header contract; imported sessions are never delegated. */
  readonly delegationDepth: 0;
}

export type DshContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'tool-call'; readonly id: string; readonly name: string; readonly arguments: string };

export interface DshUserMessage {
  readonly id: string;
  readonly role: 'user';
  readonly content: readonly DshContentBlock[];
  readonly source: { readonly kind: 'user' } | { readonly kind: 'compact-checkpoint'; readonly compactionId: string }
    | { readonly kind: 'plugin:session-importer/restored-context' };
}

export interface DshAssistantMessage {
  readonly id: string;
  readonly role: 'assistant';
  readonly content: readonly DshContentBlock[];
  readonly source: {
    readonly kind: 'model';
    readonly provider: string;
    readonly model: string;
  };
}

export interface DshToolResultMessage {
  readonly id: string;
  readonly role: 'tool';
  readonly source: {
    readonly kind: 'tool';
    readonly callId: string;
  };
  readonly toolCallId: string;
  readonly content: readonly DshContentBlock[];
  readonly isError: boolean;
}

export type DshSurfaceReplace = { readonly op: 'replace'; readonly startSeq: number; readonly endSeq: number };
export type DshSurfaceOp = 'append' | DshSurfaceReplace;

export interface DshBaseEvent<T extends string, D> {
  readonly type: T;
  readonly seq: number;
  readonly time: number;
  readonly data: D;
  readonly ignorable?: true;
  readonly surfaceOp?: DshSurfaceOp;
}

export type DshProvenanceEvent = DshBaseEvent<
  'plugin:session-importer/provenance',
  {
    readonly sourceAgent: string;
    readonly sourceSessionId: string;
    readonly sourcePath: string;
    readonly sourceHash: string;
    readonly mode: CompileMode;
    readonly importedAt: number;
    readonly originalCwd?: string;
    readonly retainedTurns: number;
    readonly droppedTurns: number;
    readonly droppedThinkingCount: number;
    readonly droppedSystemInjections: number;
    readonly redactedSecretsCount: number;
    readonly contextProjection?: { readonly version: 1; readonly startSeq: number; readonly endSeq: number };
  }
> & { readonly ignorable: true; readonly surfaceOp?: never };

export type DshTurnStartEvent = DshBaseEvent<'turn/start', { readonly turn: number }> & { readonly surfaceOp?: never };
export type DshTurnEndEvent = DshBaseEvent<'turn/end', { readonly turn: number; readonly reason: { readonly kind: 'completed' } }> & { readonly surfaceOp?: never };
export type DshStepStartEvent = DshBaseEvent<'step/start', { readonly turn: number; readonly step: number }> & { readonly surfaceOp?: never };
export type DshStepEndEvent = DshBaseEvent<'step/end', { readonly turn: number; readonly step: number }> & { readonly surfaceOp?: never };
export type DshUserMessageEvent = DshBaseEvent<'user/message', DshUserMessage> & (
  { readonly surfaceOp: 'append'; readonly sourceEventSeqs?: never } |
  { readonly surfaceOp: DshSurfaceReplace; readonly sourceEventSeqs: readonly number[] }
);
export type DshSourceCheckpointEvent = DshBaseEvent<
  'plugin:session-importer/source-checkpoint',
  { readonly summary: string }
> & { readonly ignorable: true; readonly surfaceOp?: never };
export type DshAssistantMessageEvent = DshBaseEvent<
  'assistant/message',
  {
    readonly turn: number;
    readonly step: number;
    readonly message: DshAssistantMessage;
    readonly stream: readonly [];
  }
> & { readonly surfaceOp: 'append' };
export type DshToolCallEvent = DshBaseEvent<
  'tool/call',
  {
    readonly turn: number;
    readonly step: number;
    readonly callId: string;
    readonly name: string;
    readonly arguments: string;
  }
> & { readonly surfaceOp?: never };
export type DshToolResultEvent = DshBaseEvent<
  'tool/result',
  {
    readonly turn: number;
    readonly step: number;
    readonly message: DshToolResultMessage;
  }
> & { readonly surfaceOp: 'append' };

/**
 * Native session title. `messageSeqs` must cite earlier `user/message` events
 * whose `source.kind` is `"user"`; only a user-authored title may leave it empty.
 */
export type DshSessionTitleEvent = DshBaseEvent<
  'session/title',
  {
    readonly title: string;
    readonly messageSeqs: readonly number[];
    readonly source: {
      readonly kind: 'provider';
      readonly provider: string;
      readonly model: { readonly provider: string; readonly model: string };
    };
  }
> & { readonly surfaceOp?: never };

export type DshSessionEvent =
  | DshProvenanceEvent
  | DshSourceCheckpointEvent
  | DshSessionTitleEvent
  | DshTurnStartEvent
  | DshTurnEndEvent
  | DshStepStartEvent
  | DshStepEndEvent
  | DshUserMessageEvent
  | DshAssistantMessageEvent
  | DshToolCallEvent
  | DshToolResultEvent;
