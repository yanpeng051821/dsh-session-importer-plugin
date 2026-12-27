import assert from 'node:assert/strict';
import { mkdtemp, realpath, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { syntheticWorkbench } from '../scripts/ui-test-harness.mjs';

// Exercise the real source picker, HTTP handlers, compiler and SQLite ledger.
// Playwright routes requests in memory. No user home, model, network or login.
const { page, browser, mount, errors, unexpected, screenshots } = await syntheticWorkbench({ withNotebook: true });
const home = await realpath(await mkdtemp(join(tmpdir(), 'si-office-ui-')));
const cleanup = [];
const saved = { ...process.env };
const cases = [
  ['doubao-work', '豆包工作', 'office-chat.md', '2 点 40 分结束'],
  ['qwen-work', '千问办公', 'qwen-work-events.json', '一共 16 本'],
  ['step-desktop', '阶跃 AI', 'chat.txt', '周五见'],
  ['zhipu-chat', '智谱清言', 'office-chat-sample.jsonl', '还剩 6 张纸'],
  ['kimi-chat', 'Kimi Chat', 'office-chat.json', 'ends at 2:40 pm'],
  ['gemini-chat', 'Gemini 聊天', 'office-chat.md', '2 点 40 分结束'],
  ['claude-chat', 'Claude 聊天', 'office-chat-sample.jsonl', '还剩 6 张纸'],
];
try {
  for (const k of Object.keys(process.env))
    if (!['PATH', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR'].includes(k)) delete process.env[k];
  process.env.HOME = process.env.USERPROFILE = home;
  assert.equal(homedir(), home);
  const { apply } = await import('../src/host.ts');
  const routes = new Map(),
    logs = new Map(),
    sessionIds = [];
  apply(
    {
      connection: {
        fetch: {
          register(route) {
            routes.set(route.path, route);
          },
        },
      },
      workspaceRegistry: {
        list: () => [
          {
            id: 'target',
            path: home,
            title: 'Sample workspace',
            sessionIds,
            async attachSession(id) {
              sessionIds.push(id);
            },
          },
        ],
        create: async () => {
          throw Error('unexpected workspace');
        },
      },
      sessionPersistence: {
        async create(header) {
          const log = { header, events: [] };
          logs.set(header.id, log);
          return {
            async append(rows) {
              log.events.push(...structuredClone(rows));
            },
            async flush() {},
            async close() {},
          };
        },
        async open(id) {
          return {
            async read() {
              return logs.get(id);
            },
            async close() {},
          };
        },
      },
      effect(fn) {
        const cb = fn();
        if (cb) cleanup.push(cb);
      },
    },
    { directory: join(home, 'host') },
  );
  await writeFile(
    join(home, 'chat.txt'),
    '用户：哪天开会？\n助手：周五开会。\n用户：那就说定了。\n助手：周五见。',
  );
  await writeFile(join(home, 'invalid.txt'), 'Untagged text should never become a conversation.');
  await mount(async (key, params, body) => {
    const url = new URL('http://local/api/session-importer/' + key + '?' + params);
    const handler = routes.get(url.pathname);
    if (!handler) return;
    const response = await handler.fetch(new Request(url, body && { method: 'POST', body: JSON.stringify(body) }));
    return { status: response.status, json: await response.json() };
  });
  const button = (scope, name) => scope.getByRole('button', { name, exact: true });
  const add = button(page, '添加扫描路径').first();
  const dialog = page.getByRole('dialog', { name: '添加自定义扫描路径' });
  const pick = (id) =>
    dialog.locator('button.si-source-item').filter({ has: page.locator('[data-agent="' + id + '"]') });
  const agents = page.getByRole('navigation', { name: '本机 Agent', exact: true });
  await agents.waitFor();
  await add.click();
  await dialog.getByText('自动发现 · 20').waitFor();
  assert.equal(await dialog.locator('[data-agent="github-relay"]').count(), 0);
  const search = dialog.getByRole('searchbox');
  const pages = dialog.getByRole('navigation', { name: '会话来源分页' });
  const catalog = new Set();
  const catalogSize = 106,
    pageCount = Math.ceil(catalogSize / 7);
  for (let i = 1; i <= pageCount; i++) {
    assert.equal(await pages.locator('span').textContent(), i + ' / ' + pageCount);
    const ids = await dialog.locator('[data-agent]').evaluateAll((els) => els.map((el) => el.dataset.agent));
    assert.equal(ids.length, Math.min(7, catalogSize - (i - 1) * 7));
    ids.forEach((id) => catalog.add(id));
    if (i !== pageCount) await button(pages, '下一页').click();
  }
  assert.equal(catalog.size, catalogSize);
  assert(!catalog.has('github-relay'));
  assert(await button(pages, '下一页').isDisabled());
  await dialog.locator('.si-source-item').first().click();
  await button(dialog, '返回来源列表').click();
  assert.equal(await pages.locator('span').textContent(), pageCount + ' / ' + pageCount);
  await search.fill('   ');
  assert.equal(await pages.locator('span').textContent(), '1 / ' + pageCount);
  for (const [term, id] of [
    ['kimi', 'kimi-work'],
    ['阶跃星辰', 'step-desktop'],
    ['豆包工作', 'doubao-work'],
    ['trae', 'traex'],
    ['qwen办公', 'qwen-work'],
    ['Codex Desktop', 'codex'],
    ['Codex CLI', 'codex'],
    ['Claude Desktop', 'claude-chat'],
    ['Claude 桌面版', 'claude-code'],
    ['Claude 桌面版', 'cowork'],
    ['Claude 桌面版', 'claude-ai'],
    ['Claude Code 桌面版', 'claude-code'],
    ['Gemini 桌面端', 'gemini-chat'],
    ['Gemini Desktop', 'gemini-apps'],
  ]) {
    await search.fill(term);
    assert.equal(await pick(id).count(), 1);
  }
  await search.fill('Gemini 桌面版');
  assert.equal(await pick('gemini-cli').count(), 0);
  await page.screenshot({ path: join(screenshots, 'gemini-desktop.png') });
  await pick('gemini-apps').click();
  await dialog.getByText(/英文版 MyActivity/).waitFor();
  await button(dialog, 'Gemini 聊天').click();
  await dialog.getByLabel('对话文件路径').waitFor();
  await button(dialog, '返回来源列表').click();
  await search.fill('Claude Code');
  await pick('claude-code').click();
  await button(dialog, 'Claude.ai (data export)').click();
  await dialog.getByText(/解压后选择 conversations/).waitFor();
  await button(dialog, '返回来源列表').click();
  await search.fill('GLM');
  assert.equal(await pick('zcode').count(), 1);
  assert.equal(await pick('zhipu-chat').count(), 1);
  await search.fill('QoderWork');
  await pick('qoder').click();
  await dialog.getByText(/支持 Qoder/).waitFor();
  await button(dialog, '返回来源列表').click();
  await search.fill('');
  await button(dialog, '办公对话').click();
  assert.equal(await dialog.locator('.si-source-item').count(), cases.length);
  await page.screenshot({ path: join(screenshots, 'office-sources.png') });
  for (const [i, [id, label, file, expected]] of cases.entries()) {
    if (i) {
      await add.click();
      await button(dialog, '办公对话').click();
    }
    await pick(id).click();
    const field = dialog.getByLabel('对话文件路径');
    if (!i) {
      await field.fill(join(home, 'invalid.txt'));
      await button(dialog, '添加并探测').click();
      await dialog.getByRole('alert').waitFor();
      assert.doesNotMatch(await dialog.innerText(), /Untagged/);
      await dialog.locator('summary').click();
      await page.setViewportSize({ width: 390, height: 750 });
      await page.screenshot({ path: join(screenshots, 'office-mobile.png') });
      assert(
        await dialog.evaluate(
          (el) => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth,
        ),
      );
      await page.setViewportSize({ width: 1200, height: 760 });
    }
    const path =
      file === 'chat.txt' ? join(home, file) : fileURLToPath(new URL('../docs/examples/' + file, import.meta.url));
    const before = await readFile(path);
    await field.fill(path);
    await button(dialog, '添加并探测').click();
    await dialog.waitFor({ state: 'hidden' });
    await page
      .getByRole('heading', { name: new RegExp(label) })
      .first()
      .waitFor();
    await page.getByRole('button', { name: /已选对话文件/ }).click();
    const row = page.locator('.si-recent-row');
    await row.getByRole('button', { name: /^导入 / }).click();
    const preview = page.getByRole('dialog', { name: '导入前预览' });
    await button(preview, '确认导入到 DSH').click();
    const result = page.getByRole('dialog', { name: '导入结果' });
    await result.getByText('导入完成').waitFor();
    assert.equal(sessionIds.length, i + 1);
    assert(JSON.stringify(logs.get(sessionIds[i]).events).includes(expected));
    assert.deepEqual(await readFile(path), before);
    await button(result, '关闭').click();
    await button(page, '返回全部 Agent').click();
    await agents.getByText(label, { exact: false }).first().waitFor();
  }
  await page.screenshot({ path: join(screenshots, 'added.png') });
  await add.click();
  await button(dialog, '已添加').click();
  assert.equal(await dialog.locator('.si-source-item').count(), cases.length);
  await pick('doubao-work').click();
  await button(dialog, '移除').click();
  await dialog.waitFor({ state: 'hidden' });
  await agents.getByText('千问办公').waitFor();
  assert.equal(await agents.locator('[data-agent="doubao-work"]').count(), 0);
  assert.equal(sessionIds.length, cases.length);
  assert.deepEqual(unexpected, []);
  assert.deepEqual(errors, []);
  console.log(
    'PASS: source filtering, invalid input, 7 office imports, readback, removal and small screen.',
    screenshots,
  );
} catch (error) {
  await page.screenshot({ path: join(screenshots, 'failure.png') });
  console.error({ screenshots, errors, unexpected });
  throw error;
} finally {
  for (const dispose of cleanup.reverse()) await dispose();
  Object.assign(process.env, saved);
  await browser.close();
  await rm(home, { recursive: true, force: true });
}
