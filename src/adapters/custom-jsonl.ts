import { stat } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import type {
  CanonicalSession,
  CanonicalStep,
  CanonicalTurn,
  DetectResult,
  ExternalSessionRef,
  ExternalSessionSummary,
  ExternalWorkspace,
  ProviderAdapter,
} from '../ir/types.ts';
import {
  computeFileHash,
  deriveTitle,
  flattenContentBlocks,
  normalizeTimestamp,
  titleCandidateFromUserText,
} from '../ir/normalize.ts';
import {
  isDirectory,
  isFile,
  readHeadLines,
  readJsonlFile,
  resolveExistingRoots,
  walkFiles,
  workspaceDisplayName,
} from './utils.ts';

/**
 * Fallback adapter for user-specified directories or files containing generic JSONL transcripts.
 */
export class CustomJsonlAdapter implements ProviderAdapter {
  readonly id = 'custom-jsonl';
  readonly displayName = 'Custom JSONL';
  readonly vendor = 'Local';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'export-only' as const;
  readonly formatNote = 'User-selected generic role/content JSONL; this is not automatic native compatibility for an unknown Agent.';

  async detect(overrides?: string[]): Promise<DetectResult> {
    const roots = await resolveExistingRoots(overrides ?? [], true);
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
    const workspaces: ExternalWorkspace[] = [];

    for (const root of roots) {
      let files: string[] = [];
      if (await isFile(root)) {
        if (root.endsWith('.jsonl')) files = [root];
      } else if (await isDirectory(root)) {
        files = await walkFiles(root, (name) => name.endsWith('.jsonl'), 3);
      }
      if (files.length === 0) continue;

      let lastActiveAt = 0;
      for (const file of files) {
        try {
          const st = await stat(file);
          if (st.mtimeMs > lastActiveAt) lastActiveAt = Math.round(st.mtimeMs);
        } catch {
          // skip
        }
      }

      const wsPath = (await isFile(root)) ? dirname(root) : root;
      workspaces.push({
        agentId: this.id,
        id: root,
        path: wsPath,
        displayName: workspaceDisplayName(wsPath),
        sourceRoot: root,
        existsOnDisk: await isDirectory(wsPath),
        sessionCount: files.length,
        lastActiveAt,
      });
    }

    return workspaces.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace): Promise<ExternalSessionSummary[]> {
    let files: string[] = [];
    if (await isFile(workspace.sourceRoot)) {
      files = [workspace.sourceRoot];
    } else {
      files = await walkFiles(workspace.sourceRoot, (name) => name.endsWith('.jsonl'), 3);
    }

    const summaries: ExternalSessionSummary[] = [];
    for (const file of files) {
      try {
        const st = await stat(file);
        const sessionId = basename(file, '.jsonl');
        let title = sessionId;
        const lines = await readHeadLines(file, 20, 64 * 1024);
        for (const line of lines) {
          try {
            const row = JSON.parse(line) as Record<string, unknown>;
            const msg = (row.message ?? row) as Record<string, unknown>;
            const role = typeof row.role === 'string' ? row.role : typeof msg.role === 'string' ? msg.role : '';
            if (role === 'user') {
              const candidate = titleCandidateFromUserText(flattenContentBlocks(msg.content ?? row.content).text);
              if (candidate) {
                title = candidate;
                break;
              }
            }
          } catch {
            // skip
          }
        }
        summaries.push({
          agentId: this.id,
          sessionId,
          sourcePath: file,
          workspacePath: workspace.path,
          title,
          createdAt: Math.round(st.birthtimeMs || st.mtimeMs),
          updatedAt: Math.round(st.mtimeMs),
          sizeBytes: st.size,
        });
      } catch {
        // skip
      }
    }

    return summaries.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef): Promise<CanonicalSession> {
    const st = await stat(ref.sourcePath);
    const sourceHash = await computeFileHash(ref.sourcePath);
    const { rows, malformedLines } = await readJsonlFile(ref.sourcePath);

    const warnings: string[] = [];
    if (malformedLines > 0) {
      warnings.push(`Skipped ${malformedLines} malformed JSONL line(s).`);
    }

    let createdAt = Math.round(st.birthtimeMs || st.mtimeMs);
    let updatedAt = Math.round(st.mtimeMs);
    let firstTsSet = false;
    let totalDroppedThinking = 0;

    const mutableTurns: Array<{ timestamp: number; userText: string; steps: CanonicalStep[] }> = [];

    for (const row of rows) {
      const ts = normalizeTimestamp(row.timestamp, updatedAt);
      if (row.timestamp !== undefined) {
        if (!firstTsSet) {
          createdAt = ts;
          firstTsSet = true;
        }
        if (ts > updatedAt) updatedAt = ts;
      }

      const msg = (row.message && typeof row.message === 'object' ? row.message : row) as Record<
        string,
        unknown
      >;
      const role = typeof row.role === 'string' ? row.role : typeof msg.role === 'string' ? msg.role : '';
      const flat = flattenContentBlocks(msg.content ?? row.content);
      totalDroppedThinking += flat.droppedThinkingCount;

      if (role === 'user' && flat.text) {
        mutableTurns.push({ timestamp: ts, userText: flat.text, steps: [] });
      } else if ((role === 'assistant' || role === 'model') && flat.text) {
        let turn = mutableTurns.at(-1);
        if (!turn) {
          turn = { timestamp: ts, userText: '(Continued conversation)', steps: [] };
          mutableTurns.push(turn);
        }
        turn.steps.push({
          assistantText: flat.text,
          toolCalls: [],
          droppedThinkingCount: flat.droppedThinkingCount,
        });
      }
    }

    const turns: CanonicalTurn[] = mutableTurns.map((t, index) => ({
      index,
      timestamp: t.timestamp,
      userText: t.userText,
      steps: t.steps,
    }));

    const sourceSessionId = ref.sessionId || basename(ref.sourcePath, '.jsonl');
    return {
      sourceAgent: this.id,
      sourceSessionId,
      sourcePath: ref.sourcePath,
      sourceHash,
      title: deriveTitle(turns, sourceSessionId),
      originalCwd: ref.workspacePath,
      createdAt,
      updatedAt,
      turns,
      compactions: [],
      changedFiles: [],
      droppedThinkingCount: totalDroppedThinking,
      droppedSystemInjections: 0,
      warnings,
    };
  }
}
