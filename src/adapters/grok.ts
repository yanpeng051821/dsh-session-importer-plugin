import { createHash, type Hash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { cleanTitleText, normalizeTimestamp, truncateTitle } from '../ir/normalize.ts';
import { fail, ImporterError, type CanonicalContextMessage, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { fromCwd, localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableSnapshot, portableText } from './portable-context.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const summaryFile = 'summary.json', updatesFile = 'updates.jsonl', historyFile = 'chat_history.jsonl';
const maxBytes = 256 * 1024 * 1024, maxLine = 8 * 1024 * 1024;
const obj = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const nonempty = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && !v.includes('\0');
const integer = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const decoder = new TextDecoder('utf-8', { fatal: true });
const hidden = (summary: RecordData) => summary.hidden ?? (typeof summary.session_kind === 'string' && summary.session_kind.startsWith('subagent'));

async function version(path: string) {
  const info = await lstat(path, { bigint: true }).catch(error => {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!info) return;
  if (!info.isFile()) fail('invalid', 'Grok session components must be regular files');
  return { stamp: `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`,
    size: Number(info.size), updated: Number(info.mtimeMs) };
}

function parse(raw: Buffer, file: string): RecordData {
  let value: unknown;
  try { value = JSON.parse(decoder.decode(raw)); } catch { fail('invalid', `Invalid Grok ${file} record`); }
  if (!obj(value)) fail('invalid', `Invalid Grok ${file} record`);
  return value;
}

async function *records(path: string, length: number, hash: Hash, limit = maxLine, multiline = false) {
  if (length > maxBytes) fail('too-large', 'Grok session component exceeds 256 MiB');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let carry = Buffer.alloc(0);
  try {
    if (!(await handle.stat()).isFile()) fail('invalid', 'Grok session component must be a regular file');
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      length -= chunk.length;
      if (length < 0) fail('conflict', 'Grok session changed while reading; preview again');
      hash.update(chunk);
      const bytes = Buffer.concat([carry, chunk]);
      let start = 0, end = multiline ? -1 : bytes.indexOf(10);
      for (; end >= 0; start = end + 1, end = bytes.indexOf(10, start)) {
        if (end - start > limit) fail('too-large', 'Grok session record exceeds the read limit');
        if (end > start) {
          const line = bytes.subarray(start, end);
          if (line.length !== 1 || line[0] !== 13) yield parse(line, basename(path));
        }
      }
      carry = Buffer.from(bytes.subarray(start));
      if (carry.length > limit) fail('too-large', 'Grok session record exceeds the read limit');
    }
    if (length !== 0) fail('conflict', 'Grok session changed while reading; preview again');
    if (carry.length) yield parse(carry, basename(path));
  } finally { await handle.close(); }
}

async function readSummary(dir: string, info: NonNullable<Awaited<ReturnType<typeof version>>>, hash: Hash) {
  for await (const summary of records(join(dir, summaryFile), info.size, hash, 1024 * 1024, true)) {
    const sessionId = summary.info?.id, cwd = summary.info?.cwd;
    if (!nonempty(sessionId) || sessionId !== basename(dir) || !nonempty(cwd) || !isAbsolute(cwd)) {
      fail('conflict', 'Grok summary identity does not match its session directory');
    }
    const title = [summary.generated_title, summary.session_summary].find(nonempty);
    return { summary, sessionId, cwd, title: truncateTitle(cleanTitleText(title)) || sessionId,
      updated: normalizeTimestamp(summary.last_active_at ?? summary.updated_at, info.updated),
      created: normalizeTimestamp(summary.created_at, info.updated) };
  }
  fail('invalid', 'Empty Grok session summary');
}

type Tool = { id: string; offset: number; name?: string; input?: RecordData; result?: string; error?: boolean };
type Turn = { index?: number; user: string; assistant: string; timestamp: number; tools: Map<string, Tool> };

function updateTool(turn: Turn, u: RecordData) {
  if (!nonempty(u.toolCallId)) return;
  const saved = turn.tools.get(u.toolCallId);
  if (!saved && u.sessionUpdate !== 'tool_call' || saved?.result !== undefined) return;
  const tool = saved ?? { id: u.toolCallId, offset: turn.assistant.length };
  const meta = u._meta?.['x.ai/tool'];
  if (meta?.version === 1 && nonempty(meta.name)) tool.name = meta.name;
  if (obj(u.rawInput)) tool.input = u.rawInput;
  if (u.status === 'completed' || u.status === 'failed') {
    const texts = (Array.isArray(u.content) ? u.content : []).flatMap(part =>
      part?.type === 'content' && part.content?.type === 'text' && typeof part.content.text === 'string' ?
        [portableText(part.content.text)] : []);
    if (texts.length) {
      tool.result = texts.join('\n');
      tool.error = u.status === 'failed';
    }
  }
  turn.tools.set(tool.id, tool);
}

async function archive(file: string, size: number, hash: Hash, sessionId: string) {
  const timeline: (Turn | undefined)[] = [];
  let compacted = false, rewound = false, numbered = false, visible = true, current: Turn | undefined, inPrompt = false;
  let promptIndex: number | undefined;
  for await (const row of records(file, size, hash)) {
    const method = row.method ?? 'session/update';
    const n = row.params ?? row;
    if (method !== 'session/update' && method !== '_x.ai/session/update' || !obj(n) || n.sessionId !== sessionId ||
      !obj(n.update) || typeof n.update.sessionUpdate !== 'string') fail('invalid', 'Invalid or foreign Grok session update');
    const u = n.update, type = u.sessionUpdate;
    if (method === '_x.ai/session/update') {
      if (type === 'compaction_checkpoint') { compacted = true; inPrompt = false; }
      if (type === 'rewind_marker') {
        const target = u.target_prompt_index;
        if (!integer(target) || target > timeline.length || timeline.some((turn, i) =>
          turn?.index !== undefined && turn.index !== i)) fail('invalid', 'Grok rewind target is not in the observed timeline');
        rewound = true;
        timeline.length = target;
        current = undefined;
        inPrompt = false;
      }
      if (type === 'turn_completed') { inPrompt = false; current = undefined; }
      continue;
    }
    if (type !== 'user_message_chunk' && type !== 'agent_message_chunk') {
      if (current && (type === 'tool_call' || type === 'tool_call_update')) updateTool(current, u);
      inPrompt = false;
      continue;
    }
    if (!obj(u.content)) fail('invalid', 'Invalid Grok content chunk');
    const meta = u._meta ?? {};
    if (meta.hostTurn === true) { inPrompt = false; current = undefined; continue; }
    const text = u.content.type === 'text' && typeof u.content.text === 'string' ? u.content.text : '';
    if (type === 'agent_message_chunk') {
      if (current) current.assistant += text;
      inPrompt = false;
      continue;
    }
    if (meta.interjection === true) { inPrompt = false; continue; }
    const index: unknown = meta.promptIndex;
    if (index !== undefined && !integer(index)) fail('invalid', 'Invalid Grok prompt index');
    if (integer(index)) numbered = true;
    if (numbered && index === undefined) { inPrompt = false; continue; }
    const show = meta.hideFromScrollback !== true;
    if (!inPrompt || promptIndex !== index || visible !== show) {
      promptIndex = index;
      visible = show;
      current = show ? { index, user: '', assistant: '', timestamp: normalizeTimestamp(row.timestamp, 0), tools: new Map() } : undefined;
      timeline.push(current);
      inPrompt = true;
    }
    if (current) current.user += text;
  }
  return { current: timeline, compacted, rewound };
}

async function diskContext(path: string, size: number, hash: Hash, current: (Turn | undefined)[]) {
  const messages: CanonicalContextMessage[] = [];
  const prompts = current.filter((t): t is Turn & { index: number } => !!t && integer(t.index) && !!t.user.trim());
  let seen = 0, omitted = 0, valid = prompts.length === current.length && prompts.every((turn, i) => turn.index === i);
  let assistantText = '';
  const checkReply = () => {
    if (seen > 0 && assistantText.trim() !== portableText(prompts[seen - 1]?.assistant).trim()) valid = false;
    assistantText = '';
  };
  const digest = createHash('sha256');
  digest.update('grok-history-v1\0');
  try {
    for await (const row of records(path, size, digest)) {
      if (['system', 'reasoning', 'backend_tool_call'].includes(row.type)) { omitted++; continue; }
      if (row.type === 'user') {
        if (row.synthetic_reason && row.synthetic_reason !== 'human') { omitted++; continue; }
        checkReply();
        const expected = prompts[seen++];
        if (!Array.isArray(row.content) || row.content.some((p: unknown) => !obj(p) || p.type !== 'text' || typeof p.text !== 'string')) {
          valid = false; continue;
        }
        const text = portableText(row.content.map(p => p.text).join(''));
        if (!expected || row.prompt_index !== expected.index || text.trim() !== expected.user.trim()) { valid = false; continue; }
        messages.push({ role: 'user', text });
      } else if (row.type === 'assistant' && typeof row.content === 'string') {
        const calls = [];
        if (row.tool_calls != null && !Array.isArray(row.tool_calls)) valid = false;
        for (const c of Array.isArray(row.tool_calls) ? row.tool_calls : []) {
          if (!obj(c) || !nonempty(c.id) || !nonempty(c.name) || typeof c.arguments !== 'string') { valid = false; continue; }
          const tool = prompts[seen - 1]?.tools.get(c.id);
          try {
            if (!tool || tool.name !== c.name || tool.result === undefined || !isDeepStrictEqual(tool.input, JSON.parse(c.arguments))) {
              valid = false; continue;
            }
          } catch { valid = false; continue; }
          calls.push({ callId: c.id, name: c.name, argumentsJson: c.arguments });
        }
        const text = portableText(row.content);
        assistantText += text;
        if (text.trim() || calls.length) messages.push({ role: 'assistant', text, calls });
      } else if (row.type === 'tool_result' && nonempty(row.tool_call_id) && typeof row.content === 'string' &&
        (row.images === undefined || Array.isArray(row.images) && row.images.length === 0)) {
        const tool = prompts[seen - 1]?.tools.get(row.tool_call_id);
        if (tool?.result === undefined) { valid = false; continue; }
        messages.push({ role: 'tool', callId: row.tool_call_id, text: tool.result, isError: !!tool.error });
      } else valid = false;
    }
  } catch (error) {
    if (!(error instanceof ImporterError) || error.code === 'conflict') throw error;
    valid = false;
  }
  checkReply();
  hash.update(digest.digest('hex'));
  if (valid && seen === prompts.length && seen > 0) return portableSnapshot(messages, omitted, 'native-resume');
}

async function directories(roots: readonly string[]) {
  const found = new Set<string>();
  for (const root of roots) {
    for (const candidate of [root, join(root, 'sessions')]) {
      const walk = async (dir: string, depth: number): Promise<void> => {
        const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
        if (entries.some(e => e.name === summaryFile && e.isFile())) { found.add(dir); return; }
        if (depth) for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.')) await walk(join(dir, e.name), depth - 1);
      };
      await walk(candidate, 2);
    }
  }
  return found;
}

function archiveRows(turns: (Turn | undefined)[], created: number) {
  const seen = new Set<string>();
  return turns.flatMap<RecordData>(turn => {
    const user = portableText(turn?.user);
    if (!turn || !user.trim()) return [];
    const timestamp = turn.timestamp || created;
    const rows: RecordData[] = [{ role: 'user', content: user, timestamp }];
    let offset = 0;
    const addText = (end: number) => {
      const assistant = portableText(turn.assistant.slice(offset, end));
      if (assistant.trim()) rows.push({ role: 'assistant', content: assistant, timestamp });
      offset = end;
    };
    for (const tool of turn.tools.values()) {
      if (!tool.name || !tool.input || tool.result === undefined || seen.has(tool.id)) continue;
      seen.add(tool.id);
      addText(tool.offset);
      rows.push({ role: 'assistant', tool_calls: [{ type: 'function', id: tool.id,
        function: { name: tool.name, arguments: JSON.stringify(tool.input) } }], timestamp },
      { role: 'tool', toolCallId: tool.id, content: tool.result, isError: tool.error, timestamp });
    }
    addText(turn.assistant.length);
    return rows;
  });
}

export class GrokAdapter implements ProviderAdapter {
  readonly id = 'grok';
  readonly displayName = 'Grok CLI';
  readonly vendor = 'xAI';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = 'Grok CLI on-disk session updates. The archive contains the current visible timeline; rewound turns are excluded.';

  async detect(overrides: string[] = []) {
    const roots = await resolveExistingRoots([...overrides, join(process.env.GROK_HOME || join(homedir(), '.grok'), 'sessions')]);
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions = [];
    let warning: string | undefined;
    for (const dir of await directories(roots)) try {
      const meta = await version(join(dir, summaryFile));
      if (!meta) continue;
      const { summary, sessionId, title, cwd, created, updated } = await readSummary(dir, meta, createHash('sha256'));
      if (hidden(summary)) continue;
      const sourcePath = join(dir, updatesFile), body = await version(sourcePath);
      const parent = nonempty(summary.parent_session_id) ? summary.parent_session_id : undefined;
      const place = nonempty(summary.source_workspace_dir) && isAbsolute(summary.source_workspace_dir) ? summary.source_workspace_dir : cwd;
      const entry = fromCwd({ agentId: this.id, sessionId, sourcePath, workspacePath: cwd, title,
        createdAt: created, updatedAt: Math.max(updated, body?.updated ?? 0), sizeBytes: body?.size ?? 0,
        bodyAvailable: !!body?.size && body.size <= maxBytes,
        ...(parent ? { parentSessionId: parent, relation: /^subagent/.test(summary.session_kind ?? '') ? 'subagent' : 'fork' } : {}),
      });
      sessions.push({ ...entry, projectSource: 'native' as const,
        project: localProject(this.id, 'native', place, place) });
    } catch { warning = 'A Grok CLI session had unreadable or inconsistent local metadata.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const entry of (await this.discoverLocal(roots)).sessions) {
      const project = entry.project!, path = project.path!, prior = groups.get(project.id);
      groups.set(project.id, { agentId: this.id, id: project.id, path, displayName: project.displayName,
        sourceRoot: dirname(entry.sourcePath), sourceRoots: roots, existsOnDisk: prior?.existsOnDisk ?? await isDirectory(path),
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, entry.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions.filter(s => s.project?.id === workspace.id);
  }

  async readSession(ref: ExternalSessionRef) {
    const dir = dirname(ref.sourcePath);
    if (basename(ref.sourcePath) !== updatesFile || basename(dir) !== ref.sessionId) fail('invalid', 'Invalid Grok session reference');
    const paths = [summaryFile, updatesFile, historyFile].map(name => join(dir, name));
    const versions = await Promise.all(paths.map(version));
    const [meta, body, history] = versions;
    if (!meta || !body) fail('missing', 'Missing Grok summary or update log');
    const hash = createHash('sha256');
    const { summary, sessionId, cwd, title, created, updated } = await readSummary(dir, meta, hash);
    if (hidden(summary)) fail('forbidden', 'Grok session is hidden');
    if (sessionId !== ref.sessionId || ref.workspacePath !== undefined && ref.workspacePath !== cwd) fail('conflict', 'Grok source identity changed');
    hash.update('\0grok-updates\0');
    const { current, compacted, rewound } = await archive(ref.sourcePath, body.size, hash, sessionId);
    const activeContext = !compacted && !rewound && history && summary.chat_format_version === 1 ?
      await diskContext(paths[2]!, history.size, hash, current) : undefined;
    const after = await Promise.all(paths.map(version));
    if (after.some((v, i) => v?.stamp !== versions[i]?.stamp)) fail('conflict', 'Grok source changed while reading; preview again');
    // The IR has no visibility marker for rewound turns. Exclude them from the archive
    // so a budget fallback cannot accidentally put discarded prompts back in the model window.
    const rows = archiveRows(current, created);
    if (!rows.length) fail('missing', 'Grok has no readable user messages on the current timeline');
    const warnings = [this.formatNote];
    if (rewound || current.includes(undefined)) warnings.push('Grok omitted rewound or hidden prompt records.');
    const session = await sessionFromRecords({ agent: this.id, id: sessionId, path: ref.sourcePath, cwd, title,
      created, updated, rows, sourceHash: hash.digest('hex'), warnings });
    return { ...session, ...(activeContext ? { activeContext } : {}) };
  }
}
