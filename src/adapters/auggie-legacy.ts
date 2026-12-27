import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, normalize } from 'node:path';
import { normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, type DiscoveredSession } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';

const agent = 'auggie';
const name = /^([a-zA-Z0-9_-]{1,200})\.json$/;
export const isAuggieLegacyFile = (path: string) => name.test(basename(path)) && !/-backup\d+\.json$/.test(path);
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const key = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 4096 && !v.includes('\0');
const stamp = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

async function snapshot(path: string) {
  if (!isAbsolute(path) || normalize(path) !== path || !isAuggieLegacyFile(path) || await realpath(path) !== path) {
    fail('invalid', 'Invalid legacy Auggie session path');
  }
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile()) fail('invalid', 'Legacy Auggie session must be a regular file');
    if (before.size > 64n * 1024n * 1024n) fail('too-large', 'Legacy Auggie session exceeds 64 MiB');
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) fail('conflict', 'Legacy Auggie session changed while reading');
      offset += bytesRead;
    }
    if (stamp(before) !== stamp(await fd.stat({ bigint: true })) ||
      stamp(before) !== stamp(await lstat(path, { bigint: true })) || await realpath(path) !== path) {
      fail('conflict', 'Legacy Auggie session changed while reading');
    }
    let data: unknown;
    try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { fail('invalid', 'Malformed legacy Auggie snapshot'); }
    const id = name.exec(basename(path))![1]!;
    if (!object(data) || data.sessionId !== id || !Array.isArray(data.chatHistory) ||
      typeof data.created !== 'string' || !Number.isFinite(Date.parse(data.created)) ||
      typeof data.modified !== 'string' || !Number.isFinite(Date.parse(data.modified))) fail('invalid', 'Invalid legacy Auggie session identity or schema');
    if (data.isCloudAgent === true || data.remoteCreatedAt != null || data.chatHistory.some(row => row?.source === 'remote')) {
      fail('invalid', 'Remote Auggie snapshots are not supported by the local CLI reader');
    }
    return { data, id, bytes };
  } finally { await fd.close(); }
}

const nodes = (v: unknown): RecordData[] => Array.isArray(v) ? v.filter(object) : [];
const texts = (parts: unknown[]) => parts.map(portableText).filter(text => text.trim()).join('\n');
const supervisor = (v: unknown) => typeof v === 'string' && v.trim().startsWith('<supervisor>') &&
  v.trim().endsWith('</supervisor>') && v.includes('<summary');

export async function readAuggieLegacy(path: string, archive: boolean) {
  const { data, id, bytes } = await snapshot(path);
  const createdAt = normalizeTimestamp(data.created, 0), updatedAt = Math.max(createdAt, normalizeTimestamp(data.modified, 0));
  const sourceProfile = dirname(path), projectRoots = new Set<string>();
  const rows: RecordData[] = [], pending = new Map<string, string>();
  let prompt: string | undefined, turns = 0, thinking = 0, started = false;
  const emit = (row: RecordData) => { if (archive) rows.push(row); };
  if (data.chatHistory.length > 100_000) fail('too-large', 'Legacy Auggie session exceeds its exchange limit');
  for (const [index, row] of data.chatHistory.entries()) {
    if (!object(row) || !object(row.exchange)) fail('invalid', 'Unsupported legacy Auggie exchange');
    const exchange = row.exchange, request = nodes(exchange.request_nodes), response = nodes(exchange.response_nodes);
    const timestamp = normalizeTimestamp(row.finishedAt, updatedAt);
    for (const node of request) {
      if (node.type !== 4) continue;
      const first = node.ide_state_node?.workspace_folders?.[0];
      const cwd = first?.repository_root ?? first?.folder_root;
      if (key(cwd) && isAbsolute(cwd)) projectRoots.add(cwd);
    }
    const summaries = request.filter(node => node.type === 10 || node.type === 0 && supervisor(node.text_node?.content));
    if (row.isHistorySummary === true || summaries.length) {
      for (const node of summaries) {
        const summary = portableText(node.history_summary_node?.summary_text ?? node.text_node?.content);
        if (summary.trim()) emit({ type: 'compaction', summary, timestamp, sourceBoundary: true });
      }
      pending.clear();
      started = false;
      continue;
    }
    if (exchange.silent === true || row.silent === true) { pending.clear(); started = false; continue; }
    const user = portableText(typeof exchange.request_message === 'string' && exchange.request_message.trim()
      ? exchange.request_message : texts(request.filter(node => node.type === 0).map(node => node.text_node?.content)));
    if (started) for (const node of request) {
      const result = node.tool_result_node;
      if (node.type !== 1 || !object(result) || !key(result.tool_use_id)) continue;
      const callId = pending.get(result.tool_use_id);
      if (!callId) continue;
      const text = texts(nodes(result.content_nodes).filter(part => part.type === 1).map(part => part.text_content)) ||
        portableText(result.content);
      if (!text && nodes(result.content_nodes).length) continue;
      pending.delete(result.tool_use_id);
      emit({ role: 'tool', toolCallId: callId, content: text, isError: result.is_error === true, timestamp });
    }
    if (user.trim()) {
      prompt ??= user;
      turns++;
      started = true;
      emit({ role: 'user', content: user, timestamp });
    }
    pending.clear();
    if (!started) continue;
    const text = portableText(typeof exchange.response_text === 'string' && exchange.response_text.trim()
      ? exchange.response_text : texts(response.filter(node => node.type === 0).map(node => node.content)));
    const calls = [];
    for (const [ordinal, node] of response.entries()) {
      if (node.thinking != null) thinking++;
      const call = node.tool_use;
      if (node.type !== 5 || !object(call) || !key(call.tool_use_id) || !key(call.tool_name) ||
        typeof call.input_json !== 'string' || pending.has(call.tool_use_id)) continue;
      let args: unknown;
      try { args = JSON.parse(call.input_json); } catch { continue; }
      if (!object(args)) continue;
      const callId = `auggie-legacy-${index}-${ordinal}`;
      pending.set(call.tool_use_id, callId);
      calls.push({ id: callId, type: 'function', function: { name: call.tool_name, arguments: call.input_json } });
    }
    if (text.trim() || calls.length) emit({ role: 'assistant', content: text, tool_calls: calls, timestamp });
  }
  const cwd = projectRoots.size === 1 ? [...projectRoots][0] : undefined;
  const workspaceId = key(data.workspaceId) ? data.workspaceId : undefined;
  const project = localProject(agent, workspaceId ? 'native' : cwd ? 'cwd' : 'fallback',
    JSON.stringify([sourceProfile, workspaceId ?? cwd]), cwd ?? null,
    cwd ? undefined : 'Auggie Legacy Workspace');
  const summary: DiscoveredSession = { agentId: agent, sessionId: id, sourcePath: path, sourceProfile, workspacePath: cwd, project,
    projectSource: project.projectSource, title: [data.customTitle, data.title, prompt].filter(key).map(v => titleCandidateFromUserText(v)).find(Boolean) ?? id,
    bodyAvailable: !!prompt, createdAt, updatedAt, sizeBytes: bytes.length, estimatedTurns: turns, archived: false,
    ...(key(data.parentConversationId) && data.parentConversationId !== id
      ? { parentSessionId: data.parentConversationId, relation: 'child' as const } : {}) };
  return { summary, async canonical() {
    if (!archive || !summary.bodyAvailable) fail('missing', 'Legacy Auggie snapshot has no readable user messages');
    const result = await sessionFromRecords({ agent, id, path, title: summary.title, cwd, created: createdAt, updated: updatedAt,
      rows, sourceHash: createHash('sha256').update(bytes).digest('hex'), warnings: [
        'Legacy Auggie CLI exchange snapshot. Only observed history is imported; the original model window is not verified.',
      ] });
    return { ...result, parentSessionId: summary.parentSessionId, relation: summary.relation, droppedThinkingCount: thinking };
  } };
}
