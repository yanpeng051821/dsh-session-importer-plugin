import assert from 'node:assert/strict';
import { syntheticWorkbench } from '../scripts/ui-test-harness.mjs';

// Exercise the real plugin entry with a host locale independent of browser language.
// All requests are synthetic. Switching languages must not remount a form or repeat a request.
const entry = `
  import React from 'react';
  import {createRoot} from 'react-dom/client';
  import {apply} from './src/client/app.tsx';
  const listeners = new Set();
  let active = 'en', dictionary;
  window.setLanguage = id => {
    active = id;
    [...listeners].forEach(listener => listener());
  };
  const marker = document.createElement('style');
  marker.dataset.plugin = 'cognitive-secretary';
  document.head.append(marker);
  apply({
    effect: fn => fn(),
    locale: {
      getSnapshot() { return { active }; },
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      register(ns, values) { dictionary = values; },
      bind() { return key => dictionary[active][key]; },
    },
    slots: {
      inject(slot, fn) { fn(); },
      register(meta, Component) {
        if (meta.name === 'main') createRoot(document.getElementById('root')).render(React.createElement(Component));
        else window.panel = meta.label;
      },
    },
  });
`;
const { page, browser, mount, requests, errors, unexpected } = await syntheticWorkbench({ entry });
const button = name => page.getByRole('button', { name, exact: true });
const tab = name => page.getByRole('tab', { name, exact: true });
const dialog = page.getByRole('dialog');
const title = '本机会话'; // A user title that happens to match a UI translation.
const project = { id: 'example', displayName: 'Example', agentId: 'codex', path: '/example', sessionCount: 2, projectSource: 'native' };
const session = { title, projectId: project.id, agentId: project.agentId, projectSource: 'native',
  sessionId: 'example', sourcePath: '/test/example.jsonl', updatedAt: Date.now(), bodyAvailable: true, sourceClient: 'desktop' };
const agents = [
  { agentId: 'codex', displayName: 'Codex CLI', sessionCount: 2, workspaceCount: 1, mode:'auto', vendor:'OpenAI' },
  { agentId: 'claude-chat', displayName: 'Claude 聊天', sessionCount: 1, workspaceCount: 1, mode:'office', vendor:'Anthropic' },
];
const config = { remoteUrl: 'https://github.com/example/private.git', mirrorDir: '/mirror' };
const manifest = { sourceAgent: session.agentId, sourceHash: 'x', sourceSessionId: session.sessionId, mode: 'full-fidelity',
  redactSecrets: true, retainedTurns: 1, retainedToolCalls: 2, estimatedTokens: 1200, summarizedToolCalls: 0, droppedSystemInjections: 0,
  coverage: { version: 1, mode: 'full-fidelity', source: { agent: session.agentId, hash: 'x', sessionId: session.sessionId },
    observedTurns: 1, originalCompleteness: 'unknown', status: 'unknown', importedSpan: 'all-observed',
    retainedRanges: [{start:1,end:1}], omittedRanges: [] } };
async function switchTo(id) {
  const before = requests.length;
  await page.evaluate(id => window.setLanguage(id), id);
  await page.locator('.si-app[lang=' + id + ']').waitFor();
  assert.equal(await page.evaluate(() => window.panel()), id === 'zh' ? '会话同步' : 'Session Sync');
  assert.equal(requests.length, before);
}
async function english(stage) {
  const report = await page.evaluate(title => {
    const chinese = [], overflow = [];
    const app = document.querySelector('.si-app');
    for (const el of [app, ...app.querySelectorAll('*')]) {
      if (!el.clientWidth || el.closest('[hidden]')) continue;
      const text = [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join('');
      for (const value of [text, el.title, el.ariaLabel, el.placeholder]) {
        if (typeof value === 'string' && /[\p{Script=Han}]/u.test(value.replaceAll(title, ''))) chinese.push(value);
      }
      if (el.scrollWidth > el.clientWidth + 2 && !el.matches('input,select') && getComputedStyle(el).textOverflow !== 'ellipsis') {
        overflow.push([el.className || el.tagName, el.scrollWidth - el.clientWidth]);
      }
    }
    return { chinese, overflow };
  }, title);
  assert.deepEqual(report, { chinese: [], overflow: [] }, stage + ': ' + JSON.stringify(report));
}
try {
  await mount(async (key) => {
    if (key === 'local-index') return {json:{ providers: agents, projects:[project], page:1, pageSize:50, total:2,
      sessions: [session, {...session, sessionId:'second', title:'Example · 未命名会话', generatedTitle:true}] }};
    if (key === 'source-options') return { json:{sources:agents, customRoots:[]} };
    if (key === 'custom-roots') return { status:400, json: {error:{message:'对话文件不能超过 16 MiB。'}} };
    if (key === 'relay/config') return { json: { config, defaultMirrorDir: config.mirrorDir } };
    if (key === 'relay/preview') return {json:{
      remoteUrl:config.remoteUrl,mode:'snapshot',redactedSecretsCount:1,truncatedToolResultsCount:2,relativePath:'file.json',
      document:{projectName:'Example',product:'Codex',session:{title,turns:[
        {userText:title, steps:[{assistantText:'Done',toolCalls:[{}]}]},
        {userText:'Next',steps:[{assistantText:'Done',toolCalls:[]}]}]}}
    }};
    if (key === 'targets') return {json:{dshWorkspaces:[]}};
    if (key === 'preview') return {json:{session:{...session,...manifest},manifest}};
    if (key === 'workspaces') return { json:{workspaces:[project]} };
    if (key === 'sessions') return { json:{sessions:[session],total:1,pageSize:50,page:1} };
    if (key === 'github/status') return {json:{state:'ready',login:'example'}};
    if (key === 'github/repositories') return {json:{account:'example',repositories:[{...config,repoSlug:'example/private',marker:true,isPrivate:true}]}};
    if (key === 'machine') return {json:{id:'test',name:'Sample'}};
    if (key === 'imports') return { json: {records:[{ id:'import', sourceAgent:'codex', workspacePath:'/default-workspace',
      displayTitle:title, sourceSessionId:session.sessionId, manifest, importedAt:Date.now() }],total:1}};
  });
  const agent = page.locator('.si-agent-row').first();
  await agent.waitFor();
  assert.match(await agent.innerText(), /Desktop \/ CLI/);
  assert.match(await agent.innerText(), /2 sessions/);
  assert.match(await agent.innerText(), /1 project/);
  assert.match(await page.locator('.si-agent-row').last().innerText(), /Claude Chat/);
  for (const width of [1440, 740, 600, 390, 320]) {
    await page.setViewportSize({width, height:780});
    await english('home ' + width);
  }
  await page.keyboard.press('Control+f');
  assert.equal(await page.evaluate(() => document.activeElement.ariaLabel), 'Search local sessions');
  await switchTo('zh');
  await button('添加扫描路径').click();
  await dialog.locator('.si-source-item').filter({hasText:'Claude 聊天'}).click();
  await dialog.locator('input').fill('/test/chat.md');
  await switchTo('en');
  await english('source');
  assert.equal(await dialog.locator('input').inputValue(), '/test/chat.md');
  await button('Add and scan').click();
  await dialog.getByRole('alert').filter({hasText:'Chat files'}).waitFor();
  await switchTo('zh');
  await dialog.getByText('对话文件不能超过 16 MiB。').waitFor();
  await button('关闭').click();
  await switchTo('en');
  await agent.click();
  await page.locator('.si-project-row').click();
  await page.getByText('Example · Untitled session').waitFor();
  await page.locator('.si-row-open').first().click();
  await page.locator('.si-origin summary').click();
  await english('details');
  await button('Close details').click();
  await button('Import ' + title).click();
  await dialog.getByText('1 turn', { exact:true }).waitFor();
  await dialog.locator('.si-details summary').click();
  await english('preview');
  await dialog.getByLabel('Workspace name').fill('中文内容');
  await switchTo('zh');
  assert.equal(await dialog.getByLabel('工作区名称').inputValue(), '中文内容');
  await button('关闭').click();
  await switchTo('en');
  await button('Share ' + title).click();
  await dialog.getByText('Upload preview').waitFor();
  await english('upload');
  await button('Next page').click();
  await switchTo('zh');
  await dialog.getByText('Next').waitFor();
  await switchTo('en');
  await button('Cancel').click();
  await tab('Import history').click();
  await page.locator('.si-record summary').click();
  await english('history');
  await tab('Git sync settings').click();
  await button('Preview import').waitFor();
  await english('shared');
  await button('Git sync settings').click();
  await dialog.getByText('Advanced').click();
  await english('settings');
  await dialog.locator('#si-gh-remote').fill('example/new-project');
  await button('Create private repository').waitFor();
  await english('settings-create');
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  console.log('PASS: host locale, retained forms and user text, English controls and dialog widths.');
} finally { await browser.close(); }
