import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail } from '../ir/types.ts';

export function codeBuddySubagentPath(path: string) {
  const directory = dirname(path), parent = basename(dirname(directory));
  const runtime = /^agent-[a-zA-Z0-9_-]+(?=\.jsonl$)/.exec(basename(path))?.[0];
  if (basename(directory) !== 'subagents' || !runtime || !/^[a-zA-Z0-9_-]+$/.test(parent)) return undefined;
  return { parent, runtime, project: dirname(dirname(directory)), directory, id: `${parent}:subagent:${runtime}` };
}

export async function verifyCodeBuddySubagentPath(path: string, child: NonNullable<ReturnType<typeof codeBuddySubagentPath>>) {
  if (!isAbsolute(path) || normalize(path) !== path || !(await lstat(child.project)).isDirectory() ||
      !(await lstat(dirname(child.directory))).isDirectory() || !(await lstat(child.directory)).isDirectory() ||
      !(await lstat(path)).isFile() || await realpath(path) !== join(await realpath(child.project), child.parent, 'subagents', basename(path))) {
    fail('invalid', 'CodeBuddy subagent requires a regular transcript inside its project');
  }
}

function fields(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

const toolModeFields = new Set(['type', 'id', 'sessionId', 'timestamp', 'meta']);

export function isCodeBuddySubagentToolMode(row: Record<string, unknown>, child: NonNullable<ReturnType<typeof codeBuddySubagentPath>>) {
  const meta = fields(row.meta);
  return row.type === 'session-meta' && row.sessionId === child.runtime &&
    Object.keys(row).every(key => toolModeFields.has(key)) && meta && Object.keys(meta).length === 1 &&
    typeof meta['codebuddy.ai/toolMode'] === 'string';
}

export function codeBuddySubagentEvidence(rows: readonly Record<string, unknown>[], child: NonNullable<ReturnType<typeof codeBuddySubagentPath>>) {
  const ids = new Set<string>();
  let runtimeMeta: string | undefined, markedSubagent = false, label: string | undefined;
  for (const row of rows) {
    if (isCodeBuddySubagentToolMode(row, child)) continue;
    for (const id of [row.sessionId, row.session_id]) if (typeof id === 'string' && id.trim()) ids.add(id.trim());
    if (row.type === 'session-meta' && typeof row.sessionId === 'string') {
      runtimeMeta = row.sessionId;
      const name = fields(fields(row.meta)?.teamContext)?.memberName;
      if (typeof name === 'string') label = titleCandidateFromUserText(name);
    }
    markedSubagent ||= fields(row.providerData)?.isSubAgent === true;
  }
  if (ids.size > 1) fail('conflict', 'Mixed identities in CodeBuddy subagent transcript');
  const id = ids.values().next().value;
  // Some CBC releases use a distinct runtime UUID instead of the file's dispatch ID.
  if (id !== child.runtime && !(id && id === runtimeMeta && id !== child.parent &&
    /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id) && markedSubagent)) {
    fail('invalid', 'CodeBuddy subagent transcript has no verified identity');
  }
  return { label };
}
