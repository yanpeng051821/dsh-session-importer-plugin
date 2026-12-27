import { mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fail, type CanonicalSession } from '../ir/types.ts';
import { computeContentHash } from '../ir/normalize.ts';
import { writeSnapshot } from './snapshot-store.ts';
import {
  buildSessionFileName,
  findExistingSessionFile,
  sanitizeSessionForRelay,
} from './format.ts';
import {
  checkGithubRepoPrivate,
  requireGithubPrivateRepo,
  commitAndPushFiles,
  detectGitRemoteOrigin,
  ensureMirrorRepo,
  withMirrorLock,
} from './git-ops.ts';
import { requireRepositoryContract, SESSION_REPOSITORY_FILE } from './repository-contract.ts';

export interface GitRelayPublishOptions {
  readonly remoteUrl: string;
  readonly mirrorDir: string;
  readonly requirePrivateCheck?: boolean;
  readonly maxToolResultChars?: number;
  readonly reviewedDocumentHash?: string;
  readonly publishedAt?: number;
  readonly machine?: { id: string; name: string };
  readonly repositoryId?: string;
  readonly expectedHeadHash?: string | null;
  readonly lineage?: import('../ir/types.ts').SessionLineage;
}

export interface GitRelayPublishResult {
  readonly repositoryId: string;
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

/**
 * Publishes immutable machine-scoped snapshots. The v1 layout remains available
 * for existing direct callers; host publication always supplies v2 identity.
 */
export class GitRelayPublisher {
  async publish(
    canonical: CanonicalSession,
    options: GitRelayPublishOptions,
  ): Promise<GitRelayPublishResult> {
    const remoteUrl = options.remoteUrl?.trim();
    if (!remoteUrl) {
      fail('invalid', 'Git relay remoteUrl is required');
    }
    if (!options.mirrorDir || !isAbsolute(options.mirrorDir)) {
      fail('invalid', `Git relay mirrorDir must be an absolute path, got "${String(options.mirrorDir)}"`);
    }

    const mirrorDir = resolve(options.mirrorDir);

    // Prepare and verify the reviewed snapshot before any repository writes.
    const repoRemote = canonical.originalCwd
      ? await detectGitRemoteOrigin(canonical.originalCwd)
      : undefined;
    const sanitized = sanitizeSessionForRelay(canonical, {
      repoRemote,
      maxToolResultChars: options.maxToolResultChars,
      publishedAt: options.publishedAt,
      machine: options.machine,
      lineage: options.lineage,
      repositoryId: options.repositoryId,
    });
    const doc = sanitized.document;
    if (options.reviewedDocumentHash && computeContentHash(JSON.stringify(doc)) !== options.reviewedDocumentHash) {
      fail('conflict', 'Publication content or workspace origin changed after preview; review again');
    }

    // 1. Enforce private repository gate for GitHub remotes (default enabled)
    if (options.requirePrivateCheck !== false) {
      await (doc.schemaVersion === 2 ? requireGithubPrivateRepo(remoteUrl) : checkGithubRepoPrivate(remoteUrl));
    }
    const declared = await requireRepositoryContract(mirrorDir);
    if (options.repositoryId && options.repositoryId !== declared.repositoryId) fail('forbidden', 'Preview was bound to another session archive');

    const archiveFields = {
      maxToolResultChars: options.maxToolResultChars, publishedAt: options.publishedAt,
      machine: options.machine, lineage: options.lineage, publisherHost: doc.publisherHost,
    };
    const document = sanitizeSessionForRelay(canonical, { ...archiveFields, repoRemote,
      repositoryId: declared.repositoryId }).document;
    return withMirrorLock(mirrorDir, async () => {
    await ensureMirrorRepo(remoteUrl, mirrorDir);
    const current = await requireRepositoryContract(mirrorDir);
    if (current.repositoryId !== declared.repositoryId) fail('conflict', 'Session archive identity changed during publication');
    const marker = SESSION_REPOSITORY_FILE;

    if (doc.schemaVersion === 2) {
      const snapshot = await writeSnapshot(mirrorDir, document, options.expectedHeadHash ?? null);
      const pushRes = await commitAndPushFiles(mirrorDir, [marker, snapshot.revisionPath, snapshot.headPath], `Share ${doc.product} revision ${document.revisionHash}`);
      return { product: doc.product, projectName: doc.projectName, projectKey: doc.projectKey, repoRemote: doc.repoRemote,
        relativePath: snapshot.revisionPath, absolutePath: join(mirrorDir, snapshot.revisionPath), updatedInPlace: false,
        ...pushRes, repositoryId: declared.repositoryId, redactedSecretsCount: sanitized.redactedSecretsCount, truncatedToolResultsCount: sanitized.truncatedToolResultsCount,
        revisionHash: document.revisionHash, previousRevisionHash: snapshot.previousRevisionHash, unchanged: snapshot.unchanged };
    }

    // Write the already verified snapshot, not a newly generated document.
    const projectDir = join(mirrorDir, 'sessions', doc.product, doc.projectKey);
    await mkdir(projectDir, { recursive: true });

    const existingFile = await findExistingSessionFile(projectDir, doc.session.sourceSessionId);
    const updatedInPlace = existingFile !== undefined;
    const targetFile =
      existingFile ??
      join(
        projectDir,
        buildSessionFileName(
          doc.session.createdAt,
          doc.session.title,
          doc.session.sourceSessionId,
        ),
      );

    await writeFile(targetFile, `${JSON.stringify(document, null, 2)}\n`, 'utf8');

    const relativePath = relative(mirrorDir, targetFile).replace(/\\/g, '/');
    const actionVerb = updatedInPlace ? 'Update' : 'Publish';
    const commitMessage = `${actionVerb} ${doc.product}/${doc.projectKey} session ${doc.session.sourceSessionId}`;

    // Commit & push
    const pushRes = await commitAndPushFiles(mirrorDir, [marker, relativePath], commitMessage);

    return {
      repositoryId: declared.repositoryId,
      product: doc.product,
      projectName: doc.projectName,
      projectKey: doc.projectKey,
      ...(doc.repoRemote ? { repoRemote: doc.repoRemote } : {}),
      relativePath,
      absolutePath: targetFile,
      updatedInPlace,
      committed: pushRes.committed,
      pushed: pushRes.pushed,
      commitSha: pushRes.commitSha,
      branch: pushRes.branch,
      redactedSecretsCount: sanitized.redactedSecretsCount,
      truncatedToolResultsCount: sanitized.truncatedToolResultsCount,
    };
    });
  }
}
