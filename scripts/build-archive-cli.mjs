import { build } from 'esbuild';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const out = join(root, 'dist', 'archive-cli.mjs');
await mkdir(dirname(out), { recursive: true });
const result = await build({
  entryPoints: [join(root, 'src/cli/archive.ts')],
  bundle: true, write: false, format: 'esm', platform: 'node', target: 'node24',
  external: ['node:*', '@anthropic-ai/claude-agent-sdk'],
  banner: { js: 'import { createRequire as createBundleRequire } from "node:module"; const require = createBundleRequire(import.meta.url);' },
});
await writeFile(out, '#!/usr/bin/env node\n' + result.outputFiles[0].text, 'utf8');
await chmod(out, 0o755);
console.log(`Built ${out}`);
