import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CanonicalSession, ExternalSessionRef, SessionLineage } from '../ir/types.ts';
import { AdapterRegistry } from '../adapters/registry.ts';
import { LocalSessionIndex } from '../local-index.ts';
import { readRelayHead, writeSnapshot } from './snapshot-store.ts';
import { localSessionLineage, relaySessionDirectory, sanitizeSessionForRelay } from './format.ts';
import { commitAndPushFiles, ensureMirrorRepo, requireGithubPrivateRepo, withMirrorLock } from './git-ops.ts';
import { parseGithubRepoSlug } from './git-ops.ts';
import { requireRepositoryContract, SESSION_REPOSITORY_FILE } from './repository-contract.ts';
import { fail } from '../ir/types.ts';

export interface MachineArchiveStatus {
  readonly machine: { readonly id: string; readonly name: string };
  readonly repositoryId: string;
  readonly remoteUrl: string;
  readonly mirrorDir: string;
  readonly agents: Array<{
    readonly agentId: string;
    readonly displayName: string;
    readonly total: number;
    readonly published: number;
    readonly changed: number;
    readonly missing: number;
  }>;
  readonly sessions: Array<{
    readonly ref: ExternalSessionRef;
    readonly title: string;
    readonly agentId: string;
    readonly agentLabel: string;
    readonly sourceHash: string;
    readonly updatedAt: number;
    readonly relativePath: string;
    readonly state: 'new' | 'changed' | 'unchanged' | 'unavailable';
    readonly publishedHash?: string;
  }>;
}

export interface MachineArchivePlan {
  readonly repositoryId: string;
  readonly machine: { readonly id: string; readonly name: string };
  readonly agents: string[];
  readonly sessions: MachineArchiveStatus['sessions'];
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

interface PreviewedPublication {
  readonly selectionId?: string;
  readonly ref: ExternalSessionRef;
  readonly lineage: SessionLineage;
  readonly publishedAt: number;
  readonly publisherHost: string;
  readonly repositoryId: string;
  readonly relativePath: string;
  readonly document: ReturnType<typeof sanitizeSessionForRelay>['document'];
  readonly redactedSecretsCount: number;
  readonly truncatedToolResultsCount: number;
  readonly expectedHeadHash: string | null;
}

interface RegistryLookup {
  getRelayConfig(): { remoteUrl: string; mirrorDir: string; repositoryId: string } | undefined;
  getMachine(): { id: string; name: string };
}

function stableArchiveProjection(value: unknown): string {
  const doc = value as Record<string, unknown>;
  const session = (doc?.session ?? {}) as Record<string, unknown>;
  const { publishedAt: _publishedAt, sourcePath: _sourcePath, sourceHash: _sourceHash,
    revisionHash: _revisionHash, ...stableSession } = session;
  const { publishedAt: _docPublishedAt, revisionHash: _docRevisionHash, session: _docSession, ...stableDocument } = doc ?? {};
  return JSON.stringify({ ...stableDocument, session: stableSession });
}

type SessionRow = Awaited<ReturnType<LocalSessionIndex['query']>>['sessions'][number];

function refFromRow(row: SessionRow): ExternalSessionRef {
  return { agentId: row.agentId, sessionId: row.sessionId, sourcePath: row.sourcePath,
    workspacePath: row.workspacePath, sourceProfile: row.sourceProfile, sourceSetId: row.sourceSetId };
}

export class MachineArchiveService {
  private readonly plans = new Map<string, { plan: MachineArchivePlan; publications: PreviewedPublication[] }>();
  private readonly registry: AdapterRegistry;
  private readonly localIndex: LocalSessionIndex;
  private readonly indexDb: RegistryLookup;
  private readonly requireSelectedFile?: (ref: ExternalSessionRef, expectedId?: string) => string | undefined;

  constructor(
    registry: AdapterRegistry,
    localIndex: LocalSessionIndex,
    indexDb: RegistryLookup,
    requireSelectedFile?: (ref: ExternalSessionRef, expectedId?: string) => string | undefined,
  ) {
    this.registry = registry;
    this.localIndex = localIndex;
    this.indexDb = indexDb;
    this.requireSelectedFile = requireSelectedFile;
  }

  async status(agentIds: string[] = []): Promise<MachineArchiveStatus> {
    const config = this.indexDb.getRelayConfig();
    if (!config?.repositoryId) fail('invalid', 'Configure a declared session archive first');
    const contract = await requireRepositoryContract(config.mirrorDir);
    if (contract.repositoryId !== config.repositoryId) fail('conflict', 'Session archive identity changed; reconnect the repository');
    const machine = this.indexDb.getMachine();
    const allowed = agentIds.length ? new Set(agentIds) : undefined;
    const snapshot = await this.localIndex.snapshot();
    const rows = snapshot.sessions.filter(row => !allowed || allowed.has(row.agentId));
    const sessions: MachineArchiveStatus['sessions'] = [];
    for (const row of rows) {
      const adapter = this.registry.get(row.agentId);
      if (!adapter || !row.bodyAvailable || !row.sourcePath) {
        sessions.push({ ref: refFromRow(row), title: row.title, agentId: row.agentId,
          agentLabel: snapshot.providers.find(p => p.agentId === row.agentId)?.displayName ?? row.agentId,
          sourceHash: '', updatedAt: row.updatedAt, relativePath: '', state: 'unavailable' });
        continue;
      }
      let canonical: CanonicalSession;
      this.requireSelectedFile?.(row);
      try { canonical = await adapter.readSession(refFromRow(row)); }
      catch { sessions.push({ ref: refFromRow(row), title: row.title, agentId: row.agentId,
        agentLabel: snapshot.providers.find(p => p.agentId === row.agentId)?.displayName ?? row.agentId,
        sourceHash: '', updatedAt: row.updatedAt, relativePath: '', state: 'unavailable' }); continue; }
      const lineage = localSessionLineage(canonical, machine);
      const stablePlaceholder = sanitizeSessionForRelay(canonical, { machine, lineage,
        repositoryId: contract.repositoryId, publishedAt: row.updatedAt,
        publisherHost: machine.name }).document;
      const directory = relaySessionDirectory(stablePlaceholder);
      const head = await readRelayHead(config.mirrorDir, directory);
      let state: 'new' | 'changed' | 'unchanged' = !head ? 'new' : 'changed';
      if (head) {
        try {
          const stored = JSON.parse(await readFile(join(config.mirrorDir, directory,
            'revisions', `${head.revisionHash}.canonical.json`), 'utf8')) as unknown;
          if (stableArchiveProjection(stored) === stableArchiveProjection(stablePlaceholder)) state = 'unchanged';
        } catch { /* missing revision remains changed */ }
      }
      sessions.push({ ref: refFromRow(row), title: row.title, agentId: row.agentId,
        agentLabel: snapshot.providers.find(p => p.agentId === row.agentId)?.displayName ?? row.agentId,
        sourceHash: canonical.sourceHash, updatedAt: row.updatedAt,
        relativePath: join(directory, 'head.json'),
        state, ...(head ? { publishedHash: head.revisionHash } : {}) });
    }
    const agents = snapshot.providers.filter(p => !allowed || allowed.has(p.agentId)).map(provider => {
      const scoped = sessions.filter(s => s.agentId === provider.agentId);
      return { agentId: provider.agentId, displayName: provider.displayName, total: scoped.length,
        published: scoped.filter(s => s.state === 'unchanged').length,
        changed: scoped.filter(s => s.state === 'new' || s.state === 'changed').length,
        missing: scoped.filter(s => s.state === 'unavailable').length };
    });
    return { machine, repositoryId: contract.repositoryId, remoteUrl: config.remoteUrl,
      mirrorDir: config.mirrorDir, agents, sessions };
  }

  async preview(agentIds: string[] = []): Promise<MachineArchivePlan> {
    const status = await this.status(agentIds);
    const config = this.indexDb.getRelayConfig();
    if (!config) fail('invalid', 'Configure a declared session archive first');
    const contract = await requireRepositoryContract(config.mirrorDir);
    const selected = status.sessions.filter(s => s.state === 'new' || s.state === 'changed');
    const publications: PreviewedPublication[] = [];
    for (const row of selected) {
      const adapter = this.registry.get(row.ref.agentId);
      if (!adapter) continue;
      const selectionId = this.requireSelectedFile?.(row.ref);
      const canonical = await adapter.readSession(row.ref);
      const lineage = localSessionLineage(canonical, status.machine);
      const publishedAt = Math.max(Date.now(), row.updatedAt + 1);
      const sanitized = sanitizeSessionForRelay(canonical, { machine: status.machine,
        lineage, repositoryId: contract.repositoryId, publishedAt, publisherHost: status.machine.name });
      const head = await readRelayHead(config.mirrorDir, relaySessionDirectory(sanitized.document));
      publications.push({ selectionId, ref: row.ref, lineage, publishedAt, publisherHost: status.machine.name,
        repositoryId: contract.repositoryId,
        relativePath: join(relaySessionDirectory(sanitized.document), 'revisions', `${sanitized.document.revisionHash}.canonical.json`),
        document: sanitized.document, redactedSecretsCount: sanitized.redactedSecretsCount,
        truncatedToolResultsCount: sanitized.truncatedToolResultsCount,
        expectedHeadHash: head?.revisionHash ?? null });
    }
    for (const [key, value] of this.plans) if (value.plan.expiresAt < Date.now()) this.plans.delete(key);
    if (this.plans.size >= 10) fail('conflict', 'Too many pending archive plans');
    const token = randomUUID();
    const plan: MachineArchivePlan = { repositoryId: contract.repositoryId, machine: status.machine,
      agents: status.agents.map(agent => agent.agentId), sessions: status.sessions, token,
      expiresAt: Date.now() + 10 * 60 * 1000,
      preview: publications.map(item => ({ agentId: item.ref.agentId, sessionId: item.ref.sessionId,
        title: status.sessions.find(session => session.ref.sessionId === item.ref.sessionId && session.ref.sourcePath === item.ref.sourcePath)?.title ?? item.ref.sessionId,
        state: status.sessions.find(session => session.ref.sessionId === item.ref.sessionId && session.ref.sourcePath === item.ref.sourcePath)?.state ?? 'changed',
        revisionHash: item.document.revisionHash, relativePath: item.relativePath,
        redactedSecretsCount: item.redactedSecretsCount,
        truncatedToolResultsCount: item.truncatedToolResultsCount,
        changedFileCount: item.document.session.changedFiles.length })) };
    this.plans.set(token, { plan, publications });
    return plan;
  }

  async publish(token: string) {
    const entry = this.plans.get(token);
    if (!entry || entry.plan.expiresAt < Date.now()) fail('forbidden', 'Preview and explicitly confirm the machine archive plan first');
    this.plans.delete(token);
    // Recheck the whole batch before contacting the repository, including when
    // another DSH window removed a file from the shared local registry.
    for (const { ref, selectionId } of entry.publications) this.requireSelectedFile?.(ref, selectionId);
    const config = this.indexDb.getRelayConfig();
    if (!config) fail('invalid', 'Configure a declared session archive first');
    const contract = await requireRepositoryContract(config.mirrorDir);
    if (contract.repositoryId !== entry.plan.repositoryId) fail('conflict', 'Session archive identity changed; preview again');
    if (parseGithubRepoSlug(config.remoteUrl)) await requireGithubPrivateRepo(config.remoteUrl);
    return withMirrorLock(config.mirrorDir, async () => {
      await ensureMirrorRepo(config.remoteUrl, config.mirrorDir);
      const current = await requireRepositoryContract(config.mirrorDir);
      if (current.repositoryId !== contract.repositoryId) fail('conflict', 'Session archive identity changed during publication');
      const written: string[] = [];
      const results: Array<{ sessionId: string; agentId: string; revisionHash: string; state: 'published' | 'unchanged' | 'skipped' }> = [];
      for (const previewed of entry.publications) {
        const adapter = this.registry.get(previewed.ref.agentId);
        if (!adapter) { results.push({ sessionId: previewed.ref.sessionId, agentId: previewed.ref.agentId, revisionHash: '', state: 'skipped' }); continue; }
        this.requireSelectedFile?.(previewed.ref, previewed.selectionId);
        const canonical = await adapter.readSession(previewed.ref);
        const recreated = sanitizeSessionForRelay(canonical, { machine: entry.plan.machine,
          lineage: previewed.lineage, repositoryId: previewed.repositoryId,
          publishedAt: previewed.publishedAt, publisherHost: previewed.publisherHost }).document;
        if (JSON.stringify(recreated) !== JSON.stringify(previewed.document)) {
          results.push({ sessionId: previewed.ref.sessionId, agentId: previewed.ref.agentId, revisionHash: '', state: 'skipped' }); continue;
        }
        const directory = relaySessionDirectory(recreated);
        const head = await readRelayHead(config.mirrorDir, directory);
        if ((head?.revisionHash ?? null) !== previewed.expectedHeadHash) {
          results.push({ sessionId: previewed.ref.sessionId, agentId: previewed.ref.agentId, revisionHash: '', state: 'skipped' }); continue;
        }
        if (head?.revisionHash === recreated.revisionHash) {
          results.push({ sessionId: previewed.ref.sessionId, agentId: previewed.ref.agentId, revisionHash: recreated.revisionHash!, state: 'unchanged' }); continue;
        }
        this.requireSelectedFile?.(previewed.ref, previewed.selectionId);
        const snapshot = await writeSnapshot(config.mirrorDir, recreated, previewed.expectedHeadHash);
        written.push(snapshot.revisionPath, snapshot.headPath);
        results.push({ sessionId: previewed.ref.sessionId, agentId: previewed.ref.agentId, revisionHash: recreated.revisionHash!, state: 'published' });
      }
      for (const { ref, selectionId } of entry.publications) this.requireSelectedFile?.(ref, selectionId);
      const paths = [SESSION_REPOSITORY_FILE, ...new Set(written)];
      const push = written.length ? await commitAndPushFiles(config.mirrorDir, paths,
        `Sync ${entry.plan.machine.name} agent sessions ${new Date().toISOString().slice(0, 10)}`) : { committed: false, pushed: false, branch: 'main' };
      return { repositoryId: contract.repositoryId, machine: entry.plan.machine,
        published: results.filter(r => r.state === 'published').length,
        unchanged: results.filter(r => r.state === 'unchanged').length,
        skipped: results.filter(r => r.state === 'skipped').length,
        results, ...push };
    });
  }
}
