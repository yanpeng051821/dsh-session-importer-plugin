import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { rolloutJsonRows } from '../compiler/codex-rollout.ts';
import { computeContentHash, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, ImporterError, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { isDirectory, resolveExistingRoots } from './utils.ts';

const agent = 'visualstudio-copilot';
const displayName = 'Visual Studio Copilot';
const note = 'Visual Studio Copilot conversation reconstructed from telemetry; original completeness and model window are unverified.';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const traceFile = /_VSGitHubCopilot_traces\.jsonl$/i;
const obj = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string => typeof v === 'string' ? v : '';
const array = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const cleanId = (v: unknown) => str(v).trim();
const conversation = (v: unknown) => uuid.test(cleanId(v)) ? cleanId(v).toLowerCase() : cleanId(v);
const digest = (v: string) => createHash('sha256').update(v).digest('hex');
const stamp = (i: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${i.dev}:${i.ino}:${i.size}:${i.mtimeNs}:${i.ctimeNs}`;

function solutionSessionDir(path: string) {
  return basename(path).toLowerCase() === 'sessions' && basename(dirname(dirname(path))).toLowerCase() === 'copilot-chat';
}
function nativeFile(path: string) { return uuid.test(basename(path)) && solutionSessionDir(dirname(path)); }
export const isVisualStudioCopilotFile = (path: string) => traceFile.test(basename(path)) || nativeFile(path);
const directories = async (path: string) => (await readdir(path, { withFileTypes: true }).catch(() => []))
  .filter(entry => entry.isDirectory()).map(entry => join(path, entry.name));

function solutionRoot(path: string) {
  let p = dirname(path);
  for (let i = 0; i < 5; i++, p = dirname(p)) if (basename(p).toLowerCase() === '.vs') return dirname(p);
}

async function traceSiblings(directory: string) {
  return (await readdir(directory, { withFileTypes: true })).filter(e => e.isFile() && traceFile.test(e.name))
    .map(e => join(directory, e.name)).sort();
}
async function discoverFiles(roots: readonly string[]) {
  const files = new Set<string>(), traceDirs = new Set<string>();
  const addSessionDir = async (folder: string) => {
    if (!(await lstat(folder).catch(() => undefined))?.isDirectory() || !solutionSessionDir(folder)) return;
    for (const e of await readdir(folder, { withFileTypes: true })) if (e.isFile() && uuid.test(e.name)) files.add(join(folder, e.name));
  };
  const addChatDir = async (folder: string) => {
    if (!(await lstat(folder).catch(() => undefined))?.isDirectory()) return;
    for (const sub of await directories(folder)) await addSessionDir(join(sub, 'sessions'));
  };
  for (const root of await resolveExistingRoots(roots, true)) {
    const info = await lstat(root);
    if (info.isFile()) {
      if (nativeFile(root)) files.add(root);
      else if (traceFile.test(basename(root))) traceDirs.add(dirname(root));
      continue;
    }
    for (const dir of [root, join(root, 'traces')]) {
      if ((await lstat(dir).catch(() => undefined))?.isDirectory()) traceDirs.add(dir);
    }
    if (solutionSessionDir(root)) await addSessionDir(root);
    else if (basename(dirname(root)).toLowerCase() === 'copilot-chat') await addSessionDir(join(root, 'sessions'));
    else if (basename(root).toLowerCase() === 'copilot-chat') await addChatDir(root);
    else {
      const vs = basename(root).toLowerCase() === '.vs' ? root : join(root, '.vs');
      if ((await lstat(vs).catch(() => undefined))?.isDirectory()) {
        for (const solution of await directories(vs)) await addChatDir(join(solution, 'copilot-chat'));
      }
    }
  }
  for (const dir of traceDirs) for (const file of await traceSiblings(dir)) files.add(file);
  return [...files].sort();
}

function parse(value: string) { try { return JSON.parse(value) as unknown; } catch { return undefined; } }
function nanos(value: unknown) {
  return typeof value === 'string' && /^\d{1,21}$/.test(value) ? BigInt(value) : 0n;
}
const millis = (time: bigint) => Number(time / 1_000_000n);
function attributes(span: RecordData) {
  const map = new Map<string, string>();
  for (const attr of array(span.attributes)) if (obj(attr) && typeof attr.key === 'string' && obj(attr.value)) {
    if (typeof attr.value.stringValue === 'string') map.set(attr.key, attr.value.stringValue);
  }
  return (key: string) => map.get(key) ?? '';
}

function textParts(parts: unknown) {
  return array(parts).filter(obj).flatMap(p => p.type === 'text' && typeof p.content === 'string' ? [portableText(p.content)] : [])
    .join('\n').trim();
}
type Attr = ReturnType<typeof attributes>;
function promptOf(attr: Attr) {
  const input = array(parse(attr('gen_ai.input.messages')));
  for (let i = input.length - 1; i >= 0; i--) {
    const message = input[i];
    if (obj(message) && message.role === 'user') return textParts(message.parts);
  }
  return '';
}
function resultOf(value: string) {
  if (!value) return undefined;
  const parsed = parse(value);
  if (typeof parsed === 'string') return portableText(parsed);
  if (obj(parsed) && typeof parsed.Value === 'string') return portableText(parsed.Value);
  return portableText(value);
}

type Call = { id: string; name: string; args: string };
type Seen = { id: string; start: bigint; end: bigint; request: string };
type Chat = Seen & { kind: 'chat'; prompt: string; answer: string; calls: Call[] };
type Tool = Seen & { kind: 'tool'; callId: string; name: string; result?: string };
function toolCall(part: RecordData): Call | undefined {
  const id = cleanId(part.id), name = cleanId(part.name);
  const value: unknown = typeof part.arguments === 'string' ? parse(part.arguments) : part.arguments;
  if (!id || !name || !obj(value)) return;
  return { id, name, args: JSON.stringify(value) };
}

function projection(span: RecordData, attr: Attr, operation: string): Chat | Tool | undefined {
  const start = nanos(span.startTimeUnixNano), end = nanos(span.endTimeUnixNano);
  const request = cleanId(attr('copilot_chat.root_request_id'));
  if (operation === 'chat') {
    const prompt = promptOf(attr), answers = array(parse(attr('gen_ai.output.messages'))).filter(obj).filter(m => m.role === 'assistant');
    const answer = answers.map(m => textParts(m.parts)).filter(Boolean).join('\n');
    const calls = answers.flatMap(m => array(m.parts).filter(obj).flatMap(p => {
      const call = p.type === 'tool_call' ? toolCall(p) : undefined;
      return call ? [call] : [];
    }));
    const id = cleanId(span.spanId) ? JSON.stringify([operation, span.traceId, span.spanId]) :
      digest(JSON.stringify([operation, String(start), request, prompt, answer, calls]));
    return { kind: 'chat', id, start, end, request, prompt, answer, calls };
  }
  if (operation === 'execute_tool') {
    const callId = cleanId(attr('gen_ai.tool.call.id')), name = cleanId(attr('gen_ai.tool.name'));
    if (!callId) return;
    const result = resultOf(attr('gen_ai.tool.call.result'));
    return { kind: 'tool', id: callId, callId, start, end, request, name, result };
  }
}

type Card = { path: string; prompt?: string; promptTime?: bigint; readable?: boolean; first: bigint; last: bigint; size: number };
async function scan(path: string, visit: (span: RecordData, attr: Attr, id: string, kind: string) => void) {
  const initial = await lstat(path, { bigint: true });
  if (!initial.isFile()) fail('invalid', 'Visual Studio Copilot trace requires a regular file');
  const counts = { malformedLines: 0 }, hash = createHash('sha256');
  for await (const row of rolloutJsonRows(path, hash, counts, displayName, true)) {
    if (counts.malformedLines || !Array.isArray(row.resourceSpans)) fail('invalid', 'Malformed Visual Studio Copilot trace envelope');
    for (const { scopeSpans } of row.resourceSpans.filter(obj)) for (const { spans } of array(scopeSpans).filter(obj)) {
      for (const span of array(spans).filter(obj)) {
        const attr = attributes(span), id = conversation(attr('gen_ai.conversation.id'));
        const kind = attr('gen_ai.operation.name') || str(span.name).split(' ', 1)[0]!;
        if (id && ['chat', 'execute_tool', 'invoke_agent'].includes(kind)) visit(span, attr, id, kind);
      }
    }
  }
  if (counts.malformedLines) fail('invalid', 'Malformed Visual Studio Copilot trace envelope');
  if (stamp(initial) !== stamp(await lstat(path, { bigint: true }))) fail('conflict', 'Visual Studio Copilot trace changed while reading');
  return { size: Number(initial.size), stamp: stamp(initial) };
}

function summary(id: string, card: Card): DiscoveredSession {
  const cwd = nativeFile(card.path) ? solutionRoot(card.path) : undefined;
  const profile = dirname(card.path);
  const project = localProject(agent, cwd ? 'native' : 'fallback', cwd ?? profile, cwd ?? null,
    cwd ? undefined : 'Visual Studio traces');
  return { agentId: agent, sessionId: id, sourcePath: card.path, sourceProfile: profile, workspacePath: cwd,
    title: titleCandidateFromUserText(card.prompt) ?? id,
    createdAt: millis(card.first), updatedAt: millis(card.last), sizeBytes: card.size, bodyAvailable: !!card.readable,
    project, projectSource: project.projectSource, archived: false };
}

function history(chats: Iterable<Chat>, tools: Map<string, Tool>) {
  const turns = new Map<string, RecordData[]>(), callCounts = new Map<string, number>();
  const ordered = [...chats].sort((a, b) => a.start < b.start ? -1 : a.start > b.start ? 1 : 0);
  for (const chat of ordered) for (const call of chat.calls) callCounts.set(call.id, (callCounts.get(call.id) ?? 0) + 1);
  let current: string | undefined, lastPrompt: string | undefined;
  for (const chat of ordered) {
    // In the older traces without request IDs, only an adjacent repeat is safe to collapse.
    const key = chat.request ? `request:${chat.request}` :
      chat.prompt && chat.prompt !== lastPrompt ? `fallback:${chat.id}` : current;
    if (!key) continue;
    let rows = turns.get(key);
    if (!rows && chat.prompt) {
      rows = [{ role: 'user', content: chat.prompt, timestamp: millis(chat.start) }];
      turns.set(key, rows);
    }
    if (!rows) continue;
    current = key;
    if (chat.prompt) lastPrompt = chat.prompt;
    const calls = chat.calls.map((call, i) => ({ ...call, internalId: `vs-${digest(chat.id)}-${i}` }));
    if (chat.answer || calls.length) rows.push({ role: 'assistant', content: chat.answer, timestamp: millis(chat.start),
      tool_calls: calls.map(c => ({ id: c.internalId, type: 'function', function: { name: c.name, arguments: c.args } })) });
    for (const call of calls) {
      const tool = tools.get(call.id);
      if (tool && callCounts.get(call.id) === 1 && (!tool.name || tool.name === call.name) &&
        (!tool.request || tool.request === chat.request) && tool.start >= chat.start && tool.result !== undefined) {
        rows.push({ role: 'tool', toolCallId: call.internalId, content: tool.result, timestamp: millis(tool.start) });
      }
    }
  }
  if (!turns.size) fail('missing', 'Visual Studio Copilot trace has no readable user turns');
  return [...turns.values()].flat();
}

export class VisualStudioCopilotAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = displayName;
  readonly vendor = 'Microsoft';
  readonly storageKind = 'jsonl' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const cache = process.platform === 'darwin' ? join(homedir(), 'Library', 'Caches') : process.platform === 'win32'
      ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Temp') : process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
    const candidates = await resolveExistingRoots([process.env.VISUALSTUDIO_COPILOT_DIR ?? '', join(cache, 'VSGitHubCopilotLogs', 'traces'), ...overrides], true);
    const roots = [];
    for (const path of candidates) if ((await discoverFiles([path])).length) roots.push(path);
    return { agentId: agent, displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const catalog = new Map<string, { id: string; card: Card }>();
    let warning: string | undefined;
    for (const path of await discoverFiles(roots)) try {
      const byId = new Map<string, Card>(), native = nativeFile(path);
      const stat = await scan(path, (span, attr, id, kind) => {
        if (native && id !== conversation(basename(path))) return;
        const start = nanos(span.startTimeUnixNano), end = nanos(span.endTimeUnixNano) || start;
        const card = byId.get(id) ?? { path, size: 0, first: start, last: end };
        if (start && (!card.first || start < card.first)) card.first = start;
        if (end > card.last) card.last = end;
        if (kind === 'chat') {
          const prompt = promptOf(attr);
          if (prompt) card.readable = true;
          const title = titleCandidateFromUserText(prompt);
          if (title && (card.promptTime === undefined || start < card.promptTime)) {
            card.prompt = title;
            card.promptTime = start;
          }
        }
        byId.set(id, card);
      });
      for (const [id, card] of byId) {
        const key = JSON.stringify([native ? path : dirname(path), id]), old = catalog.get(key)?.card;
        if (old) {
          old.readable ||= card.readable;
          if (card.promptTime !== undefined && (old.promptTime === undefined || card.promptTime < old.promptTime)) {
            old.prompt = card.prompt;
            old.promptTime = card.promptTime;
          }
          if (card.first && (!old.first || card.first < old.first)) old.first = card.first;
          if (card.last > old.last) old.last = card.last;
          old.size += stat.size;
        } else catalog.set(key, { id, card: { ...card, size: stat.size } });
      }
    } catch { warning ??= 'A Visual Studio Copilot trace could not be inspected safely.'; }
    return { sessions: [...catalog.values()].map(item => summary(item.id, item.card)), warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, old = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.path ?? p.id, displayName: p.displayName, sourceRoot: s.sourcePath,
        sourceRoots: roots, existsOnDisk: !!p.path && (old?.existsOnDisk ?? await isDirectory(p.path)),
        sessionCount: (old?.sessionCount ?? 0) + 1, lastActiveAt: Math.max(old?.lastActiveAt ?? 0, s.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath;
    if (ref.agentId !== agent || !isAbsolute(path) || normalize(path) !== path || !isVisualStudioCopilotFile(path) ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(path)) fail('invalid', 'Invalid Visual Studio Copilot session reference');
    const native = nativeFile(path), cwd = native ? solutionRoot(path) : undefined, id = conversation(ref.sessionId);
    if (!id || native && id !== conversation(basename(path))) fail('conflict', 'Visual Studio Copilot session identity changed');
    if (ref.workspacePath !== undefined && cwd !== ref.workspacePath) fail('conflict', 'Visual Studio Copilot project identity changed');
    try {
      const files = native ? [path] : await traceSiblings(dirname(path));
      if (!files.includes(path)) fail('missing', 'Visual Studio Copilot selected trace was rotated away; refresh the catalog');
      const chats = new Map<string, Chat>(), tools = new Map<string, Tool>();
      const revisions = new Map<string, string>();
      let first = 0n, last = 0n, retained = 0;
      for (const file of files) {
        const result = await scan(file, (span, attr, observedId, kind) => {
          if (observedId !== id) return;
          const item = projection(span, attr, kind);
          if (!item) return;
          if (item.start && (!first || item.start < first)) first = item.start;
          if (item.end > last || item.start > last) last = item.end > item.start ? item.end : item.start;
          retained += 256 + Buffer.byteLength(item.kind === 'chat' ? JSON.stringify([item.prompt, item.answer, item.calls]) : item.result ?? '');
          if (retained > 64 * 1024 * 1024) fail('too-large', 'Visual Studio Copilot trace projection exceeds 64 MiB');
          if (item.kind === 'chat') {
            const prev = chats.get(item.id);
            if (prev && prev.request && item.request && prev.request !== item.request) fail('conflict', 'Visual Studio Copilot span has conflicting request identities');
            const preferred = !prev || item.calls.length > prev.calls.length ||
              item.calls.length === prev.calls.length && (item.answer.length > prev.answer.length ||
                item.answer.length === prev.answer.length && item.end > prev.end) ? item : prev;
            chats.set(item.id, { ...preferred, prompt: preferred.prompt || prev?.prompt || item.prompt,
              request: preferred.request || prev?.request || item.request, start: prev?.start ?? item.start });
          } else {
            const old = tools.get(item.id);
            if (!old || old.result === undefined && item.result !== undefined) tools.set(item.id, item);
          }
        });
        revisions.set(file, result.stamp);
      }
      if (!native && JSON.stringify(files) !== JSON.stringify(await traceSiblings(dirname(path)))) {
        fail('conflict', 'Visual Studio Copilot trace rotation changed while reading');
      }
      for (const [file, revision] of revisions) if (stamp(await lstat(file, { bigint: true })) !== revision) {
        fail('conflict', 'Visual Studio Copilot trace changed while reading');
      }
      const rows = history(chats.values(), tools);
      return await sessionFromRecords({ agent, id, path, cwd, created: millis(first), updated: millis(last), rows, warnings: [note],
        sourceHash: computeContentHash(JSON.stringify([agent, id, cwd, rows])) });
    } catch (error) {
      if (error instanceof ImporterError) throw error;
      fail('invalid', 'Visual Studio Copilot trace could not be read safely');
    }
  }
}
