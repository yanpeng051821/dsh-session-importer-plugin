import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, normalize } from 'node:path';
import { fail } from '../ir/types.ts';
import type { RecordData } from './message-records.ts';

export function workBuddySubagentPath(path: string) {
  const directory = dirname(path), parentDir = dirname(directory), project = dirname(parentDir);
  const projects = dirname(project), parent = basename(parentDir);
  const dispatch = /^agent-[a-zA-Z0-9_-]+\.jsonl$/.test(basename(path)) ? basename(path, '.jsonl') : undefined;
  if (basename(directory) !== 'subagents' || basename(projects) !== 'projects' ||
      !dispatch || !/^[a-zA-Z0-9_-]+$/.test(parent)) return undefined;
  return { id: `${parent}:subagent:${dispatch}`, dispatch, parent, project, profile: dirname(projects) };
}

export function isWorkBuddySubagentTree(path: string) {
  for (let dir = dirname(path); dirname(dir) !== dir; dir = dirname(dir)) {
    if (basename(dir) === 'subagents' && basename(dirname(dirname(dirname(dir)))) === 'projects') return true;
  }
  return false;
}

export async function assertWorkBuddySubagentFile(path: string) {
  if (!isAbsolute(path) || normalize(path) !== path || !(await lstat(path)).isFile() || await realpath(path) !== path) {
    fail('invalid', 'WorkBuddy subagent requires a regular transcript inside its profile');
  }
}

const settingKeys = new Set(['type', 'id', 'sessionId', 'timestamp', 'meta']);
const hostSettings = new Set(['codebuddy.ai/hostKind', 'codebuddy.ai/agentRuntime']);

export function isWorkBuddySubagentSetting(row: RecordData, dispatch: string) {
  if (row.type !== 'session-meta' || row.sessionId !== dispatch ||
      !row.meta || typeof row.meta !== 'object' || Array.isArray(row.meta)) return false;
  const keys = Object.keys(row.meta);
  return keys.length > 0 && keys.every(key => hostSettings.has(key) && typeof row.meta[key] === 'string') &&
    Object.keys(row).every(key => settingKeys.has(key));
}

export function workBuddySubagentIdentity(rows: readonly RecordData[], child: NonNullable<ReturnType<typeof workBuddySubagentPath>>) {
  const ids = new Set<string>();
  for (const row of rows) {
    if (isWorkBuddySubagentSetting(row, child.dispatch)) continue;
    for (const id of [row.sessionId, row.session_id]) {
      if (typeof id === 'string' && id.trim()) ids.add(id.trim());
    }
  }
  if (ids.size > 1) fail('conflict', 'Mixed identities in WorkBuddy subagent transcript');
  const id = ids.values().next().value;
  if (!id || id === child.parent || id !== child.dispatch && !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)) {
    fail('invalid', 'WorkBuddy subagent has no verified runtime identity');
  }
  return id;
}
