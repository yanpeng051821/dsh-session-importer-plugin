import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { antigravityPath, antigravityStoreSources, antigravitySurface,
  AntigravityStorageAdapter, preferredAntigravitySource, type AntigravitySource } from './antigravity-storage.ts';
import { isFile, resolveExistingRoots } from './utils.ts';

const owns = (source: AntigravitySource) => antigravitySurface(source.root) !== 'cli' && !source.id.startsWith('implicit-');
export const isAntigravityIdePath = (path: string) => {
  const source = antigravityPath(path);
  return !!source && owns(source);
};

export class AntigravityIdeAdapter extends AntigravityStorageAdapter {
  readonly id = 'antigravity';
  readonly displayName = 'Antigravity IDE';
  protected readonly owns = owns;

  async detect(overrides: string[] = []) {
    const home = homedir();
    const roots = (await resolveExistingRoots([join(home, '.gemini', 'antigravity'),
      join(home, '.gemini', 'antigravity-ide'), ...overrides], true)).filter(root => {
      const source = antigravityPath(root);
      return source ? owns(source) : antigravitySurface(root) !== 'cli';
    });
    return { agentId: this.id, displayName: this.displayName, vendor: this.vendor, storageKind: this.storageKind, detected: !!roots.length, roots };
  }

  protected async sources(roots: readonly string[]) {
    const entries = [];
    for (const root of await resolveExistingRoots(roots, true)) {
      if (await isFile(root)) {
        const source = antigravityPath(root);
        if (source && owns(source)) entries.push(await preferredAntigravitySource(source));
        continue;
      }
      const base = ['conversations', 'brain'].includes(basename(root)) ? dirname(root) : root;
      if (antigravitySurface(base) !== 'cli') entries.push(...await antigravityStoreSources(base, false));
    }
    return [...new Map(entries.map(entry => [entry.path, entry])).values()];
  }
}
