import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import type { ExternalSessionSummary } from '../ir/types.ts';
import { cleanTitleText, normalizeTimestamp, truncateTitle } from '../ir/normalize.ts';
import { columns, openReadOnly, parseValue } from './sqlite-utils.ts';

export const CODEBUDDY_DB = 'codebuddy-sessions.vscdb';
export const CODEBUDDY_CATALOG = 'codebuddy.db';
export const isCodeBuddyIndex = (path: string) => [CODEBUDDY_CATALOG, CODEBUDDY_DB].includes(basename(path));

export function codeBuddyIndexPaths() {
  const bases = [join(homedir(), 'Library/Application Support'),
    process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), process.env.APPDATA].filter((p): p is string => !!p);
  return [
    ...[process.env.CODEBUDDY_HOME, join(homedir(), '.codebuddy')].flatMap(home => home ? [join(home, CODEBUDDY_CATALOG)] : []),
    ...bases.flatMap(base => ['CodeBuddy CN', 'CodeBuddy', 'buddycn'].map(name => join(base, name, CODEBUDDY_DB))),
  ];
}

export type CodeBuddyIndexedSession = ExternalSessionSummary & {
  readonly customTitle?: string;
  readonly registeredTitle?: string;
  readonly currentCatalog?: boolean;
  readonly archived?: boolean;
};

const title = (value: unknown) =>
  typeof value === 'string' ? truncateTitle(cleanTitleText(value)) || undefined : undefined;

function readConversationCatalog(path: string, db: ReturnType<typeof openReadOnly>): CodeBuddyIndexedSession[] {
  const fields = columns(db, 'conversations');
  if (!['id', 'workspace', 'title', 'custom_title', 'created_at', 'last_message_at', 'deleted_at', 'is_playground'].every(field => fields.has(field))) {
    throw new Error('Unsupported CodeBuddy conversation catalog schema');
  }
  const archived = fields.has('archived_at') ? 'archived_at' : 'NULL AS archived_at';
  return db.prepare(`SELECT id,workspace,title,custom_title,created_at,last_message_at,${archived}
    FROM conversations WHERE deleted_at IS NULL AND is_playground=0`).all().flatMap(row => {
    if (typeof row.id !== 'string' || !row.id) return [];
    const customTitle = title(row.custom_title), registeredTitle = title(row.title);
    const createdAt = normalizeTimestamp(row.created_at, 0);
    return [{ agentId: 'codebuddy', sourcePath: path, sessionId: row.id, currentCatalog: true,
      customTitle, registeredTitle, title: customTitle ?? registeredTitle ?? row.id,
      workspacePath: typeof row.workspace === 'string' && isAbsolute(row.workspace) ? row.workspace : undefined,
      createdAt, updatedAt: normalizeTimestamp(row.last_message_at, createdAt), sizeBytes: 0, archived: !!row.archived_at }];
  });
}

export function readCodeBuddyIndex(path: string) {
  const sessions: CodeBuddyIndexedSession[] = [];
  const db = openReadOnly(path);
  try {
    if (basename(path) === CODEBUDDY_CATALOG) return readConversationCatalog(path, db);
    const fields = columns(db, 'ItemTable');
    if (!fields.has('key') || !fields.has('value')) throw new Error('Unsupported CodeBuddy session index schema');
    for (const row of db.prepare("SELECT value FROM ItemTable WHERE key LIKE 'session:%'").iterate()) {
      try {
        const data = parseValue(row.value);
        if (typeof data.conversationId !== 'string' || !data.conversationId || data.deletedAt || data.isPlayground) continue;
        const customTitle = truncateTitle(cleanTitleText(data.customTitle)) || undefined;
        const registeredTitle = truncateTitle(cleanTitleText(data.title)) || undefined;
        sessions.push({ agentId: 'codebuddy', sourcePath: path, sessionId: data.conversationId, customTitle, registeredTitle,
          workspacePath: typeof data.cwd === 'string' && isAbsolute(data.cwd) ? data.cwd : undefined,
          title: customTitle ?? registeredTitle ?? data.conversationId, sizeBytes: 0,
          createdAt: normalizeTimestamp(data.createdAt, 0), updatedAt: normalizeTimestamp(data.updatedAt, 0) });
      } catch { /* One invalid row does not hide the rest of the index. */ }
    }
  } finally { db.close(); }
  return sessions;
}
