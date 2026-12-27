import { basename, dirname, join } from 'node:path';
import { FileAdapter, home, optionalJson } from './file-adapter.ts';
import { recordedMetadata } from './record-metadata.ts';
import { vibeArchiveRecords, vibeDiskContext } from './vibe-context.ts';
import { discoverUnifiedVibe, readUnifiedVibeSession } from './vibe-unified.ts';
import { isVibeUnifiedPointer } from './vibe-unified-store.ts';
import type { ExternalSessionRef } from '../ir/types.ts';

export class MistralVibeAdapter extends FileAdapter {
  constructor() {
    super({
      id:'mistral-vibe',name:'Mistral Vibe',vendor:'Mistral',env:'VIBE_HOME',roots:() => [home('.vibe')],
      matches:(name,path) => name === 'messages.jsonl' && /[\\/]logs[\\/]session[\\/]/.test(path),
      note:'Legacy Vibe messages.jsonl or a quiescent Unified generation. Active context excludes private runtime state.',
      metadata:async file => {
        const dir = dirname(file.path), recorded = recordedMetadata(file);
        const meta = await optionalJson(join(dir, 'meta.json'));
        return { ...recorded, id: typeof meta.session_id === 'string' && meta.session_id ? meta.session_id : basename(dir),
          cwd: typeof meta.environment?.working_directory === 'string' ? meta.environment.working_directory : recorded.cwd };
      },
      records:vibeArchiveRecords,
      activeContext:vibeDiskContext,
    });
  }

  override async detect(overrides: string[] = []) {
    const configured = process.env.MISTRAL_VIBE_SESSION_ROOT;
    return super.detect([...(configured ? [configured] : []), home('.vibe/logs/session'), ...overrides]);
  }

  override async discoverLocal(roots: readonly string[]) {
    const [legacy, unified] = await Promise.all([super.discoverLocal(roots), discoverUnifiedVibe(this.id,
      [...new Set(roots.flatMap(root => [root, join(root, 'logs/session')]))])]);
    return { sessions: [...legacy.sessions, ...unified] };
  }

  override readSession(ref: ExternalSessionRef) {
    if (isVibeUnifiedPointer(ref.sourcePath)) return readUnifiedVibeSession({ ...ref, agentId: this.id });
    return super.readSession(ref);
  }
}
