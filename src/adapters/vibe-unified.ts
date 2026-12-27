import { lstat, readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { cleanTitleText, computeContentHash, normalizeTimestamp, truncateTitle } from '../ir/normalize.ts';
import { fail, type CanonicalContextMessage, type CanonicalToolCall, type DiscoveredSession, type ExternalSessionRef } from '../ir/types.ts';
import { fromCwd } from './local-project.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { portableSnapshot } from './portable-context.ts';
import { isVibeSessionId, openVibeGeneration, vibeObject } from './vibe-unified-store.ts';

type Obj = Record<string, unknown>;
const string = (value: unknown) => typeof value === 'string' ? value : undefined;
const summaryPreamble = 'You are continuing a trajectory after a context compaction.\n\n' +
  'Here are some of the most recent previous user messages, preserved verbatim where possible. Treat them as prior context, not as new requests.\n\n<previous_user_messages>';
const summaryPrefix = '</previous_user_messages>\n\nHere is a summary of what has happened so far:\n\n<compaction_summary>\n';
const summarySuffix = '\n</compaction_summary>';

function textPart(block: Obj) {
  const meta = vibeObject(block._meta);
  if (meta?.['vibe.hookContext'] === true || meta?.['vibe.injected'] === true) return '';
  if (block.type === 'text') return string(meta?.['vibe.hookOriginalText']) ?? string(block.text) ?? '';
  return '';
}

async function readArchive(input: AsyncIterable<unknown>, id: string) {
  const rows: RecordData[] = [], effects = new Set<string>();
  let lastUserTurn: unknown, firstTime: number | undefined, lastTime: number | undefined;
  for await (const item of input) {
    const entry = vibeObject(item);
    if (!entry || entry.sessionId !== id) fail('invalid', 'Vibe Unified history entry names another session');
    const time = typeof entry.createdAt === 'number' ? entry.createdAt : undefined;
    if (time !== undefined) firstTime = Math.min(firstTime ?? time, time);
    const updated = typeof entry.updatedAt === 'number' ? entry.updatedAt : time;
    if (updated !== undefined) lastTime = Math.max(lastTime ?? updated, updated);
    if (entry.type === 'message' && (entry.role === 'user' || entry.role === 'assistant')) {
      if (!Array.isArray(entry.content)) fail('invalid', 'Invalid Vibe Unified public message');
      const importedUser = entry.source === 'harness' && entry.turnId == null && typeof entry.id === 'string' &&
        /^imported-[1-9]\d*$/.test(entry.id);
      if (entry.role === 'user' && entry.source !== 'turn_start' && entry.source !== 'turn_steer' && !importedUser) continue;
      if (entry.role === 'assistant' &&
          (vibeObject(entry.outcome)?.type === 'discarded' || entry.generationStatus === 'in_progress')) continue;
      const text = entry.content.map(part => textPart(vibeObject(part) ?? {})).filter(Boolean).join('\n\n');
      if (text.trim()) {
        rows.push({ role: entry.role, content: text, timestamp: time });
        if (entry.role === 'user') lastUserTurn = entry.turnId;
      }
    } else if (entry.type === 'effect') {
      const detail = vibeObject(entry.detail), state = vibeObject(entry.state);
      const name = string(detail?.toolName), callId = string(entry.toolCallId);
      if (!name || !callId || !detail || (detail.kind !== 'tool' && detail.kind !== 'subagent')) continue;
      // Effects are public UI records, not the exact model call arguments.
      const result = state?.status === 'completed' ? string(state.outputText)
        : state?.status === 'failed' ? string(state.outputText) || string(vibeObject(state.error)?.message)
        : state?.status === 'skipped' ? string(state.reason) : undefined;
      const turn = entry.turnId;
      const key = JSON.stringify([turn ?? null, callId]);
      // The target archive is linear. Only assign an effect to a turn that is
      // actually current; otherwise do not invent a user prompt or attribution.
      if (effects.has(key) || typeof turn !== 'string' || lastUserTurn !== turn) continue;
      const call = { role: 'assistant', timestamp: time,
        tool_calls: [{ type: 'function', id: key, function: { name, arguments: detail.input ?? {} } }] };
      const outcome = result === undefined ? undefined : { role: 'tool', timestamp: updated, tool_call_id: key,
        content: result, isError: state?.status !== 'completed' };
      effects.add(key);
      rows.push(call);
      if (outcome) rows.push(outcome);
    }
  }
  return { rows, firstTime, lastTime };
}

async function readWindow(input: AsyncIterable<unknown>, compacted: boolean) {
  const messages: CanonicalContextMessage[] = [];
  let omitted = 0, usable = true, seenSummary = false, sawPreamble = false;
  for await (const item of input) {
    // Consume and authenticate every referenced chunk even if its portable
    // model projection cannot be validated.
    if (!usable) continue;
    const stored = vibeObject(item), message = vibeObject(stored?.message);
    if (!stored || !message || !Array.isArray(message.content)) { usable = false; continue; }
    if (stored.source === 'injection') {
      const part = message.content.length === 1 && vibeObject(message.content[0]);
      const wrapped = compacted && stored.instructions == null && message.role === 'user' &&
        message.context !== true && part && part._meta == null && part.type === 'text' ? string(part.text) : undefined;
      if (wrapped === summaryPreamble) sawPreamble = true;
      const summary = sawPreamble && !seenSummary && wrapped?.startsWith(summaryPrefix) && wrapped.endsWith(summarySuffix)
        ? wrapped.slice(summaryPrefix.length, -summarySuffix.length).trim() : '';
      if (summary) {
        messages.push({ role: 'user', text: `[Imported Vibe context summary]\n\n${summary}` });
        seenSummary = true;
      } else omitted++;
      continue;
    }
    if (stored.source !== 'history') { usable = false; continue; }
    if (message.role === 'system' || stored.instructions != null || message.context === true) { omitted++; continue; }
    if (!['user', 'assistant', 'tool'].includes(String(message.role))) { usable = false; continue; }
    const text: string[] = [], calls: CanonicalToolCall[] = [];
    for (const value of message.content) {
      const part = vibeObject(value);
      if (part?.type === 'text' && typeof part.text === 'string') {
        const shown = textPart(part);
        if (shown.trim()) text.push(shown);
        else if (part.text.trim()) omitted++;
      } else if (part?.type === 'tool_call' && message.role === 'assistant') {
        const args = vibeObject(part.arguments);
        const callId = string(part.id), name = string(part.name), raw = string(args?.raw);
        if (!callId || !name || raw === undefined || args?.type !== 'json') { usable = false; break; }
        calls.push({ callId, name, argumentsJson: raw });
      } else if (part && ['reasoning', 'audio', 'image', 'resource', 'resource_link'].includes(String(part.type))) {
        omitted++;
      } else { usable = false; break; }
    }
    if (!usable) continue;
    const joined = text.join('\n\n');
    if (message.role === 'tool') {
      const callId = string(message.tool_call_id);
      if (!callId || (message.outcome !== 'success' && message.outcome !== 'failure')) { usable = false; continue; }
      messages.push({ role: 'tool', callId, text: joined, isError: message.outcome === 'failure' });
    } else if (message.role === 'assistant' && (joined || calls.length)) {
      messages.push({ role: 'assistant', text: joined, calls });
    } else if (message.role === 'user' && joined) {
      messages.push({ role: 'user', text: joined });
    } else omitted++;
  }
  return usable ? portableSnapshot(messages, omitted) : undefined;
}

export async function readUnifiedVibeSession(ref: ExternalSessionRef) {
  const store = await openVibeGeneration(ref.sourcePath, ref.sessionId);
  const runtime = await store.runtime();
  const sidecar = await store.metadata();
  const archive = await readArchive(store.archive(), ref.sessionId);
  const context = await store.context();
  // Verify the checkpoint's stored chunks, but do not use pre-journal model state.
  let activeContext: Awaited<ReturnType<typeof readWindow>>;
  if (store.hasRecoveryRecords) {
    for await (const _ of context.items) { /* Integrity only. */ }
  } else {
    activeContext = await readWindow(context.items, context.compacted);
  }
  await store.confirm();
  const title = truncateTitle(cleanTitleText(string(sidecar?.title)));
  const cwd = string(runtime.metadata.cwd) ?? string(vibeObject(sidecar?.environment)?.working_directory);
  const session = await sessionFromRecords({
    agent: ref.agentId, id: ref.sessionId, path: ref.sourcePath, cwd, title, rows: archive.rows,
    created: normalizeTimestamp(sidecar?.start_time ?? archive.firstTime ?? runtime.createdAt, store.created),
    updated: normalizeTimestamp(store.hasRecoveryRecords
      ? archive.lastTime ?? sidecar?.end_time : sidecar?.end_time ?? archive.lastTime, store.updated),
    sourceHash: computeContentHash(JSON.stringify([store.revision, title, cwd, sidecar?.start_time, sidecar?.end_time])),
    warnings: store.hasRecoveryRecords
      ? ['Vibe Unified recovery journal contributed public history only; Core execution was not replayed.']
      : activeContext
      ? ['Vibe Unified portable continuation excludes private and non-text runtime state.']
      : ['Vibe Unified checkpoint has no portable continuation; the public archive is used for fallback.'],
  });
  return activeContext ? { ...session, activeContext } : session;
}

export async function discoverUnifiedVibe(agentId: string, roots: readonly string[]): Promise<DiscoveredSession[]> {
  const found = new Map<string, DiscoveredSession>();
  for (const root of roots) {
    const dir = basename(root) === 'unified' ? root : join(root, 'unified');
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || !isVibeSessionId(entry.name)) continue;
      const id = entry.name, path = join(dir, id, 'CURRENT');
      if (found.has(path)) continue;
      try {
        const info = await lstat(path);
        if (!info.isFile()) continue;
        const store = await openVibeGeneration(path, id).catch(() => undefined);
        const meta = await store?.metadata();
        const runtime = store?.hasRecoveryRecords ? await store.runtime().catch(() => undefined) : undefined;
        const size = await store?.archiveSize().catch(() => undefined);
        if (size !== undefined) await store?.confirm();
        found.set(path, { ...fromCwd({ agentId, sessionId: id, sourcePath: path,
          workspacePath: string(runtime?.metadata.cwd) ?? string(vibeObject(meta?.environment)?.working_directory),
          title: truncateTitle(cleanTitleText(string(meta?.title))) || id,
          createdAt: normalizeTimestamp(meta?.start_time, info.birthtimeMs),
          updatedAt: normalizeTimestamp(meta?.end_time, info.mtimeMs),
          sizeBytes: size ?? 0, bodyAvailable: size !== undefined }), archived: !!meta?.archived_at });
      } catch { /* A missing pointer is not a discoverable generation. */ }
    }
  }
  return [...found.values()];
}
