import { lstat, readdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import type { Token } from 'stream-json/parser.js';
import { computeContentHash, normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { home } from './file-adapter.ts';
import { scanJsonArray } from './export-json-array.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { resolveExistingRoots } from './utils.ts';

const agent = 'amazon-q-ide', name = 'Amazon Q Developer (IDE)';
const note = 'Amazon Q IDE saved tab history only. It may contain a displayed summary in place of an older conversation; the original model window is not reconstructed.';
const dbName = /^chat-history-([a-f0-9]{32}|[a-f0-9]{64}|no-workspace)\.json$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const key = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 512 && !v.includes('\0');
const record = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
export const isAmazonQIdeHistory = (path: string) => dbName.test(basename(path));
const stat = (path: string) => lstat(path).catch(error => {
  if (error?.code !== 'ENOENT') throw error;
  return undefined;
});

// LokiJS 1.5 writes the collection name before its data. Forward only
// tabs.data and still validate the rest of the source before returning.
async function *selectTabs(source: AsyncIterable<Token>) {
  let root = false, collections = false, found = false, namedTabs = false, depth = 0, field = '';
  let collectionName: string | undefined, inside = false, haveCollections = false;
  for await (const token of source) {
    const { name } = token;
    if (!root) {
      root = true;
      if (name !== 'startObject') fail('invalid', 'Invalid Amazon Q IDE Loki history');
    } else if (depth === 1 && name === 'keyValue' && token.value === 'collections') {
      if (haveCollections) fail('invalid', 'Duplicate Amazon Q IDE collections');
      haveCollections = true; field = 'collections';
    } else if (depth === 1 && field === 'collections') {
      if (name !== 'startArray') fail('invalid', 'Invalid Amazon Q IDE collections');
      collections = true; field = '';
    } else if (collections && depth === 2) {
      if (name === 'startObject') { collectionName = undefined; field = ''; }
      else if (name !== 'endArray') fail('invalid', 'Invalid Amazon Q IDE collection');
    } else if (collections && depth === 3) {
      if (name === 'keyValue') field = token.value;
      else if (field === 'name') {
        if (name !== 'stringValue' || collectionName !== undefined) fail('invalid', 'Invalid Amazon Q IDE collection name');
        collectionName = token.value; field = '';
        if (collectionName === 'tabs') {
          if (namedTabs) fail('invalid', 'Duplicate Amazon Q IDE tabs collection');
          namedTabs = true;
        }
      } else if (field === 'data') {
        if (name !== 'startArray' || collectionName === undefined) fail('invalid', 'Unsupported Amazon Q IDE collection layout');
        if (collectionName === 'tabs') {
          if (found) fail('invalid', 'Duplicate Amazon Q IDE tabs collection or data');
          found = true; inside = true;
        }
        field = '';
      } else field = '';
    }
    if (inside) yield token;
    if (name === 'startArray' || name === 'startObject') depth++;
    if (name === 'endArray' || name === 'endObject') depth--;
    if (inside && depth === 3) inside = false;
    if (collections && depth === 1) collections = false;
  }
  if (!found) fail('invalid', 'Missing Amazon Q IDE tabs collection');
}

async function scanTabs(path: string, visit: (row: RecordData, id: string) => void) {
  if (!isAbsolute(path) || normalize(path) !== path || !isAmazonQIdeHistory(path)) fail('invalid', 'Invalid Amazon Q IDE database path');
  if (!(await stat(path))?.isFile()) fail('invalid', 'Amazon Q IDE history must be a regular file');
  let tabs = 0;
  return scanJsonArray(path, row => {
    if (++tabs > 100_000) fail('too-large', 'Amazon Q IDE history contains too many tabs');
    if (typeof row.historyId === 'string' && uuid.test(row.historyId)) visit(row, row.historyId);
  }, selectTabs);
}

async function *sources(roots: readonly string[]) {
  const seen = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    const info = await stat(root);
    const paths = info?.isFile() ? [root] : info?.isDirectory()
      ? (await readdir(root, { withFileTypes: true })).filter(entry => entry.isFile()).map(entry => join(root, entry.name)) : [];
    for (const path of paths) if (!seen.has(path) && isAmazonQIdeHistory(path)) { seen.add(path); yield path; }
  }
}

function decodeTab(tab: RecordData, collect: boolean) {
  if (!Array.isArray(tab.conversations)) fail('invalid', 'Unsupported Amazon Q IDE tab format');
  const rows: RecordData[] = [], ids = new Set<string>();
  let seen = 0, turns = 0, first: string | undefined, created = 0, updated = normalizeTimestamp(tab.updatedAt, 0);
  const emit = (row: RecordData) => { if (collect) rows.push(row); };
  for (const conversation of tab.conversations) {
    if (!record(conversation) || typeof conversation.conversationId !== 'string' ||
      ids.has(conversation.conversationId) || !Array.isArray(conversation.messages)) {
      fail('invalid', 'Unverifiable Amazon Q IDE conversation sequence');
    }
    ids.add(conversation.conversationId);
    const pending = new Map<string, string>();
    for (const row of conversation.messages) {
      if (++seen > 200_000) fail('too-large', 'Amazon Q IDE tab exceeds its message limit');
      if (!record(row) || typeof row.type !== 'string' || row.shouldDisplayMessage != null &&
        typeof row.shouldDisplayMessage !== 'boolean') fail('invalid', 'Unsupported Amazon Q IDE message');
      if (!['prompt', 'answer'].includes(row.type)) continue;
      const timestamp = normalizeTimestamp(row.timestamp, 0);
      updated = Math.max(updated, timestamp);
      const hasResults = Array.isArray(row.userInputMessageContext?.toolResults) &&
        row.userInputMessageContext.toolResults.length > 0;
      const text = row.shouldDisplayMessage === false || row.type === 'prompt' && hasResults ? '' : portableText(row.body);
      if (row.type === 'prompt') {
        if (hasResults && collect) for (const result of row.userInputMessageContext.toolResults as unknown[]) {
          if (!record(result) || !key(result.toolUseId) || !Array.isArray(result.content)) continue;
          const callId = pending.get(result.toolUseId);
          if (!callId) continue;
          const parts = result.content.flatMap((item: unknown) => record(item) && typeof item.text === 'string' ? [item.text] : []);
          if (result.content.length && !parts.length) continue;
          pending.delete(result.toolUseId);
          emit({ role: 'tool', toolCallId: callId, content: parts.join('\n'), isError: result.status === 'error', timestamp: timestamp || undefined });
        }
        if (!text.trim()) continue;
        pending.clear();
        first ??= text;
        turns++;
        if (!created) created = timestamp;
        emit({ role: 'user', content: text, timestamp: timestamp || undefined });
      } else if (collect) {
        pending.clear();
        if (!first || row.shouldDisplayMessage === false) continue;
        const calls = new Map<string, RecordData | undefined>();
        for (const item of Array.isArray(row.toolUses) ? row.toolUses : []) {
          if (!record(item) || !key(item.toolUseId) || !key(item.name) || !record(item.input)) continue;
          calls.set(item.toolUseId, calls.has(item.toolUseId) ? undefined : item);
        }
        const toolCalls: { id: string; type: 'function'; function: { name: string; arguments: string } }[] = [];
        for (const [id, call] of calls) {
          if (!call) continue;
          // Scope provider IDs to the observed assistant message before pairing.
          const callId = `amazon-q-ide-${seen}-${toolCalls.length}`;
          pending.set(id, callId);
          toolCalls.push({ id: callId, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.input) } });
        }
        if (text.trim() || toolCalls.length) emit({ role: 'assistant', content: text, toolCalls, timestamp: timestamp || undefined });
      }
    }
  }
  return { first, turns, rows, updated, created: created || updated };
}

function describe(path: string, size: number, tab: RecordData, body: ReturnType<typeof decodeTab>): DiscoveredSession {
  const token = dbName.exec(basename(path))![1]!;
  const project = localProject(agent, 'fallback', path, null, token === 'no-workspace' ? 'No Workspace' : `Workspace ${token.slice(0, 12)}`);
  return { agentId: agent, sessionId: tab.historyId, sourcePath: path, sourceProfile: dirname(path), project,
    projectSource: project.projectSource, sizeBytes: size, createdAt: body.created, updatedAt: body.updated,
    title: titleCandidateFromUserText(typeof tab.title === 'string' ? tab.title : undefined) || titleCandidateFromUserText(body.first) || tab.historyId,
    bodyAvailable: !!body.first, estimatedTurns: body.turns, archived: false };
}

export class AmazonQIdeAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = name;
  readonly vendor = 'AWS';
  readonly storageKind = 'json' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const roots: string[] = [];
    for (const root of await resolveExistingRoots([process.env.AMAZON_Q_IDE_HISTORY_DIR ?? '', home('.aws/amazonq/history'), ...overrides], true)) {
      for await (const _ of sources([root])) { roots.push(root); break; }
    }
    return { agentId: agent, displayName: name, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for await (const path of sources(roots)) try {
      const indexed = new Map<string, DiscoveredSession | null>();
      const size = await scanTabs(path, (tab, id) => {
        if (indexed.has(id)) {
          indexed.set(id, null);
          warning ??= 'Duplicate Amazon Q IDE tab IDs were omitted.';
          return;
        }
        indexed.set(id, null);
        try { indexed.set(id, describe(path, 0, tab, decodeTab(tab, false))); }
        catch { warning ??= 'An Amazon Q IDE tab could not be verified.'; }
      });
      for (const session of indexed.values()) if (session) sessions.push({ ...session, sizeBytes: size });
    } catch { warning ??= 'An Amazon Q IDE history database could not be verified.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, prior = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, displayName: p.displayName, path: p.id, sourceRoot: s.sourcePath,
        sourceRoots: roots, existsOnDisk: false, sessionCount: (prior?.sessionCount ?? 0) + 1,
        lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, s.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal([workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath;
    if (ref.agentId !== agent || !uuid.test(ref.sessionId) || ref.workspacePath !== undefined ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(path)) fail('invalid', 'Invalid Amazon Q IDE session reference');
    let selected: { body: ReturnType<typeof decodeTab>; info: DiscoveredSession } | undefined;
    await scanTabs(path, (tab, id) => {
      if (id !== ref.sessionId) return;
      if (selected) fail('conflict', 'Duplicate Amazon Q IDE tab ID');
      const body = decodeTab(tab, true);
      selected = { body, info: describe(path, 0, tab, body) };
    });
    if (!selected?.body.first) fail('missing', 'Amazon Q IDE tab has no readable user messages');
    const { body, info } = selected;
    const sourceHash = computeContentHash(JSON.stringify([info.sessionId, info.title, info.createdAt, info.updatedAt, body.rows]));
    return sessionFromRecords({ agent, id: info.sessionId, path, title: info.title,
      created: info.createdAt, updated: info.updatedAt, rows: body.rows, sourceHash, warnings: [note] });
  }
}
