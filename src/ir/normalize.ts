import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import type { CanonicalTurn } from './types.ts';

export interface FlattenedContent {
  readonly text: string;
  readonly droppedThinkingCount: number;
}

/**
 * Flatten heterogeneous content payloads (string or provider block arrays)
 * into plain text while dropping encrypted/private thinking or reasoning blocks.
 */
export function flattenContentBlocks(content: unknown): FlattenedContent {
  if (typeof content === 'string') {
    return { text: content, droppedThinkingCount: 0 };
  }
  if (!Array.isArray(content)) {
    return { text: '', droppedThinkingCount: 0 };
  }
  const parts: string[] = [];
  let droppedThinkingCount = 0;

  for (const item of content) {
    if (typeof item === 'string') {
      if (item.length > 0) parts.push(item);
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const block = item as Record<string, unknown>;
    const type = typeof block.type === 'string' ? block.type : '';

    if (
      type === 'thinking' ||
      type === 'redacted_thinking' ||
      type === 'reasoning' ||
      type === 'thought' ||
      block.thought === true ||
      Object.hasOwn(block, 'thoughtSignature') ||
      Object.hasOwn(block, 'signature')
    ) {
      droppedThinkingCount += 1;
      continue;
    }

    if (type === 'text' || type === 'input_text' || type === 'output_text' || type === '') {
      if (typeof block.text === 'string' && block.text.length > 0) {
        parts.push(block.text);
      }
    }
  }

  return { text: parts.join('\n').trim(), droppedThinkingCount };
}

/**
 * Normalize timestamps from ISO strings, Unix seconds, or Unix ms into a
 * non-negative safe integer Unix epoch millisecond value.
 */
export function normalizeTimestamp(value: unknown, fallback: number = Date.now()): number {
  const safeFallback =
    Number.isSafeInteger(fallback) && fallback >= 0 ? fallback : Math.max(0, Math.floor(Date.now()));

  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    const ms = value > 0 && value < 1e11 ? Math.round(value * 1000) : Math.round(value);
    return Number.isSafeInteger(ms) && ms >= 0 ? ms : safeFallback;
  }

  if (typeof value === 'string' && value.trim().length > 0) {
    const trimmed = value.trim();
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric >= 0) {
      return normalizeTimestamp(numeric, safeFallback);
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.round(parsed);
    }
  }

  return safeFallback;
}

const REDACTION_RULES: ReadonlyArray<{ readonly pattern: RegExp; readonly replacement: string }> = [
  {
    pattern: /-----BEGIN [A-Z0-9 -]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 -]*PRIVATE KEY-----/g,
    replacement: '[REDACTED PRIVATE KEY]',
  },
  {
    pattern: /\b(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi,
    replacement: '$1[REDACTED]',
  },
  {
    pattern: /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+:[^\s/@]+@/gi,
    replacement: '$1[REDACTED]@',
  },
  {
    pattern: /((?:SSHPASS|api[_-]?key|password|passwd|secret|access[_-]?token|authorization)\s*[=:]\s*)(?:'[^']*'|"[^"]*"|[^\s,;"'\n}]+)/gi,
    replacement: '$1[REDACTED]',
  },
  {
    pattern: /((?:--(?:password|passwd|secret|api-key|access-token|token)|sshpass\s+-p)\s+)(?:'[^']*'|"[^"]*"|[^\s;,"'}]+)/gi,
    replacement: '$1[REDACTED]',
  },
  {
    pattern: /(\bssh\b[^\n]*?\b[\w.-]+@[\w.-]+\s*[：:]\s*)[^\s\n]+/gi,
    replacement: '$1[REDACTED]',
  },
  {
    pattern: /\b(sk-ant-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replacement: '[REDACTED_TOKEN]',
  },
];

export interface RedactionResult {
  readonly text: string;
  readonly count: number;
}

/**
 * Heuristic secret redactor. Returns redacted text and total number of matches replaced.
 */
export function redactSecrets(input: string): RedactionResult {
  if (!input) return { text: input, count: 0 };
  let text = input;
  let count = 0;

  for (const rule of REDACTION_RULES) {
    text = text.replace(rule.pattern, (...args: unknown[]) => {
      count += 1;
      const match = String(args[0]);
      const group1 = typeof args[1] === 'string' ? args[1] : '';
      return rule.replacement.includes('$1')
        ? rule.replacement.replace('$1', group1)
        : match.length > 0
          ? rule.replacement
          : '';
    });
  }

  return { text, count };
}

/** Redact structured tool arguments without corrupting the JSON envelope. */
export function redactToolArguments(input: string, clean: (text: string, sensitive?: true) => string): string {
  let parsed: unknown;
  try { parsed = JSON.parse(input); } catch { return clean(input); }
  const visit = (value: unknown): unknown => {
    if (typeof value === 'string') return clean(value);
    if (Array.isArray(value)) return value.map(visit);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, val]) => [
      key, /^(?:api[_-]?key|password|passwd|secret|(?:access[_-]?)?token|authorization)$/i.test(key)
        ? clean('', true)
        : visit(val),
    ]));
    return value;
  };
  return JSON.stringify(visit(parsed));
}

export function redactToolCallId(id: string, clean: (text: string) => string): string {
  return clean(id) === id ? id : `imported-${computeContentHash(id).slice(0, 24)}`;
}

const WRITE_TOOL_NAME_RE =
  /^(?:write|edit|multiedit|notebookedit|write_file|edit_file|create_file|replace_file_content|multi_replace_file_content|apply_patch|str_replace|patch|save_file|fs_write|fs_edit)$/i;

/**
 * Extract modified file paths from write/edit/patch tool calls.
 */
export function extractChangedFiles(toolName: string, argumentsJson: string): string[] {
  const normalizedName = toolName.includes(':') ? toolName.split(':').at(-1) ?? toolName : toolName;
  const files = new Set<string>();

  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson);
  } catch {
    parsed = undefined;
  }

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    if (WRITE_TOOL_NAME_RE.test(normalizedName)) {
      for (const key of ['file_path', 'filePath', 'path', 'TargetFile', 'target_file', 'notebook_path']) {
        const val = obj[key];
        if (typeof val === 'string' && val.trim().length > 0) {
          files.add(val.trim());
        }
      }
    }
    for (const key of ['patch', 'input', 'diff']) {
      const val = obj[key];
      if (typeof val === 'string') {
        for (const m of val.matchAll(/^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/gm)) {
          if (m[1]?.trim()) files.add(m[1].trim());
        }
      }
    }
  } else if (typeof argumentsJson === 'string' && normalizedName.toLowerCase().includes('patch')) {
    for (const m of argumentsJson.matchAll(/^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/gm)) {
      if (m[1]?.trim()) files.add(m[1].trim());
    }
  }

  return [...files];
}

/**
 * Rough, deterministic token estimator handling both ASCII and CJK text.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk += 1;
  }
  const other = text.length - cjk;
  return Math.ceil(cjk * 1.5 + other / 4);
}

/**
 * Detect Codex CLI / harness-injected boilerplate contextual messages
 * (AGENTS.md, environment_context, permissions instructions, etc.).
 */
export function isCodexSystemInjection(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return (
    trimmed.startsWith('# AGENTS.md') ||
    trimmed.startsWith('<environment_context>') ||
    trimmed.startsWith('<permissions instructions>') ||
    trimmed.startsWith('<INSTRUCTIONS>') ||
    trimmed.startsWith('<user_instructions>') ||
    trimmed.startsWith('<collaboration_mode>') ||
    trimmed.startsWith('<app-context>') ||
    trimmed.startsWith('<turn_aborted>')
  );
}

/** Maximum number of characters kept in a session title. */
export const TITLE_MAX_LENGTH = 80;

/**
 * Harness wrappers that carry machine context instead of a user prompt.
 * Recognized blocks are removed as a whole; unclosed ones are truncated so a
 * title never starts with boilerplate such as `<in-app-browser-context ...>`.
 */
const INJECTED_BLOCK_TAGS = [
  'in-app-browser-context',
  'system-reminder',
  'environment_details',
  'environment_context',
  'app-context',
  'user_info',
  'additional_data',
  'available_skills',
  'agent_skills',
  'agent_requestable_workspace_rules',
  'agent_requestable_user_rules',
  'recommended_plugins',
  'capability-snapshot',
  'local-command-caveat',
  'local-command-stdout',
  'command-name',
  'command-message',
  'command-args',
];

/** Wrapper whose inner text is the real prompt and must survive cleaning. */
const UNWRAP_BLOCK_TAGS = ['user_query', 'current_task', 'task'];

function removeTaggedBlocks(input: string, tags: readonly string[]): string {
  let text = input;
  for (const tag of tags) {
    const open = new RegExp(`<${tag}\\b`, 'i');
    const close = new RegExp(`</${tag}>`, 'i');
    let guard = 0;
    for (;;) {
      const match = open.exec(text);
      if (!match || guard > 20) break;
      guard += 1;
      const start = match.index;
      const rest = text.slice(start);
      const end = close.exec(rest);
      text = end
        ? `${text.slice(0, start)} ${rest.slice(end.index + end[0].length)}`.replace(/\s+/g, ' ')
        : text.slice(0, start);
    }
  }
  return text;
}

/**
 * Turn raw message content (prompt text, injected wrappers, media markers)
 * into a single-line candidate suitable for a session title.
 */
export function cleanTitleText(raw: string | undefined): string {
  let text = typeof raw === 'string' ? raw : '';
  if (!text) return '';
  for (const tag of UNWRAP_BLOCK_TAGS) {
    text = text
      .replace(new RegExp(`<${tag}\\b[^>]*>`, 'gi'), ' ')
      .replace(new RegExp(`</${tag}>`, 'gi'), ' ');
  }
  text = removeTaggedBlocks(text, INJECTED_BLOCK_TAGS);
  text = text
    .replace(/^\s*#\s*AGENTS\.md[^\n]*/i, ' ')
    .replace(/@(?:image|file|folder|codebase|terminal|problems):[^\s"'<>]+/gi, ' ')
    .replace(/\[(?:Image|Attachment|图片|附件)\s*#?\d*\]/gi, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/<[^>]{0,200}>/g, ' ')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ');
  return text.replace(/\s+/g, ' ').trim();
}

/** Trim a cleaned title to `max` characters without cutting a word in half. */
export function truncateTitle(text: string, max: number = TITLE_MAX_LENGTH): string {
  const value = text.trim();
  if (value.length <= max) return value;
  const slice = value.slice(0, max - 1);
  const boundary = Math.max(
    slice.lastIndexOf(' '),
    slice.lastIndexOf('，'),
    slice.lastIndexOf('。'),
    slice.lastIndexOf('、'),
    slice.lastIndexOf('；'),
    slice.lastIndexOf('？'),
    slice.lastIndexOf('！'),
  );
  const cut = boundary >= Math.floor(max * 0.6) ? slice.slice(0, boundary) : slice;
  return `${cut.trimEnd()}…`;
}

/**
 * Prompt templates that some hosts paste as the first "user" message
 * (voice assistants, embedded agents). They describe the agent, not the task.
 */
const SYSTEM_PREAMBLE_RE =
  /^[\s[【「『(（]*(?:系统指令|系统提示|系统消息|角色设定|system\s+instructions?|system\s+prompt|system\s+message)\s*[:：\]]/i;

/**
 * Best-effort title from one raw user message: `undefined` when the message is
 * pure harness boilerplate, so callers keep scanning for a real prompt.
 */
export function titleCandidateFromUserText(raw: string | undefined, max: number = TITLE_MAX_LENGTH): string | undefined {
  const cleaned = cleanTitleText(raw);
  if (!cleaned || isCodexSystemInjection(cleaned) || SYSTEM_PREAMBLE_RE.test(cleaned)) return undefined;
  return truncateTitle(safeCatalogTitle(cleaned), max) || undefined;
}

/** A login command is not a useful label; do not try to infer which following token is a password. */
export function safeCatalogTitle(title: string): string {
  if (/^\s*(?:[$%>]\s+)?(?:`{1,3}(?:sh\s+|bash\s+)?)?ssh(?:pass)?\s+(?=[^\r\n]*[\w.-]+@[\w.-]+)/i.test(title)) {
    return 'SSH connection';
  }
  if (/(?:^|\]\s+)addauth\s+digest\b/i.test(title)) return 'ZooKeeper authentication';
  return redactSecrets(title).text;
}

/**
 * Derive a clean human-readable title from the first usable user turn.
 */
export function deriveTitle(turns: readonly CanonicalTurn[], fallback: string): string {
  for (const turn of turns) {
    const candidate = titleCandidateFromUserText(turn.userText);
    if (candidate) return candidate;
  }
  return fallback;
}

/**
 * Compute SHA-256 hex digest of a file strictly via read-only streaming.
 */
export async function computeFileHash(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export function computeContentHash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

export function safeJsonStringify(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return '{}';
  }
}
