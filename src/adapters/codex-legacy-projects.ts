import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { LocalProject } from '../ir/types.ts';
import { localProject } from './local-project.ts';

const obj = (v: unknown): Record<string,unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string,unknown> : {};
const str = (v: unknown) => typeof v === 'string' && v.trim() ? v.trim() : undefined;
const strings = (v: unknown) => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim()) : [];

/** Restrict the output to local project labels, roots and thread membership.
 * Global state also contains unrelated settings which must never reach the API. */
export async function legacyProjects(home: string) {
  const projects = new Map<string,LocalProject>();
  const memberships = new Map<string,LocalProject|null>();
  const result = { projects, memberships, warning:undefined as string | undefined };
  const path = join(home,'.codex-global-state.json');
  let state: Record<string,unknown>;
  try {
    if ((await stat(path)).size > 64*1024*1024) throw Error();
    state = obj(JSON.parse(await readFile(path,'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') result.warning = 'Codex legacy project metadata unavailable';
    return result;
  }
  const migrated = obj(obj(state['app-server-project-id-by-legacy-project-id-by-host'])['local:'+home]);
  const appearances = obj(state['project-appearances']);
  const legacyIds = new Map<string,LocalProject>();
  const values = state['local-projects'];
  for (const [key,value] of Object.entries(Array.isArray(values) ? values : obj(values))) {
    const record = obj(value), id = str(record.id) ?? key;
    const roots = strings(record.rootPaths);
    const appearance = obj(appearances[id]);
    const p = { ...localProject('codex','native',str(migrated[id]) ?? id, roots[0] ?? null,
      str(appearance.name) ?? str(appearance.displayName) ?? str(record.name)), roots };
    projects.set(p.id,p); legacyIds.set(id,p);
  }
  const hosts = obj(state['thread-project-membership-host-ids']);
  const local = (id: string) => !hosts[id] || hosts[id] === 'local' || hosts[id] === 'local:'+home;
  // Sidebar order is only supporting evidence: contradictory lists are ambiguous.
  for (const [id,order] of Object.entries(obj(state['sidebar-project-thread-orders']))) {
    const project = legacyIds.get(id);
    if (!project) continue;
    for (const thread of strings(order)) {
      if (local(thread)) memberships.set(thread, !memberships.has(thread) || memberships.get(thread)?.id === project.id ? project : null);
    }
  }
  for (const [thread,value] of Object.entries(obj(state['thread-project-assignments']))) {
    const assignment = obj(value);
    const id = str(value) ?? str(assignment.projectId);
    if (!local(thread) || (assignment.projectKind && assignment.projectKind !== 'local')) {
      memberships.delete(thread); continue;
    }
    if (id && legacyIds.has(id)) memberships.set(thread,legacyIds.get(id)!);
  }
  for (const thread of strings(state['projectless-thread-ids'])) if (local(thread)) memberships.set(thread,null);
  return result;
}
