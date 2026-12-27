import { mkdtemp, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

// Bundle in memory and fulfill *every* browser request; there is no listening server.
export async function syntheticWorkbench({ withNotebook = false, entry } = {}) {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const require = createRequire(import.meta.url);
  const dom = process.env.REACT_DOM_MODULE ?? require.resolve('react-dom/client');
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright');
  const css = (await Promise.all(['styles.css','desktop.css','github-setup.css'].map(file=>readFile(join(root,'src/client',file),'utf8')))).join('\n');
  const host = withNotebook
    ? `{notebook:(sessionId,workspaceId)=>window.dispatchEvent(new CustomEvent('dsh:prepare-notebook',{detail:{sessionId,workspaceId}}))}`
    : '{}';
  const bundle = await build({
    stdin: { contents: entry ?? `import React from 'react';import {createRoot} from 'react-dom/client';import {SessionImporterApp} from './src/client/app.tsx';createRoot(document.getElementById('root')).render(React.createElement(SessionImporterApp,${host}));`, resolveDir: root },
    alias: { react: dirname(require.resolve('react/package.json')), 'react-dom/client': dom },
    loader: { '.svg': 'dataurl', '.png': 'dataurl' },
    bundle: true, write: false, platform: 'browser', define: { __SI_CSS__: '""', 'process.env.NODE_ENV': '"production"' },
  });
  const screenshots = await mkdtemp(join(tmpdir(), 'si-workbench-desktop-'));
  const browser = await chromium.launch({ headless: true,channel:process.env.CHROME_CHANNEL||undefined });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', serviceWorkers: 'block' });
    const page = await context.newPage();
    page.setDefaultTimeout(7000);
    const unexpected = [], errors = [], requests = [];
    const origin = 'https://workbench.invalid';
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>html,body,#root{height:100%;margin:0}body{font-family:system-ui}${css}</style></head><body><div id="root"></div><script src="/app.js"></script></body></html>`;
    async function mount(api) {
      await context.route('**/*', async route => {
        const req = route.request(), url = new URL(req.url());
        if (url.origin === origin) {
          if (url.pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
          if (url.pathname === '/app.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text });
          if (url.pathname.startsWith('/api/session-importer/')) {
            const path = url.pathname.slice('/api/session-importer/'.length);
            const body = req.method() === 'POST' ? req.postDataJSON() : undefined;
            requests.push({ path, method: req.method(), body, params: url.searchParams });
            try {
              const result = await api(path, url.searchParams, body);
              if (result) return route.fulfill(result);
            } catch (err) { errors.push(String(err)); }
          }
        }
        unexpected.push(`${req.method()} ${url.href}`);
        return route.abort();
      });
      page.on('pageerror', err => errors.push(err.message));
      await page.goto(origin);
    }
    return { browser, page, mount, errors, unexpected, requests, screenshots };
  } catch (err) { await browser.close(); throw err; }
}
