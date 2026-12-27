import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail } from '../ir/types.ts';

const pathId = /^[a-zA-Z0-9_-]+$/;

export function claudeSubagentPath(path: string) {
  const directory = dirname(path);
  const workflowRoot = dirname(directory);
  const workflow = basename(workflowRoot) === 'workflows' && basename(dirname(workflowRoot)) === 'subagents'
    ? basename(directory) : undefined;
  const subagents = workflow === undefined ? directory : dirname(workflowRoot);
  if (basename(subagents) !== 'subagents' || workflow !== undefined && !pathId.test(workflow)) return undefined;
  const agent = /^agent-([a-zA-Z0-9_-]+)\.jsonl$/.exec(basename(path))?.[1];
  const parent = basename(dirname(subagents));
  if (!agent || !pathId.test(parent)) return undefined;
  return { agent, parent, project: dirname(dirname(subagents)),
    id: workflow === undefined ? `${parent}:agent-${agent}` : `${parent}:workflow-${workflow}:agent-${agent}`,
    workflow, directory };
}

export async function* findClaudeSubagentPaths(subagents: string) {
  if (!(await lstat(subagents).catch(() => undefined))?.isDirectory()) return;
  const list = (dir: string) => readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of await list(subagents)) {
    if (entry.isFile()) {
      const path = join(subagents, entry.name), location = claudeSubagentPath(path);
      if (location) yield { path, location };
    } else if (entry.name === 'workflows' && entry.isDirectory()) {
      const workflows = join(subagents, entry.name);
      for (const workflow of await list(workflows)) {
        if (!workflow.isDirectory() || !pathId.test(workflow.name)) continue;
        const directory = join(workflows, workflow.name);
        for (const child of await list(directory)) {
          if (!child.isFile()) continue;
          const path = join(directory, child.name), location = claudeSubagentPath(path);
          if (location) yield { path, location };
        }
      }
    }
  }
}

export function isClaudeSubagentTree(path: string) {
  for (let dir = dirname(path); dirname(dir) !== dir; dir = dirname(dir)) {
    if (basename(dir) === 'subagents') return true;
  }
  return false;
}

export async function verifyClaudeSubagentFile(path: string, location: NonNullable<ReturnType<typeof claudeSubagentPath>>) {
  const project = await realpath(location.project);
  const parent = join(project, location.parent);
  const subagents = join(parent, 'subagents');
  const expected = location.workflow === undefined ? subagents : join(subagents, 'workflows', location.workflow);
  if (!(await lstat(location.project)).isDirectory() ||
    await realpath(location.directory) !== expected ||
    !(await lstat(parent)).isDirectory() ||
    !(await lstat(subagents)).isDirectory() ||
    location.workflow !== undefined && (!(await lstat(join(subagents, 'workflows'))).isDirectory() ||
      !(await lstat(expected)).isDirectory()) ||
    !(await lstat(path)).isFile()) fail('invalid', 'Claude subagent requires a regular transcript inside its project');
}

export function checkClaudeSubagentRow(row: Record<string, unknown>, location: NonNullable<ReturnType<typeof claudeSubagentPath>>) {
  if (row.type !== 'user' && row.type !== 'assistant' && row.type !== 'system' && row.type !== 'summary') return false;
  if (row.sessionId != null && row.sessionId !== location.parent || row.agentId != null && row.agentId !== location.agent ||
    (row.type === 'user' || row.type === 'assistant') &&
    (row.sessionId !== location.parent || row.agentId !== location.agent || row.isSidechain !== true)) {
    fail('conflict', 'Claude subagent transcript identity differs from its path');
  }
  return row.sessionId === location.parent && row.agentId === location.agent && row.isSidechain === true;
}

export async function claudeSubagentDescription(path: string) {
  let file;
  try {
    file = await open(path.replace(/\.jsonl$/, '.meta.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile() || info.size > 64 * 1024) return {};
    const bytes = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await file.stat();
    if (offset !== info.size || after.size !== info.size || after.ctimeMs !== info.ctimeMs) return {};
    const value = JSON.parse(bytes.subarray(0, offset).toString('utf8'));
    return { title: titleCandidateFromUserText(typeof value?.description === 'string' ? value.description : undefined),
      label: titleCandidateFromUserText(typeof value?.agentType === 'string' ? value.agentType : undefined) };
  } catch { return {}; }
  finally { await file?.close(); }
}
