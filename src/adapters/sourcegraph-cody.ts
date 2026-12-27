import { createHash } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, normalize } from 'node:path';
import type { Token } from 'stream-json/parser.js';
import { cleanTitleText, normalizeTimestamp, titleCandidateFromUserText, truncateTitle } from '../ir/normalize.ts';
import { fail, ImporterError, type DiscoveredSession, type ExternalSessionRef, type ExternalWorkspace, type ProviderAdapter } from '../ir/types.ts';
import { scanJsonArray } from './export-json-array.ts';
import { home } from './file-adapter.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { columns, openReadOnly } from './sqlite-utils.ts';
import { resolveExistingRoots } from './utils.ts';

const agent = 'sourcegraph-cody', dbName = 'state.vscdb';
const extKey = 'sourcegraph.cody-ai', historyKey = 'cody-local-chatHistory-v2';
const note = 'Cody stores display history, not a verified model input window. DSH uses a budgeted archive excerpt.';
const maxMember = 32 * 1024 * 1024, maxHistory = 256 * 1024 * 1024;
const object = (v: unknown): v is RecordData => !!v && typeof v === 'object' && !Array.isArray(v);
const idOf = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 220 && !/[\x00-\x1f\x7f]/.test(v);
const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const prefixFor = (path: string, account?: string) => `${hash(JSON.stringify([path, account])).slice(0, 32)}:`;
const fileInfo = (p: string) => lstat(p).catch(() => undefined);
const isDb = (path: string) => basename(path) === dbName;
export const isCodySourceFile = (path: string) => isDb(path) || extname(path).toLowerCase() === '.json';
const text = (v: unknown) => typeof v === 'string' ? portableText(v).trim() : '';
const startArray: Token = { name: 'startArray' }, endArray: Token = { name: 'endArray' };

// The official exports are either a flat array or { chat: { [id]: transcript } }.
// Forward one map member at a time, carrying its key for identity validation.
async function* exportMembers(input: AsyncIterable<Token>, setKeyed: () => void): AsyncGenerator<Token> {
  let root: 'startArray' | 'startObject' | undefined, depth = 0, chat = false, seen = false, expecting = false;
  let key: string | undefined, member = false;
  const invalid = () => fail('invalid', 'Unsupported Cody history export');
  for await (const token of input) {
    const { name } = token;
    if (!root) {
      if (name !== 'startArray' && name !== 'startObject') return invalid();
      root = name;
      if (root === 'startObject') setKeyed();
    }
    if (root === 'startArray') { yield token; continue; }
    if (expecting) {
      if (name !== 'startObject') return invalid();
      expecting = false;
      chat = true;
      yield startArray;
    } else if (depth === 1 && name === 'keyValue' && token.value === 'chat') {
      if (seen) return invalid();
      seen = true;
      expecting = true;
    } else if (chat && depth === 2) {
      if (name === 'keyValue') key = token.value;
      else if (name === 'startObject' && key !== undefined) {
        yield { name: 'startObject' };
        yield { name: 'keyValue', value: 'mapId' };
        yield { name: 'stringValue', value: key };
        yield { name: 'keyValue', value: 'transcript' };
        key = undefined;
        member = true;
      } else if (name !== 'endObject') return invalid();
    }
    if (member) yield token;
    if (name === 'startObject' || name === 'startArray') depth++;
    if (name === 'endObject' || name === 'endArray') depth--;
    if (member && depth === 2) { member = false; yield { name: 'endObject' }; }
    if (chat && depth === 1) { chat = false; yield endArray; }
  }
  if (!root || root === 'startObject' && !seen) return invalid();
}

function publicRows(data: RecordData): RecordData[] {
  const rows: RecordData[] = [], pending = new Set<string>(), seen = new Set<string>();
  let havePrompt = false;
  for (const entry of data.interactions) {
    if (!object(entry) || !object(entry.humanMessage) || entry.humanMessage.speaker !== 'human' ||
      (entry.assistantMessage != null && (!object(entry.assistantMessage) || entry.assistantMessage.speaker !== 'assistant'))) {
      fail('invalid', 'Invalid Cody interaction speakers');
    }
    const human = entry.humanMessage;
    const parts = Array.isArray(human.content) ? human.content : [];
    const results = parts.filter(p => object(p) && p.type === 'tool_result');
    if (results.length) {
      if (!havePrompt || human.error) continue;
      for (const part of results) {
        const r = part.tool_result;
        if (object(r) && idOf(r.id) && typeof r.content === 'string' && pending.delete(r.id)) {
          rows.push({ role: 'tool', tool_call_id: r.id, content: text(r.content) });
        }
      }
    } else {
      pending.clear();
      // Agentic tool-host messages can carry arbitrary output parts without a user text field.
      const prompt = text(human.text);
      havePrompt = !!prompt && !human.error;
      if (!havePrompt) continue;
      rows.push({ role: 'user', content: prompt });
    }
    const reply = entry.assistantMessage;
    if (!reply || reply.error) continue;
    const content = Array.isArray(reply.content) ? reply.content : [];
    const assistant = text(reply.text) || text(portableText(content.filter((p: unknown) =>
      object(p) && p.type === 'text')));
    const tool_calls = [];
    for (const p of content) {
      const c = p?.type === 'tool_call' ? p.tool_call : undefined;
      if (!object(c) || !idOf(c.id) || !idOf(c.name) || typeof c.arguments !== 'string' || seen.has(c.id)) continue;
      seen.add(c.id);
      pending.add(c.id);
      tool_calls.push({ type: 'function', id: c.id, function: { name: c.name, arguments: c.arguments } });
    }
    if (assistant || tool_calls.length) rows.push({ role: 'assistant', content: assistant, tool_calls });
  }
  return rows;
}

type Member = { data: RecordData; nativeId: string; account?: string; size: number };
function member(path: string, raw: Member) {
  const { data, nativeId, account, size } = raw;
  if (!idOf(nativeId) || data.id !== nativeId || typeof data.lastInteractionTimestamp !== 'string' ||
    !normalizeTimestamp(data.lastInteractionTimestamp, 0) || !Array.isArray(data.interactions) ||
    data.interactions.length > 100_000) fail('invalid', 'Invalid Cody transcript or identity');
  const id = prefixFor(path, account) + nativeId;
  const rows = publicRows(data);
  const prompts = rows.filter(r => r.role === 'user');
  const createdAt = normalizeTimestamp(nativeId, 0);
  const updatedAt = normalizeTimestamp(data.lastInteractionTimestamp, createdAt);
  const title = (typeof data.chatTitle === 'string' ? truncateTitle(cleanTitleText(data.chatTitle)) : '') ||
    titleCandidateFromUserText(prompts.at(-1)?.content.replace(/\[_(.+?)_]\((.+?)\)/g, '$1')) || nativeId;
  const profile = account ? `${path}#account-${account}` : path;
  const project = localProject(agent, 'fallback', profile, null,
    account ? `Cody account ${account.slice(0, 8)}` : basename(path));
  const summary: DiscoveredSession = { agentId: agent, sessionId: id, sourcePath: path, sourceProfile: profile,
    title, createdAt: createdAt || updatedAt, updatedAt, sizeBytes: size, project, projectSource: 'fallback',
    bodyAvailable: prompts.length > 0, estimatedTurns: prompts.length, archived: false };
  return { summary, rows };
}

async function checkDatabase(path: string) {
  const info = await fileInfo(path);
  if (!info?.isFile() || info.size > 1024 * 1024 * 1024 || await realpath(path) !== path) fail('invalid', 'Unsupported Cody editor database');
  for (const suffix of ['-wal', '-journal']) {
    const sidecar = await fileInfo(path + suffix);
    if (sidecar && (!sidecar.isFile() || sidecar.size > 1024 * 1024 * 1024)) fail('invalid', 'Unsupported Cody editor database sidecar');
  }
}

async function dbHasHistory(path: string) {
  await checkDatabase(path);
  const db = openReadOnly(path);
  try {
    const fields = columns(db, 'ItemTable');
    return fields.has('key') && fields.has('value') && !!db.prepare(`SELECT 1 FROM ItemTable
      WHERE key=? COLLATE NOCASE AND instr(value, ?) > 0 LIMIT 1`).get(extKey, historyKey);
  } finally { db.close(); }
}

function readDatabase(path: string, visit: (entry: Member) => void, target?: string) {
  const db = openReadOnly(path);
  try {
    const fields = columns(db, 'ItemTable');
    if (!fields.has('key') || !fields.has('value')) fail('invalid', 'Unsupported Cody editor database');
    const heads = db.prepare(`SELECT length(CAST(value AS BLOB)) AS bytes FROM ItemTable WHERE key=? COLLATE NOCASE LIMIT 2`).all(extKey);
    if (!heads.length) return;
    if (heads.length !== 1) fail('conflict', 'Ambiguous Cody editor history');
    if (Number(heads[0]?.bytes) > maxHistory) fail('too-large', 'Cody editor history exceeds the container limit');
    const doc = `SELECT CAST(value AS TEXT) AS body FROM ItemTable WHERE key=? COLLATE NOCASE`;
    const shape = db.prepare(`SELECT json_valid(body) AS valid FROM (${doc})`).get(extKey);
    if (shape?.valid !== 1) fail('invalid', 'Malformed Cody editor history');
    const history = '$.' + JSON.stringify(historyKey);
    const envelopes = db.prepare(`SELECT member.type FROM (${doc}), json_each(body) member WHERE member.key=? LIMIT 2`).all(extKey, historyKey);
    if (!envelopes.length || envelopes.length === 1 && envelopes[0]?.type === 'null') return;
    if (envelopes.length !== 1 || envelopes[0]?.type !== 'object') fail('invalid', 'Unsupported Cody editor history version');
    const accounts = db.prepare(`SELECT account.key AS account, account.type AS type
      FROM (${doc}), json_each(body, ?) account LIMIT 257`).all(extKey, history);
    if (accounts.length > 256 || accounts.some(a => typeof a.account !== 'string' || !a.account.trim() ||
      a.account.length > 2048 || /[\x00-\x1f\x7f]/.test(a.account) || a.type !== 'object') ||
      new Set(accounts.map(a => a.account)).size !== accounts.length) fail('invalid', 'Invalid or ambiguous Cody accounts');
    const chatMaps = db.prepare(`SELECT map.type FROM (${doc}), json_each(body, ?) account,
      json_each(account.value) map WHERE account.key=? AND map.key='chat' LIMIT 2`);
    const statements = db.prepare(`WITH members AS (
      SELECT chat.key AS id, chat.value AS transcript, chat.type AS type
      FROM (${doc}), json_each(body, ?) account, json_each(account.value, '$.chat') chat
      WHERE account.key=? AND json_type(account.value, '$.chat')='object'
    )
      SELECT id, type, length(CAST(transcript AS BLOB)) AS bytes,
        CASE WHEN length(CAST(transcript AS BLOB))<=? THEN transcript END AS payload
      FROM members WHERE (? IS NULL OR id=?) LIMIT 50001`);
    for (const entry of accounts) {
      const key = String(entry.account), account = hash(key), prefix = prefixFor(path, account);
      if (target && !target.startsWith(prefix)) continue;
      const maps = chatMaps.all(extKey, history, key);
      if (maps.length !== 1 || maps[0]?.type !== 'object') fail('invalid', 'Invalid or ambiguous Cody account chat map');
      const selected = target?.slice(prefix.length) ?? null;
      let count = 0;
      for (const row of statements.iterate(extKey, history, key, maxMember, selected, selected)) {
        if (++count > 50_000) fail('too-large', 'Cody account contains too many sessions');
        if (row.type !== 'object' || typeof row.payload !== 'string' || !idOf(row.id)) {
          fail('invalid', 'Unsupported or oversized Cody editor session');
        }
        visit({ nativeId: row.id, account, data: JSON.parse(row.payload), size: Number(row.bytes) });
      }
    }
  } finally { db.close(); }
}

async function readMembers(path: string, visit: (entry: Member) => void, target?: string) {
  const info = await fileInfo(path);
  if (!info?.isFile() || !isCodySourceFile(path) || await realpath(path) !== path) fail('invalid', 'Not a regular Cody history file');
  if (isDb(path)) {
    await checkDatabase(path);
    return readDatabase(path, visit, target);
  }
  if (info.size > 1024 * 1024 * 1024) fail('too-large', 'Cody export exceeds its scan limit');
  if (target && !target.startsWith(prefixFor(path))) return;
  let count = 0;
  let keyed = false;
  await scanJsonArray(path, record => {
    if (++count > 100_000) fail('too-large', 'Cody export has too many transcripts');
    // Wrapped records are produced only for the keyed chat map above.
    const data = keyed ? record.transcript : record;
    if (!object(data) || !idOf(data.id) || keyed && record.mapId !== data.id) fail('invalid', 'Invalid Cody export transcript identity');
    if (!target || prefixFor(path) + data.id === target) visit({ nativeId: data.id, data, size: Buffer.byteLength(JSON.stringify(data)) });
  }, input => exportMembers(input, () => { keyed = true; }), true);
}

async function sources(roots: readonly string[]) {
  const found = new Set<string>();
  const add = async (p: string) => {
    if ((await fileInfo(p))?.isFile() && await realpath(p) === p) found.add(p);
  };
  for (const root of await resolveExistingRoots(roots, true)) {
    if ((await fileInfo(root))?.isFile()) {
      if (isCodySourceFile(root)) found.add(root);
      continue;
    }
    for (const dir of [root, join(root, 'User')]) {
      await add(join(dir, 'globalStorage', dbName));
      if (basename(dir) === 'globalStorage') await add(join(dir, dbName));
      const profiles = basename(dir) === 'profiles' ? dir : join(dir, 'profiles');
      for (const profile of await readdir(profiles, { withFileTypes: true }).catch(() => [])) {
        if (profile.isDirectory()) await add(join(profiles, profile.name, 'globalStorage', dbName));
      }
    }
  }
  return [...found];
}

export class SourcegraphCodyAdapter implements ProviderAdapter {
  readonly id = agent;
  readonly displayName = 'Sourcegraph Cody';
  readonly vendor = 'Sourcegraph';
  readonly storageKind = 'sqlite' as const;
  readonly compatibility = 'partial' as const;
  readonly formatNote = note;

  async detect(overrides: string[] = []) {
    const bases = [home('Library/Application Support'), process.env.XDG_CONFIG_HOME || home('.config'), process.env.APPDATA].filter(Boolean) as string[];
    const defaults = bases.flatMap(base => ['Code', 'Code - Insiders', 'VSCodium', 'Cursor', 'Windsurf'].map(editor => join(base, editor, 'User')));
    const paths = await sources([process.env.CODY_HISTORY_PATH ?? '', ...overrides, ...defaults]);
    const roots: string[] = [];
    for (const path of paths) if (!isDb(path) || await dbHasHistory(path).catch(() => false)) roots.push(path);
    return { agentId: agent, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: roots.length > 0, roots };
  }

  async discoverLocal(roots: readonly string[]) {
    let warning: string | undefined;
    const sessions: DiscoveredSession[] = [];
    for (const path of await sources(roots)) {
      const entries = new Map<string, DiscoveredSession>(), conflicts = new Set<string>();
      try {
        await readMembers(path, item => {
          try {
            const { summary } = member(path, item);
            if (entries.has(summary.sessionId)) conflicts.add(summary.sessionId);
            entries.set(summary.sessionId, summary);
          } catch { warning ??= 'An invalid Cody session was skipped.'; }
        });
      } catch { warning ??= 'A Cody history source could not be verified.'; continue; }
      if (conflicts.size) warning ??= 'Ambiguous Cody sessions were excluded.';
      for (const [id, summary] of entries) if (!conflicts.has(id)) sessions.push(summary);
    }
    return { sessions, warning };
  }

  async listWorkspaces(roots: string[]): Promise<ExternalWorkspace[]> {
    const grouped = new Map<string, ExternalWorkspace>();
    for (const s of (await this.discoverLocal(roots)).sessions) {
      const p = s.project!, prev = grouped.get(p.id);
      grouped.set(p.id, { agentId: agent, id: p.id, displayName: p.displayName, path: p.id, sourceRoot: s.sourcePath,
        sourceRoots: roots, existsOnDisk: false, sessionCount: (prev?.sessionCount ?? 0) + 1,
        lastActiveAt: Math.max(prev?.lastActiveAt ?? 0, s.updatedAt) });
    }
    return [...grouped.values()];
  }

  async listSessions(workspace: ExternalWorkspace) {
    return (await this.discoverLocal(workspace.sourceRoots ?? [workspace.sourceRoot])).sessions.filter(s => s.project?.id === workspace.id);
  }

  async readSession(ref: ExternalSessionRef) {
    const path = ref.sourcePath;
    if (ref.agentId !== agent || !isAbsolute(path) || normalize(path) !== path || !isCodySourceFile(path) ||
      ref.workspacePath !== undefined || typeof ref.sessionId !== 'string' || !/^[a-f0-9]{32}:/.test(ref.sessionId)) {
      fail('invalid', 'Invalid Cody session reference');
    }
    let selected: ReturnType<typeof member> | undefined;
    try {
      await readMembers(path, entry => {
        const candidate = member(path, entry);
        if (candidate.summary.sessionId !== ref.sessionId) return;
        if (selected) fail('conflict', 'Ambiguous Cody transcript identity');
        selected = candidate;
      }, ref.sessionId);
    } catch (error) {
      if (error instanceof ImporterError) throw error;
      fail('invalid', 'Cody history could not be read safely');
    }
    if (!selected) fail('missing', 'Cody session was removed or could not be found');
    const { summary, rows } = selected;
    if (ref.sourceProfile !== undefined && ref.sourceProfile !== summary.sourceProfile) fail('conflict', 'Cody source account changed');
    if (!summary.bodyAvailable) fail('missing', 'Cody history contains no readable public user prompts');
    return sessionFromRecords({ agent, id: summary.sessionId, path, title: summary.title, rows,
      created: summary.createdAt, updated: summary.updatedAt,
      sourceHash: hash(JSON.stringify([summary.sourceProfile, summary.sessionId, summary.title, summary.updatedAt, rows])), warnings: [note] });
  }
}
