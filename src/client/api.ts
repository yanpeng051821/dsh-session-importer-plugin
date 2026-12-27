import type {
  CompileMode,
  DetectResult,
  ExternalSessionRef,
  ExternalSessionSummary,
  ExternalWorkspace,
  LocalIndexResponse,
} from '../ir/types.ts';
import type { ImportRecord } from '../index-db.ts';
import type { RelayCanonicalDocument } from '../relay/format.ts';
import type { ImportResult, PreviewResponse, publicManifest } from '../importer.ts';

export interface DshWorkspaceSummary {
  readonly id: string;
  readonly path: string;
  readonly title: string;
  readonly sessionCount: number;
}

export interface SessionListItem extends ExternalSessionSummary {
  readonly importedDshSessionId: string | null;
  readonly importedWorkspaceId: string | null;
  readonly importedAt: number | null;
}

export interface ProvidersApiResponse {
  readonly providers: DetectResult[];
  readonly customRoots: Array<{
    readonly id: string;
    readonly agentId: string;
    readonly path: string;
    readonly addedAt: number;
  }>;
}

export interface WorkspacesApiResponse {
  readonly agentId: string;
  readonly roots: string[];
  readonly workspaces: ExternalWorkspace[];
  readonly dshWorkspaces: DshWorkspaceSummary[];
}

export interface SessionsApiResponse {
  readonly agentId: string;
  readonly workspace: ExternalWorkspace;
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
  readonly sessions: SessionListItem[];
}

export type PreviewApiResponse = PreviewResponse;

export function toExternalSessionRef({ agentId, sessionId, sourcePath, workspacePath, sourceProfile, sourceSetId }: ExternalSessionRef): ExternalSessionRef {
  return { agentId, sessionId, sourcePath, workspacePath, sourceProfile, sourceSetId };
}

export type ImportApiResponse = Omit<ImportResult, 'record'>;

export type ImportHistoryRecord = Omit<ImportRecord, 'manifest'> & {
  readonly displayTitle?: string;
  readonly manifest: ReturnType<typeof publicManifest<ImportRecord['manifest']>>;
};

export interface RelayConfig {
  readonly remoteUrl: string;
  readonly mirrorDir: string;
  readonly requirePrivateCheck: boolean;
  readonly repositoryId: string;
  readonly declaredAt: number | null;
  readonly updatedAt: number;
}

export interface RelayConfigApiResponse {
  readonly config: RelayConfig | null;
  readonly defaultMirrorDir: string;
  readonly defaultRepositoryName?: string;
  readonly contractFile?: string;
}

export interface RelaySaveApiResponse {
  readonly config: RelayConfig;
  readonly sync: {
    readonly cloned: boolean;
    readonly updated: boolean;
    readonly emptyRemote: boolean;
    readonly branch: string;
    readonly repositoryId?: string;
    readonly declaredAt?: number;
  };
}

export interface RelayPublishApiResponse {
  readonly product: string;
  readonly projectName: string;
  readonly projectKey: string;
  readonly repoRemote?: string;
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly updatedInPlace: boolean;
  readonly committed: boolean;
  readonly pushed: boolean;
  readonly commitSha?: string;
  readonly branch: string;
  readonly redactedSecretsCount: number;
  readonly truncatedToolResultsCount: number;
  readonly revisionHash?: string;
  readonly previousRevisionHash?: string | null;
  readonly unchanged?: boolean;
}

export async function apiRequest<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const url = new URL(`api/session-importer/${path}`, document.baseURI);
  const response = await fetch(
    url,
    body === undefined
      ? { credentials: 'same-origin', signal }
      : {
          method: 'POST',
          keepalive: path === 'github/login' && (body as { action?: string })?.action === 'cancel',
          credentials: 'same-origin',
          signal,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
  );
  const data = (await response.json()) as T & { error?: { code?: string; message?: string } };
  if (!response.ok) {
    const err = new Error(data.error?.message ?? `HTTP ${response.status}`) as Error & { code?: string };
    err.code = data.error?.code;
    throw err;
  }
  return data;
}

export interface DeleteImportedSessionResponse {
  readonly dshSessionId: string;
  readonly removedDir: boolean;
  readonly detached: boolean;
  readonly ledgerRows: number;
}

/** Deletes an imported DSH session (registry + storage + ledger). Sources stay untouched. */
export const deleteImportedSession = (dshSessionId: string) =>
  apiRequest<DeleteImportedSessionResponse>('sessions/delete', { dshSessionId });

export interface SourceOption {
  agentId: string;
  displayName: string;
  vendor: string;
  mode: 'auto' | 'path' | 'office';
}
export interface SourceOptions {
  sources: SourceOption[];
  customRoots: ProvidersApiResponse['customRoots'];
}

export const fetchSourceOptions = (signal: AbortSignal) =>
  apiRequest<SourceOptions>('source-options', undefined, signal);

export const fetchProviders = () => apiRequest<ProvidersApiResponse>('providers');

export const PROJECT_PAGE_SIZE = 10;
export const SESSION_PAGE_SIZE = 12;

export interface LocalFilters {
  projectPage: number;
  agent: string;
  projectId: string;
  query: string;
  page: number;
}

export const fetchLocalIndex = (filter: LocalFilters, refresh: boolean, signal: AbortSignal) => {
  const params = new URLSearchParams({
    directory: '1',
    projectPage: String(filter.projectPage),
    projectPageSize: String(PROJECT_PAGE_SIZE),
    page: String(filter.page),
    pageSize: String(SESSION_PAGE_SIZE),
    children: 'roots',
  });
  if (!filter.query.trim() && !filter.projectId) params.set('summary', '1');
  if (filter.agent) params.set('agent', filter.agent);
  if (filter.projectId) params.set('projectId', filter.projectId);
  if (filter.query.trim()) params.set('q', filter.query.trim());
  if (refresh) params.set('refresh', '1');
  return apiRequest<LocalIndexResponse>(`local-index?${params}`, undefined, signal);
};

export const fetchWorkspaces = (agentId: string) =>
  apiRequest<WorkspacesApiResponse>(`workspaces?agent=${encodeURIComponent(agentId)}`);
export const fetchTargets = () => apiRequest<Pick<WorkspacesApiResponse, 'dshWorkspaces'>>('targets');

export const fetchSessions = (agentId: string, workspaceId: string, query = '', page = 1) => {
  const params = new URLSearchParams({ agent: agentId, workspaceId, page: String(page), pageSize: String(SESSION_PAGE_SIZE), children: 'roots' });
  if (query.trim()) params.set('q', query.trim());
  return apiRequest<SessionsApiResponse>(`sessions?${params.toString()}`);
};

export const previewImport = (
  ref: ExternalSessionRef,
  mode: CompileMode,
  redactSecrets: boolean,
  signal?: AbortSignal,
) => apiRequest<PreviewApiResponse>('preview', { ref, mode, redactSecrets }, signal);

export const executeImport = (payload: {
  ref?: ExternalSessionRef;
  refs?: ExternalSessionRef[];
  target:
    | { kind: 'existing-workspace'; workspaceId: string }
    | { kind: 'new-workspace'; targetDir: string; title?: string };
  mode: CompileMode;
  redactSecrets: boolean;
  conflictStrategy: 'skip' | 'fork';
  requestId: string;
  expectedSourceHash?: string;
  expectedResumeBudgetTokens?: number;
  expectedActiveContext?: Pick<PreviewApiResponse['manifest']['activeContext'], 'kind' | 'budgetTokens' | 'excerptFrom'>;
}) => apiRequest<ImportApiResponse | { batch: true; results: Array<{ ok: boolean; error?: string; result?: ImportApiResponse }> }>('import', payload);

export const updateCustomRoot = (action: 'add' | 'remove', agentId: string, path: string) =>
  apiRequest<{ action: string; customRoots: ProvidersApiResponse['customRoots'] }>('custom-roots', {
    action,
    agentId,
    path,
  });

export const fetchRelayConfig = () => apiRequest<RelayConfigApiResponse>('relay/config');

export interface RelayConnectionTest {
  testToken: string;
  expiresAt: number;
  login: string;
  repoSlug: string;
  repositoryId: string;
}

export const testRelayConnection = (remoteUrl: string, mirrorDir: string, login: string, signal: AbortSignal) =>
  apiRequest<RelayConnectionTest>('relay/test', { remoteUrl, mirrorDir, login }, signal);

export const saveRelayConfig = (payload: {
  testToken: string;
  remoteUrl: string;
  mirrorDir?: string;
  requirePrivateCheck?: boolean;
}) => apiRequest<RelaySaveApiResponse>('relay/config', payload);

export interface RelayPreviewResponse {
  confirmationToken: string; remoteUrl: string; repositoryId: string; document: RelayCanonicalDocument;
  redactedSecretsCount: number; truncatedToolResultsCount: number;
  relativePath: string;
  expectedHeadHash: string | null;
  mode: 'snapshot' | 'fork';
}

export const previewRelayPublication = (ref: ExternalSessionRef, mode: 'snapshot' | 'fork' = 'snapshot') => apiRequest<RelayPreviewResponse>('relay/preview', {ref,mode});
export const publishSessionToRelay = (ref: ExternalSessionRef, confirmationToken: string) =>
  apiRequest<RelayPublishApiResponse>('relay/publish', { ref, confirmationToken });

export const fetchMachine = () => apiRequest<{ id: string; name: string }>('machine');
export const saveMachineName = (name: string) => apiRequest<{ id: string; name: string }>('machine', { name });
export const fetchImports = (query = '', page = 1, pageSize = 12, signal?: AbortSignal) => {
  const params = new URLSearchParams({ q: query, page: String(page), pageSize: String(pageSize) });
  return apiRequest<{ records: ImportHistoryRecord[]; page: number; pageSize: number; total: number }>(
    `imports?${params}`, undefined, signal,
  );
};
export const syncRelay = () => apiRequest<RelaySaveApiResponse['sync']>('relay/sync', {});
export type GithubStatus = { state: 'ready'; login: string } | { state: 'missing' | 'signed-out' | 'unavailable' };
export type GithubLogin = { state: 'waiting'; code?: string } | { state: 'done' | 'failed' | 'expired' | 'cancelled' | 'missing' };
export const fetchGithubStatus = (signal?: AbortSignal) => apiRequest<GithubStatus>('github/status', undefined, signal);
export const githubLogin = (action: 'start' | 'poll' | 'cancel', id: string) =>
  apiRequest<GithubLogin>('github/login', { action, id });
export const fetchGithubAccount = () => apiRequest<{ login: string }>('github/account');
export interface RepositoryPreview { confirmationToken: string; repoSlug: string; visibility: 'private'; mirrorDir: string }
export interface RepositoryCandidate { repoSlug: string; remoteUrl: string; name: string; isPrivate: boolean; marker: boolean; repositoryId?: string }
export interface ArchiveSessionStatus {
  readonly ref: ExternalSessionRef;
  readonly title: string;
  readonly agentId: string;
  readonly agentLabel: string;
  readonly sourceHash: string;
  readonly updatedAt: number;
  readonly relativePath: string;
  readonly state: 'new' | 'changed' | 'unchanged' | 'unavailable';
  readonly publishedHash?: string;
}
export interface ArchiveStatus {
  readonly machine: { readonly id: string; readonly name: string };
  readonly repositoryId: string;
  readonly remoteUrl: string;
  readonly mirrorDir: string;
  readonly agents: Array<{ readonly agentId: string; readonly displayName: string; readonly total: number; readonly published: number; readonly changed: number; readonly missing: number }>;
  readonly sessions: ArchiveSessionStatus[];
}
export interface ArchivePlan extends Omit<ArchiveStatus, 'remoteUrl' | 'mirrorDir' | 'agents'> {
  readonly agents: string[];
  readonly token: string;
  readonly expiresAt: number;
  readonly preview: Array<{
    readonly agentId: string;
    readonly sessionId: string;
    readonly title: string;
    readonly state: 'new' | 'changed' | 'unchanged' | 'unavailable';
    readonly revisionHash?: string;
    readonly relativePath: string;
    readonly redactedSecretsCount: number;
    readonly truncatedToolResultsCount: number;
    readonly changedFileCount: number;
  }>;
}
export const fetchArchiveStatus = (agents: string[] = []) =>
  apiRequest<ArchiveStatus>(`archive/status${agents.length ? `?agents=${encodeURIComponent(agents.join(','))}` : ''}`);
export const previewArchiveUpdate = (agents: string[] = []) => apiRequest<ArchivePlan>('archive/preview', { agents });
export const publishArchiveUpdate = (confirmationToken: string) =>
  apiRequest<{ repositoryId: string; machine: { id: string; name: string }; published: number; unchanged: number; skipped: number; branch: string; committed: boolean; pushed: boolean }>('archive/publish', { confirmationToken });
export const fetchGithubRepositories = (signal?: AbortSignal) => apiRequest<{ repositories: RepositoryCandidate[]; account: string }>('github/repositories', undefined, signal);
export const previewRepository = (name: string, mirrorDir?: string) => apiRequest<RepositoryPreview>('github/repository/preview', { name, mirrorDir });
export const createRepository = (confirmationToken: string) => apiRequest<{ remoteUrl: string; mirrorDir: string; repoSlug: string }>('github/repository/create', { confirmationToken });
