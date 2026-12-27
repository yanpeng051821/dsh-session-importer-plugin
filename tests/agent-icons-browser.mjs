import assert from 'node:assert/strict';
import { join } from 'node:path';
import { LOCAL_AGENT_IDS } from '../src/adapters/local-agent-ids.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { syntheticWorkbench } from '../scripts/ui-test-harness.mjs';

// Use registry metadata only. No adapter scans or connections to real services.
const office = [
  'doubao-work',
  'qwen-work',
  'step-desktop',
  'zhipu-chat',
  'kimi-chat',
  'gemini-chat',
  'claude-chat',
];
const registry = new AdapterRegistry();
const ids = [...new Set([...LOCAL_AGENT_IDS, ...office, ...registry.list().map((a) => a.id)])].filter(
  (id) => id !== 'github-relay',
);
assert.equal(ids.length, 106);
const lastPage = Math.ceil(ids.length / 8);
const machine = { id: 'desktop', name: 'Test machine' };
const catalog = ids.map((agentId) => ({
  agentId,
  displayName: registry.get(agentId).displayName,
  detected: true,
  roots: [],
  sessionCount: 1,
  workspaceCount: 1,
  icon: 'https://example.invalid/untrusted.svg',
}));
// Neither an actionable error nor a project on its own makes an empty source visible.
const empty = catalog.slice(LOCAL_AGENT_IDS.length).map((provider, i) => ({
  ...provider,
  sessionCount: 0,
  workspaceCount: i === 1 ? 1 : 0,
  ...(i === 0 ? { warning: 'EACCES: permission denied' } : {}),
}));
const local = [...empty, ...catalog.slice(0, LOCAL_AGENT_IDS.length)];
let providers = local;
const { browser, page, mount, errors, unexpected, requests, screenshots } = await syntheticWorkbench();

try {
  await mount((path) => {
    if (path === 'machine') return { json: machine };
    if (path === 'relay/config') return { json: { config: null, defaultMirrorDir: '/synthetic/mirror' } };
    if (path === 'local-index')
      return { json: { machine, providers, projects: [], sessions: [], page: 1, pageSize: 12, total: 0 } };
  });
  const nav = (name) => page.getByRole('navigation', { name, exact: true });
  const agents = nav('本机 Agent');
  const pager = nav('本机 Agent分页');
  const previous = pager.getByRole('button', { name: '上一页' });
  const next = pager.getByRole('button', { name: '下一页' });
  const marks = agents.locator('.si-agent-icon');
  const footer = page.locator('.si-results-footer');
  const reveal = page.getByRole('button', { name: /其他来源|收起空来源/ });
  const refresh = async (updated) => {
    providers = updated;
    await page.getByRole('button', { name: '刷新探测' }).click();
  };
  const checkPage = async (number, all = LOCAL_AGENT_IDS) => {
    const counter = pager.getByText(number + ' / ' + Math.ceil(all.length / 8), { exact: true });
    await counter.waitFor();
    const center = (box) => box.x + box.width / 2;
    assert(Math.abs(center(await counter.boundingBox()) - center(await footer.boundingBox())) <= 1);
    assert.equal(await reveal.count(), 0);
    assert.deepEqual(
      await marks.evaluateAll((els) => els.map((el) => el.dataset.agent)),
      all.slice((number - 1) * 8, number * 8),
    );
  };

  await checkPage(1);
  const codex = agents.locator('.si-agent-row').filter({ has: page.locator('[data-agent="codex"]') });
  assert.equal(await codex.locator('strong').textContent(), 'Codex');
  assert.equal(await codex.locator('small').textContent(), '桌面端 / CLI');
  assert(await previous.isDisabled());
  const initialRequests = requests.length;
  await next.click();
  await checkPage(2);
  await next.click();
  await checkPage(3);
  assert(await next.isDisabled());
  assert.equal(requests.length, initialRequests);
  await agents.getByRole('button').first().click();
  await page.getByText('暂时没有会话').waitFor();
  await page.getByRole('button', { name: '返回全部 Agent' }).click();
  await checkPage(3);
  const search = page.getByRole('searchbox');
  await search.fill('sample');
  await page.getByText('没有匹配的会话').waitFor();
  assert.equal(await pager.count(), 0);
  assert(!requests.at(-1).params.has('agent'));
  await search.press('Escape');
  await checkPage(3);

  // Give every registered adapter a session to exercise its icon without revealing empty sources.
  await refresh(catalog);
  await checkPage(3, ids);
  await page.screenshot({ path: join(screenshots, 'agent-marks.png') });
  await previous.click();
  await previous.click();
  let images = 0;
  const beforePaging = requests.length;
  for (let i = 1; i <= lastPage; i++) {
    await checkPage(i, ids);
    const icons = await marks.evaluateAll((els) =>
      Promise.all(
        els.map(async (el) => {
          const img = el.querySelector('img');
          if (img) await img.decode();
          return {
            id: el.dataset.agent,
            text: el.textContent.trim(),
            image: img && img.naturalWidth > 0 && /^data:image\/(svg\+xml|png)[;,]/.test(img.src),
            glyph: !!el.querySelector('svg:not(.lucide-bot)'),
          };
        }),
      ),
    );
    for (const { id, text, image, glyph } of icons) {
      assert.equal(text, '', id);
      if (LOCAL_AGENT_IDS.includes(id) || office.includes(id)) assert(image, id);
      assert(image || glyph, id);
      if (image) images++;
    }
    if (i !== lastPage) await next.click();
  }
  assert.equal(images, 74);
  assert(await next.isDisabled());
  assert.equal(requests.length, beforePaging);
  await refresh(local);
  await checkPage(3);
  await previous.click();
  await previous.click();
  await checkPage(1);

  await page.setViewportSize({ width: 390, height: 470 });
  const results = page.locator('.si-results');
  const pos = await pager.boundingBox();
  assert(pos.y + pos.height <= 470);
  assert(await footer.evaluate((el) => el.scrollWidth <= el.clientWidth));
  await results.evaluate((el) => el.scrollTo(0, el.scrollHeight));
  assert((await results.evaluate((el) => el.scrollTop)) > 0);
  assert.deepEqual(await pager.boundingBox(), pos);
  await page.screenshot({ path: join(screenshots, 'agent-mobile.png') });
  await next.click();
  await checkPage(2);
  assert.equal(await results.evaluate((el) => el.scrollTop), 0);
  await next.click();
  await checkPage(3);

  await refresh([...catalog.slice(0, 9), { ...catalog[0], agentId: 'unknown-source', displayName: 'Unknown' }]);
  await pager.getByText('2 / 2', { exact: true }).waitFor();
  assert.equal(await marks.count(), 2);
  assert.equal(await agents.locator('[data-agent="unknown-source"] svg.lucide-bot').count(), 1);
  await refresh(local);
  await checkPage(2);
  await refresh([...empty, catalog[1]]);
  await checkPage(1, ['codex']);
  assert(await previous.isDisabled());
  assert(await next.isDisabled());
  await refresh(empty);
  await page.getByText('尚未发现本机会话').waitFor();
  assert.equal(await marks.count(), 0);
  assert.equal(await pager.count(), 0);
  assert.equal(await reveal.count(), 0);
  await refresh(local);
  await checkPage(1);
  assert.deepEqual(unexpected, []);
  assert.deepEqual(errors, []);
  console.log('PASS: 106 offline marks, paging, navigation, search, narrow layout and refresh.', screenshots);
} catch (error) {
  await page.screenshot({ path: join(screenshots, 'failure.png') });
  console.error({ screenshots, errors, unexpected });
  throw error;
} finally {
  await browser.close();
}
