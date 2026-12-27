import { readableLabel } from './session-label.ts';
import { computeContentHash, safeCatalogTitle, truncateTitle } from './ir/normalize.ts';
import type { LocalIndexSession, LocalProject } from './ir/types.ts';

const unnamed = /^(?:untitled|new (?:chat|session|conversation)|未命名(?:会话)?|新会话|新对话|\[REDACTED(?:_TOKEN)?\])$/i;

export function catalogName(value: unknown, sessionId?: string): string | undefined {
  if (typeof value !== 'string') return;
  const text = value.trim().replace(/\s+/g, ' ');
  if (!readableLabel(text, sessionId) || unnamed.test(text)) return;
  const safe = safeCatalogTitle(text);
  return safe && !unnamed.test(safe) ? safe : undefined;
}

type Entry = Pick<LocalIndexSession, 'title' | 'agentId' | 'sessionId' | 'sourcePath' | 'sourceProfile' | 'updatedAt' | 'projectId'>;
const two = (n: number) => String(n).padStart(2, '0');

/** Resolve unnamed rows across the entire snapshot, before pagination or search. */
export function labelUnnamedSessions<T extends Entry>(rows: T[], projects: ReadonlyMap<string, LocalProject>) {
  const pending: { index: number; title: string; time: string; dayKey: string; minuteKey: string }[] = [];
  const counts = new Map<string, number>();
  for (const [index, row] of rows.entries()) {
    if (row.title) continue;
    const project = projects.get(row.projectId);
    const name = project && project.projectSource !== 'unassigned' && catalogName(project.displayName, row.sessionId);
    // Encoded home directory slugs and paths are not project names.
    const label = name && !/^(?:-(?:Users|home)-|Unassigned$)|[/\\]/i.test(name) ? truncateTitle(name, 28) : '';
    const date = new Date(row.updatedAt);
    const known = row.updatedAt > 0 && Number.isFinite(date.getTime());
    const day = known ? two(date.getMonth()+1) + '/' + two(date.getDate()) : '';
    const time = known ? two(date.getHours()) + ':' + two(date.getMinutes()) : '';
    const title = label ? label + ' · 未命名会话' : '未命名会话' + (day ? ' · ' + day + ' ' + time : '');
    const dayKey = JSON.stringify([label, day]), minuteKey = JSON.stringify([label, day, time]);
    for (const key of [dayKey, minuteKey]) counts.set(key, (counts.get(key) ?? 0) + 1);
    pending.push({index, title, time: label ? time : '', dayKey, minuteKey});
  }
  for (const {index, title, time, dayKey, minuteKey} of pending) {
    const row = rows[index]!;
    let display = time && counts.get(dayKey)! > 1 ? title + ' ' + time : title;
    if (counts.get(minuteKey)! > 1) {
      const key = JSON.stringify([row.agentId, row.sessionId, row.sourcePath, row.sourceProfile]);
      display += ' · ' + computeContentHash(key).slice(0, 6);
    }
    rows[index] = {...row, title: display, generatedTitle: true};
  }
}
