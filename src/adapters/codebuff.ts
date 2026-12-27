import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import filter from 'stream-json/filters/filter.js';
import parser, { type Token } from 'stream-json/parser.js';
import streamArray, { type StreamArrayItem } from 'stream-json/streamers/stream-array.js';
import { cleanTitleText, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, ImporterError, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace,
  type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { resolveExistingRoots } from './utils.ts';

const agent = 'codebuff';
const filename = 'chat-messages.json';
const note = 'Codebuff / Freebuff CLI public transcript. Separate runtime state does not attest the continuation window.';
const chatName = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z$/;
const catalogReadLimit = 256 * 1024;
const messageFields = new Set(['id', 'variant', 'content', 'timestamp']);
const blockFields = new Set(['type', 'textType', 'content', 'toolCallId', 'toolName', 'input', 'output', 'includeToolCall', 'isError']);
const internalTools = new Set(['spawn_agent_inline', 'spawn_agents', 'end_turn', 'ask_user']);
const hideableTools = new Set(['set_output', 'set_messages', 'add_message']);
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const absPath = (path: string) => isAbsolute(path) && resolve(path) === path && !path.includes('\0');
const isObject = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && !v.includes('\0');
const info = (path: string): Promise<BigIntStats | undefined> => lstat(path, { bigint: true }).catch(error => {
  if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  return undefined;
});
const stamp = (s: BigIntStats | undefined) => s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

function identify(path: string) {
  const dir = dirname(path), chats = dirname(dir), project = dirname(chats), projects = dirname(project);
  const name = basename(dir);
  if (!absPath(path) || basename(path) !== filename || basename(chats) !== 'chats' ||
      basename(projects) !== 'projects' || !chatName.test(name)) return;
  const date = name.replace(/T(\d\d)-(\d\d)-/, 'T$1:$2:');
  const created = Date.parse(date);
  if (!Number.isFinite(created) || new Date(created).toISOString() !== date) return;
  return { dir, project, profile: dirname(projects), id: `${basename(project)}:${name}`, created };
}

export const isCodebuffTranscript = (path: string) => !!identify(path);

async function children(path: string) {
  if (!(await info(path))?.isDirectory()) return [];
  return (await readdir(path, { withFileTypes: true })).filter(entry => entry.isDirectory())
    .map(entry => join(path, entry.name));
}

async function pathsFor(root: string) {
  if (isCodebuffTranscript(root)) return [root];
  if (isCodebuffTranscript(join(root, filename))) return [join(root, filename)];
  const paths: string[] = [];
  const projects = basename(root) === 'projects' ? root : join(root, 'projects');
  const chats = basename(root) === 'chats' && basename(dirname(dirname(root))) === 'projects' ? root :
    basename(dirname(root)) === 'projects' ? join(root, 'chats') : undefined;
  for (const group of chats ? [chats] : (await children(projects)).map(project => join(project, 'chats'))) {
    for (const dir of await children(group)) if (chatName.test(basename(dir))) paths.push(join(dir, filename));
  }
  return paths;
}

async function sidecar(path: string) {
  const before = await info(path);
  const revision = stamp(before);
  if (!before?.isFile() || before.size > 65536n) return { revision };
  const fd = await open(path, flags);
  try {
    if (stamp(before) !== stamp(await fd.stat({ bigint: true }))) fail('conflict', 'Codebuff metadata changed while opening');
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) fail('conflict', 'Codebuff metadata changed while reading');
      offset += bytesRead;
    }
    if (revision !== stamp(await fd.stat({ bigint: true })) || revision !== stamp(await info(path))) {
      fail('conflict', 'Codebuff metadata changed while reading');
    }
    return { raw: bytes.toString('utf8'), revision };
  } finally { await fd.close(); }
}

const titleFrom = (value: string | undefined) => truncateTitle(cleanTitleText(value));

function publicPrompt(row: RecordData) {
  if (row.variant !== 'user') return '';
  const blocks: unknown[] = Array.isArray(row.blocks) ? row.blocks : [];
  const content = portableText(row.content);
  return content.trim() ? content : blocks.flatMap(b =>
    isObject(b) && b.type === 'text' && (b.textType === undefined || b.textType === 'text') && text(b.content)
      ? [portableText(b.content)] : []).join('\n');
}

// The parser streams strings/numbers. Pack only selected fields, after dropping
// the old embedded RunState, attachment bytes and other non-dialogue branches.
async function* packSelected(source: AsyncIterable<Token>) {
  let chunks: string[] = [], chars = 0, tokens = 0;
  for await (const token of source) {
    if (++tokens > 1_000_000) fail('too-large', 'Codebuff public transcript has too many fields');
    if ('value' in token && typeof token.value === 'string' && (chars += token.value.length) > 32 * 1024 * 1024) {
      fail('too-large', 'Codebuff public transcript exceeds the 32 Mi-character limit');
    }
    switch (token.name) {
      case 'startString': case 'startNumber': chunks = []; break;
      case 'stringChunk': case 'numberChunk': chunks.push(token.value); break;
      case 'endString': case 'endNumber': {
        const value = chunks.join('');
        chunks = [];
        yield token.name === 'endString' ? { name: 'stringValue', value } : { name: 'numberValue', value };
        break;
      }
      default: yield token;
    }
  }
}

async function scan(path: string, before: BigIntStats, onRow: (row: RecordData) => boolean | void, head = false) {
  const fd = await open(path, flags);
  const hash = createHash('sha256'), stop = new AbortController();
  let found = false;
  try {
    if (stamp(before) !== stamp(await fd.stat({ bigint: true }))) fail('conflict', 'Codebuff transcript changed while opening');
    if (before.size < 2n || before.size > BigInt(Number.MAX_SAFE_INTEGER)) fail('invalid', 'Invalid Codebuff transcript size');
    const end = (head ? Math.min(Number(before.size), catalogReadLimit) : Number(before.size)) - 1;
    const bytes = fd.createReadStream({ start: 0, end, autoClose: false });
    try {
      await pipeline(
        bytes,
        async function* (source: AsyncIterable<Buffer>) {
          const utf8 = new TextDecoder('utf-8', { fatal: true });
          for await (const chunk of source) {
            if (!head) hash.update(chunk);
            yield utf8.decode(chunk, { stream: true });
          }
          yield utf8.decode();
        },
        parser.asStream({ packStrings: false, packNumbers: false, streamKeys: false, maxDepth: 256, maxPackedLength: 65536 }),
        filter.asStream({
          streamValues: true, streamKeys: false, acceptObjects: true, maxDepth: 256,
          filter: (keys, token) => {
            if (!keys.length && token.name !== 'startArray') fail('invalid', 'Invalid Codebuff transcript JSON: expected an array');
            if (typeof keys[0] !== 'number' || typeof keys[1] !== 'string') return false;
            return (keys.length === 2 && messageFields.has(keys[1]) &&
                (token.name === 'startString' || keys[1] === 'timestamp' && token.name === 'startNumber')) ||
              (keys.length === 4 && keys[1] === 'blocks' && typeof keys[2] === 'number' &&
                typeof keys[3] === 'string' && blockFields.has(keys[3]) &&
                (token.name === 'startString' || (keys[3] === 'input' && token.name === 'startObject') ||
                  token.name === 'trueValue' || token.name === 'falseValue'));
          },
        }),
        packSelected,
        streamArray.asStream(),
        async (source: AsyncIterable<StreamArrayItem>) => {
          for await (const { value } of source) if (isObject(value) && onRow(value) && head) {
            found = true;
            stop.abort();
            return;
          }
        },
        { signal: stop.signal },
      );
    } catch (error) {
      if (!head || (!found && before.size <= BigInt(end + 1))) {
        if (error instanceof ImporterError) throw error;
        fail('invalid', 'Invalid Codebuff transcript JSON');
      }
    }
    if (!head && (stamp(before) !== stamp(await fd.stat({ bigint: true })) || stamp(before) !== stamp(await info(path)))) {
      fail('conflict', 'Codebuff transcript changed while reading; preview again');
    }
    return head ? undefined : hash.digest('hex');
  } finally { await fd.close(); }
}

export class CodebuffAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'Codebuff / Freebuff CLI';
  readonly vendor = 'Codebuff';
  readonly storageKind = 'json' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const env = [process.env.FREEBUFF_CONFIG_DIR, process.env.CODEBUFF_DIR].filter((p): p is string => !!p && isAbsolute(p));
    const roots = await resolveExistingRoots([...env, join(homedir(), '.config', 'manicode', 'projects'), ...overrides], true);
    const accepted = (await Promise.all(roots.map(async path => {
      const entry = await info(path);
      return entry?.isDirectory() || entry?.isFile() && isCodebuffTranscript(path) ? path : undefined;
    }))).filter((path): path is string => path !== undefined);
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind,
      detected: !!accepted.length, roots: accepted };
  }

  async discoverLocal(roots: readonly string[]) {
    const paths = new Set<string>(), sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const root of roots) try {
      for (const path of await pathsFor(root)) paths.add(path);
    } catch { warning = 'A Codebuff project directory could not be read.'; }
    for (const path of paths) try {
      const identity = identify(path), before = await info(path);
      if (!identity || !before?.isFile() || await realpath(path) !== path) continue;
      const { dir, project, profile, id, created } = identity;
      const savedTitle = titleFrom((await sidecar(join(dir, 'chat-title.txt'))).raw);
      const size = Number(before.size);
      let first = '';
      if (size > 2 && (!savedTitle || size <= catalogReadLimit)) {
        const meta = (await sidecar(join(dir, 'chat-meta.json'))).raw;
        if (meta) try {
          const cached: unknown = JSON.parse(meta);
          if (isObject(cached) && Number.isSafeInteger(cached.messageCount) && cached.messageCount > 0 &&
            cached.messagesSize === size && cached.messagesMtimeMs === (await statMtime(path, before)) &&
            text(cached.firstPrompt) && cached.firstPrompt !== '(empty chat)') first = cached.firstPrompt;
        } catch { /* Rebuild the prompt hint from a bounded transcript prefix. */ }
        if (!first) await scan(path, before, row => !!(first = publicPrompt(row)).trim(), true).catch(() => undefined);
      }
      sessions.push({ agentId: agent, sessionId: id, sourcePath: path, sourceProfile: profile,
        project: localProject(agent, 'native', project, null, basename(project)), projectSource: 'native',
        title: savedTitle || titleCandidateFromUserText(first) || id, createdAt: created,
        updatedAt: Number(before.mtimeMs), sizeBytes: size, bodyAvailable: !!first.trim() || size > catalogReadLimit, archived: false });
    } catch { warning = 'A Codebuff transcript or its metadata could not be inspected safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const groups = new Map<string, ExternalWorkspace>();
    for (const row of (await this.discoverLocal(roots)).sessions) {
      const p = row.project!, prior = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, displayName: p.displayName, path: '',
        sourceRoot: row.sourceProfile!, sourceRoots: roots, existsOnDisk: false,
        sessionCount: (prior?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(row.updatedAt, prior?.lastActiveAt ?? 0) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(row => row.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath, identity = identify(path);
    if (ref.agentId !== agent || !identity || identity.id !== ref.sessionId || ref.workspacePath !== undefined ||
        (ref.sourceProfile !== undefined && identity.profile !== ref.sourceProfile)) fail('invalid', 'Invalid Codebuff session reference');
    const before = await info(path);
    if (!before) fail('missing', 'Codebuff transcript is unavailable');
    if (!before.isFile() || await realpath(path) !== path) fail('invalid', 'Codebuff transcript must be a regular file');
    const titlePath = join(identity.dir, 'chat-title.txt');
    const nativeTitle = await sidecar(titlePath), rows: RecordData[] = [];
    const ids = new Set<string>();
    let users = 0, thinking = 0;
    const hash = await scan(path, before, row => {
      // CLI timestamps can be local clock strings; the native message ID carries Unix milliseconds.
      const idTime = typeof row.id === 'string' ? /^(?:user|ai)-(\d{13})(?:-|$)/.exec(row.id)?.[1] : undefined;
      const timestamp = typeof row.timestamp === 'number' || /^\d{4}-\d\d-\d\dT/.test(row.timestamp ?? '')
        ? normalizeTimestamp(row.timestamp, identity.created) : idTime ? Number(idTime) : identity.created;
      const prompt = publicPrompt(row);
      if (prompt.trim()) {
        users++;
        rows.push({ role: 'user', content: prompt, timestamp });
        return;
      }
      if (!users || row.variant !== 'ai' || !text(row.id) || /^(sys|divider|error|bash-result)-/.test(row.id)) return;
      const blocks: unknown[] = Array.isArray(row.blocks) ? row.blocks : [];
      const add = (content: unknown) => {
        const value = portableText(content);
        if (value.trim()) rows.push({ role: 'assistant', content: value, timestamp });
      };
      if (!blocks.length) add(row.content);
      for (const block of blocks) if (isObject(block)) {
        if (block.type === 'text') {
          if (block.textType === 'reasoning') thinking++;
          else if (block.textType === undefined || block.textType === 'text') add(block.content);
        } else if (block.type === 'tool' && text(block.toolCallId) && text(block.toolName) &&
            !internalTools.has(block.toolName) && (block.includeToolCall !== false || !hideableTools.has(block.toolName))) {
          if (ids.has(block.toolCallId)) fail('invalid', 'Duplicate Codebuff tool call ID');
          ids.add(block.toolCallId);
          rows.push({ role: 'assistant', toolCalls: [{ type: 'toolCall', id: block.toolCallId, name: block.toolName,
            arguments: isObject(block.input) ? block.input : {} }], timestamp });
          if (typeof block.output === 'string') rows.push({ role: 'tool', toolCallId: block.toolCallId,
            content: block.output, timestamp, isError: block.isError === true });
        }
      }
    });
    if (nativeTitle.revision !== stamp(await info(titlePath))) fail('conflict', 'Codebuff title changed; preview again');
    if (!users) fail('missing', 'No readable user turns in the Codebuff transcript');
    const title = titleFrom(nativeTitle.raw);
    const sourceHash = createHash('sha256').update(JSON.stringify([identity.id, hash, title])).digest('hex');
    const session = await sessionFromRecords({ agent, id: identity.id, path, created: identity.created,
      updated: Number(before.mtimeMs), title, rows, sourceHash, warnings: [note] });
    return { ...session, droppedThinkingCount: thinking };
  }
}

async function statMtime(path: string, before: BigIntStats) {
  // The CLI serializes its Number mtimeMs, including the fractional part.
  const fd = await open(path, flags);
  try {
    if (stamp(before) !== stamp(await fd.stat({ bigint: true }))) return;
    return (await fd.stat()).mtimeMs;
  } finally { await fd.close(); }
}
