import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, type DiscoveredSession, type ExternalSessionRef } from '../ir/types.ts';
import { localProject } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableText } from './portable-context.ts';
import { isDirectory } from './utils.ts';

const agent = 'open-interpreter';
const fileName = /^.+__[A-Za-z]+_\d\d_\d{4}_\d\d-\d\d-\d\d\.json$/u;
const limit = 32 * 1024 * 1024;
const note = 'Open Interpreter Python conversation archive. No source work directory, tool IDs or exact model window are recorded.';

export const isPythonInterpreterHistory = (path: string) => fileName.test(basename(path));

export function pythonInterpreterRoot() {
  const xdg = process.env.XDG_CONFIG_HOME, appData = process.env.LOCALAPPDATA;
  const base = process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support') :
    process.platform === 'win32' ? appData || join(homedir(), 'AppData', 'Local') :
    xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.config');
  return join(base, 'open-interpreter', 'conversations');
}

export async function pythonInterpreterPaths(root: string) {
  if (isPythonInterpreterHistory(root)) return [root];
  const dir = basename(root) === 'conversations' ? root : join(root, 'conversations');
  if (!await isDirectory(dir)) return [];
  return (await readdir(dir, { withFileTypes: true }))
    .filter(entry => entry.isFile() && isPythonInterpreterHistory(entry.name)).map(entry => join(dir, entry.name));
}

const idOf = (path: string) => `python:${basename(path, '.json')}`;
const info = (path: string) => lstat(path, { bigint: true });
const stamp = (s: Awaited<ReturnType<typeof info>>) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

async function read(path: string) {
  const before = await info(path);
  if (!before.isFile() || await realpath(path) !== path) fail('invalid', 'Open Interpreter Python history must be a regular file');
  if (before.size > BigInt(limit)) fail('too-large', 'Open Interpreter Python history exceeds 32 MiB');
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes: Buffer;
  try {
    if (stamp(before) !== stamp(await fd.stat({ bigint: true }))) fail('conflict', 'Open Interpreter Python history changed');
    bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) fail('conflict', 'Open Interpreter Python history changed');
      offset += bytesRead;
    }
    if (stamp(before) !== stamp(await fd.stat({ bigint: true })) || stamp(before) !== stamp(await info(path))) {
      fail('conflict', 'Open Interpreter Python history changed');
    }
  } finally { await fd.close(); }
  const created = Number(before.birthtimeMs), updated = Number(before.mtimeMs);
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { fail('invalid', 'Invalid Open Interpreter Python history JSON'); }
  if (!Array.isArray(value) || value.length > 100_000) fail('invalid', 'Invalid Open Interpreter Python message array');
  const rows: RecordData[] = [];
  let first: string | undefined;
  for (const row of value) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.role !== 'string' || typeof row.type !== 'string') {
      fail('invalid', 'Unrecognized Open Interpreter Python message');
    }
    const content = typeof row.content === 'string' ? portableText(row.content) : '';
    if (row.role === 'user' && row.type === 'message' && content.trim()) {
      first ??= content;
      rows.push({ role: 'user', content });
    } else if (first && row.role === 'assistant' && row.type === 'message' && content.trim()) {
      rows.push({ role: 'assistant', content });
    } else if (first && row.role === 'assistant' && row.type === 'code' && content.trim()) {
      rows.push({ role: 'assistant', content: `[Recorded code]\n${content}` });
    } else if (first && row.role === 'computer' && row.type === 'console' && row.format === 'output' && content.trim()) {
      // Python history stores unkeyed console output, not replayable tool calls.
      rows.push({ role: 'assistant', content: `[Recorded console output]\n${content}` });
    }
  }
  return { rows, first, created, updated, size: Number(before.size), hash: createHash('sha256').update(bytes).digest('hex') };
}

export async function discoverPythonInterpreter(path: string): Promise<DiscoveredSession> {
  const { first, created, updated, size } = await read(path);
  const profile = dirname(path), id = idOf(path);
  return { agentId: agent, sessionId: id, sourcePath: path, sourceProfile: profile,
    project: localProject(agent, 'fallback', profile, null, 'Open Interpreter Python'), projectSource: 'fallback',
    title: titleCandidateFromUserText(first) || basename(path, '.json'), createdAt: created, updatedAt: updated,
    sizeBytes: size, bodyAvailable: !!first, archived: false };
}

export async function readPythonInterpreter(ref: ExternalSessionRef) {
  const path = ref.sourcePath;
  if (ref.agentId !== agent || !isAbsolute(path) || !isPythonInterpreterHistory(path) || ref.sessionId !== idOf(path) ||
      ref.workspacePath !== undefined || ref.sourceProfile !== undefined && ref.sourceProfile !== dirname(path)) {
    fail('invalid', 'Invalid Open Interpreter Python session reference');
  }
  const data = await read(path);
  if (!data.first) fail('missing', 'No readable user turns in the Open Interpreter Python history');
  return sessionFromRecords({ agent, id: ref.sessionId, path, rows: data.rows, created: data.created, updated: data.updated,
    sourceHash: data.hash, warnings: [note] });
}
