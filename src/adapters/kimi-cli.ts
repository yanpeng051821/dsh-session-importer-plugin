import type { ExternalSessionRef } from '../ir/types.ts';
import { FileAdapter, home } from './file-adapter.ts';
import { discoverKimiCodeCli, kimiCodeLocation, readKimiCodeCli } from './kimi-code-cli.ts';
import { discoverKimiLegacy, readKimiLegacy } from './kimi-legacy.ts';
import { resolveExistingRoots } from './utils.ts';

export class KimiCliAdapter extends FileAdapter {
  constructor() {
    super({
      id: 'kimi-cli', name: 'Kimi CLI', vendor: 'Moonshot', env: 'KIMI_SHARE_DIR',
      roots: () => [home('.kimi')],
      note: 'Kimi Code CLI wire and legacy Kimi CLI context; only verified legacy context supplies native continuation.',
      // FileAdapter only provides workspace grouping; each layout owns its reader.
      matches: () => false, metadata: () => ({ id: '' }), records: () => [],
    });
  }

  override async detect(overrides: string[] = []) {
    const roots = await resolveExistingRoots([
      process.env.KIMI_SHARE_DIR ?? home('.kimi'),
      process.env.KIMI_CODE_HOME ?? home('.kimi-code'), ...overrides,
    ], true);
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor,
      storageKind: this.storageKind, roots, detected: roots.length > 0 };
  }

  override async discoverLocal(roots: readonly string[]) {
    const normalized = await resolveExistingRoots(roots, true);
    const [native, legacy] = await Promise.all([
      discoverKimiCodeCli(normalized), discoverKimiLegacy(normalized.filter(path => !kimiCodeLocation(path))),
    ]);
    return { sessions: [...legacy.sessions, ...native], warning: legacy.warning };
  }

  override async readSession(ref: ExternalSessionRef) {
    const native = kimiCodeLocation(ref.sourcePath);
    return native ? readKimiCodeCli(ref, native) : readKimiLegacy(ref);
  }
}
