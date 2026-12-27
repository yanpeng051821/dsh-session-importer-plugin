import { randomUUID } from 'node:crypto';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fail } from '../ir/types.ts';

export const SESSION_REPOSITORY_FILE = 'dsh-session-importer.json';
export const SESSION_REPOSITORY_KIND = 'dsh-session-archive';
export const SESSION_REPOSITORY_LAYOUT = 'sessions/v2';
export const DEFAULT_SESSION_REPOSITORY_NAME = 'Agent-session-sync';

export interface SessionRepositoryContract {
  readonly schemaVersion: 1;
  readonly kind: typeof SESSION_REPOSITORY_KIND;
  readonly repositoryId: string;
  readonly layout: typeof SESSION_REPOSITORY_LAYOUT;
  readonly createdAt: number;
  readonly policy: {
    readonly visibility: 'private';
    readonly snapshots: 'immutable-revisions';
    readonly sync: 'manual-ff-only';
    readonly writes: 'plugin-managed';
  };
}

function validTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function createSessionRepositoryContract(repositoryId = randomUUID(), createdAt = Date.now()): SessionRepositoryContract {
  return {
    schemaVersion: 1,
    kind: SESSION_REPOSITORY_KIND,
    repositoryId,
    layout: SESSION_REPOSITORY_LAYOUT,
    createdAt,
    policy: {
      visibility: 'private',
      snapshots: 'immutable-revisions',
      sync: 'manual-ff-only',
      writes: 'plugin-managed',
    },
  };
}

export function parseSessionRepositoryContract(value: unknown): SessionRepositoryContract | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const policy = record.policy as Record<string, unknown> | undefined;
  if (record.schemaVersion !== 1 || record.kind !== SESSION_REPOSITORY_KIND ||
    typeof record.repositoryId !== 'string' || !/^[0-9a-f-]{36}$/i.test(record.repositoryId) ||
    record.layout !== SESSION_REPOSITORY_LAYOUT || !validTimestamp(record.createdAt) ||
    policy?.visibility !== 'private' || policy.snapshots !== 'immutable-revisions' ||
    policy.sync !== 'manual-ff-only' || policy.writes !== 'plugin-managed') return undefined;
  return value as SessionRepositoryContract;
}

export function requireSessionRepositoryContract(value: unknown, label = '会话仓库'): SessionRepositoryContract {
  const contract = parseSessionRepositoryContract(value);
  if (!contract) fail('forbidden', `${label}缺少有效或兼容的 ${SESSION_REPOSITORY_FILE} 声明；拒绝连接和发布`);
  return contract;
}

export async function readRepositoryContract(mirrorDir: string): Promise<SessionRepositoryContract | undefined> {
  const root = resolve(mirrorDir);
  const path = join(root, SESSION_REPOSITORY_FILE);
  try {
    if ((await lstat(path)).isSymbolicLink()) fail('forbidden', '会话仓库声明不能是符号链接');
    return parseSessionRepositoryContract(JSON.parse(await readFile(path, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    if (error instanceof Error && error.name === 'ImporterError') throw error;
    fail('forbidden', `无法读取有效的 ${SESSION_REPOSITORY_FILE} 声明`);
  }
}

export async function requireRepositoryContract(mirrorDir: string): Promise<SessionRepositoryContract> {
  return requireSessionRepositoryContract(await readRepositoryContract(mirrorDir), '本地镜像');
}

export async function writeRepositoryContract(mirrorDir: string, contract: SessionRepositoryContract): Promise<void> {
  const path = join(resolve(mirrorDir), SESSION_REPOSITORY_FILE);
  await writeFile(path, `${JSON.stringify(contract, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
}
