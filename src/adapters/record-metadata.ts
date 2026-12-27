import { basename } from 'node:path';
import { titleCandidateFromUserText } from '../ir/normalize.ts';
import type { FileSource } from './file-adapter.ts';
import { recordText } from './message-records.ts';

export function recordedMetadata({path, head}: FileSource) {
  const header = head.find(r => r.type === 'session' || r.type === 'session_start') ?? head[0] ?? {};
  const user = head.find(r => r.type === 'user' || (r.message?.role ?? r.role) === 'user');
  return { id:String(header.sessionId ?? header.session_id ?? header.id ?? basename(path, '.jsonl')),
    cwd:header.cwd ?? header.projectRoot, title:header.title ?? (user && titleCandidateFromUserText(recordText(user.message ?? user))),
    created:header.timestamp };
}
