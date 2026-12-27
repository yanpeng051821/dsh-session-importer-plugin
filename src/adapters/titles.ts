import { readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { cleanTitleText, truncateTitle } from '../ir/normalize.ts';
import { pathExists, readHeadLines, readTailLines } from './utils.ts';

/**
 * Host-side session titles.
 *
 * Agents that keep a first-class conversation name (Codex `session_index.jsonl`,
 * Claude Code `custom-title`/`ai-title` records, ...) surface it in their own
 * history UI; the importer used to always fall back to the first user message,
 * which is why imported lists looked different from the source tool.
 */

export const TITLE_INDEX_FILENAME = 'session_index.jsonl';

interface CachedIndex {
  readonly mtimeMs: number;
  readonly size: number;
  readonly values: Map<string, string>;
}

const indexCache = new Map<string, CachedIndex>();

function pickTitle(row: Record<string, unknown>): string | undefined {
  for (const key of ['thread_name', 'title', 'name', 'summary'] as const) {
    const value = row[key];
    if (typeof value === 'string') {
      const cleaned = truncateTitle(cleanTitleText(value));
      if (cleaned) return cleaned;
    }
  }
  return undefined;
}

function pickId(row: Record<string, unknown>): string | undefined {
  for (const key of ['id', 'sessionId', 'session_id', 'thread_id'] as const) {
    const value = row[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

/** Timestamp a host attaches to a rename, used to keep the newest name. */
function recordTime(row: Record<string, unknown>): number {
  for (const key of ['updated_at', 'updatedAt', 'time_updated', 'updated'] as const) {
    const value = row[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string') {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return 0;
}

/**
 * Hosts append a new index line every time a thread is renamed (Codex keeps
 * `thread_name` history in `session_index.jsonl`), so the newest entry wins.
 * Ties fall back to file order, which is append order.
 */
function collect(rows: unknown[], into: Map<string, string>): void {
  const stamps = new Map<string, number>();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const record = row as Record<string, unknown>;
    const id = pickId(record);
    const title = pickTitle(record);
    if (!id || !title) continue;
    const time = recordTime(record);
    const previous = stamps.get(id);
    if (previous !== undefined && time < previous) continue;
    into.set(id, title);
    stamps.set(id, time);
  }
}

/**
 * Parse a host title index (JSONL with one record per line, or a JSON array)
 * into a session-id to title map. Results are cached by mtime and size because
 * the same index is consulted for every session of a workspace.
 */
export async function readTitleIndex(filePath: string): Promise<Map<string, string>> {
  let info;
  try {
    info = await stat(filePath);
  } catch {
    return new Map();
  }
  const cached = indexCache.get(filePath);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.values;

  const values = new Map<string, string>();
  try {
    const text = await readFile(filePath, 'utf8');
    const trimmed = text.trim();
    if (trimmed.startsWith('[')) {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) collect(parsed, values);
    } else {
      const rows: unknown[] = [];
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          rows.push(JSON.parse(line));
        } catch {
          // A partially written index line is not fatal.
        }
      }
      collect(rows, values);
    }
  } catch {
    // Unreadable index: fall back to per-session titles.
  }

  indexCache.set(filePath, { mtimeMs: info.mtimeMs, size: info.size, values });
  return values;
}

/**
 * Resolve the index that sits above a session file or scan root
 * (e.g. `~/.codex/sessions` → `~/.codex/session_index.jsonl`).
 */
export async function nearestTitleIndex(startDir: string, levels = 5): Promise<Map<string, string>> {
  let current = startDir;
  for (let depth = 0; depth <= levels; depth += 1) {
    const candidate = join(current, TITLE_INDEX_FILENAME);
    if (await pathExists(candidate)) return readTitleIndex(candidate);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return new Map();
}

interface TranscriptTitles {
  customTitle?: string;
  aiTitle?: string;
  summary?: string;
}

function collectTranscriptTitles(lines: readonly string[], into: TranscriptTitles, sessionId?: string): void {
  for (const line of lines) {
    if (!line.trim()) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (sessionId && (row?.isSidechain === true || (row?.sessionId && row.sessionId !== sessionId))) continue;
    collectTitleRecord(row, into);
  }
}

function collectTitleRecord(row: Record<string, unknown>, into: TranscriptTitles) {
  if (row?.type === 'custom-title' && typeof row.customTitle === 'string' && row.customTitle.trim()) into.customTitle = row.customTitle;
  else if (row?.type === 'ai-title' && typeof row.aiTitle === 'string' && row.aiTitle.trim()) into.aiTitle = row.aiTitle;
  else if (row?.type === 'summary' && typeof row.summary === 'string' && row.summary.trim()) into.summary = row.summary;
}

function selectTranscriptTitle(found: TranscriptTitles): string | undefined {
  for (const value of [found.customTitle, found.aiTitle, found.summary]) {
    const cleaned = truncateTitle(cleanTitleText(value));
    if (cleaned) return cleaned;
  }
}

/**
 * Read the title records a host appends to its own transcript
 * (Claude Code writes `custom-title`, `ai-title` and `summary` entries).
 * Titles usually live at the tail, so both ends are inspected.
 */
export async function readTranscriptNames(filePath: string, head?: readonly string[], sessionId?: string): Promise<TranscriptTitles> {
  const found: TranscriptTitles = {};
  collectTranscriptTitles(head ?? await readHeadLines(filePath, 30, 96 * 1024), found, sessionId);
  collectTranscriptTitles(await readTailLines(filePath, 64 * 1024), found, sessionId);
  return found;
}

export async function readTranscriptTitle(filePath: string, head?: readonly string[]): Promise<string | undefined> {
  return selectTranscriptTitle(await readTranscriptNames(filePath, head));
}

export function transcriptTitleFromRows(rows: readonly Record<string, unknown>[]): string | undefined {
  const found: TranscriptTitles = {};
  for (const row of rows) collectTitleRecord(row, found);
  return selectTranscriptTitle(found);
}
