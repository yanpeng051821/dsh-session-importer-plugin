import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, join } from 'node:path';
import type {
  CanonicalCompaction,
  CanonicalSession,
  CanonicalStep,
  CanonicalToolCall,
  CanonicalTurn,
  SessionLineage,
} from '../ir/types.ts';
import { fail } from '../ir/types.ts';
import { computeContentHash, redactSecrets, redactToolArguments, redactToolCallId } from '../ir/normalize.ts';

export const RELAY_SCHEMA_VERSION = 1 as const;
export const DEFAULT_MAX_TOOL_RESULT_CHARS = 32_768;

export interface RelayCanonicalDocument {
  readonly schemaVersion: 1 | 2;
  readonly repositoryId?: string;
  readonly machine?: { readonly id: string; readonly name: string };
  readonly lineage?: SessionLineage;
  readonly revisionHash?: string;
  readonly publishedAt: number;
  readonly publisherHost: string;
  readonly product: string;
  readonly projectName: string;
  readonly projectKey: string;
  readonly repoRemote?: string;
  readonly redactedSecretsCount: number;
  readonly truncatedToolResultsCount: number;
  readonly session: CanonicalSession;
}

/**
 * Normalize a Git remote URL across SSH and HTTPS forms so different machines
 * pointing to the same repository hash to the exact same projectKey.
 * e.g. `git@github.com:Org/Repo.git` and `https://github.com/org/repo.git`
 * both normalize to `github.com/org/repo`.
 */
export function normalizeGitRemote(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';

  // SCP-like SSH syntax: git@host:owner/repo(.git)
  const scpMatch = trimmed.match(/^(?:[^@\s]+@)?([^:/\s]+):(.+)$/);
  if (scpMatch && !trimmed.includes('://')) {
    const host = scpMatch[1]!.toLowerCase();
    const path = scpMatch[2]!.replace(/^\/+/, '').replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase();
    return `${host}/${path}`;
  }

  try {
    const url = new URL(trimmed);
    const host = url.host.toLowerCase();
    const path = url.pathname.replace(/^\/+/, '').replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase();
    return `${host}/${path}`;
  } catch {
    return trimmed.replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase();
  }
}

/**
 * Convert an arbitrary string into a filesystem- and GitHub-safe slug.
 */
export function slugifySegment(input: string, maxLen = 40): string {
  const cleaned = input
    .normalize('NFKC')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-zA-Z0-9\u4e00-\u9fff-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase();

  if (!cleaned) return 'unnamed';
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).replace(/-$/, '') : cleaned;
}

/**
 * Compute a stable, human-readable project directory key: `<project-slug>--<6hex>`.
 * When `repoRemote` is available, hashes the normalized remote so two machines
 * with different local paths converge into the same project folder.
 */
export function computeProjectKey(
  projectName: string,
  repoRemote?: string,
  fallbackPath?: string,
): string {
  const slug = slugifySegment(projectName || 'workspace', 36);
  const hashBasis = repoRemote
    ? `git:${normalizeGitRemote(repoRemote)}`
    : `path:${(fallbackPath || projectName || 'workspace').trim()}`;
  const shortHash = createHash('sha256').update(hashBasis, 'utf8').digest('hex').slice(0, 6);
  return `${slug}--${shortHash}`;
}

export function deriveProjectName(originalCwd?: string, repoRemote?: string): string {
  if (repoRemote) {
    const normalized = normalizeGitRemote(repoRemote);
    const tail = normalized.split('/').filter(Boolean).at(-1);
    if (tail) return tail;
  }
  if (originalCwd) {
    const base = basename(originalCwd.replace(/\/+$/, ''));
    if (base) return base;
  }
  return 'default-project';
}

export function sanitizeSessionIdForFilename(sessionId: string): string {
  const safe = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/_+/g, '_').slice(0, 64);
  return safe || 'session';
}

/**
 * Build a readable, chronologically sortable, collision-free session filename:
 * `YYYY-MM-DD_<title-slug>__<safe-session-id>.canonical.json`
 */
export function buildSessionFileName(
  createdAt: number,
  title: string,
  sessionId: string,
): string {
  const date = new Date(Number.isFinite(createdAt) && createdAt > 0 ? createdAt : Date.now());
  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const titleSlug = slugifySegment(title || 'session', 40);
  const safeId = sanitizeSessionIdForFilename(sessionId);
  return `${yyyy}-${mm}-${dd}_${titleSlug}__${safeId}.canonical.json`;
}

/**
 * Look up an existing session file in `projectDir` matching `__<safeId>.canonical.json`
 * so re-publishing the same session updates it in place rather than creating duplicates.
 */
export async function findExistingSessionFile(
  projectDir: string,
  sessionId: string,
): Promise<string | undefined> {
  const suffix = `__${sanitizeSessionIdForFilename(sessionId)}.canonical.json`;
  try {
    const entries = await readdir(projectDir);
    const match = entries.find((name) => name.endsWith(suffix));
    return match ? join(projectDir, match) : undefined;
  } catch {
    return undefined;
  }
}

export interface SanitizeRelayOptions {
  readonly maxToolResultChars?: number;
  readonly repoRemote?: string;
  readonly publishedAt?: number;
  readonly publisherHost?: string;
  readonly repositoryId?: string;
  readonly machine?: { readonly id: string; readonly name: string };
  readonly lineage?: SessionLineage;
}

export interface SanitizedRelayOutput {
  readonly document: RelayCanonicalDocument;
  readonly redactedSecretsCount: number;
  readonly truncatedToolResultsCount: number;
}

export function localSessionLineage(canonical: CanonicalSession, machine: { id: string }): SessionLineage {
  return canonical.lineage ?? {
    id: computeContentHash(JSON.stringify([machine.id, canonical.sourceAgent, canonical.originalCwd ?? '', canonical.sourceSessionId])),
    originMachine: machine.id,
    originAgent: canonical.sourceAgent,
    originSessionId: canonical.sourceSessionId,
  };
}

export function relayRevisionHash(document: RelayCanonicalDocument): string {
  const { sourceHash: _sourceHash, sourcePath: _sourcePath, ...session } = document.session;
  return computeContentHash(JSON.stringify({ schemaVersion: document.schemaVersion, repositoryId: document.repositoryId, machine: document.machine,
    lineage: document.lineage, product: document.product, projectName: document.projectName,
    projectKey: document.projectKey, repoRemote: document.repoRemote, session }));
}

export function relaySessionDirectory(document: RelayCanonicalDocument): string {
  if (document.schemaVersion !== 2 || !document.machine || !document.lineage) fail('invalid', 'Shared snapshot requires machine and lineage identity');
  const segment = (value: string) => {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(value)) fail('invalid', 'Invalid sharing identity');
    return value;
  };
  return join('sessions', segment(document.machine.id), segment(document.product),
    `${slugifySegment(document.projectName, 36)}--${computeContentHash(document.projectKey).slice(0, 12)}`, segment(document.lineage.id));
}

/**
 * Mandatory pre-push sanitizer: redacts heuristic secrets across all text & tool
 * payloads and bounds oversized tool results so the Git relay stays clean and small.
 */
export function sanitizeSessionForRelay(
  canonical: CanonicalSession,
  options: SanitizeRelayOptions = {},
): SanitizedRelayOutput {
  const maxToolChars = options.maxToolResultChars ?? DEFAULT_MAX_TOOL_RESULT_CHARS;
  let redactedSecretsCount = 0;
  let truncatedToolResultsCount = 0;

  const cleanText = (input: string, sensitive?: true): string => {
    if (sensitive) {
      redactedSecretsCount += 1;
      return '[REDACTED]';
    }
    const res = redactSecrets(input);
    redactedSecretsCount += res.count;
    return res.text;
  };
  const cleanToolResult = (input: string) => {
    const text = cleanText(input);
    if (text.length <= maxToolChars) return text;
    truncatedToolResultsCount += 1;
    return `${text.slice(0, maxToolChars)}\n...[truncated ${text.length - maxToolChars} chars for Git relay]`;
  };

  const turns: CanonicalTurn[] = canonical.turns.map((turn) => ({
    ...turn,
    userText: cleanText(turn.userText),
    ...(turn.attachments ? { attachments: turn.attachments.map(a => ({ ...a,
      ...(a.text ? { text: cleanText(a.text) } : {}), ...(a.path ? { path: cleanText(a.path) } : {}),
      ...(a.name ? { name: cleanText(a.name) } : {}),
    })) } : {}),
    steps: turn.steps.map<CanonicalStep>((step) => ({
      ...step,
      assistantText: cleanText(step.assistantText),
      toolCalls: step.toolCalls.map<CanonicalToolCall>((tc) => ({
        ...tc,
        callId: redactToolCallId(tc.callId, cleanText),
        name: cleanText(tc.name),
        argumentsJson: redactToolArguments(tc.argumentsJson, cleanText),
        resultText: tc.resultText !== undefined ? cleanToolResult(tc.resultText) : undefined,
      })),
    })),
  }));

  const compactions: CanonicalCompaction[] = canonical.compactions.map((c) => ({
    ...c,
    summaryText: cleanText(c.summaryText),
  }));

  const title = cleanText(canonical.title);
  const product = slugifySegment(canonical.sourceAgent || 'unknown-agent', 32);
  const repoRemote = options.repoRemote ? normalizeGitRemote(options.repoRemote) : undefined;
  const projectName = deriveProjectName(canonical.originalCwd, repoRemote);
  const projectKey = computeProjectKey(projectName, repoRemote, canonical.originalCwd);

  const sanitizedSession: CanonicalSession = {
    ...canonical,
    title,
    turns,
    compactions,
    ...(canonical.activeContext?.kind === 'native-snapshot' || canonical.activeContext?.kind === 'native-resume' ? {
      activeContext: {
        kind: canonical.activeContext.kind,
        ...(canonical.activeContext.omittedItems ? { omittedItems: canonical.activeContext.omittedItems } : {}),
        messages: canonical.activeContext.messages.map(message => {
          if (message.role === 'user') return { role: 'user', text: cleanText(message.text) };
          if (message.role === 'tool') return {
            role: 'tool', callId: redactToolCallId(message.callId, cleanText), text: cleanToolResult(message.text), isError: message.isError,
          };
          return {
            role: 'assistant', text: cleanText(message.text),
            ...(message.calls ? { calls: message.calls.map(call => ({
              callId: redactToolCallId(call.callId, cleanText), name: cleanText(call.name), argumentsJson: redactToolArguments(call.argumentsJson, cleanText),
            })) } : {}),
          };
        }),
      },
    } : {}),
    sourcePath: '[local-source]',
    originalCwd: canonical.originalCwd ? cleanText(canonical.originalCwd) : undefined,
    changedFiles: canonical.changedFiles.map(text => cleanText(text)),
    warnings: canonical.warnings.map(text => cleanText(text)),
  };
  const lineage = options.lineage ?? (options.machine ? localSessionLineage(canonical, options.machine) : canonical.lineage);

  const document: RelayCanonicalDocument = {
    schemaVersion: options.machine ? 2 : RELAY_SCHEMA_VERSION,
    ...(options.repositoryId ? { repositoryId: options.repositoryId } : {}),
    ...(options.machine ? { machine: options.machine } : {}),
    ...(lineage ? { lineage } : {}),
    publishedAt: options.publishedAt ?? Date.now(),
    publisherHost: options.publisherHost ?? options.machine?.name ?? hostname(),
    product,
    projectName,
    projectKey,
    ...(repoRemote ? { repoRemote } : {}),
    redactedSecretsCount,
    truncatedToolResultsCount,
    session: sanitizedSession,
  };

  const revisionHash = relayRevisionHash(document);
  const finalDocument = { ...document, revisionHash, session: { ...sanitizedSession, sourceHash: revisionHash } };

  return {
    document: finalDocument,
    redactedSecretsCount,
    truncatedToolResultsCount,
  };
}
