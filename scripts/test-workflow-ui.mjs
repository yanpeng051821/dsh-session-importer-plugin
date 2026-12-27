import assert from 'node:assert/strict';
import { syntheticWorkbench } from './ui-test-harness.mjs';

const { browser, page, mount, errors, unexpected, requests, screenshots: runtime } = await syntheticWorkbench();
const manifest = { totalTurns: 2, retainedTurns: 2, retainedToolCalls: 1, summarizedToolCalls: 0,
  droppedThinkingCount: 0, droppedSystemInjections: 0, estimatedTokens: 50, redactedSecretsCount: 1, warningCount: 0, changedFileCount: 0 };
const remote = 'https://github.com/example/synthetic-private.git';
const config = { remoteUrl: remote, mirrorDir: '/tmp/synthetic-ui-only', requirePrivateCheck: true,
  repositoryId: '3d9a04d0-5b9e-4bca-9e0e-69f2d6b4f101', declaredAt: 1, updatedAt: 1 };
const sharedWorkspace = { id: 'shared-one', agentId: 'github-relay', path: '/tmp/synthetic-ui-only/sessions/machine-a/codex/project',
  displayName: 'Laptop A / Codex / 长稳测试', sessionCount: 51, existsOnDisk: true };
// Keep one legacy workspace with only displayName and one with structured source metadata.
const otherWorkspace = { ...sharedWorkspace, id: 'shared-two', path: sharedWorkspace.path + '-two',
  machine: 'Laptop A', originalAgent: 'codex', projectName: '报表导出', displayName: 'Laptop A / Codex / 报表导出', sessionCount: 1 };
const sharedProjects = [sharedWorkspace, otherWorkspace];
const pulledProjects = [
  ['Studio', 'claude-code', 'default-project'],
  ['Studio', 'codex', 'default-project'],
  ['Laptop A', 'gemini', '图书馆预约'],
  ['Studio', 'workbuddy', '移动端适配'],
  ['Laptop B', 'opencode', '知识库迁移'],
  ['Laptop B', 'codex', '季度回顾'],
].map(([machine, originalAgent, projectName], i) => ({
  ...otherWorkspace, id: 'pulled-' + i, path: sharedWorkspace.path + '-pulled-' + i, machine, originalAgent, projectName,
  displayName: [machine, originalAgent, projectName].join(' / '), sessionCount: i + 2,
}));
const localWorkspace = { id: 'local-one', agentId: 'codex', path: '/synthetic/project', displayName: 'Synthetic project', sessionCount: 1, existsOnDisk: false };
const dshWorkspaces = [{ id: 'dsh-synthetic', path: '/synthetic/dsh-project', title: 'Synthetic DSH', sessionCount: 0 }];
let revision = 'a'.repeat(64);
let imported = false;
let previewFailure = false;
let sessionReads = 0;
let creates = 0;
const newSlug = 'example/synthetic-preview-only';
const newRemote = 'https://github.com/' + newSlug + '.git';
let newMirror = '';
let binds = 0;
let tests = 0;
let publishes = 0;
let imports = 0;
const checks = [];
try {
  await mount(async (path, params, body) => {
    let data;
    if (path === 'local-index') data = { providers: [], projects: [], sessions: [], indexedAt: Date.now(), page: 1, pageSize: 50, total: 0, machine: {id:'machine-a',name:'Laptop A'} };
    else if (path === 'machine') data = { id: 'machine-a', name: body?.name ?? 'Laptop A' };
    else if (path === 'relay/test') {
      assert.equal(creates, 1);
      assert.deepEqual(body, { remoteUrl: newRemote, mirrorDir: newMirror, login: 'example' });
      tests++;
      data = { testToken: 'fresh-test', repoSlug: newSlug, login: 'example', repositoryId: 'new-archive', expiresAt: Date.now() + 60_000 };
    }
    else if (path === 'relay/config' && body) {
      assert.equal(tests, 1);
      assert.deepEqual(body, { remoteUrl: newRemote, mirrorDir: newMirror, testToken: 'fresh-test', requirePrivateCheck: true });
      binds++;
      data = { config: { ...config, remoteUrl: newRemote, mirrorDir: newMirror, repositoryId: 'new-archive' },
        sync: { cloned: false, emptyRemote: false, branch: 'main' } };
    }
    else if (path === 'relay/config') data = { config, defaultMirrorDir: config.mirrorDir, defaultRepositoryName: 'agent-session-sync', contractFile: 'dsh-session-importer.json' };
    else if (path === 'targets') data = { dshWorkspaces };
    else if (path === 'workspaces') data = { agentId: params.get('agent'), roots: [], workspaces: params.get('agent') === 'github-relay' ? sharedProjects : [localWorkspace], dshWorkspaces };
    else if (path === 'sessions') {
      assert.equal(params.get('children'), 'roots');
      const shared = params.get('agent') === 'github-relay';
      const workspace = !shared ? localWorkspace : params.get('workspaceId') === otherWorkspace.id ? otherWorkspace : sharedWorkspace;
      const currentPage = Number(params.get('page') ?? 1);
      const pageSize = Number(params.get('pageSize'));
      assert.equal(pageSize, 12);
      if (shared) sessionReads++;
      const all = Array.from({ length: workspace.sessionCount }, (_, index) => ({ agentId: shared ? 'github-relay' : 'codex',
        sessionId: `synthetic-${index}`, title: workspace === otherWorkspace ? '报表导出排版' : `长稳测试 ${index + 1}：采样、异常定位与运行记录`, sourcePath: `${workspace.path}/session-${index}/head.json`, workspacePath: workspace.path,
        createdAt: Date.UTC(2026, 11, 20), updatedAt: Date.UTC(2026, 11, 25, 9, 45 - index * 13), sizeBytes: 2000, machine: 'Laptop A', originalAgent: 'codex', revisionHash: revision,
        lineage: { id: `lineage-${index}`, originMachine: 'machine-a', originAgent: 'codex', originSessionId: `synthetic-${index}` },
        importedDshSessionId: imported && index === 0 ? 'imported-synthetic' : null, importedWorkspaceId: imported ? 'dsh-synthetic' : null, importedAt: imported ? 200 : null }));
      const filtered = all.filter(item => !params.get('q') || item.title.includes(params.get('q')));
      data = { agentId: workspace.agentId, workspace, page: currentPage, pageSize, total: filtered.length, sessions: filtered.slice((currentPage - 1) * pageSize, currentPage * pageSize) };
    } else if (path === 'relay/sync') {
      revision = 'b'.repeat(64);
      sharedProjects.push(...pulledProjects);
      data = { updated: true, cloned: false, branch: 'main', emptyRemote: false, repositoryId: config.repositoryId };
    }
    else if (path === 'imports') data = { records: [{ id: 1, sourceAgent: 'codex', sourceSessionId: 'synthetic-0', sourceHash: revision, lineageId: 'lineage-0',
      dshSessionId: 'imported-synthetic', workspaceId: 'dsh-synthetic', workspacePath: '/synthetic/dsh-project', importedAt: Date.UTC(2026, 11, 25, 9, 45), mode: 'resume-lite', manifest }] };
    else if (path === 'github/status') data={state:'ready',login:'example'};
    else if (path === 'github/account') data = { login: 'example' };
    else if (path === 'github/repositories') data = { account: 'example', repositories: [{ repoSlug: 'example/synthetic-private', remoteUrl: remote, name: 'synthetic-private', isPrivate: true, marker: true, repositoryId: config.repositoryId }] };
    else if (path === 'github/repository/preview') {
      assert.equal(body.name, 'synthetic-preview-only');
      newMirror = body.mirrorDir;
      assert.ok(newMirror && newMirror !== config.mirrorDir);
      data = { confirmationToken: 'synthetic-repository-token', repoSlug: newSlug, visibility: 'private', mirrorDir: newMirror };
    }
    else if (path === 'github/repository/create') {
      assert.deepEqual(body, { confirmationToken: 'synthetic-repository-token' });
      creates++;
      await new Promise(resolve => setTimeout(resolve, 250));
      data = { remoteUrl: newRemote, repoSlug: newSlug, mirrorDir: newMirror };
    }
    else if (path === 'preview') {
      if (previewFailure) return { status: 409, json: { error: { code: 'conflict', message: 'Synthetic source changed' } } };
      data = { session: { sourceAgent: 'codex', sourceSessionId: 'synthetic-0', sourcePath: body.ref.sourcePath, sourceHash: revision,
        title: 'synthetic-0', originalCwd: '/synthetic/project', originalCwdExists: false, createdAt: 100, updatedAt: 200 },
        manifest: { ...manifest, mode: body.mode, sourceAgent: 'codex', sourceSessionId: body.ref.sessionId, sourceHash: revision,
          redactSecrets: body.redactSecrets, coverage: { version: 1, mode: body.mode, source: { agent: 'codex', sessionId:body.ref.sessionId, hash:revision },
          observedTurns:2, retainedRanges:[{start:1,end:2}], omittedRanges:[], importedSpan:'all-observed', originalCompleteness:'unknown', status:'unknown' } } };
    } else if (path === 'import') {
      imports++; assert.equal(body.expectedSourceHash, revision); imported = true;
      data = { status: 'imported', dshSessionId: 'imported-synthetic', workspaceId: 'dsh-synthetic', workspacePath: '/synthetic/dsh-project', manifest };
    } else if (path === 'relay/preview') data = { confirmationToken: 'synthetic-publication-token', mode: body.mode, repositoryId: config.repositoryId,
      remoteUrl: remote, relativePath: 'sessions/machine-a/codex/project/independent/revisions/synthetic.canonical.json', expectedHeadHash: null,
      redactedSecretsCount: 1, truncatedToolResultsCount: 0, document: { schemaVersion: 2, machine: { id: 'machine-a', name: 'Laptop A' }, product: 'codex', projectName: 'Synthetic project', revisionHash: revision,
        lineage: { id: 'independent', parentId: 'lineage-0', baseHash: revision }, session: { title: 'Synthetic snapshot', turns: [] } } };
    else if (path === 'relay/publish') { publishes++; data = { relativePath: 'sessions/synthetic/revisions/synthetic.canonical.json', pushed: true, unchanged: false, redactedSecretsCount: 1, truncatedToolResultsCount: 0 }; }
    else throw new Error(`Unexpected mocked request: ${path}`);
    return { json: data };
  });

  await page.getByText('尚未发现本机会话', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '上传本机会话', exact: true }).count(), 0);
  assert.ok(!requests.some(r => r.path.startsWith('archive/')));
  assert.equal(await page.getByRole('button', { name: /^(连接 GitHub|仓库设置|同步设置|拉取更新)$/ }).count(), 0);
  const shared = page.getByRole('tab', { name: 'Git 同步设置', exact: true });
  const settings = page.getByRole('button', { name: 'Git 同步设置', exact: true });
  assert.equal(await settings.count(), 0);
  assert.equal(await page.getByRole('tab', { name: '共享会话', exact: true }).count(), 0);
  await shared.click();
  await page.getByRole('heading', { name: 'Git 同步设置', exact: true }).waitFor();
  await page.locator('.si-shared-view .si-session-row').first().waitFor();
  assert.equal(await settings.count(), 1);
  assert.equal(await settings.getAttribute('title'), 'Git 同步设置');
  assert.ok(await settings.evaluate(el => !!el.closest('.si-shared-title')));
  const pull = page.getByRole('button', { name: '拉取更新', exact: true });
  await pull.waitFor();
  assert.equal(await page.getByRole('button', { name: /^(本机更新|上传本机会话|同步远端)$/ }).count(), 0);
  assert.equal(await page.locator('.si-shared-view select').count(), 0);
  checks.push('one Git sync settings entry for setup and fetch, no global upload entry');
  const sharedRows = page.locator('.si-shared-view .si-session-row');
  const pager = page.getByRole('navigation',{name:'共享会话分页'});
  const next = pager.getByRole('button',{name:'下一页'});
  const previous = pager.getByRole('button',{name:'上一页'});
  assert.equal(await sharedRows.count(), 12);
  assert.ok(await previous.isDisabled());
  const pagerY = (await next.boundingBox()).y;
  await sharedRows.last().scrollIntoViewIfNeeded();
  assert.equal((await next.boundingBox()).y, pagerY);
  for (let n=2;n<=5;n++) {
    await next.click();
    await sharedRows.first().getByText(new RegExp('^长稳测试 ' + ((n-1)*12+1) + '：')).waitFor();
    assert.equal((await next.boundingBox()).y, pagerY);
  }
  assert.ok(await next.isDisabled());
  assert.equal(await sharedRows.count(), 3);
  for(let n=4;n>0;n--) {
    await previous.click();
    await sharedRows.first().getByText(new RegExp('^长稳测试 ' + ((n-1)*12+1) + '：')).waitFor();
  }
  const projects = page.getByRole('button', { name: '切换共享项目', exact: true });
  const listbox = page.getByRole('listbox', { name: '共享项目', exact: true });
  const firstProject = listbox.getByRole('option', { name: /长稳测试/ });
  const secondProject = listbox.getByRole('option', { name: /报表导出/ });
  const sessionSearch = page.getByLabel('搜索共享会话');
  async function assertClosed() {
    await listbox.waitFor({ state: 'hidden' });
    assert.equal(await projects.getAttribute('aria-expanded'), 'false');
    assert.ok(await projects.evaluate(element => element === document.activeElement), 'focus returns to project trigger');
  }
  assert.match(await projects.textContent(), /长稳测试/);
  await projects.press('Enter');
  await firstProject.waitFor();
  const projectSearch = page.getByRole('combobox', { name: '查找共享项目' });
  assert.equal(await projectSearch.count(), 0);
  assert.equal(await projects.getAttribute('aria-expanded'), 'true');
  assert.equal(await firstProject.getAttribute('aria-selected'), 'true');
  const projectSummary = await firstProject.textContent();
  for (const text of ['Laptop A', 'Codex', '51']) assert.ok(projectSummary.includes(text), 'project metadata includes ' + text);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  await assertClosed();
  assert.match(await projects.textContent(), /长稳测试/);
  await projects.click();
  await listbox.waitFor();
  await sessionSearch.click();
  await listbox.waitFor({ state: 'hidden' });
  assert.ok(await sessionSearch.evaluate(element => element === document.activeElement), 'outside click keeps the clicked focus');
  checks.push('current project, source and count, keyboard open, Escape and outside dismissal');

  await sessionSearch.fill('报表');
  await page.getByText('当前项目没有匹配的会话', { exact: true }).waitFor();
  await projects.click();
  await secondProject.click();
  await assertClosed();
  await page.getByText('报表导出排版', { exact: true }).waitFor();
  assert.match(await projects.textContent(), /报表导出/);
  assert.equal(await sessionSearch.inputValue(), '报表');
  await page.getByRole('button', { name: '清空搜索', exact: true }).click();
  await projects.press('Enter');
  await secondProject.waitFor();
  assert.equal(await secondProject.getAttribute('aria-selected'), 'true');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await assertClosed();
  await page.waitForFunction(() => document.querySelectorAll('.si-shared-view .si-session-row').length === 12);
  assert.match(await projects.textContent(), /长稳测试/);
  await next.click();
  await sharedRows.first().getByText(/^长稳测试 13：/).waitFor();
  await projects.click();
  await secondProject.click();
  await page.getByText('报表导出排版', { exact: true }).waitFor();
  const secondProjectReads = requests.filter(r => r.path === 'sessions' && r.params.get('workspaceId') === otherWorkspace.id);
  assert.ok(secondProjectReads.length && secondProjectReads.every(r => r.params.get('page') === '1'), 'switch resets the page before fetching');
  await projects.click();
  await firstProject.click();
  await sharedRows.first().getByText(/^长稳测试 1：/).waitFor();
  checks.push('mouse and keyboard selection, retained search, empty search and page reset');
  const readsBeforeSync = sessionReads;
  await pull.click();
  await page.locator('.si-shared-view .si-session-row [data-version="'+'b'.repeat(64)+'"]').first().waitFor();
  assert.ok(sessionReads > readsBeforeSync);
  assert.equal(requests.filter(r => r.path === 'archive/status').length, 0, 'pull does not scan local conversations');
  checks.push('shared pagination and same-workspace refresh after sync');
  const readsBeforeFilter = sessionReads;
  await projects.click();
  await projectSearch.waitFor();
  assert.ok(await projectSearch.evaluate(el => el === document.activeElement));
  const options = listbox.getByRole('option');
  assert.equal(await options.count(), sharedProjects.length);
  await projectSearch.fill('默认项目');
  assert.equal(await options.count(), 2);
  await listbox.getByRole('option', { name: /Claude Code/ }).waitFor();
  await listbox.getByRole('option', { name: /Codex/ }).waitFor();
  await projectSearch.fill('studio');
  assert.equal(await options.count(), 3);
  await projectSearch.fill('Gemini');
  assert.equal(await options.count(), 1);
  assert.match(await options.textContent(), /图书馆预约/);
  await projectSearch.fill('未收录的项目');
  await page.getByText('没有匹配的项目', { exact: true }).waitFor();
  await projectSearch.press('Enter');
  assert.ok(await projectSearch.isVisible(), 'Enter on an empty list must not select a project');
  await projectSearch.press('Escape');
  await assertClosed();
  assert.equal(sessionReads, readsBeforeFilter, 'filtering projects must not query sessions');
  assert.match(await projects.textContent(), /长稳测试/);
  await projects.click();
  await projectSearch.fill('报表');
  await projectSearch.press('Enter');
  await assertClosed();
  await page.getByText('报表导出排版', { exact: true }).waitFor();
  await projects.click();
  assert.equal(await projectSearch.inputValue(), '');
  await firstProject.click();
  await sharedRows.first().getByText(/^长稳测试 1：/).waitFor();
  checks.push('large project list filters by name, device and Agent without switching projects');
  for (const width of [1600, 320, 390, 1280]) {
    await page.setViewportSize({ width, height: 1000 });
    assert.ok(await page.locator('.si-app').evaluate(element => element.scrollWidth <= element.clientWidth));
    assert.ok(await shared.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth),
      'Git sync tab fits at ' + width);
    assert.ok(await page.locator('.si-shared-view .si-list').evaluate(element => element.scrollWidth <= element.clientWidth));
    assert.ok(await settings.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth;
    }), 'shared Git settings fits at ' + width);
    await page.screenshot({ path: `${runtime}/workflow-shared-${width}.png`, animations: 'disabled' });
    await projects.click();
    await listbox.waitFor();
    assert.equal(await projectSearch.inputValue(), '');
    assert.equal(await options.count(), sharedProjects.length);
    await page.screenshot({ path: `${runtime}/workflow-shared-picker-${width}.png`, animations: 'disabled' });
    assert.ok(await listbox.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight && el.scrollWidth <= el.clientWidth;
    }), 'project popup fits at ' + width);
    await page.keyboard.press('Escape');
    await assertClosed();
  }
  checks.push('shared picker and session list fit desktop and compact viewports');

  previewFailure = true;
  await page.getByRole('button', { name: '预览导入', exact: true }).first().click();
  const preview = page.getByRole('dialog', { name: '导入前预览' });
  await preview.getByText('Synthetic source changed', { exact: true }).waitFor();
  assert.equal(await preview.getByRole('button', { name: '确认导入到 DSH', exact: true }).isDisabled(), true);
  await preview.getByRole('button', { name: '关闭', exact: true }).click();
  previewFailure = false;
  await page.getByRole('button', { name: '预览导入', exact: true }).first().click();
  await preview.locator('.si-details summary').click();
  await preview.getByText('全部已观察轮次', {exact:true}).waitFor();
  await preview.getByRole('button', { name: '确认导入到 DSH', exact: true }).click();
  const resultDialog = page.getByRole('dialog', { name: '导入结果' });
  await resultDialog.getByText('导入完成', { exact: true }).waitFor();
  await resultDialog.getByRole('button', { name: '关闭', exact: true }).click();
  await page.locator('.si-shared-view .si-session-row').first().getByText(/已导入 DSH/).waitFor();
  assert.equal(imports, 1);
  checks.push('failed preview blocks import; confirmed revision and import badge refresh');

  await page.getByRole('button', { name: '独立副本', exact: true }).first().click();
  const publication = page.getByRole('dialog', { name: '上传预览' });
  await publication.getByText('独立副本', { exact: true }).waitFor();
  assert.equal(publishes, 0);
  await page.screenshot({ path: `${runtime}/workflow-fork-preview.png` });
  await publication.getByRole('button', { name: '取消', exact: true }).click();
  checks.push('fork requires separate reviewed publication');

  await page.getByRole('tab', { name: '导入记录', exact: true }).click();
  await page.locator('.si-record-list .si-record').waitFor();
  await page.screenshot({ path: `${runtime}/workflow-import-records.png` });
  assert.equal(await settings.count(), 0);
  await shared.click();
  await settings.click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('heading', { name: 'Git 同步设置' }).waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  assert.ok(await settings.evaluate(el => el === document.activeElement), 'Escape returns focus to the shared settings button');
  await settings.click();
  await dialog.getByRole('heading', { name: 'Git 同步设置' }).waitFor();
  const address = dialog.getByLabel('GitHub 仓库地址', { exact: true });
  const repository = dialog.getByLabel('仓库名', { exact: true });
  assert.equal(await address.inputValue(), remote);
  assert.equal(await repository.inputValue(), 'synthetic-private');
  assert.equal(await dialog.getByRole('button', { name: /^(已有仓库|新建仓库|输入地址)$/ }).count(), 0);
  await page.screenshot({ path: `${runtime}/workflow-git-settings.png`, animations: 'disabled' });
  await repository.fill('synthetic-preview-only');
  assert.equal(await address.inputValue(), newRemote);
  await dialog.getByRole('button', { name: '新建私有仓库', exact: true }).click();
  await dialog.getByText('example/synthetic-preview-only', { exact: true }).waitFor();
  assert.equal(creates, 0);
  await page.screenshot({ path: `${runtime}/workflow-create-preview.png` });
  await dialog.getByRole('button', { name: '确认创建', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.si-gh button')?.disabled === true);
  const bind = dialog.getByRole('button', { name: '绑定配置', exact: true });
  await bind.waitFor();
  assert.equal(creates, 1);
  assert.equal(tests, 0);
  assert.equal(binds, 0);
  assert.ok(await bind.isDisabled());
  assert.equal(await address.inputValue(), newRemote);
  await dialog.getByRole('button', { name: '测试连接', exact: true }).click();
  await dialog.locator('button:enabled').filter({ hasText: '绑定配置' }).waitFor();
  await page.screenshot({ path: `${runtime}/workflow-git-tested.png`, animations: 'disabled' });
  await bind.click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(binds, 1);
  assert.equal(await shared.getAttribute('aria-selected'), 'true');
  await page.locator('.si-shared-repo').getByText(newSlug, { exact: true }).waitFor();
  assert.equal(publishes, 0);
  checks.push('single Git form, explicit private creation, separate test and bind, no implicit upload');

  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  console.log(JSON.stringify({ checks, pageErrors: errors, unexpectedRequests: unexpected,
    mockedImports: imports, mockedCreates: creates, mockedPublications: publishes, screenshots: runtime }, null, 2));
} finally { await browser.close(); }
