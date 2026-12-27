import assert from 'node:assert/strict';
import { join } from 'node:path';
import { syntheticWorkbench } from './ui-test-harness.mjs';

const { page, browser, mount, requests, errors, unexpected, screenshots } = await syntheticWorkbench();
const machine = { id: 'synthetic-device', name: '测试工作站' };
const repo = { repoSlug: 'example/private-notes', name: 'private-notes', remoteUrl: 'https://github.com/example/private-notes.git',
  isPrivate: true, marker: true, repositoryId: 'synthetic-repository' };
const mirrorDir = '/synthetic/archive';
const stamp = Date.UTC(2026, 10, 30, 8, 42);
const project = { id: 'library', agentId: 'codex', displayName: '图书馆运营', path: '/synthetic/library', projectSource: 'native', sessionCount: 2 };
// Same external session ID in different profiles. Resuming by ID alone would select the wrong conversation.
const ref = { agentId: 'codex', sessionId: 'same-id', sourcePath: '/synthetic/records/session.jsonl', workspacePath: project.path,
  sourceProfile: '/synthetic/profiles/b', sourceSetId: 'source-b' };
const title = '北馆座位预约试点';
const turns = Array.from({ length: 1487 }, (_, index) => ({
  index, userText: index === 0 ? '北馆试点什么时候开放？' : '第 ' + (index + 1) + ' 轮核对',
  steps: [{ assistantText: index === 0 ? '周一起开放预约，首批提供 60 个座位。' : '已记录。',
    toolCalls: index === 1 ? [{ name: 'lookup', resultText: 'a'.repeat(2048) }] : [] }],
}));
const sessions = ['南馆开放计划', title].map((name, i) => ({
  ...ref, ...(i ? {} : { sourceProfile: '/synthetic/profiles/a', sourceSetId: 'source-a' }),
  title: name, projectId: project.id, projectSource: project.projectSource, updatedAt: stamp - i * 1000,
  createdAt: stamp - 86400000, sizeBytes: 4096, archived: false, bodyAvailable: true,
}));
const rows = page.locator('.si-recent-row');
const search = page.getByRole('searchbox', { name: '搜索本机会话' });
const local = page.getByRole('tab', { name: '本机会话' });
const setup = page.getByRole('dialog', { name: 'Git 同步设置' });
const preview = page.getByRole('dialog', { name: '上传预览' });
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const posts = () => requests.filter(r => r.method === 'POST');
let config = null;

async function checkLocal() {
  await search.waitFor();
  assert.equal(await local.getAttribute('aria-selected'), 'true');
  assert.equal(await search.inputValue(), '北馆');
  await page.getByRole('heading', { name: 'Codex', exact: true }).waitFor();
  await rows.filter({ hasText: title }).waitFor();
  assert.deepEqual(await rows.locator('.si-row-open strong').allTextContents(), [title]);
}
async function checkLayout(scope, name) {
  await scope.waitFor();
  assert.ok(await scope.evaluate(el => {
    const r = el.getBoundingClientRect();
    return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight && el.scrollWidth <= el.clientWidth;
  }), name + ' must fit the viewport');
  await page.screenshot({ path: join(screenshots, name + '.png'), animations: 'disabled' });
}

try {
  await mount(async (path, params, body) => {
    if (path === 'local-index') {
      const matches = sessions.filter(row => row.title.includes(params.get('q') ?? ''));
      return { json: { machine, projects: [project], providers: [{ agentId: 'codex', displayName: 'Codex', detected: true, roots: [], sessionCount: 2 }],
        indexedAt: stamp, sessions: params.has('summary') ? [] : matches, page: 1, pageSize: Number(params.get('pageSize')), total: matches.length } };
    }
    if (path === 'relay/config' && !body) return { json: { config, defaultMirrorDir: mirrorDir } };
    if (path === 'machine' && !body) return { json: machine };
    if (path === 'github/status') return { json: { state: 'ready', login: 'example' } };
    if (path === 'github/repositories') return { json: { account: 'example', repositories: [repo] } };
    if (path === 'relay/test') {
      assert.deepEqual(body, { remoteUrl: repo.remoteUrl, mirrorDir, login: 'example' });
      return { json: { testToken: 'tested-device', login: 'example', repoSlug: repo.repoSlug,
        repositoryId: repo.repositoryId, expiresAt: Date.now() + 60_000 } };
    }
    if (path === 'relay/config' && body) {
      assert.deepEqual(body, { remoteUrl: repo.remoteUrl, mirrorDir, requirePrivateCheck: true, testToken: 'tested-device' });
      config = { remoteUrl: body.remoteUrl, mirrorDir, requirePrivateCheck: true, repositoryId: repo.repositoryId, declaredAt: stamp, updatedAt: stamp };
      return { json: { config, sync: { branch: 'main', cloned: true, emptyRemote: false } } };
    }
    if (path === 'relay/preview') {
      assert.ok(config, 'review must wait for a successful connection');
      assert.deepEqual(body, { ref, mode: 'snapshot' });
      return { json: { mode: 'snapshot', repositoryId: config.repositoryId, remoteUrl: config.remoteUrl,
        confirmationToken: 'synthetic-preview-only', relativePath: 'sessions/' + 'a'.repeat(180) + '/head.json', expectedHeadHash: null,
        redactedSecretsCount: 1, truncatedToolResultsCount: 0,
        document: { machine, product: ref.agentId, projectName: project.displayName, session: { title, turns } } } };
    }
    throw new Error('Unexpected request: ' + path);
  });

  await page.getByRole('button', { name: /^Codex/ }).click();
  const directory = page.getByRole('region', { name: 'Codex 的项目' });
  await directory.getByRole('button', { name: /^图书馆运营/ }).click();
  await rows.nth(1).waitFor();
  assert.equal(await directory.locator('.si-recent-row').count(), 2);
  const projectQuery = requests.filter(r => r.path === 'local-index').at(-1).params;
  assert.equal(projectQuery.get('projectId'), project.id);
  assert.equal(projectQuery.get('agent'), project.agentId);
  assert.equal(projectQuery.has('summary'), false);
  assert.ok(!requests.some(r => r.path.startsWith('github/')), 'local browsing requires no GitHub account');
  await search.fill('北馆');
  await rows.nth(1).waitFor({ state: 'detached' });
  await checkLocal();
  assert.equal(await page.getByRole('button', { name: /^(连接 GitHub|仓库设置|同步设置)$/ }).count(), 0);
  assert.equal(await button(page, 'Git 同步设置').count(), 0);
  const shared = page.getByRole('tab', { name: 'Git 同步设置', exact: true });
  await shared.click();
  assert.equal(await setup.count(), 1);
  await setup.getByLabel('GitHub 仓库地址', { exact: true }).waitFor();
  await button(setup, '取消').click();
  await setup.waitFor({ state: 'detached' });
  assert.ok(await shared.evaluate(el => el === document.activeElement), 'cancel returns focus to the shared tab');
  await checkLocal();
  assert.deepEqual(posts(), []);

  await rows.hover();
  await button(rows, '共享 ' + title).click();
  await setup.getByLabel('GitHub 仓库地址', { exact: true }).waitFor();
  assert.deepEqual(posts(), [], 'opening setup must not save settings or prepare a snapshot');
  await page.setViewportSize({ width: 390, height: 740 });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.locator('.si-app').evaluate(el => {
    el.style.cssText = '--bg-primary:#161718;--text-primary:#efeff1;--text-muted:#aaa;--border-color:#404145;--bg-hover:#2e2e2e';
  });
  await checkLayout(setup, 'setup-dark');
  const bind = button(setup, '绑定配置');
  assert.ok(await bind.isDisabled());
  await button(setup, '测试连接').click();
  await bind.click();
  await preview.getByRole('heading', { name: title }).waitFor();
  await preview.locator('.si-upload-target').filter({ hasText: repo.repoSlug }).waitFor();
  assert.equal(await preview.locator('.si-publication-json').count(), 0);
  assert.equal(await button(preview, '上传到 GitHub 共享会话仓库').isEnabled(), true);
  await checkLayout(preview.locator('.si-modal'), 'preview-dark');
  const pager = preview.getByRole('navigation', { name: '对话分页' });
  await button(pager, '下一页').click();
  await preview.getByText('第 2 轮核对').waitFor();
  await button(pager, '上一页').click();
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.locator('.si-app').evaluate(el => el.removeAttribute('style'));
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await checkLayout(preview.locator('.si-modal'), 'upload-preview');
  await preview.getByText('完整上传内容（JSON）', { exact: true }).click();
  const json = preview.locator('.si-publication-json');
  await json.waitFor();
  assert.equal(await json.evaluate(el => JSON.parse(el.textContent).session.turns.length), turns.length);
  const version = preview.getByText('版本及保存位置', { exact: true });
  await version.click();
  for (const [width, height] of [[1280,840], [390,740], [320,560]]) {
    await page.setViewportSize({ width, height });
    await version.scrollIntoViewIfNeeded();
    assert.ok(await json.evaluate(el => {
      const next = el.closest('details').nextElementSibling;
      return ['auto','scroll'].includes(getComputedStyle(el).overflowY)
        && el.scrollHeight > el.clientHeight && el.scrollWidth <= el.clientWidth
        && el.getBoundingClientRect().bottom <= next.getBoundingClientRect().top;
    }), 'long JSON must scroll within its own box above the version disclosure');
    assert.ok(await preview.locator('.si-modal-body').evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.ok(await button(preview, '上传到 GitHub 共享会话仓库').evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.bottom <= innerHeight && r.right <= innerWidth && r.left >= 0;
    }));
    await checkLayout(preview.locator('.si-modal'), 'upload-json-' + width);
  }
  await button(preview, '取消').click();
  await preview.waitFor({ state: 'detached' });
  await checkLocal();
  assert.deepEqual(posts().map(r => r.path), ['relay/test', 'relay/config', 'relay/preview'], 'no publish or duplicate preview');
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  console.log(JSON.stringify({ checks: ['cancel retains local search and rows', 'selected source resumes review only', 'narrow dark dialogs', 'long JSON containment and fixed upload action through 320px'],
    posts: posts().map(r => r.path), screenshots }, null, 2));
} finally { await browser.close(); }
