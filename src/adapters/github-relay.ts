import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import {
  fail,
  type CanonicalSession,
  type DetectResult,
  type ExternalSessionRef,
  type ExternalSessionSummary,
  type ExternalWorkspace,
  type ProviderAdapter,
} from '../ir/types.ts';
import { catalogName } from '../catalog-title.ts';
import { deriveTitle } from '../ir/normalize.ts';
import type { RelayCanonicalDocument } from '../relay/format.ts';
import { isDirectory, resolveExistingRoots, walkFiles } from './utils.ts';
import { readSnapshot } from '../relay/snapshot-store.ts';
import { readRepositoryContract } from '../relay/repository-contract.ts';

function defaultRelayRoots(): string[] {
  const roots: string[] = [];
  if (process.env.DSH_RELAY_MIRROR_DIR) {
    roots.push(process.env.DSH_RELAY_MIRROR_DIR);
  }
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh');
  roots.push(join(dshHome, 'session-importer', 'relay-mirror'));
  return roots;
}

async function resolveSessionsDir(root: string): Promise<string | undefined> {
  const nested = join(root, 'sessions');
  if (await isDirectory(nested)) {
    return nested;
  }
  if (basename(root) === 'sessions' && (await isDirectory(root))) {
    return root;
  }
  return undefined;
}

async function readRelayDocument(filePath: string): Promise<RelayCanonicalDocument | undefined> {
  if (basename(filePath) === 'head.json') {
    let root = dirname(filePath);
    while (basename(root) !== 'sessions' && dirname(root) !== root) root = dirname(root);
    root = dirname(root);
    return readSnapshot(root, relative(root, dirname(filePath)));
  }
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<RelayCanonicalDocument>;
    if (!parsed || typeof parsed !== 'object' || !parsed.session || !Array.isArray(parsed.session.turns)) {
      return undefined;
    }
    return parsed as RelayCanonicalDocument;
  } catch {
    return undefined;
  }
}

/**
 * Read-only discovery of legacy project files and machine-scoped snapshots.
 * Each v2 project directory is a workspace, each lineage head a session.
 */
export class GitHubRepoAdapter implements ProviderAdapter {
  readonly id = 'github-relay';
  readonly displayName = 'GitHub Relay';
  readonly vendor = 'Git';
  readonly storageKind = 'json' as const;

  async detect(overrides?: string[]): Promise<DetectResult> {
    const candidates = [...(overrides ?? []), ...defaultRelayRoots()];
    const existing = await resolveExistingRoots(candidates);
    const validRoots: string[] = [];

    for (const root of existing) {
      if (!(await readRepositoryContract(root))) continue;
      const hasSessions = (await resolveSessionsDir(root)) !== undefined;
      const hasGit = await isDirectory(join(root, '.git'));
      if (hasSessions || hasGit) {
        validRoots.push(root);
      }
    }

    return {
      agentId: this.id,
      displayName: this.displayName,
      vendor: this.vendor,
      storageKind: this.storageKind,
      detected: validRoots.length > 0,
      roots: validRoots,
    };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const workspaces = new Map<string, ExternalWorkspace>();
    const seenHeads = new Set<string>();

    for (const root of roots) {
      const sessionsDir = await resolveSessionsDir(root);
      if (!sessionsDir) continue;

      let productEntries;
      try {
        productEntries = await readdir(sessionsDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const productEntry of productEntries) {
        if (!productEntry.isDirectory()) continue;
        const productName = productEntry.name;
        const productDir = join(sessionsDir, productName);

        let projectEntries;
        try {
          projectEntries = await readdir(productDir, { withFileTypes: true });
        } catch {
          continue;
        }

        for (const projectEntry of projectEntries) {
          if (!projectEntry.isDirectory()) continue;
          const projectKey = projectEntry.name;
          const projectDir = join(productDir, projectKey);

          let files: string[];
          try {
            files = (await readdir(projectDir)).filter((f) => f.endsWith('.canonical.json'));
          } catch {
            continue;
          }
          const heads = (await walkFiles(projectDir, name => name === 'head.json', 4))
            .filter(path => basename(dirname(path)) !== 'revisions' && !path.includes('/revisions/'));
          for (const head of heads) {
            if (seenHeads.has(head)) continue;
            const doc = await readRelayDocument(head);
            if (!doc) continue;
            seenHeads.add(head);
            // readSnapshot verified the canonical path, including device, agent,
            // project key and lineage. Never group by a display name or CWD.
            const key = doc.schemaVersion === 2 ? dirname(dirname(head)) : dirname(head);
            const previous = workspaces.get(key);
            const lastActiveAt = doc.session.updatedAt || doc.publishedAt;
            const sessionCount = (previous?.sessionCount ?? 0) + 1;
            if (previous && previous.lastActiveAt >= lastActiveAt) {
              workspaces.set(key, { ...previous, sessionCount });
              continue;
            }
            workspaces.set(key, {
              agentId: this.id, id: key, path: doc.session.originalCwd ?? key,
              displayName: `${doc.machine?.name ?? 'Machine'} / ${doc.product} / ${doc.projectName}`,
              projectName: doc.projectName, originalAgent: doc.product, machine: doc.machine?.name,
              sourceRoot: key, existsOnDisk: doc.session.originalCwd ? await isDirectory(doc.session.originalCwd) : false,
              sessionCount, lastActiveAt,
            });
          }
          if (files.length === 0 || workspaces.has(projectDir)) continue;

          let displayProjectName = projectKey.replace(/--[0-9a-f]{6}$/i, '') || projectKey;
          let displayProduct = productName;
          let sampleCwd: string | undefined;
          let machine: string | undefined;
          let lastActiveAt = 0;

          for (const file of files) {
            const fullPath = join(projectDir, file);
            try {
              const st = await stat(fullPath);
              if (st.mtimeMs > lastActiveAt) {
                lastActiveAt = Math.round(st.mtimeMs);
              }
              if (!sampleCwd) {
                const doc = await readRelayDocument(fullPath);
                if (doc) {
                  if (typeof doc.projectName === 'string' && doc.projectName) displayProjectName = doc.projectName;
                  if (typeof doc.product === 'string' && doc.product) displayProduct = doc.product;
                  // A legacy project can contain files published from different machines.
                  const publisher = doc.machine?.name ?? doc.publisherHost;
                  if (files.length === 1 && typeof publisher === 'string') machine = publisher;
                  if (doc.session.originalCwd) sampleCwd = doc.session.originalCwd;
                  const docTs = doc.session.updatedAt || doc.publishedAt || 0;
                  if (docTs > lastActiveAt) lastActiveAt = docTs;
                }
              }
            } catch {
              // skip unreadable file
            }
          }

          const wsPath = sampleCwd ?? `${displayProduct}/${displayProjectName}`;
          const existsOnDisk = sampleCwd ? await isDirectory(sampleCwd) : false;

          if (!workspaces.has(projectDir)) workspaces.set(projectDir, {
            agentId: this.id,
            id: projectDir,
            path: wsPath,
            displayName: `${displayProduct} / ${displayProjectName}`,
            projectName: displayProjectName,
            originalAgent: displayProduct,
            ...(machine ? { machine } : {}),
            sourceRoot: projectDir,
            existsOnDisk,
            sessionCount: files.length,
            lastActiveAt,
          });
        }
      }
    }

    return [...workspaces.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace): Promise<ExternalSessionSummary[]> {
    let files: string[];
    try {
      const entries = await readdir(workspace.sourceRoot);
      files = entries.includes('head.json') ? ['head.json'] : entries.filter((f) => f.endsWith('.canonical.json'));
      for (const file of await walkFiles(workspace.sourceRoot, name => name === 'head.json', 1)) {
        const rel = relative(workspace.sourceRoot, file);
        if (!files.includes(rel)) files.push(rel);
      }
    } catch {
      return [];
    }

    const summaries: ExternalSessionSummary[] = [];
    for (const file of files) {
      const fullPath = join(workspace.sourceRoot, file);
      try {
        const st = await stat(fullPath);
        const doc = await readRelayDocument(fullPath);
        if (!doc) continue;
        const sess = doc.session;
        summaries.push({
          agentId: this.id,
          sessionId: sess.sourceSessionId,
          sourcePath: fullPath,
          // This can prefill a new DSH workspace. The mirror holds snapshots
          // and legacy groups may include unrelated working directories.
          workspacePath: sess.originalCwd,
          title: catalogName(sess.title, sess.sourceSessionId)
            ?? catalogName(deriveTitle(sess.turns, ''), sess.sourceSessionId)
            ?? '未命名会话',
          createdAt: sess.createdAt || Math.round(st.birthtimeMs || st.mtimeMs),
          updatedAt: sess.updatedAt || doc.publishedAt || Math.round(st.mtimeMs),
          sizeBytes: st.size,
          estimatedTurns: sess.turns.length,
          machine: doc.machine?.name ?? doc.publisherHost,
          originalAgent: doc.product,
          lineage: doc.lineage,
          revisionHash: doc.revisionHash,
        });
      } catch {
        // skip unreadable file
      }
    }

    return summaries.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef): Promise<CanonicalSession> {
    const doc = await readRelayDocument(ref.sourcePath);
    if (!doc) {
      fail('invalid', `Invalid or unreadable GitHub Relay session file: "${ref.sourcePath}"`);
    }
    return {
      ...doc.session,
      sourcePath: ref.sourcePath,
      lineage: doc.lineage ?? doc.session.lineage,
    };
  }
}
