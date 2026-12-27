import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
await mkdir(join(root, 'dist'), { recursive: true });

// 1. Build host plugin (Node ESM)
await build({
  entryPoints: [join(root, 'src/host.ts')],
  outfile: join(root, 'dist/host.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node24',
  // Bundled CommonJS dependencies still use require() for Node builtins.
  banner: { js: 'import { createRequire as createBundleRequire } from "node:module"; const require = createBundleRequire(import.meta.url);' },
  // The detached DSH decoder is shipped with the plugin; runtime services remain host-owned.
  external: ['node:*', '@anthropic-ai/claude-agent-sdk'],
  sourcemap: false,
  minify: false,
});

// 2. Build web client (CJS wrapped for DSH __ModuleLoader__)
const css = (await Promise.all(['styles.css','desktop.css','github-setup.css'].map(file=>readFile(join(root,'src/client',file),'utf8')))).join('\n');
const clientResult = await build({
  entryPoints: [join(root, 'src/client/app.tsx')],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'browser',
  loader: { '.svg': 'dataurl', '.png': 'dataurl' },
  jsx: 'transform',
  target: 'es2022',
  external: ['react', 'react-dom', 'react/jsx-runtime', 'react-dom/client'],
  define: {
    __SI_CSS__: JSON.stringify(css),
    // Local builds can supply the product artwork. The public bundle uses the vendor mark.
    __SI_QCLAW_ICON__: JSON.stringify(process.env.DSH_QCLAW_ICON
      ? 'data:image/png;base64,' + (await readFile(process.env.DSH_QCLAW_ICON)).toString('base64') : ''),
    'process.env.NODE_ENV': '"production"',
  },
  minify: false,
});

const bundle = `window.__ModuleLoader__.load({id:'dsh-session-importer',factory(require){const module={exports:{}};const exports=module.exports;\n${clientResult.outputFiles[0].text}\nreturn module.exports;}});\n`;
await writeFile(join(root, 'dist/client.js'), bundle, 'utf8');

console.log('Built dsh-session-importer (dist/host.mjs + dist/client.js)');
