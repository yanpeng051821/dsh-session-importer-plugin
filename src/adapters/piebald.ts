import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, normalize } from 'node:path';
import { extractChangedFiles, normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, ImporterError, type CanonicalSession, type CanonicalStep, type CanonicalTurn, type DiscoveredSession,
  type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import type { RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const agent = 'piebald', dbName = 'app.db', MiB = 1024 * 1024;
const note = 'Piebald observed branch history. DSH continuation uses a budgeted archive, not a verified native model window.';
type Db = ReturnType<typeof openReadOnly>;
const stat = (path: string) => lstat(path).catch(() => undefined);
export const isPiebaldDatabase = (path: string) => basename(path) === dbName;
const id = (v: unknown): v is string => typeof v === 'string' && /^[1-9]\d{0,18}$/.test(v) && BigInt(v) <= 9_223_372_036_854_775_807n;
const cwdOf = (v: unknown) => typeof v === 'string' && !v.includes('\0') && isAbsolute(v) ? normalize(v) : undefined;

async function databases(roots: readonly string[]) {
  const files = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    const path = (await stat(root))?.isDirectory() ? join(root, dbName) : root;
    if (isPiebaldDatabase(path) && (await stat(path))?.isFile() && await realpath(path) === path) files.add(path);
  }
  return [...files];
}

function schema(db: Db) {
  const needed = {
    projects: ['id', 'directory', 'name'],
    chats: ['id', 'title', 'created_at', 'updated_at', 'is_deleted', 'message_count', 'worktree_path', 'project_id'],
    messages: ['id', 'parent_chat_id', 'parent_message_id', 'role', 'created_at', 'updated_at', 'status', 'enabled'],
    message_parts: ['id', 'parent_chat_message_id', 'part_index', 'part_type'],
    message_part_text: ['message_part_id', 'is_thinking'],
    message_content_nodes: ['id', 'parent_text_part_id', 'node_index', 'node_type'],
    message_node_text: ['node_id', 'content'],
    message_part_tool_call: ['message_part_id', 'provider_tool_use_id', 'tool_name', 'tool_input', 'tool_result', 'tool_error', 'tool_state', 'sub_agent_chat_id'],
  };
  for (const [table, names] of Object.entries(needed)) {
    const actual = columns(db, table);
    if (!names.every(name => actual.has(name))) fail('invalid', 'Unsupported Piebald SQLite schema');
  }
  const cwd = [...columns(db, 'chats')].some(name => name.toLowerCase() === 'current_directory') ? 'c.current_directory' : 'NULL';
  return `SELECT CAST(c.id AS TEXT) AS id,c.title,c.created_at,c.updated_at,${cwd} AS cwd,c.worktree_path,
    CAST(p.id AS TEXT) AS project_id,p.directory,p.name FROM chats c LEFT JOIN projects p ON p.id=c.project_id
    WHERE coalesce(c.is_deleted,0)=0 AND c.message_count>0`;
}

interface Message {
  id: string;
  parent: string | null;
  role: unknown;
  enabled: unknown;
  status: unknown;
  created_at: unknown;
  updated_at: unknown;
}
interface Branch {
  fork?: string;
  parent?: string;
  tail: string;
  hasBody: boolean;
}

function graph(db: Db, chat: string) {
  const byId = new Map<string, Message>(), children = new Map<string, Message[]>();
  const rows = db.prepare(`SELECT CAST(id AS TEXT) AS id,CAST(parent_message_id AS TEXT) AS parent,role,enabled,status,created_at,updated_at
    FROM messages WHERE parent_chat_id=? ORDER BY created_at,id`).iterate(BigInt(chat));
  for (const row of rows) {
    if (byId.size >= 200_000) fail('too-large', 'Piebald chat exceeds the message limit');
    if (!id(row.id) || byId.has(row.id) || row.parent !== null && !id(row.parent)) fail('invalid', 'Invalid Piebald message identity');
    byId.set(row.id, { ...row, id: row.id, parent: row.parent } as Message);
  }
  if (!byId.size) return { branches: [], path: (_: Branch) => [] as Message[] };
  const userBodies = new Set(db.prepare(`SELECT DISTINCT CAST(m.id AS TEXT) AS id
    FROM messages m JOIN message_parts p ON p.parent_chat_message_id=m.id AND p.part_type='text'
    JOIN message_part_text t ON t.message_part_id=p.id AND coalesce(t.is_thinking,0)=0
    JOIN message_content_nodes n ON n.parent_text_part_id=p.id AND n.node_type='text'
    JOIN message_node_text b ON b.node_id=n.id
    WHERE m.parent_chat_id=? AND m.role='user' AND m.status='completed' AND trim(b.content)<>''`).all(BigInt(chat)).map(r => r.id));
  const roots: Message[] = [];
  for (const row of byId.values()) {
    if (row.parent === null) { roots.push(row); continue; }
    if (!byId.has(row.parent)) fail('invalid', 'Missing Piebald parent in the selected chat');
    const siblings = children.get(row.parent) ?? [];
    siblings.push(row);
    children.set(row.parent, siblings);
  }
  // Older stores without any parent links use recorded chronological order.
  if (roots.length === byId.size) {
    if (roots.some(row => row.enabled !== 1)) fail('invalid', 'Ambiguous Piebald legacy message order');
    return { branches: [{ tail: roots.at(-1)!.id, hasBody: !!userBodies.size }], path: (_: Branch) => roots };
  }
  if (roots.length !== 1) fail('invalid', 'Ambiguous Piebald message roots');
  const todo: { row: Message; fork?: string; parent?: string; hasBody: boolean }[] = [{ row: roots[0]!, hasBody: false }];
  const branches: Branch[] = [];
  let seen = 0;
  for (const task of todo) {
    let { row, hasBody } = task;
    while (true) {
      seen++;
      hasBody ||= userBodies.has(row.id);
      const kids = children.get(row.id);
      if (!kids?.length) break;
      if (kids.length === 1) { row = kids[0]!; continue; }
      const active = kids.filter(k => k.enabled === 1);
      if (active.length !== 1) fail('invalid', 'Ambiguous Piebald active branch');
      for (const child of kids) if (child !== active[0]) {
        if (todo.length >= 2_000) fail('too-large', 'Piebald chat exceeds the branch limit');
        todo.push({ row: child, fork: child.id, parent: task.fork, hasBody });
      }
      row = active[0]!;
    }
    branches.push({ fork: task.fork, parent: task.parent, tail: row.id, hasBody });
  }
  if (seen !== byId.size) fail('invalid', 'Disconnected Piebald message cycle');
  function path(branch: Branch) {
    const selected: Message[] = [];
    let row = byId.get(branch.tail);
    while (row) {
      selected.push(row);
      row = row.parent === null ? undefined : byId.get(row.parent);
    }
    return selected.reverse();
  }
  return { branches, path };
}

function sourceSet(chat: string, branch: Branch) {
  return createHash('sha256').update(JSON.stringify([chat, branch.fork ?? null, branch.tail])).digest('hex');
}

function textReader(db: Db) {
  return db.prepare(`SELECT n.node_index,CASE WHEN length(CAST(b.content AS BLOB))<=? THEN b.content END AS content
    FROM message_content_nodes n LEFT JOIN message_node_text b ON b.node_id=n.id
    WHERE n.parent_text_part_id=? AND n.node_type='text' ORDER BY n.node_index,n.id`);
}

function titleFallback(db: Db, rows: readonly Message[], fork?: string) {
  const p = db.prepare(`SELECT CAST(p.id AS TEXT) AS id FROM message_parts p JOIN message_part_text t ON t.message_part_id=p.id
    WHERE p.parent_chat_message_id=? AND p.part_type='text' AND coalesce(t.is_thinking,0)=0 ORDER BY p.part_index,p.id LIMIT 1`);
  const text = textReader(db);
  let afterFork = !fork, inspected = 0;
  for (const row of rows) {
    afterFork ||= row.id === fork;
    if (!afterFork || row.role !== 'user' || row.status !== 'completed') continue;
    if (++inspected > 32) break;
    const first = p.get(BigInt(row.id));
    if (!id(first?.id)) continue;
    let value = '';
    for (const node of text.iterate(8 * 1024, BigInt(first.id))) {
      if (typeof node.content !== 'string') break;
      value += node.content;
      if (value.length >= 512) break;
    }
    const title = titleCandidateFromUserText(value);
    if (title) return title;
  }
}

function owner(db: Db, chat: string) {
  const rows = db.prepare(`SELECT DISTINCT CAST(m.parent_chat_id AS TEXT) AS id
    FROM message_part_tool_call t JOIN message_parts p ON p.id=t.message_part_id AND p.part_type='tool_call'
    JOIN messages m ON m.id=p.parent_chat_message_id AND m.role='assistant' AND m.status='completed'
    JOIN chats c ON c.id=m.parent_chat_id AND coalesce(c.is_deleted,0)=0 AND c.message_count>0
    WHERE t.sub_agent_chat_id=? AND m.parent_chat_id<>? LIMIT 2`).all(BigInt(chat), BigInt(chat));
  return rows.length === 1 && id(rows[0]?.id) ? rows[0].id : undefined;
}

function describe(path: string, size: number, meta: RecordData, branch: Branch, first?: string, subagentOwner?: string) {
  const chat = String(meta.id), sessionId = branch.fork ? `${chat}-${branch.fork}` : chat;
  const workspacePath = cwdOf(meta.worktree_path) ?? cwdOf(meta.cwd) ?? cwdOf(meta.directory);
  const projectPath = cwdOf(meta.directory) ?? workspacePath;
  const project = localProject(agent, id(meta.project_id) ? 'native' : projectPath ? 'cwd' : 'fallback',
    JSON.stringify([path, meta.project_id ?? projectPath ?? null]), projectPath ?? null,
    titleCandidateFromUserText(meta.name) ?? (projectPath ? undefined : 'Piebald'));
  const title = titleCandidateFromUserText(meta.title);
  const parentSessionId = branch.fork ? branch.parent ? `${chat}-${branch.parent}` : chat : subagentOwner;
  const createdAt = normalizeTimestamp(meta.created_at, 0);
  return { agentId: agent, sourcePath: path, sourceProfile: path, sourceSetId: sourceSet(chat, branch), sessionId, workspacePath,
    title: branch.fork ? first ?? `${title ?? chat} (fork ${branch.fork})` : title ?? first ?? chat,
    createdAt, updatedAt: normalizeTimestamp(meta.updated_at, createdAt), sizeBytes: size,
    bodyAvailable: branch.hasBody, archived: false, project, projectSource: project.projectSource,
    parentSessionId, rootSessionId: branch.fork ? chat : undefined,
    relation: branch.fork ? 'fork' : subagentOwner ? 'subagent' : undefined } satisfies DiscoveredSession;
}

function transcript(db: Db, rows: readonly Message[], created: number) {
  const turns: CanonicalTurn[] = [], files = new Set<string>(), calls = new Set<string>();
  const parts = db.prepare(`SELECT CAST(p.id AS TEXT) AS id,p.part_index,p.part_type,t.is_thinking,
    t.message_part_id IS NOT NULL AS text_exists FROM message_parts p
    LEFT JOIN message_part_text t ON t.message_part_id=p.id WHERE p.parent_chat_message_id=? ORDER BY p.part_index,p.id`);
  const text = textReader(db);
  const tool = db.prepare(`SELECT provider_tool_use_id,tool_name,
    CASE WHEN length(CAST(tool_input AS BLOB))<=? THEN tool_input END AS args,
    CASE WHEN length(CAST(tool_result AS BLOB))<=? THEN tool_result END AS result,
    CASE WHEN length(CAST(tool_error AS BLOB))<=? THEN tool_error END AS error,
    max(coalesce(length(CAST(tool_result AS BLOB)),0),coalesce(length(CAST(tool_error AS BLOB)),0)) AS output_bytes
    FROM message_part_tool_call WHERE message_part_id=?`);
  let turn: CanonicalTurn | undefined, thinking = 0, omitted = 0, bytes = 0;
  const charge = (value: string) => {
    bytes += Buffer.byteLength(value);
    if (bytes > 64 * MiB) fail('too-large', 'Piebald public history exceeds 64 MiB');
    return value;
  };
  for (const row of rows) {
    if (row.role === 'user') turn = undefined;
    if (row.status !== 'completed' || row.role !== 'user' && row.role !== 'assistant' || row.role === 'assistant' && !turn) {
      omitted++;
      continue;
    }
    const textParts: string[] = [], toolCalls: CanonicalStep['toolCalls'] = [];
    let last = -1;
    for (const part of parts.iterate(BigInt(row.id))) {
      if (!id(part.id) || typeof part.part_index !== 'number' || part.part_index <= last) fail('invalid', 'Ambiguous Piebald part order');
      last = part.part_index;
      if (part.part_type === 'text') {
        if (!part.text_exists) fail('invalid', 'Missing Piebald text part');
        if (part.is_thinking === 1) { thinking++; continue; }
        const chunks: string[] = [];
        let nodeIndex = -1;
        for (const node of text.iterate(16 * MiB, BigInt(part.id))) {
          if (typeof node.content !== 'string' || typeof node.node_index !== 'number' || node.node_index <= nodeIndex) {
            fail('invalid', 'Invalid or oversized Piebald text node');
          }
          nodeIndex = node.node_index;
          chunks.push(charge(node.content));
        }
        const value = portableText(chunks.join('')).trim();
        if (value) textParts.push(value);
      } else if (part.part_type === 'tool_call' && row.role === 'assistant') {
        const item = tool.get(16 * MiB, 16 * MiB, 16 * MiB, BigInt(part.id));
        if (!item || typeof item.provider_tool_use_id !== 'string' || !item.provider_tool_use_id.trim() ||
            typeof item.tool_name !== 'string' || !item.tool_name.trim() || typeof item.args !== 'string') fail('invalid', 'Invalid Piebald tool call');
        if (Number(item.output_bytes) > 16 * MiB) fail('too-large', 'Piebald tool output exceeds 16 MiB');
        let arg: unknown;
        try { arg = item.args.trim() ? JSON.parse(item.args) : {}; } catch { fail('invalid', 'Invalid Piebald tool arguments'); }
        if (!arg || typeof arg !== 'object' || Array.isArray(arg)) fail('invalid', 'Invalid Piebald tool arguments');
        const callId = item.provider_tool_use_id;
        if (calls.has(callId)) fail('invalid', 'Duplicate Piebald tool call ID');
        calls.add(callId);
        const argumentsJson = charge(JSON.stringify(arg)), result = item.result ?? item.error;
        toolCalls.push({ callId, name: charge(item.tool_name), argumentsJson,
          ...(typeof result === 'string' ? { resultText: charge(portableText(result)), isError: typeof item.error === 'string' } : {}) });
        for (const path of extractChangedFiles(item.tool_name, argumentsJson)) files.add(path);
      } else omitted++;
    }
    const content = textParts.join('\n');
    if (row.role === 'user' && content) {
      turn = { index: turns.length, timestamp: normalizeTimestamp(row.created_at, created), userText: content, steps: [] };
      turns.push(turn);
    } else if (turn && (content || toolCalls.length)) {
      turn.steps.push({ assistantText: content, toolCalls, droppedThinkingCount: 0 });
    }
  }
  return { turns, changedFiles: [...files], droppedThinkingCount: thinking, droppedSystemInjections: omitted };
}

export class PiebaldAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'Piebald';
  readonly vendor = 'Piebald AI';
  readonly storageKind = 'sqlite' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const roots = await databases([process.env.PIEBALD_DIR ?? '', join(homedir(), 'Library/Application Support/piebald'),
      join(homedir(), '.local/share/piebald'), join(homedir(), 'AppData/Roaming/piebald'), ...overrides]);
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, roots, detected: !!roots.length };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of await databases(roots)) try {
      const db = openReadOnly(path), size = (await stat(path))?.size ?? 0;
      try {
        for (const meta of db.prepare(schema(db)).iterate()) {
          if (!id(meta.id)) continue;
          try {
            const g = graph(db, meta.id), parent = owner(db, meta.id);
            const hasTitle = typeof meta.title === 'string' && !!titleCandidateFromUserText(meta.title);
            for (const branch of g.branches) {
              const first = branch.hasBody && (branch.fork || !hasTitle) ? titleFallback(db, g.path(branch), branch.fork) : undefined;
              sessions.push(describe(path, size, meta, branch, first, parent));
            }
          } catch { warning = 'Some Piebald chats could not be inspected safely.'; }
        }
      } finally { db.close(); }
    } catch { warning = 'A Piebald database could not be inspected safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const item of (await this.discoverLocal(roots)).sessions) {
      const p = item.project!, prior = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.path ?? '', displayName: p.displayName, sourceRoot: item.sourcePath,
        sourceRoots: roots, existsOnDisk: !!p.path && (prior?.existsOnDisk ?? await isDirectory(p.path)),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, item.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef): Promise<CanonicalSession> {
    const path = ref.sourcePath, match = /^(\d+)(?:-(\d+))?$/.exec(ref.sessionId);
    const chat = match?.[1], fork = match?.[2];
    if (ref.agentId !== agent || !id(chat) || fork !== undefined && !id(fork) || !isAbsolute(path) || normalize(path) !== path ||
        !isPiebaldDatabase(path) || ref.sourceProfile !== undefined && ref.sourceProfile !== path ||
        !(await stat(path))?.isFile() || await realpath(path) !== path) fail('invalid', 'Invalid Piebald session reference');
    try {
      const db = openReadOnly(path);
      try {
        const meta = db.prepare(`${schema(db)} AND c.id=?`).get(BigInt(chat));
        if (!meta) fail('missing', 'Piebald chat does not exist or was deleted');
        const g = graph(db, chat), branch = g.branches.find(b => b.fork === fork);
        if (!branch || ref.sourceSetId !== undefined && ref.sourceSetId !== sourceSet(chat, branch)) {
          fail('conflict', 'Piebald branch changed; refresh the local index');
        }
        const rows = g.path(branch), first = titleFallback(db, rows, fork);
        const info = describe(path, 0, meta, branch, first, owner(db, chat));
        if (ref.workspacePath !== undefined && ref.workspacePath !== info.workspacePath) fail('conflict', 'Piebald working directory changed');
        const history = transcript(db, rows, info.createdAt);
        if (!history.turns.length) fail('missing', 'Piebald chat has no readable public user turns');
        const hash = createHash('sha256').update(JSON.stringify(info));
        for (const turn of history.turns) hash.update(JSON.stringify(turn));
        return { ...history, sourceAgent: agent, sourceSessionId: info.sessionId, sourcePath: path, sourceHash: hash.digest('hex'),
          originalCwd: info.workspacePath, title: info.title, createdAt: info.createdAt, updatedAt: info.updatedAt, compactions: [],
          warnings: [note], parentSessionId: info.parentSessionId, rootSessionId: info.rootSessionId, relation: info.relation };
      } finally { db.close(); }
    } catch (error) {
      if (error instanceof ImporterError) throw error;
      fail('invalid', 'Piebald database could not be read safely');
    }
  }
}
