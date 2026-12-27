import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, extname, isAbsolute, normalize } from 'node:path';
import { computeContentHash, normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';
import {
  fail,
  ImporterError,
  type DiscoveredSession,
  type ExternalSessionRef,
  type ExternalWorkspace,
  type ProviderAdapter,
} from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords } from './message-records.ts';
import { qwenWorkEvents } from './qwen-work-events.ts';

// These are explicit source labels, not a guess about which desktop app wrote a file.
const sources = [
  ['doubao-work', '豆包工作', 'ByteDance'],
  ['qwen-work', '千问办公', 'Alibaba'],
  ['step-desktop', '阶跃 AI 桌面伙伴', 'StepFun'],
  ['zhipu-chat', '智谱清言', 'Zhipu AI'],
  ['kimi-chat', 'Kimi Chat', 'Moonshot'],
  ['gemini-chat', 'Gemini 聊天', 'Google'],
  ['claude-chat', 'Claude 聊天', 'Anthropic'],
] as const;
const limit = 16 * 1024 * 1024;
const format = '请选择单个 UTF-8 对话文件（.md、.txt、.json 或 .jsonl），不能选择目录或链接。';
const malformed = '请只保留完整的用户与助手问答。文本使用“用户：”和“助手：”，JSON 使用 role 和 content 字段。';
const object = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const stamp = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');

export interface OfficeMessage {
  role: 'user' | 'assistant';
  content: string;
  timestamp?: string | number;
}

interface Transcript {
  rows: OfficeMessage[];
  title?: string;
  session?: string;
  thoughts?: number;
}

export function isOfficeExportId(id: string) {
  return sources.some(([agent]) => agent === id);
}

function checkPath(path: string) {
  if (
    typeof path !== 'string' ||
    !isAbsolute(path) ||
    normalize(path) !== path ||
    path.includes('\0') ||
    !/^\.(md|txt|jsonl?)$/i.test(extname(path))
  )
    fail('invalid', format);
}

// Read the selected file once. Source version, identity and normalized body must refer to the same bytes.
async function snapshot(path: string) {
  checkPath(path);
  const start = await lstat(path, { bigint: true });
  if (!start.isFile()) fail('invalid', format);
  if (start.size > limit) fail('too-large', '对话文件不能超过 16 MiB。');
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const changed = () => fail('conflict', '对话文件已变化，请重新选择并预览。');
  try {
    if (stamp(await fd.stat({ bigint: true })) !== stamp(start)) changed();
    const bytes = Buffer.alloc(Number(start.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) changed();
      offset += bytesRead;
    }
    if (
      stamp(await lstat(path, { bigint: true })) !== stamp(start) ||
      stamp(await fd.stat({ bigint: true })) !== stamp(start)
    )
      changed();
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!text.trim() || text.includes('\0')) fail('invalid', malformed);
    return { text, size: bytes.length, modified: Number(start.mtimeNs / 1_000_000n) };
  } finally {
    await fd.close();
  }
}

function linesOf(input: string) {
  const lines = input.split(/\r\n?|\n/, 100_001);
  if (lines.length > 100_000) fail('too-large', '单个对话文件不能超过 100,000 行。');
  return lines;
}

function markedText(text: string): Transcript {
  const rows: OfficeMessage[] = [];
  let title: string | undefined, fence: string | undefined, style: 'heading' | 'label' | undefined;
  let body: string[] = [];
  const flush = () => {
    if (rows.length) rows[rows.length - 1].content = body.join('\n').trim();
    body = [];
  };
  for (const line of linesOf(text)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1].startsWith(fence) && !line.slice(marker[0].length).trim()) fence = undefined;
      body.push(line);
      continue;
    }
    if (fence) {
      body.push(line);
      continue;
    }
    if (!rows.length && !title && /^#\s+\S/.test(line)) {
      title = line.slice(2).trim();
      continue;
    }
    const heading = /^##\s+(用户|助手|User|Assistant)\s*$/i.exec(line);
    const label = /^(用户|助手|User|Assistant)[：:]\s*(.*)$/i.exec(line);
    if (heading || label) {
      const mode = heading ? 'heading' : 'label';
      if ((style && style !== mode) || (!rows.length && body.length)) fail('invalid', malformed);
      style = mode;
      flush();
      const user = /^(用户|user)$/i.test((heading || label)![1]);
      rows.push({ role: user ? 'user' : 'assistant', content: '' });
      if (label) body.push(label[2]);
    } else {
      if (
        /^(?:#{1,6}\s*)?(system|developer|tool|reasoning|thinking|系统|开发者|工具|思考)(?:[：:]|\s*$)/i.test(line)
      )
        fail('invalid', malformed);
      if (rows.length) body.push(line);
      else if (line.trim()) fail('invalid', malformed);
    }
  }
  if (fence) fail('invalid', malformed);
  flush();
  return { title, rows };
}

function structured(input: unknown, agent: string): Transcript {
  const data = Array.isArray(input) ? input : [input];
  if (agent === 'qwen-work' && object(data[0]) && 'items' in data[0]) return qwenWorkEvents(data);
  const wrapper = object(input) && Array.isArray(input.messages) ? input : undefined;
  if (
    wrapper &&
    (Object.keys(wrapper).some((k) => k !== 'title' && k !== 'messages') ||
      (wrapper.title !== undefined && typeof wrapper.title !== 'string'))
  )
    fail('invalid', malformed);
  const list = wrapper ? wrapper.messages : input;
  if (!Array.isArray(list)) fail('invalid', malformed);
  const rows = list.map((item): OfficeMessage => {
    if (
      !object(item) ||
      (item.role !== 'user' && item.role !== 'assistant') ||
      typeof item.content !== 'string' ||
      Object.keys(item).some((k) => !['role', 'content', 'timestamp'].includes(k)) ||
      (item.timestamp !== undefined && typeof item.timestamp !== 'number' && typeof item.timestamp !== 'string')
    )
      fail('invalid', malformed);
    return { role: item.role, content: item.content, timestamp: item.timestamp };
  });
  return { title: typeof wrapper?.title === 'string' ? wrapper.title : undefined, rows };
}

async function load(path: string, agent: string) {
  if (!isOfficeExportId(agent)) fail('invalid', '请选择已支持的办公会话来源。');
  try {
    const { text, size, modified } = await snapshot(path);
    const ext = extname(path).toLowerCase();
    const parsed =
      ext === '.json'
        ? structured(JSON.parse(text), agent)
        : ext === '.jsonl'
          ? structured(
              linesOf(text)
                .filter((l) => l.trim())
                .map((l) => JSON.parse(l)),
              agent,
            )
          : markedText(text);
    const { rows } = parsed;
    if (rows.length > 50_000) fail('too-large', '单个对话文件最多支持 50,000 条消息。');
    if (
      !rows.length ||
      rows.length % 2 ||
      rows.some(
        (row, i) =>
          row.role !== (i % 2 ? 'assistant' : 'user') ||
          !row.content.trim() ||
          /<\/?(?:think|thinking|reasoning|tool_call|tool_result)\b/i.test(row.content),
      )
    )
      fail('invalid', malformed);
    const titleOf = (text?: string) =>
      text && text.length <= 4096 ? titleCandidateFromUserText(text) : undefined;
    const title = titleOf(parsed.title) || titleOf(rows[0].content) || '导入的对话';
    const sessionId =
      'export-' + computeContentHash(JSON.stringify([agent, path, parsed.session ?? rows[0].content]));
    const createdAt = normalizeTimestamp(rows[0].timestamp, modified);
    const updatedAt = rows.reduce(
      (t, row) => Math.max(t, normalizeTimestamp(row.timestamp, createdAt)),
      createdAt,
    );
    const project = localProject(agent, 'fallback', 'selected-files', null, '已选对话文件');
    const info: DiscoveredSession = {
      agentId: agent,
      sessionId,
      sourcePath: path,
      sourceProfile: dirname(path),
      title,
      project,
      projectSource: project.projectSource,
      createdAt,
      updatedAt,
      sizeBytes: size,
      estimatedTurns: rows.length / 2,
      bodyAvailable: true,
      archived: false,
    };
    return { info, rows, hash: computeContentHash(text), thoughts: parsed.thoughts ?? 0 };
  } catch (e) {
    if (e instanceof ImporterError) throw e;
    // SyntaxError and filesystem errors can contain source text and local paths.
    fail('invalid', '无法读取对话文件，请检查路径、UTF-8 编码和文件格式。');
  }
}

export async function validateOfficeExport(path: string, id: string): Promise<void> {
  await load(path, id);
}

class OfficeExportAdapter implements ProviderAdapter {
  readonly storageKind = 'markdown' as const;
  readonly compatibility = 'export-only' as const;
  readonly formatNote = '仅导入手选文件中的可见文字，不会迁移工具状态或读取云端历史。';
  readonly id: string;
  readonly displayName: string;
  readonly vendor: string;

  constructor(id: string, name: string, vendor: string) {
    this.id = id;
    this.displayName = name;
    this.vendor = vendor;
  }

  async detect(overrides: string[] = []) {
    // The host authorizes the exact selected spelling (e.g. /tmp vs /private/tmp).
    const roots = new Map<string, string>();
    let warning: string | undefined;
    for (const path of overrides) {
      try {
        checkPath(path);
        if (!(await lstat(path)).isFile()) fail('invalid', format);
        const canonical = await realpath(path);
        if (!roots.has(canonical)) roots.set(canonical, path);
      } catch {
        warning = '部分已选的对话文件不可用，请重新选择。';
      }
    }
    return {
      agentId: this.id,
      displayName: this.displayName,
      vendor: this.vendor,
      storageKind: this.storageKind,
      detected: roots.size > 0,
      roots: [...roots.values()],
      warning,
    };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for (const path of new Set(roots)) {
      try {
        sessions.push((await load(path, this.id)).info);
      } catch {
        warning = '部分对话文件无法读取，请检查文件和对话格式。';
      }
    }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!,
        prior = groups.get(p.id);
      groups.set(p.id, {
        agentId: this.id,
        id: p.id,
        path: p.id,
        displayName: p.displayName,
        sourceRoot: s.sourcePath,
        sourceRoots: roots,
        existsOnDisk: false,
        sessionCount: (prior?.sessionCount ?? 0) + 1,
        lastActiveAt: Math.max(prior?.lastActiveAt ?? 0, s.updatedAt),
      });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    if (workspace.agentId !== this.id) fail('invalid', '会话来源不匹配。');
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter((s) => s.project?.id === workspace.id)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    if (
      ref.agentId !== this.id ||
      ref.workspacePath !== undefined ||
      ref.sourceSetId !== undefined ||
      (ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(ref.sourcePath))
    )
      fail('invalid', '会话来源不匹配。');
    const { info, rows, hash, thoughts } = await load(ref.sourcePath, this.id);
    if (info.sessionId !== ref.sessionId) fail('conflict', '对话文件或会话身份已更改，请重新预览。');
    const session = await sessionFromRecords({
      agent: this.id,
      id: info.sessionId,
      path: info.sourcePath,
      title: info.title,
      sourceHash: hash,
      created: info.createdAt,
      updated: info.updatedAt,
      rows,
      warnings: [this.formatNote],
    });
    return { ...session, droppedThinkingCount: thoughts };
  }
}

export function officeExportAdapters() {
  return sources.map(([id, name, vendor]) => new OfficeExportAdapter(id, name, vendor));
}
