import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { antigravityDirectory, antigravityPath, antigravityStoreSources, antigravitySurface,
  AntigravityStorageAdapter, preferredAntigravitySource, type AntigravitySource } from './antigravity-storage.ts';
import { isFile, resolveExistingRoots } from './utils.ts';

const owns = (source: AntigravitySource) => antigravitySurface(source.root) !== 'ide';
export const isAntigravityCliPath = (path: string) => {
  const source = antigravityPath(path);
  return !!source && owns(source);
};

export class AntigravityCliAdapter extends AntigravityStorageAdapter {
  readonly id = 'antigravity-cli';
  readonly displayName = 'Antigravity CLI';
  protected readonly owns = owns;

  async detect(overrides: string[] = []) {
    const home = homedir(), t3Home = process.env.T3CODE_HOME?.trim();
    const roots = (await resolveExistingRoots([join(home, '.gemini', 'antigravity-cli'),
      join(home, '.gemini', 'antigravity-acp'), join(home, '.t3', 'userdata', 'providers', 'antigravity'),
      t3Home && isAbsolute(t3Home) ? join(t3Home, 'userdata', 'providers', 'antigravity') : '', ...overrides], true))
      .filter(root => antigravitySurface(antigravityPath(root)?.root ?? root) !== 'ide');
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
      const base = ['conversations', 'implicit', 'brain'].includes(basename(root)) ? dirname(root) : root;
      if (antigravitySurface(base) === 'ide') continue;
      const stores = new Set([base, join(base, 'antigravity-cli'), join(base, 'antigravity-acp')]);
      if (basename(base) === 'antigravity' && basename(dirname(base)) === 'providers') {
        for (const child of await antigravityDirectory(base)) if (child.isDirectory() && !child.name.startsWith('.')) {
          stores.add(join(base, child.name, 'antigravity-cli'));
          stores.add(join(base, child.name, 'antigravity-acp'));
          stores.add(join(base, child.name));
        }
      }
      for (const store of stores) entries.push(...await antigravityStoreSources(store, true));
    }
    return [...new Map(entries.map(entry => [entry.path, entry])).values()];
  }
}
