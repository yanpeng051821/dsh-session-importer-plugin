import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { parse, type DefaultTreeAdapterTypes as Html } from 'parse5';
import { computeContentHash, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords } from './message-records.ts';
import { resolveExistingRoots } from './utils.ts';

const agent = 'gemini-apps', name = 'Gemini Apps (Takeout)';
const note = 'Google Takeout activity records, not complete Gemini threads. Each import represents a single observed prompt and its visible response.';
const maxBytes = 32 * 1024 * 1024;
const ignored = new Set(['script', 'style', 'template', 'noscript', 'iframe', 'object', 'svg', 'math', 'button']);
const blocks = new Set(['div', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'li', 'tr', 'td', 'th', 'table', 'ul', 'ol']);
const element = (node: Html.Node): node is Html.Element => 'tagName' in node;
const children = (node: Html.Node): Html.ChildNode[] => 'childNodes' in node ? node.childNodes : [];
const attr = (node: Html.Element, key: string) => node.attrs.find(a => a.name === key)?.value;
const hasClass = (node: Html.Element, name: string) => attr(node, 'class')?.split(/\s+/).includes(name) === true;
const hidden = (node: Html.Element) => ignored.has(node.tagName) || node.attrs.some(a => a.name === 'hidden');
const spaces = (text: string) => text.replace(/\s+/g, ' ').trim();
export const isGeminiAppsTakeout = (path: string) => /\.html?$/i.test(path);
const stamp = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

function *elements(root: Html.Node, stopAtCell = false): Generator<Html.Element> {
  const stack: Html.Node[] = [root];
  while (stack.length) {
    const node = stack.pop()!;
    if (element(node)) {
      if (hidden(node)) continue;
      yield node;
      if (stopAtCell && hasClass(node, 'outer-cell')) continue;
    }
    const list = children(node);
    for (let i = list.length - 1; i >= 0; i--) stack.push(list[i]!);
  }
}

function render(nodes: readonly Html.Node[]) {
  const chunks: { value: string; preserve: boolean }[] = [];
  const pending: { node: Html.Node; preserve: boolean; close?: true }[] =
    [...nodes].reverse().map(node => ({ node, preserve: false }));
  const append = (value: string, preserve: boolean) => { if (value) chunks.push({ value, preserve }); };
  while (pending.length) {
    const { node, preserve, close } = pending.pop()!;
    if (close) { append('\n', false); continue; }
    if ('value' in node && node.nodeName === '#text') {
      append(preserve ? node.value.replace(/\r\n?/g, '\n') : node.value.replace(/[^\S\n]+|\n/g, ' '), preserve);
      continue;
    }
    if (!element(node) || hidden(node)) continue;
    if (node.tagName === 'br') { append('\n', preserve); continue; }
    if (blocks.has(node.tagName)) {
      append('\n', false);
      pending.push({ node, preserve, close: true });
    }
    const list = children(node);
    for (let i = list.length - 1; i >= 0; i--) pending.push({ node: list[i]!, preserve: preserve || node.tagName === 'pre' });
  }
  const sections: string[] = [];
  let ordinary: string[] = [];
  const flush = () => {
    sections.push(ordinary.join('').replace(/[^\S\n]*\n[^\S\n]*/g, '\n').replace(/\n{3,}/g, '\n\n'));
    ordinary = [];
  };
  for (const chunk of chunks) {
    if (chunk.preserve) { flush(); sections.push(chunk.value); }
    else ordinary.push(chunk.value);
  }
  flush();
  return sections.join('').replace(/^\n+|\n+$/g, '');
}

const clock = /^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{1,2}), (\d{4}), (\d{1,2}):(\d{2}):(\d{2}) ?(AM|PM) (\S+)$/i;
const monthNames = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
// Ambiguous abbreviations such as CST and IST are not silently mapped to the desktop timezone.
const offsets = new Map([['UTC', 0], ['GMT', 0], ['EST', -300], ['EDT', -240], ['CDT', -300],
  ['MST', -420], ['MDT', -360], ['PST', -480], ['PDT', -420]]);
function timestamp(match: RegExpExecArray) {
  const [, mon, dayText, yearText, hourText, minuteText, secondText, half, zoneText] = match;
  const year = Number(yearText), month = monthNames.indexOf(mon!.toLowerCase()), day = Number(dayText);
  const hour = Number(hourText), minute = Number(minuteText), second = Number(secondText);
  if (year < 1000 || day < 1 || day > 31 || hour < 1 || hour > 12 || minute > 59 || second > 59) return;
  const zone = zoneText!.toUpperCase();
  let offset = offsets.get(zone);
  if (offset === undefined) {
    const numeric = /^(?:GMT|UTC)([+-])(\d{1,2})(?::(\d{2}))?$/.exec(zone);
    if (!numeric || Number(numeric[2]) > 23 || Number(numeric[3] ?? 0) > 59) return;
    offset = (numeric[1] === '-' ? -1 : 1) * (Number(numeric[2]) * 60 + Number(numeric[3] ?? 0));
  }
  const wall = Date.UTC(year, month, day, hour % 12 + (half!.toUpperCase() === 'PM' ? 12 : 0), minute, second);
  if (new Date(wall).getUTCDate() !== day) return;
  const result = wall - offset * 60_000;
  return result >= 0 ? result : undefined;
}

type Activity = { base: string; revision: string; prompt: string; reply: string; time: number };
function activity(node: Html.Element): Activity | 'invalid' | undefined {
  const descendants = [...elements(node)];
  if (spaces(render(children(descendants.find(n => hasClass(n, 'header-cell')) ?? node))).toLowerCase() !== 'gemini apps') return;
  const body = descendants.find(n => hasClass(n, 'content-cell') &&
    !hasClass(n, 'mdl-typography--caption') && !hasClass(n, 'mdl-typography--text-right'));
  if (!body) return 'invalid';
  const lines: Html.Node[][] = [[]];
  for (const child of children(body)) {
    if (element(child) && child.tagName === 'br') lines.push([]);
    else lines.at(-1)!.push(child);
  }
  const text = lines.map(line => render(line));
  const first = text.findIndex(line => spaces(line).length > 0);
  if (first < 0 || !/^prompted(?:\s|$)/i.test(spaces(text[first]!))) return;
  const dates = text.flatMap((line, index) => {
    const match = index > first && clock.exec(spaces(line));
    return match ? [{ index, match }] : [];
  });
  if (dates.length !== 1) return 'invalid';
  const { index, match } = dates[0]!;
  const time = timestamp(match);
  const prompt = text.slice(first, index).join('\n').replace(/^\s*prompted(?:[^\S\n]+|\n)?/i, '').trim();
  const reply = text.slice(index + 1).join('\n').replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, '');
  if (time === undefined || !prompt.trim()) return 'invalid';
  const base = `activity-${computeContentHash(JSON.stringify([time, prompt]))}`;
  return { base, revision: computeContentHash(JSON.stringify([time, prompt, reply])), prompt, reply, time };
}

async function load(path: string) {
  if (!isAbsolute(path) || normalize(path) !== path || !isGeminiAppsTakeout(path) || await realpath(path) !== path) {
    fail('invalid', 'Invalid Gemini Apps Takeout path');
  }
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let text: string, size: number;
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile()) fail('invalid', 'Gemini Apps Takeout must be a regular file');
    if (before.size > maxBytes) fail('too-large', 'Gemini Apps Takeout exceeds the 32 MiB HTML read limit');
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) fail('conflict', 'Gemini Apps Takeout changed while reading');
      offset += bytesRead;
    }
    const after = await lstat(path, { bigint: true }).catch(() => undefined);
    if (!after || stamp(before) !== stamp(after) || stamp(before) !== stamp(await fd.stat({ bigint: true }))) {
      fail('conflict', 'Gemini Apps Takeout changed while reading');
    }
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { fail('invalid', 'Gemini Apps Takeout is not UTF-8'); }
    size = bytes.length;
  } finally { await fd.close(); }
  const doc = parse(text, { scriptingEnabled: false });
  let title = '', lang = '', malformed = 0;
  const records = new Map<string, Map<string, Activity>>();
  for (const node of elements(doc, true)) {
    if (node.tagName === 'title') title = spaces(render(children(node))).toLowerCase();
    if (node.tagName === 'html') lang = attr(node, 'lang') ?? '';
    if (!hasClass(node, 'outer-cell')) continue;
    const result = activity(node);
    if (result === 'invalid') { malformed++; continue; }
    if (!result) continue;
    const revisions = records.get(result.base) ?? new Map<string, Activity>();
    revisions.set(result.revision, result);
    records.set(result.base, revisions);
  }
  if (title !== 'my activity history' && !title.includes('gemini apps') || lang && !/^en(?:-|$)/i.test(lang)) {
    fail('invalid', 'Unsupported Gemini Apps Takeout format or locale');
  }
  if (!records.size) fail('missing', 'No readable Gemini Apps activity records');
  return { records, malformed, size };
}

async function *sources(roots: readonly string[]) {
  const seen = new Set<string>();
  for (const root of await resolveExistingRoots(roots, true)) {
    const paths = (await lstat(root)).isFile() ? [root] :
      ['', 'Gemini Apps', 'My Activity/Gemini Apps', 'Takeout/My Activity/Gemini Apps']
        .flatMap(dir => ['MyActivity.html', 'MyActivity.htm'].map(file => join(root, dir, file)));
    for (const path of paths) if (!seen.has(path) && isGeminiAppsTakeout(path) &&
      (await lstat(path).catch(() => undefined))?.isFile() && await realpath(path) === path) {
      seen.add(path);
      yield path;
    }
  }
}

function describe(path: string, sessionId: string, r: Activity, sizeBytes: number): DiscoveredSession {
  const project = localProject(agent, 'fallback', dirname(path), null, 'Gemini Apps Activity');
  return { agentId: agent, sessionId, sourcePath: path, sourceProfile: dirname(path), project, projectSource: project.projectSource,
    title: titleCandidateFromUserText(r.prompt) ?? sessionId, createdAt: r.time, updatedAt: r.time, sizeBytes,
    estimatedTurns: 1, archived: false, bodyAvailable: true };
}

export class GeminiAppsAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = name;
  readonly vendor = 'Google';
  readonly storageKind = 'json' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const roots: string[] = [];
    for (const root of await resolveExistingRoots([process.env.GEMINI_APPS_TAKEOUT_DIR ?? '', ...overrides], true)) {
      for await (const _ of sources([root])) { roots.push(root); break; }
    }
    return { agentId: agent, displayName: name, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    const sessions: DiscoveredSession[] = [];
    let warning: string | undefined;
    for await (const path of sources(roots)) try {
      const { records, malformed, size } = await load(path);
      if (malformed) warning ??= 'Some Gemini Apps activity records had ambiguous or unsupported timestamps or text.';
      for (const [base, revisions] of records) for (const r of revisions.values()) {
        sessions.push(describe(path, revisions.size === 1 ? base : `${base}-${r.revision}`, r, size));
      }
    } catch { warning ??= 'A Gemini Apps Takeout file could not be read safely.'; }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]) {
    const groups = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, previous = groups.get(p.id);
      groups.set(p.id, { agentId: agent, id: p.id, path: p.id, displayName: p.displayName, sourceRoot: s.sourceProfile!,
        sourceRoots: roots, existsOnDisk: false, sessionCount: (previous?.sessionCount ?? 0) + 1,
        lastActiveAt: Math.max(previous?.lastActiveAt ?? 0, s.updatedAt) });
    }
    return [...groups.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions
      .filter(s => s.project?.id === workspace.id).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async readSession(ref: ExternalSessionRef) {
    const id = /^(activity-[a-f0-9]{64})(?:-([a-f0-9]{64}))?$/.exec(ref.sessionId);
    if (ref.agentId !== agent || !id || ref.workspacePath !== undefined ||
      ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(ref.sourcePath)) fail('invalid', 'Invalid Gemini Apps activity reference');
    const { records } = await load(ref.sourcePath);
    const possibilities = records.get(id[1]!);
    const r = id[2] ? possibilities?.get(id[2]) : possibilities?.size === 1 ? possibilities.values().next().value : undefined;
    if (!r) fail('conflict', 'Gemini Apps activity record changed or is ambiguous; refresh the catalog');
    const rows = [{ role: 'user', content: r.prompt, timestamp: r.time },
      ...(r.reply.trim() ? [{ role: 'assistant', content: r.reply, timestamp: r.time }] : [])];
    return sessionFromRecords({ agent, id: ref.sessionId, path: ref.sourcePath, title: titleCandidateFromUserText(r.prompt),
      created: r.time, updated: r.time, rows, sourceHash: r.revision, warnings: [note] });
  }
}
