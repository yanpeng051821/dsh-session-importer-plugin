import { lstat, readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeTimestamp } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { canonicalFromMessages } from './sqlite-utils.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const storage = 'gongfeng.gongfeng-copilot/gongfeng-chat';
const sessionId = /^[a-zA-Z0-9_-]{1,128}$/;
const maxBytes = 64 * 1024 * 1024;
type DiskObject = Record<string, unknown>;
const object = (value: unknown): DiskObject | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as DiskObject : undefined;
const string = (value: unknown) => typeof value === 'string' ? value : undefined;
const entries = (dir: string) => readdir(dir, { withFileTypes: true }).catch(() => []);

async function json(path: string) {
  const info = await lstat(path);
  if (!info.isFile()) fail('invalid', 'Gongfeng history must be a regular file');
  if (info.size > maxBytes) fail('too-large', 'Gongfeng history exceeds the supported size limit');
  return { data: JSON.parse(await readFile(path, 'utf8')) as unknown, info };
}

function publicAnswer(message: DiskObject) {
  const content = string(message.content);
  if (content?.trim()) return content;
  const events = object(message.parser)?.events;
  if (!Array.isArray(events)) return '';
  const blocks = new Map<string, string>();
  const active = new Set<string>();
  for (const value of events) {
    const event = object(value), raw = object(event?.rawEvent), id = string(raw?.message_id) ?? string(event?.messageId);
    if (!id) continue;
    if (event?.type === 'TEXT_MESSAGE_START' && (event.role === 'assistant' || event.role === undefined)) {
      active.add(id);
      if (!blocks.has(id)) blocks.set(id, '');
    } else if (event?.type === 'TEXT_MESSAGE_END') {
      active.delete(id);
    } else if (event?.type === 'TEXT_MESSAGE_CONTENT' && active.has(id)) {
      const part = string(raw?.content);
      if (part) blocks.set(id, (blocks.get(id) ?? '') + part);
    }
  }
  return [...blocks.values()].filter(text => text.trim()).join('\n\n');
}

function publicMessages(data: DiskObject, time: number) {
  if (!Array.isArray(data.messages)) return [];
  return data.messages.flatMap(value => {
    const message = object(value);
    if (!message || message.visible === false || (message.role !== 'user' && message.role !== 'assistant')) return [];
    const text = message.role === 'user' ? string(message.content) : publicAnswer(message);
    return text?.trim() ? [{ role: message.role, text, time: normalizeTimestamp(message.createdAt, time) }] : [];
  });
}

export class GongfengCopilotAdapter implements ProviderAdapter {
  readonly id = 'gongfeng-copilot';
  readonly displayName = 'Gongfeng Copilot';
  readonly vendor = 'Tencent';
  readonly storageKind = 'json' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'Gongfeng VS Code extension chat text only; tool events and cloud-only chat are not migrated.';

  async detect(overrides: string[] = []) {
    const home = homedir();
    const bases = [join(home,'Library/Application Support'), process.env.XDG_CONFIG_HOME || join(home,'.config'), process.env.APPDATA];
    const candidates = bases.filter((p): p is string => !!p)
      .flatMap(p => ['Code','Code - Insiders','VSCodium','Cursor','CodeBuddy','CodeBuddy CN'].map(editor => join(p,editor,'User')));
    const roots: string[] = [];
    for (const root of await resolveExistingRoots([...candidates,...overrides])) {
      if ((await this.stores(root)).length) roots.push(root);
    }
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind,
      detected: !!roots.length, roots };
  }

  private async stores(root: string) {
    const locations = [
      { metadata: undefined, dir: join(root,'globalStorage',storage) },
      ...(await entries(join(root,'profiles'))).filter(e => e.isDirectory())
        .map(e => ({ metadata: undefined, dir: join(root,'profiles',e.name,'globalStorage',storage) })),
      ...(await entries(join(root,'workspaceStorage'))).filter(e => e.isDirectory())
        .map(e => {
          const workspace = join(root,'workspaceStorage',e.name);
          return { metadata: join(workspace,'workspace.json'), dir: join(workspace,storage) };
        }),
    ];
    if (basename(root) === 'gongfeng-chat') locations.push({ metadata: undefined, dir: root });
    const valid = await Promise.all(locations.map(async loc => (await lstat(loc.dir).catch(() => null))?.isDirectory() ? loc : undefined));
    return valid.filter((loc): loc is typeof locations[number] => !!loc);
  }

  async discoverLocal(roots: string[]) {
    const sessions: DiscoveredSession[] = [];
    const seen = new Set<string>();
    for (const root of roots) for (const { dir, metadata } of await this.stores(root)) {
      if (seen.has(dir)) continue;
      seen.add(dir);
      let cwd: string | undefined;
      if (metadata) try {
        const folder = string(object((await json(metadata)).data)?.folder);
        if (folder?.startsWith('file:')) cwd = fileURLToPath(folder);
      } catch { /* Workspace metadata is optional. */ }
      const project = cwd ? localProject(this.id,'native',cwd,cwd)
        : localProject(this.id,'fallback',dir,null,metadata ? basename(dirname(metadata)) : 'Global chat');
      const index = await json(join(dir,'chat_history_list.json')).catch(() => undefined);
      const indexed = new Map<string, DiskObject>();
      if (Array.isArray(index?.data)) for (const value of index.data) {
        const row = object(value), id = string(row?.conversationId);
        if (row && id && sessionId.test(id)) indexed.set(id,row);
      }
      const paths = (await entries(dir)).filter(e => e.isFile() && e.name.endsWith('.json') &&
        e.name !== 'chat_history_list.json').map(e => basename(e.name,'.json')).filter(id => sessionId.test(id));
      for (const id of new Set([...indexed.keys(),...paths])) {
        const path = join(dir,`${id}.json`);
        const source = await json(path).catch(() => undefined), data = object(source?.data), row = indexed.get(id);
        const verified = data?.sessionId === id && Array.isArray(data.messages);
        if (!row && !verified) continue;
        const createdAt = normalizeTimestamp(row?.createdTime, Math.round(source?.info.birthtimeMs ?? 0));
        const updatedAt = normalizeTimestamp(row?.lastModifiedTime, Math.round(source?.info.mtimeMs ?? createdAt));
        sessions.push({ agentId: this.id, sessionId: id, sourcePath: verified ? path : '', workspacePath: cwd, sourceProfile: root,
          title: string(row?.sessionName) || string(data?.sessionName) || id, createdAt, updatedAt, sizeBytes: verified ? source!.info.size : 0,
          project, projectSource: project.projectSource, archived: verified && data.inactive === true,
          bodyAvailable: verified && publicMessages(data, createdAt).some(m => m.role === 'user') });
      }
    }
    return { sessions };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const row of (await this.discoverLocal(roots)).sessions) {
      const p = row.project!;
      const previous = groups.get(p.id);
      groups.set(p.id, { agentId: this.id, id: p.id, path: p.path ?? p.id, displayName: p.displayName, sourceRoot: roots[0]!,
        sourceRoots: roots, existsOnDisk: previous?.existsOnDisk ?? (!!p.path && await isDirectory(p.path)),
        sessionCount: (previous?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(previous?.lastActiveAt ?? 0,row.updatedAt) });
    }
    return [...groups.values()].sort((a,b) => b.lastActiveAt-a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    const { sessions } = await this.discoverLocal([...(workspace.sourceRoots ?? [workspace.sourceRoot])]);
    return sessions.filter(row => row.project?.id === workspace.id).sort((a,b) => b.updatedAt-a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    if (!ref.sourcePath) fail('missing', 'Gongfeng conversation body is not available locally');
    if (!sessionId.test(ref.sessionId) || basename(ref.sourcePath) !== `${ref.sessionId}.json` ||
        basename(dirname(ref.sourcePath)) !== 'gongfeng-chat') fail('invalid', 'Gongfeng history identity is invalid');
    const { data: raw, info } = await json(ref.sourcePath);
    const data = object(raw);
    if (!data || data.sessionId !== ref.sessionId || !Array.isArray(data.messages)) fail('invalid', 'Gongfeng history does not match the selected session');
    const created = Math.round(info.birthtimeMs), updated = Math.round(info.mtimeMs);
    const messages = publicMessages(data,created);
    if (!messages.some(m => m.role === 'user')) fail('missing', 'Gongfeng history contains no readable user messages');
    return canonicalFromMessages({ agent: this.id, id: ref.sessionId, path: ref.sourcePath,
      cwd: ref.workspacePath, title: string(data.sessionName), created, updated, messages,
      warnings: ['Gongfeng Copilot imports public conversation text; tool events and private runtime state are not migrated.'] });
  }
}
