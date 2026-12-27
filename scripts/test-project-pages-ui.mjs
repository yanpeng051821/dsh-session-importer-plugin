import assert from 'node:assert/strict';
import { join } from 'node:path';
import { syntheticWorkbench } from './ui-test-harness.mjs';
import { LocalSessionIndex } from '../src/local-index.ts';
import { localProject } from '../src/adapters/local-project.ts';

// Exercise the real local-index query with one in-memory discovery source.
const agentId = 'workbuddy', stamp = Date.UTC(2026, 10, 30, 9);
const projects = Array.from({ length: 23 }, (_, i) =>
  localProject(agentId, 'native', String(i + 1), '/synthetic/project-' + (i + 1), '示例项目 ' + (i + 1)));
const sessions = projects.flatMap((project, i) => Array.from({ length: 41 }, (_, j) => {
  const sessionId = 'sample-' + i + '-' + j;
  return {
    agentId, project, projectSource: project.projectSource, sessionId,
    title: (j ? '整理分馆开放时间' : '预约核对') + ' · ' + (i + 1) + '-' + (j + 1),
    sourcePath: '/synthetic/' + sessionId + '.jsonl', workspacePath: project.path, bodyAvailable: true,
    updatedAt: stamp - (100 * i + j) * 60000, createdAt: stamp - 864000000, sizeBytes: 1024, archived: false,
  };
}));
let scans = 0;
const adapter = {
  id: agentId,
  detect: async () => ({ agentId, displayName: 'WorkBuddy', detected: true, roots: [] }),
  discoverLocal: async () => { scans++; return { projects, sessions }; },
};
const index = new LocalSessionIndex({ listLocal: () => [adapter] }, () => ({}));
const { browser, page, mount, requests, errors, unexpected, screenshots } = await syntheticWorkbench();
const machine = { id: 'demo', name: '示例电脑' };
const folders = page.locator('.si-project-row');
const rows = page.locator('.si-recent-row');
const search = page.getByRole('searchbox', { name: '搜索本机会话' });
const pager = label => page.getByRole('navigation', { name: label + '分页', exact: true });
const button = (label, name) => pager(label).getByRole('button', { name, exact: true });
const previous = label => button(label, '上一页');
const next = label => button(label, '下一页');
const folder = n => folders.filter({ has: page.getByText('示例项目 ' + n, { exact: true }) });
const lastQuery = () => requests.filter(r => r.path === 'local-index').at(-1).params;
const positions = [];
let holdPage;
const arrowPositions = label => pager(label).locator('button').evaluateAll(buttons => buttons.map(b => {
  const { x, y } = b.getBoundingClientRect();
  return { x, y };
}));

// Don't let Playwright auto-scroll to an offscreen button while checking visibility.
async function verifyFixed(label, width) {
  const nav = pager(label);
  await nav.waitFor();
  let first;
  for (const fraction of [0, 0.5, 1]) {
    const moved = await page.locator('.si-results').evaluate(async (el, fraction) => {
      const limit = el.scrollHeight - el.clientHeight;
      el.scrollTop = limit * fraction;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return limit > 0 && Math.abs(el.scrollTop - limit * fraction) <= 1;
    }, fraction);
    assert.ok(moved, label + ' list must actually scroll at ' + width);
    const geometry = await nav.evaluate(el => {
      const bottom = document.querySelector('.si-results').getBoundingClientRect().bottom;
      return [...el.querySelectorAll('button')].map(b => {
        const r = b.getBoundingClientRect();
        return { x: r.left, y: r.top, visible: r.width > 0 && r.height > 0 && r.left >= 0 &&
          r.right <= innerWidth && r.top >= bottom - 1 && r.bottom <= innerHeight + 1 };
      });
    });
    assert.ok(geometry.length >= 2 && geometry.every(b => b.visible), label + ' footer must stay below the scroller');
    first ??= geometry;
    assert.deepEqual(geometry, first, label + ' pager shifted while scrolling at ' + width);
  }
  positions.push({ width, label, top: first[0].y });
  await page.screenshot({ path: join(screenshots, width + '-' + label + '.png') });
}

try {
  await mount(async (path, params) => {
    if (path === 'machine') return { json: machine };
    if (path === 'relay/config') return { json: { config: null } };
    if (path === 'local-index') {
      if (holdPage) await holdPage.promise;
      return { json: { machine, ...await index.query(params) } };
    }
  });

  const agent = page.locator('.si-agent-row').filter({ hasText: 'WorkBuddy' });
  await agent.waitFor();
  assert.deepEqual(await agent.locator('.si-agent-count').allTextContents(), ['943 个会话', '23 个项目']);
  assert.equal(lastQuery().get('summary'), '1');
  assert.equal(lastQuery().get('projectPageSize'), '10');
  assert.equal((await index.query(lastQuery())).projects.length, 0);
  await agent.click();
  await folder(1).waitFor();
  assert.equal(await folders.count(), 10);
  assert.equal(await rows.count(), 0);
  assert.ok(await previous('项目').isDisabled());
  await next('项目').click();
  await folder(11).waitFor();
  assert.equal(lastQuery().get('projectPage'), '2');
  assert.equal(await folders.count(), 10);
  await next('项目').click();
  await folder(23).waitFor();
  assert.equal(await folders.count(), 3);
  assert.ok(await next('项目').isDisabled());
  await previous('项目').click();
  await folder(11).waitFor();

  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 600 : 720 });
    await verifyFixed('项目', width);
    await folder(17).click();
    await rows.first().getByText('预约核对 · 17-1', { exact: true }).waitFor();
    assert.equal(await rows.count(), 12);
    assert.equal(lastQuery().get('pageSize'), '12');
    assert.equal(await pager('项目').count(), 0);
    assert.ok(await previous('会话').isDisabled());
    const collapse = page.getByRole('button', { name: '收起项目', exact: true });
    assert.equal(await collapse.locator('span').textContent(), '示例项目 17');
    assert.equal(await collapse.locator('span').isVisible(), width > 600);
    const before = await arrowPositions('会话');
    holdPage = Promise.withResolvers();
    await next('会话').click();
    await page.locator('.si-results[aria-busy="true"]').waitFor();
    assert.deepEqual(await arrowPositions('会话'), before);
    assert.ok(await next('会话').isDisabled());
    holdPage.resolve();
    holdPage = undefined;
    await rows.first().getByText('整理分馆开放时间 · 17-13', { exact: true }).waitFor();
    assert.equal(lastQuery().get('projectPage'), '2');
    assert.equal(lastQuery().get('page'), '2');
    assert.deepEqual(await arrowPositions('会话'), before);
    await page.mouse.move(1, 1);
    await page.screenshot({ path: join(screenshots, width + '-展开.png') });
    await verifyFixed('会话', width);
    await page.getByRole('button', { name: '收起项目' }).click();
    await pager('项目').waitFor();
    await folder(11).waitFor();
    assert.equal(lastQuery().get('projectPage'), '2');
    assert.equal(await rows.count(), 0);
    assert.equal(await pager('会话').count(), 0);

    await search.fill('预约核对');
    await rows.first().getByText('示例项目 1', { exact: true }).waitFor();
    assert.equal(await rows.count(), 12);
    assert.equal(await folders.count(), 0);
    assert.equal(await pager('项目').count(), 0);
    await verifyFixed('搜索结果', width);
    await next('搜索结果').click();
    await rows.last().getByText('示例项目 23', { exact: true }).waitFor();
    assert.equal(await rows.count(), 11);
    assert.ok(await next('搜索结果').isDisabled());
    await search.fill('');
    await folder(11).waitFor();
    assert.equal(lastQuery().get('projectPage'), '2');
    assert.equal(await rows.count(), 0);
  }
  // Switching to a two-digit page number must not nudge either arrow.
  await search.fill('整理分馆开放时间');
  await pager('搜索结果').getByText('1 / 77', { exact: true }).waitFor();
  const start = await arrowPositions('搜索结果');
  for (let n = 2; n <= 10; n++) {
    await next('搜索结果').click();
    await page.locator('.si-results[aria-busy="false"]').waitFor();
    assert.equal(await pager('搜索结果').innerText(), n + ' / 77');
    assert.deepEqual(await arrowPositions('搜索结果'), start);
  }
  await search.fill('');
  await folder(11).waitFor();
  assert.equal(scans, 1, 'page changes must reuse the discovery snapshot');
  // A newly active project moves from page two to page one on refresh.
  await folder(17).click();
  await rows.first().getByText('预约核对 · 17-1', { exact: true }).waitFor();
  sessions.find(s => s.project.id === projects[16].id).updatedAt = stamp + 60000;
  await page.getByRole('button', { name: '刷新探测' }).click();
  await folder(1).waitFor();
  await rows.first().getByText('预约核对 · 17-1', { exact: true }).waitFor();
  assert.equal(scans, 2);
  assert.equal(await folders.first().locator('strong').innerText(), '示例项目 17');
  assert.equal(await folder(17).getAttribute('aria-expanded'), 'true');
  await page.getByRole('button', { name: '收起项目' }).click();
  await pager('项目').waitFor();
  assert.equal(lastQuery().get('projectPage'), '1');
  assert.ok(await previous('项目').isDisabled());
  assert.equal(requests.some(r => r.method !== 'GET'), false);
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  console.log(JSON.stringify({ positions, scans, screenshots }, null, 2));
} finally {
  await browser.close();
}
