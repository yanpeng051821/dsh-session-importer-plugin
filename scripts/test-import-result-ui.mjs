import assert from 'node:assert/strict';
import { syntheticWorkbench } from './ui-test-harness.mjs';

const { browser, page, mount, requests, errors, unexpected, screenshots } = await syntheticWorkbench({ withNotebook: true });
const id = '270885c0-924b-4052-8937-3b678e0ca774';
const hash = 'a'.repeat(64);
const machine = { id: 'test', name: 'Laptop A' };
const config = { remoteUrl: 'https://github.com/example/test.git', repositoryId: 'test', mirrorDir: '/synthetic/relay-mirror' };
const directory = config.mirrorDir + '/sessions/' + id + '/claude-code/default-project--' + hash.slice(0, 10);
const workspace = { id: 'w', agentId: 'github-relay', path: directory, displayName: 'Laptop A / Claude Code / 默认项目', sessionCount: 1 };
const mirror = directory + '/' + hash;
const target = { id: 'destination', path: '/synthetic/library', title: '图书馆预约' };
const source = { sourceAgent: 'claude-code', sourceSessionId: id, sourcePath: mirror + '/head.json', sourceHash: hash };
const manifest = { totalTurns: 1487, retainedTurns: 1487, retainedToolCalls: 0, estimatedTokens: 5000, warningCount: 0 };
const cases = [
  { title: id, expected: '未命名会话', targets: [], action: 'open-session' },
  { title: '预约通知发送失败的排查记录', targets: [{ id: 'old', path: mirror, title: '旧镜像' }, target], action: 'prepare-notebook' },
  { title: '排查预约提醒 ' + 'NotificationService'.repeat(15), targets: [{ ...target, title: mirror }], action: 'open-session' },
  { title: '已有预约记录', targets: [], action: 'prepare-notebook', skipped: true },
];
let current = cases[0];

try {
  await mount(async (path, params, body) => {
    if (path === 'local-index') return { json: { providers: [], projects: [], sessions: [], machine, total: 0, page: 1, pageSize: 12 } };
    if (path === 'relay/config') return { json: { config, defaultMirrorDir: config.mirrorDir } };
    if (path === 'workspaces') return { json: { workspaces: [workspace], dshWorkspaces: current.targets } };
    if (path === 'targets') return { json: { dshWorkspaces: current.targets } };
    if (path === 'sessions') return { json: { workspace, page: 1, pageSize: 12, total: 1, sessions: [
      { sessionId: id, title: current.title, sourcePath: source.sourcePath, workspacePath: directory, updatedAt: Date.UTC(2026, 11, 6, 5, 1) },
    ] } };
    if (path === 'preview') return { json: {
      session: { ...source, title: id, originalCwd: mirror, originalCwdExists: true },
      manifest: { ...manifest, ...source, mode: body.mode, redactSecrets: body.redactSecrets, coverage: {
        version: 1, mode: body.mode, source: { agent: source.sourceAgent, sessionId: id, hash },
        observedTurns: 1487, retainedRanges: [{ start: 1, end: 1487 }], omittedRanges: [],
        importedSpan: 'all-observed', originalCompleteness: 'unknown', status: 'unknown',
      } },
    } };
    if (path === 'import') {
      assert.equal(body.ref.sessionId, id);
      assert.equal(body.expectedSourceHash, hash);
      if (current.targets.length) assert.deepEqual(body.target, { kind: 'existing-workspace', workspaceId: target.id });
      else assert.deepEqual(body.target, { kind: 'new-workspace', targetDir: target.path });
      // Even an older host returning a mirror directory should never leak it on the result screen.
      return { json: {
        status: current.skipped ? 'skipped' : 'imported', dshSessionId: 'saved', workspaceId: current.skipped ? 'original' : target.id,
        workspacePath: current.targets.length ? target.path : mirror, manifest,
      } };
    }
  });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const dialog = page.getByRole('dialog');
  const open = dialog.getByRole('button', { name: '打开会话', exact: true });
  const notebook = dialog.getByRole('button', { name: '用秘书整理', exact: true });
  for (const [index, item] of cases.entries()) {
    current = item;
    if (index) await page.reload();
    await page.getByText('尚未发现本机会话', { exact: true }).waitFor();
    await page.getByRole('tab', { name: 'Git 同步设置' }).click();
    await page.getByRole('button', { name: '预览导入' }).click();
    const confirm = dialog.getByRole('button', { name: '确认导入到 DSH' });
    await dialog.getByText(/1,?487\s*轮对话/).first().waitFor();
    if (!item.targets.length) {
      const input = dialog.getByLabel('工作区目录');
      assert.equal(await input.inputValue(), '');
      assert.ok(await confirm.isDisabled());
      await input.fill(mirror);
      assert.ok(await confirm.isDisabled(), 'the mirror is not a writable workspace');
      await input.fill(target.path);
    } else {
      const select = dialog.getByLabel('目标工作区');
      assert.equal(await select.inputValue(), target.id);
      assert.doesNotMatch(await select.textContent(), /旧镜像|relay-mirror/);
    }
    await confirm.click();
    await dialog.getByText(item.skipped ? '已找到原会话' : '导入完成', { exact: true }).waitFor();
    assert.equal(await dialog.getAttribute('aria-label'), '导入结果');
    const text = await dialog.innerText();
    if (item.skipped) assert.ok(!text.includes('导入完成'));
    assert.ok(text.includes(item.expected ?? item.title), 'show a readable title or neutral fallback');
    assert.match(text, /1,?487\s*轮/);
    assert.ok(!text.includes(id) && !text.includes(hash) && !text.includes('relay-mirror') && !text.includes('/synthetic'));
    if (item.targets.includes(target)) assert.ok(text.includes(target.title));
    for (const width of [1280, 320]) {
      await page.setViewportSize({ width, height: 720 });
      assert.ok(await dialog.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight &&
          [el, ...el.querySelectorAll('*')].every(node => !node.clientWidth || node.scrollWidth <= node.clientWidth + 1);
      }), 'result fits at ' + width);
      await open.click({ trial: true });
      await notebook.click({ trial: true });
      await page.mouse.move(0, 0);
      await page.screenshot({ path: screenshots + '/result-' + index + '-' + width + '.png' });
    }
    await page.evaluate(() => {
      window.actions = [];
      for (const name of ['open-session', 'prepare-notebook']) {
        window.addEventListener('dsh:' + name, e => window.actions.push({ name, ...e.detail }));
      }
    });
    if (item.action === 'open-session') await open.click();
    else await notebook.click();
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(await page.evaluate(() => window.actions), [
      { name: item.action, sessionId: 'saved', ...(item.action === 'prepare-notebook' && { workspaceId: item.skipped ? 'original' : target.id }) },
    ]);
  }
  assert.equal(requests.filter(r => r.path === 'import').length, cases.length);
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  console.log('PASS shared import result titles, mirror paths, desktop, narrow screen, open and notebook', screenshots);
} finally { await browser.close(); }
