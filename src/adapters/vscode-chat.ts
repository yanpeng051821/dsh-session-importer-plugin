import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fail, type DiscoveredSession, type ExternalSessionRef } from '../ir/types.ts';
import { normalizeTimestamp } from '../ir/normalize.ts';
import { editorChatCatalog, editorChatMetadata, editorChatRows, editorChatWorkspace, emptyStore, fileUri,
  localEditorChatEntry, readEditorChatFile, readVsCodeChatExport, sessionFile, workspaceStore } from './editor-chat-storage.ts';
import { FileAdapter, home, unchangedRecords } from './file-adapter.ts';
import { fromCwd, localProject } from './local-project.ts';
import { sessionFromRecords } from './message-records.ts';
import { expandHome } from './utils.ts';

const stat = (path: string) => lstat(path, { bigint: true }).catch(() => undefined);
const dirs = async (path: string) => (await readdir(path, { withFileTypes: true }).catch(() => []))
  .filter(entry => entry.isDirectory()).map(entry => join(path, entry.name));
export const isVsCodeChatExportFile = (path: string) => extname(path).toLowerCase() === '.json';
const exportId = (path: string) => `export-${createHash('sha256').update(path).digest('hex')}`;

async function exportSummary(path: string) {
  const body = await readVsCodeChatExport(path);
  const meta = editorChatMetadata(body.data, undefined, body.updatedAt);
  const createdAt = normalizeTimestamp(meta.firstVisible?.timestamp, 0);
  return { ...body, ...meta, createdAt };
}

function userStorageRoots() {
  const bases = [home('Library/Application Support'), process.env.XDG_CONFIG_HOME || home('.config'), process.env.APPDATA];
  return bases.filter((base): base is string => !!base).flatMap(base =>
    ['Code', 'Code - Insiders', 'VSCodium'].map(app => join(base, app, 'User')));
}

async function sessionDirectories(roots: readonly string[]) {
  const result = new Set<string>();
  const add = async (dir: string) => { if ((await stat(dir))?.isDirectory()) result.add(dir); };
  for (const root of roots) {
    if ([workspaceStore, emptyStore].includes(basename(root))) { await add(root); continue; }
    await add(join(root, workspaceStore));
    await add(join(root, 'globalStorage', emptyStore));
    const workspaces = basename(root) === 'workspaceStorage' ? root : join(root, 'workspaceStorage');
    for (const dir of await dirs(workspaces)) await add(join(dir, workspaceStore));
  }
  return [...result];
}

export class VsCodeChatAdapter extends FileAdapter {
  constructor() {
    super({ id: 'vscode-chat', name: 'VS Code Chat', vendor: 'Microsoft', env: 'VSCODE_CHAT_HOME', kind: 'jsonl',
      roots: userStorageRoots, matches: () => false, records: unchangedRecords,
      metadata: () => fail('invalid', 'Use the VS Code Chat native reader'),
      note: 'Local VS Code Chat snapshots, mutation logs and explicit JSON exports, not the model provider’s active context.' });
  }

  override async detect(overrides: string[] = []) {
    const detected = await super.detect(overrides);
    const exports: string[] = [];
    for (const input of overrides.filter(isVsCodeChatExportFile)) {
      const path = resolve(expandHome(input));
      if ((await stat(path))?.isFile()) exports.push(path);
    }
    const roots = [...new Set([...await sessionDirectories(detected.roots), ...exports])];
    return { ...detected, roots, detected: roots.length > 0 };
  }

  override async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const dir of await sessionDirectories(roots)) {
      const metadata = await editorChatWorkspace(dir), entries = editorChatCatalog(dir);
      const files = new Map<string, string>();
      for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        const match = entry.isFile() ? sessionFile.exec(entry.name) : undefined;
        if (match && (match[2] === 'jsonl' || !files.has(match[1]!))) files.set(match[1]!, join(dir, entry.name));
      }
      for (const id of Object.keys(entries ?? {})) {
        if (sessionFile.test(`${id}.json`) && !files.has(id) && localEditorChatEntry(entries, id) && entries?.[id].isEmpty !== true) {
          files.set(id, join(dir, `${id}.json`));
        }
      }
      for (const [id, sourcePath] of files) {
        const body = await readEditorChatFile(sourcePath, id).catch(() => undefined), data = body?.data;
        const entry = localEditorChatEntry(entries, id);
        const cwd = fileUri(data?.workingDirectory ?? entry?.workingDirectory) ?? metadata?.folder;
        const ws = metadata?.workspace;
        const fallback = basename(dir) === workspaceStore && basename(dirname(dir)) !== 'no-workspace'
          ? localProject(this.id, 'fallback', dirname(dir), null, 'Workspace without a recorded folder') : undefined;
        const { title, createdAt, updatedAt, firstVisible } = editorChatMetadata(data, entry, body?.updatedAt);
        const session = fromCwd({ agentId: this.id, sessionId: id, sourcePath, workspacePath: cwd,
          title: title || (data ? 'New Chat' : id), createdAt, updatedAt, sizeBytes: body?.sizeBytes ?? 0,
          bodyAvailable: !!firstVisible }, fallback);
        sessions.push(ws ? { ...session, project: localProject(this.id, 'native', ws, ws), projectSource: 'native' } : session);
      }
    }
    for (const path of new Set(roots.filter(isVsCodeChatExportFile))) {
      const info = await stat(path);
      if (!info?.isFile()) continue;
      try {
        const { title, createdAt, updatedAt, firstVisible, sizeBytes } = await exportSummary(path);
        const sessionId = exportId(path);
        const project = localProject(this.id, 'fallback', dirname(path), null, 'VS Code Chat exports');
        sessions.push({ agentId: this.id, sessionId, sourcePath: path, sourceProfile: path, title: title || basename(path),
          createdAt, updatedAt, sizeBytes, bodyAvailable: !!firstVisible, archived: false, project, projectSource: 'fallback' });
      } catch { warning = 'A selected VS Code Chat export was unreadable or did not match the Export Chat JSON format.'; }
    }
    return { sessions, warning };
  }

  override async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath;
    if (ref.sessionId === exportId(path) || ref.sessionId.startsWith('export-') && ref.sourceProfile !== undefined) {
      if (!isVsCodeChatExportFile(path) || ref.sessionId !== exportId(path) ||
          (ref.sourceProfile !== undefined && ref.sourceProfile !== path)) {
        fail('conflict', 'VS Code Chat export identity changed; select the file again');
      }
      const { data, createdAt, updatedAt, title, digest } = await exportSummary(path);
      const rows = editorChatRows(data.requests);
      if (!rows.length) fail('missing', 'VS Code Chat export has no readable public requests');
      return sessionFromRecords({ agent: this.id, id: ref.sessionId, path, title: title || basename(path), rows,
        created: createdAt, updated: updatedAt, sourceHash: digest,
        warnings: ['VS Code Chat export has no native session identity or verified continuation context.'] });
    }
    const assertCurrentFormat = async () => {
      if (extname(path) !== '.json' || !(await stat(`${path}l`))?.isFile()) return;
      fail('conflict', 'VS Code Chat now has a mutation log; refresh and select the current session');
    };
    await assertCurrentFormat();
    const { data, digest, updatedAt } = await readEditorChatFile(path, ref.sessionId);
    const dir = dirname(path);
    const metadata = await editorChatWorkspace(dir);
    const entry = localEditorChatEntry(editorChatCatalog(dir), ref.sessionId);
    const cwd = fileUri(data.workingDirectory ?? entry?.workingDirectory) ?? metadata?.folder;
    const meta = editorChatMetadata(data, entry, updatedAt);
    const rows = editorChatRows(data.requests);
    if (!rows.length) fail('missing', 'VS Code Chat session has no readable public requests');
    await assertCurrentFormat();
    return sessionFromRecords({ ...meta, agent: this.id, id: ref.sessionId, path, cwd, rows,
      created: meta.createdAt, updated: meta.updatedAt,
      sourceHash: createHash('sha256').update(JSON.stringify([digest, cwd, metadata?.workspace, meta.title, meta.createdAt, meta.updatedAt])).digest('hex'),
      warnings: [this.formatNote] });
  }
}
