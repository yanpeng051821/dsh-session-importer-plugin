import assert from 'node:assert/strict';
import { syntheticWorkbench } from './ui-test-harness.mjs';

const { browser, page, mount, requests, errors, unexpected, screenshots } = await syntheticWorkbench();
const records = Array.from({ length: 25 }, (_, i) => ({
  id: 'r' + i, sourceAgent: 'codex', sourceSessionId: 'source-' + i, dshSessionId: 'dsh-' + i,
  workspaceId: 'test', workspacePath: '/synthetic/library', importedAt: Date.UTC(2026, 11, 26, 7, 10 - i),
  displayTitle: (i < 13 ? '东馆' : '北馆') + '预约记录 ' + i, mode: 'full-fidelity',
  manifest: { retainedTurns: 2, retainedToolCalls: 0 },
}));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const pager = page.getByRole('navigation', { name: '导入记录分页' });
const next = pager.getByRole('button', { name: '下一页' });
const rows = page.locator('.si-record');
const title = value => rows.getByText(value, {exact: true});
const search = page.getByRole('textbox', {name: '搜索导入记录'});
const last = () => requests.filter(r => r.path === 'imports').at(-1).params;
try {
  await mount(async (path, params, body) => {
    if (path === 'local-index') return { json: { providers: [], projects: [], sessions: [], total: 0,
      projectPage: 1, projectPageSize: 10, projectTotal: 0, page: 1, pageSize: 12, indexedAt: 0, machine: {id:'test', name:'test'} } };
    if (path === 'relay/config') return { json: {config: null, defaultMirrorDir: '/synthetic'} };
    if (path === 'imports') {
      const q = params.get('q'), page = Number(params.get('page')), pageSize = Number(params.get('pageSize'));
      assert.equal(pageSize, 12);
      const matches = records.filter(row => row.displayTitle.includes(q));
      if (q === '东馆') await wait(500);
      return { json: { total: matches.length, records: matches.slice((page-1)*pageSize, page*pageSize), page, pageSize } };
    }
    if (path === 'sessions/delete') {
      assert.deepEqual(body, { dshSessionId: 'dsh-24' });
      records.pop();
      return { json: { ok: true } };
    }
  });
  await page.getByRole('tab', {name:'导入记录'}).click();
  await title('东馆预约记录 0').waitFor();
  assert.equal(await rows.count(), 12);
  assert.equal(await pager.innerText(), '1 / 3');
  await next.click();
  await title('北馆预约记录 23').waitFor();
  assert.equal(last().get('page'), '2');
  await next.click();
  await title('北馆预约记录 24').waitFor();
  assert.equal(await rows.count(), 1);
  await title('北馆预约记录 24').click();
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button',{name:'删除导入的会话'}).click();
  await title('北馆预约记录 23').waitFor();
  assert.equal(await pager.innerText(), '2 / 2');
  assert.equal(last().get('page'), '2');
  await page.setViewportSize({width:390,height:720});
  assert.ok(await pager.evaluate(nav => nav.getBoundingClientRect().bottom <= window.innerHeight));
  await wait(210);
  await page.screenshot({ path: screenshots + '/import-page-2.png' });
  await search.fill('东馆');
  for (let i=0; i<100 && last().get('q') !== '东馆'; i++) await wait(10);
  assert.equal(last().get('q'), '东馆');
  assert.equal(last().get('page'), '1');
  await search.fill('北馆');
  await title('北馆预约记录 13').waitFor();
  await wait(550);
  assert.equal(last().get('page'), '1');
  assert.equal(await rows.count(), 11);
  assert.equal(await pager.count(), 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  console.log('PASS import history paging, last-page deletion, search race, narrow screen', screenshots);
} finally { await browser.close(); }
