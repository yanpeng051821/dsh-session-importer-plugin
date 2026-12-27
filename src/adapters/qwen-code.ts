import { dirname, basename } from 'node:path';
import type { ExternalSessionRef } from '../ir/types.ts';
import { fail } from '../ir/types.ts';
import { FileAdapter, home } from './file-adapter.ts';
import { activeBranch } from './message-records.ts';
import { recordedMetadata } from './record-metadata.ts';
import { qwenActiveContext } from './qwen-context.ts';
import { isQwenManaged, qwenManagedHead, readQwenManaged } from './qwen-managed.ts';
import { discoverQwenLegacy, isQwenLegacyPath, readQwenLegacy } from './qwen-legacy.ts';
import { readHeadLines } from './utils.ts';
import { qwenPublicMetadata } from './qwen-public-metadata.ts';

const publicBranch = (rows: Parameters<typeof activeBranch>[0]) =>
  activeBranch(rows.filter(row => !row.isSidechain), 'uuid', 'parentUuid');

export class QwenCodeAdapter extends FileAdapter {
  constructor() {
    super({
      id:'qwen-code',name:'Qwen Code',vendor:'Alibaba',env:'QWEN_HOME',roots:() => [process.env.QWEN_RUNTIME_DIR ?? '', home('.qwen')],
      matches:(name,path) => /^[a-f\d-]{32,36}\.jsonl$/i.test(name) && path.split(/[\\/]/).includes('chats'),
      note:'Legacy Qwen chat JSON, public chats JSONL and local managed transactions, including paged journals.',
      metadata:async file => {
        const dir = dirname(file.path);
        const id = basename(file.path,'.jsonl'), managed = isQwenManaged(file.head) ? qwenManagedHead(file.head, id) : undefined;
        const chats = basename(dir) === 'archive' ? dirname(dir) : dir;
        const recorded = recordedMetadata(file);
        const native = isQwenManaged(file.head) ? {} : await qwenPublicMetadata(file.path, file.head, id, recorded.title);
        return {...recorded,...native,id,
          cwd:managed?.header?.cwd ?? file.head.find(r => typeof r.cwd === 'string')?.cwd,
          fallbackGroup:basename(chats) === 'chats' ? dirname(chats) : chats,
          bodyAvailable:managed?.bodyAvailable ?? file.head.some(r => ['user','assistant'].includes(r.type))};
      },
      records:rows => {
        if (isQwenManaged(rows)) fail('invalid','Qwen managed journal header exceeds the supported discovery prefix');
        return publicBranch(rows);
      },
      activeContext:rows => qwenActiveContext(publicBranch(rows)),
    });
  }

  override async discoverLocal(roots: readonly string[]) {
    const [current, legacy] = await Promise.all([super.discoverLocal(roots), discoverQwenLegacy(roots)]);
    return { sessions: [...current.sessions, ...legacy] };
  }

  override async readSession(ref: ExternalSessionRef) {
    if (isQwenLegacyPath(ref.sourcePath)) return readQwenLegacy(ref);
    const head = (await readHeadLines(ref.sourcePath)).flatMap(line => {
      try { const row = JSON.parse(line); return row && typeof row === 'object' && !Array.isArray(row) ? [row] : []; }
      catch { return []; }
    });
    if (isQwenManaged(head)) return readQwenManaged(ref);
    return super.readSession(ref);
  }
}
