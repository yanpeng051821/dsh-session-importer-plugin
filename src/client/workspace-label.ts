import { readableLabel } from '../session-label.ts';

const normalize = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '');

// Old shared sessions could point at a folder inside the private repository.
export function isMirrorPath(path?: string, mirrorDir?: string) {
  if (!path) return false;
  const dir = normalize(path);
  const root = mirrorDir && normalize(mirrorDir);
  return /(?:^|\/)relay-mirror\/sessions(?:\/|$)/i.test(dir)
    || !!root && (dir === root || dir.startsWith(root + '/'));
}

export function workspaceLabel(path: string, title: string | undefined, t: (key: '默认工作区' | 'DSH 工作区') => string) {
  const name = readableLabel(title);
  const label = name && !/^(?:[a-z]:|~)?[/\\]/i.test(name)
    ? name
    : !isMirrorPath(path) && readableLabel(normalize(path).split('/').at(-1));
  return label === 'default-workspace' ? t('默认工作区') : label || t('DSH 工作区');
}
