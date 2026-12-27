import { stat } from 'node:fs/promises';
import type { ExternalSessionRef } from '../ir/types.ts';
import { fail } from '../ir/types.ts';
import { normalizeTimestamp } from '../ir/normalize.ts';
import { readHeadLines, readJsonlFile, readTailLines } from './utils.ts';
import { sessionFromRecords, recordText, type RecordData } from './message-records.ts';
import { isWorkBuddyCheckpoint, workBuddyActiveContext } from './workbuddy-context.ts';
import { isWorkBuddySubagentSetting, workBuddySubagentIdentity, type workBuddySubagentPath } from './workbuddy-subagent.ts';

function transcriptTitle(row: RecordData) {
  if (row.type !== 'ai-title') return undefined;
  return [row.aiTitle, row.title].find((value): value is string => typeof value === 'string' && !!value.trim())?.trim();
}

export async function peekWorkBuddyTitle(path: string, sessionId: string) {
  let title: string | undefined;
  for (const line of [
    ...await readHeadLines(path, 30, 96 * 1024).catch(() => []),
    ...await readTailLines(path, 64 * 1024).catch(() => []),
  ]) {
    try {
      const row = JSON.parse(line);
      if (row.sessionId === sessionId) title = transcriptTitle(row) ?? title;
    } catch { /* A partially written record is not a title. */ }
  }
  return title;
}

export async function readWorkBuddyHistory(ref: ExternalSessionRef, nativeTitle?: string,
  child?: NonNullable<ReturnType<typeof workBuddySubagentPath>>) {
  const {sourcePath,sessionId} = ref;
  const info = await stat(sourcePath), {rows,malformedLines,lastMalformedBeforeRow} = await readJsonlFile(sourcePath);
  if (child && malformedLines) fail('invalid', 'Malformed WorkBuddy subagent transcript');
  const runtimeId = child ? workBuddySubagentIdentity(rows, child) : sessionId;
  let cwd = child ? undefined : ref.workspacePath, dropped = 0, identified = !!child, title: string | undefined;
  const records: RecordData[] = [];
  for (const row of rows) {
    if (child && isWorkBuddySubagentSetting(row, child.dispatch)) continue;
    if (typeof row.sessionId === 'string') {
      if (row.sessionId !== runtimeId) fail('conflict','WorkBuddy transcript identity does not match the selected session');
      identified = true;
    }
    if (!cwd && typeof row.cwd === 'string') cwd = row.cwd;
    const timestamp = row.timestamp;
    if (isWorkBuddyCheckpoint(row)) {
      records.push({ type:'compaction', timestamp, summary:recordText(row), sourceBoundary:true });
    } else if (row.type === 'message' && (row.role === 'user' || row.role === 'assistant')) {
      const text = row.role === 'user' ? recordText(row) : undefined;
      const query = text?.match(/<user_query>([\s\S]*?)<\/user_query>/)?.[1]?.trim();
      records.push({role:row.role,content:query ?? row.content,timestamp});
    } else if (row.type === 'function_call' && typeof row.callId === 'string') {
      records.push({role:'assistant',timestamp,tool_calls:[{type:'function',id:row.callId,
        function:{name:row.name,arguments:row.arguments}}]});
    } else if (row.type === 'function_call_result' && typeof row.callId === 'string') {
      records.push({role:'tool',timestamp,tool_call_id:row.callId,content:row.output,
        isError:row.isError === true || row.is_error === true || ['error','failed'].includes(String(row.status))});
    } else if (row.type === 'reasoning' || row.type === 'thinking') dropped++;
    else if (row.type === 'ai-title') title = transcriptTitle(row) ?? title;
    else if (row.type === 'summary' || row.type === 'compaction') {
      records.push({type:'compaction',timestamp,summary:typeof row.summary === 'string' ? row.summary : recordText(row)});
    }
  }
  if (!identified) fail('invalid','WorkBuddy transcript has no matching native session identity');
  if (child && ref.workspacePath !== undefined && cwd !== ref.workspacePath) fail('conflict', 'WorkBuddy subagent working directory changed');
  const session = await sessionFromRecords({agent:'workbuddy',id:sessionId,path:sourcePath,cwd,title:nativeTitle ?? title,
    created:normalizeTimestamp(rows[0]?.timestamp,info.birthtimeMs),updated:info.mtimeMs,rows:records,
    warnings:malformedLines ? [`Skipped ${malformedLines} malformed JSONL line(s).`] : []});
  const after = await stat(sourcePath);
  if (info.ino !== after.ino || info.size !== after.size || info.mtimeMs !== after.mtimeMs || info.ctimeMs !== after.ctimeMs) {
    fail('conflict', 'WorkBuddy source changed while reading; preview again');
  }
  const activeContext = child ? undefined : workBuddyActiveContext(rows,lastMalformedBeforeRow);
  return {...session,droppedThinkingCount:session.droppedThinkingCount + dropped,
    ...(child ? { parentSessionId: child.parent, relation: 'subagent' as const } : activeContext ? {activeContext} : session.compactions.length ? {
      warnings:[...session.warnings,'WorkBuddy active context could not be verified; use a budgeted continuation if needed.'],
    } : {}),
  };
}
