import type { DetectResult, ProjectSource } from '../ir/types.ts';

// Partial history is marked on the affected session. Keep index diagnostics
// available to the API without surfacing raw scanner messages in the directory.
export function sourceIssue(provider?: DetectResult) {
  if (!provider?.warning) return '';
  if (provider.warning.startsWith('部分已选的对话文件') || provider.warning.startsWith('部分对话文件')) {
    return '部分对话文件无法读取，请检查文件路径和格式。';
  }
  if (/EACCES|EPERM|permission denied|operation not permitted|access denied|权限不足|拒绝访问/i.test(provider.warning)) {
    return '部分文件无法读取，请检查会话目录的访问权限。';
  }
  if (/SQLITE_CORRUPT|database disk image is malformed|file is not a database/i.test(provider.warning)) {
    return '会话索引异常，请检查来源应用能否正常读取历史会话。';
  }
  if (provider.agentId === 'codex' && /^\d+ Codex paginated thread\(s\) have an unsupported or unresolved rollout lineage\.$/.test(provider.warning)) return '';
  return provider.sessionCount ? '' : '无法读取会话，请检查扫描路径后刷新。';
}

// Only list shared stores here. A product's separate chat exports have their own entries.
export const sharedClients: Record<string, string> = {
  codex: '桌面端 / CLI',
  codebuddy: 'IDE / CLI',
};

export const groupLabel: Record<ProjectSource, string> = { native: '原生项目', cwd: '工作目录', fallback: '来源目录', unassigned: '未分配' };
export const relationLabel = { child: '子会话', subagent: '子代理', fork: '分支', revert: '回滚分支' } as const;

export const repositorySlug = (url: string) => url.replace(/^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)/i, '').replace(/(?:\.git)?\/?$/i, '');
