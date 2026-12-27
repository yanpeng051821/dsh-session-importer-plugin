import { lstat, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { computeContentHash, normalizeTimestamp, titleCandidateFromUserText } from '../ir/normalize.ts';
import { fail, type ExternalSessionRef } from '../ir/types.ts';
import { FileAdapter, home } from './file-adapter.ts';
import { sessionFromRecords, type RecordData } from './message-records.ts';
import { copilotDiskContext, copilotRootEvent } from './copilot-context.ts';
import { linkedCopilotHead, readLinkedCopilotJournal } from './copilot-journal.ts';
import { copilotLocation, copilotWorkspaceTitle } from './copilot-workspace.ts';
import { readHeadLines } from './utils.ts';

function copilotTitle(rows: RecordData[]) {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (copilotRootEvent(row) && row.type === 'session.title_changed' &&
      typeof row.data?.title === 'string' && row.data.title.trim()) return row.data.title.trim();
  }
  const user = rows.find(row => copilotRootEvent(row) && row.type === 'user.message' && typeof row.data?.content === 'string');
  return titleCandidateFromUserText(user?.data?.content);
}

function copilotArchiveRecords(rows: RecordData[]) {
  return rows.filter(copilotRootEvent).flatMap<RecordData>(row => {
    const data = row.data ?? {};
    if (row.type === 'user.message') return [{role:'user',content:data.content,timestamp:row.timestamp}];
    if (row.type === 'assistant.message') return [{role:'assistant',content:data.content,timestamp:row.timestamp,
      reasoning_content:data.reasoningText,tool_calls:(Array.isArray(data.toolRequests) ? data.toolRequests : []).map((t: RecordData) =>
        ({type:'function',id:t.toolCallId,function:{name:t.name,arguments:t.arguments}}))}];
    if (row.type === 'tool.execution_complete') return [{role:'tool',tool_call_id:data.toolCallId,
      content:typeof data.result === 'string' ? data.result : data.result?.content ?? data.error?.message ?? '',
      isError:data.success === false,timestamp:row.timestamp}];
    if (row.type === 'session.compaction_complete' && data.success === true && typeof data.summaryContent === 'string')
      return [{ type:'compaction', timestamp:row.timestamp, summary:data.summaryContent, sourceBoundary:true }];
    return [];
  });
}

function copilotIdentity(path: string, rows: RecordData[]) {
  const loc = copilotLocation(path);
  const start = rows.find(row => copilotRootEvent(row) && row.type === 'session.start')?.data ?? {};
  if (loc) {
    const identityRows = rows.filter(row => !row.agentId && !row.ephemeral &&
      (row.type === 'session.start' || row.type === 'session.journal_link'));
    if (!identityRows.length || identityRows.some(row => row.data?.sessionId !== loc.id)) {
      fail('conflict', 'Copilot event identity does not match its source location');
    }
  }
  return { id: loc?.id ?? String(start.sessionId ?? basename(dirname(path))), start };
}

async function regularCopilotSource(path: string, profile: string) {
  if (!(await lstat(path)).isFile()) return false;
  const [source, root] = await Promise.all([realpath(path), realpath(profile)]);
  return source === join(root, relative(profile, path));
}

export class CopilotCliAdapter extends FileAdapter {
  constructor() {
    super({
      id:'copilot-cli',name:'GitHub Copilot CLI',vendor:'GitHub',env:'COPILOT_HOME',roots:() => [home('.copilot')],
      matches:(_,path) => !!copilotLocation(path),
      note:'Root Agent events from directory or legacy flat logs, including linked numbered archives. Compaction windows are not inferred.',
      metadata:async ({path,head}) => {
        const { id, start } = copilotIdentity(path, head);
        const workspace = await copilotWorkspaceTitle(path, id);
        const user = head.find(r => r.type === 'user.message' && !r.agentId && !r.ephemeral);
        const created = start.startTime ?? head.find(row => row.type === 'session.start' && copilotRootEvent(row))?.timestamp;
        return {id,cwd:start.context?.cwd,created,
          title:workspace?.title ?? copilotTitle(head), sidecarRevision: workspace?.revision,
          bodyAvailable:!!user || linkedCopilotHead(head)};
      },
      records:rows => {
        if (linkedCopilotHead(rows)) fail('invalid', 'Copilot journal predecessor link must be in the discovery prefix');
        return copilotArchiveRecords(rows);
      },
      activeContext:rows => copilotDiskContext(rows),
    });
  }

  override async discoverLocal(roots: readonly string[]) {
    const { sessions } = await super.discoverLocal(roots);
    const selected = new Map<string, (typeof sessions)[number]>();
    for (const session of sessions) {
      const loc = copilotLocation(session.sourcePath);
      if (!loc || !await regularCopilotSource(session.sourcePath, loc.profile).catch(() => false)) continue;
      const key = JSON.stringify([loc.profile, loc.id]);
      if (loc.layout === 'directory' || !selected.has(key)) selected.set(key, { ...session, sourceProfile: loc.profile });
    }
    return { sessions: [...selected.values()] };
  }

  override async readSession(ref: ExternalSessionRef) {
    const loc = copilotLocation(ref.sourcePath);
    if (ref.agentId !== this.id || ref.sourceProfile !== undefined && ref.sourceProfile !== loc?.profile) {
      fail('conflict', 'Copilot source profile changed; preview again');
    }
    if (loc && (loc.id !== ref.sessionId || !await regularCopilotSource(ref.sourcePath, loc.profile))) {
      fail('conflict', 'Copilot source identity changed; preview again');
    }
    const head = (await readHeadLines(ref.sourcePath)).flatMap(line => {
      try { const row = JSON.parse(line); return row && typeof row === 'object' && !Array.isArray(row) ? [row] : []; }
      catch { return []; }
    });
    if (!linkedCopilotHead(head)) return super.readSession(ref);
    const info = await stat(ref.sourcePath);
    const { observed, physicalHead, sourceHash } = await readLinkedCopilotJournal(ref.sourcePath, ref.sessionId);
    const start = observed[0]!;
    const workspace = await copilotWorkspaceTitle(ref.sourcePath, ref.sessionId);
    let clearAt = physicalHead.length - 1;
    while (clearAt >= 0 && !(copilotRootEvent(physicalHead[clearAt]!) && physicalHead[clearAt]!.type === 'session.context_cleared')) clearAt--;
    // A genuine context clear in the current segment can establish a new
    // window. Earlier checkpoint rows alone do not prove the retained input.
    const clear = physicalHead[clearAt];
    const activeContext = clear && typeof clear.id === 'string' ? copilotDiskContext(physicalHead.slice(clearAt), clear.id) : undefined;
    return {
      ...await sessionFromRecords({ agent: this.id, id: ref.sessionId, path: ref.sourcePath,
        sourceHash: workspace ? computeContentHash(JSON.stringify([sourceHash, workspace.revision])) : sourceHash,
        cwd: ref.workspacePath ?? start.data?.context?.cwd,
        title: workspace?.title ?? copilotTitle(observed),
        created: normalizeTimestamp(start.data?.startTime, info.birthtimeMs), updated: info.mtimeMs,
        rows: copilotArchiveRecords(observed),
        warnings: ['Copilot linked journal originals were imported; replay checkpoint copies were excluded.'],
      }),
      ...(activeContext ? { activeContext } : {}),
    };
  }
}
