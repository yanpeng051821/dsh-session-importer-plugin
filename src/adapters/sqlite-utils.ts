import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { constants, copyFileSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CanonicalSession, CanonicalStep, CanonicalTurn } from '../ir/types.ts';
import { deriveTitle } from '../ir/normalize.ts';

function stamp(path: string) {
  const s = statSync(path, { bigint: true, throwIfNoEntry: false });
  return s && `${s.dev}:${s.ino}:${s.size}:${s.ctimeNs}`;
}

/** SQLite can create/write -shm even for mode=ro. Give SQLite only a private
 * copy (copy-on-write where available), including committed frames from the WAL. */
export function openReadOnly(path: string): Pick<DatabaseSync, 'prepare'|'close'> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-native-db-'));
    const copy = join(dir, 'snapshot');
    let db: DatabaseSync | undefined;
    let retained = false;
    try {
      const files = ['', '-wal', '-journal'];
      const before = files.map(s => stamp(path + s));
      if (!before[0]) throw new Error('Native database not found');
      try {
        for (const [i, suffix] of files.entries()) {
          if (before[i]) copyFileSync(path + suffix, copy + suffix, constants.COPYFILE_FICLONE);
        }
      } catch (error) {
        if (files.some((s,i) => stamp(path + s) !== before[i])) continue;
        throw error;
      }
      if (files.some((s,i) => stamp(path + s) !== before[i])) continue;
      db = new DatabaseSync(copy, { readOnly: true });
      db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
      const reader = db;
      retained = true;
      return { prepare: reader.prepare.bind(reader), close() {
        try { reader.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
      } };
    } finally {
      if (!retained) {
        try { db?.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
      }
    }
  }
  throw new Error('Native database changed during discovery; refresh to retry');
}

export function columns(db: Pick<DatabaseSync, 'prepare'>, table: string): Set<string> {
  // Only module-owned table names are accepted by callers.
  return new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map(row => String(row.name)));
}

export function parseValue(value: unknown): Record<string, any> {
  return JSON.parse(value instanceof Uint8Array ? Buffer.from(value).toString('utf8') : String(value));
}

export function canonicalFromMessages(input: {
  agent: string; id: string; path: string; cwd?: string; title?: string;
  created: number; updated: number;
  messages: Array<{ role: string; text: string; time: number; tools?: CanonicalStep['toolCalls'] }>;
  dropped?: number; warnings?: string[];
}): CanonicalSession {
  const turns: CanonicalTurn[] = [];
  for (const message of input.messages) {
    if (message.role === 'user') {
      turns.push({ index: turns.length, timestamp: message.time, userText: message.text, steps: [] });
    } else if (message.role === 'assistant' && (message.text || message.tools?.length)) {
      if (!turns.length) turns.push({ index: 0, timestamp: message.time, userText: '(Continued conversation)', steps: [] });
      turns.at(-1)!.steps.push({ assistantText: message.text, toolCalls: message.tools ?? [], droppedThinkingCount: 0 });
    }
  }
  return {
    sourceAgent: input.agent, sourceSessionId: input.id, sourcePath: input.path,
    sourceHash: createHash('sha256').update(JSON.stringify(turns)).digest('hex'),
    title: input.title || deriveTitle(turns, input.id), originalCwd: input.cwd,
    createdAt: input.created, updatedAt: input.updated, turns, compactions: [], changedFiles: [],
    droppedThinkingCount: input.dropped ?? 0, droppedSystemInjections: 0, warnings: input.warnings ?? [],
  };
}
