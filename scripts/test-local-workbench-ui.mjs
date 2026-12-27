import assert from 'node:assert/strict';
import { join } from 'node:path';
import { syntheticWorkbench } from './ui-test-harness.mjs';

const { page, browser, mount, requests, errors, unexpected, screenshots } = await syntheticWorkbench();
const stamp = Date.UTC(2026, 10, 30, 8, 42);
const sources = [
  ['claude-code', 'Claude Code'], ['codex', 'Codex'], ['gemini-cli', 'Gemini CLI'],
  ['opencode', 'OpenCode'], ['workbuddy', 'WorkBuddy'], ['codebuddy', 'CodeBuddy'],
];
const projects = [
  ['codex', 'native', '产品体验', '/synthetic/product'],
  ['opencode', 'cwd', '导入器', '/synthetic/importer'],
  ['codex', 'unassigned', 'Unassigned', null],
  ['codebuddy', 'fallback', '测试导出', '/synthetic/exports'],
].map(([agentId, projectSource, displayName, path], i) => ({ id: `project-${i}`, agentId, projectSource, displayName, path, sessionCount: 1 }));
const titles = ['梳理桌面工作台的会话导航', '核对导入器的分页边界', '未找到正文的旧会话', '归档的测试导出', '比较同一任务的两种实现', '检查批量操作的确认流程', '整理来源与工作目录的差异'];
const primaryRef = { agentId: 'codex', sessionId: 'r0', sourcePath: '/synthetic/records/0.jsonl', workspacePath: '/synthetic/different-cwd',
  sourceProfile: '/synthetic/profiles/primary', sourceSetId: 'synthetic-primary-set' };
const alternateRef = { ...primaryRef, sourceProfile: '/synthetic/profiles/alternate', sourceSetId: 'synthetic-alternate-set' };
const legacyRef = { agentId: 'opencode', sessionId: 'r0', sourcePath: '/synthetic/records/1.jsonl', workspacePath: '/synthetic/run' };
const sessions = Array.from({ length: 56 }, (_, i) => {
  const project = projects[i < 4 ? i : i % 2];
  return { agentId: project.agentId, title: titles[i] ?? `审查合成样例 ${i + 1}`, sessionId: i === 1 ? 'r0' : `r${i}`,
    sourcePath: i === 2 ? '' : `/synthetic/records/${i}.jsonl`, projectId: project.id, projectSource: project.projectSource,
    workspacePath: i === 0 ? '/synthetic/different-cwd' : '/synthetic/run', updatedAt: stamp - 600000 * i, createdAt: stamp - 86400000,
    sizeBytes: i === 0 ? 200 * 1024 ** 2 : 4096, archived: i === 3, bodyAvailable: i !== 2, importedDshSessionId: i === 0 ? 'synthetic-dsh' : null,
    importedAt: i === 0 ? stamp : null, importedWorkspaceId: null, ...(i === 4 ? { relation: 'fork', parentSessionId: 'r0' } : {}),
    ...(i === 5 ? { relation: 'subagent', agentLabel: '测试代理', parentSessionId: 'r0' } : {}),
    ...(i === 0 ? { sourceClient: 'desktop' } : i === 4 ? { sourceClient: 'cli' } : {}),
    ...(i === 0 ? primaryRef : i === 4 ? alternateRef : {}) };
});
for (const p of projects) p.sessionCount = sessions.filter(s => s.projectId === p.id).length;
const providers = sources.map(([agentId, displayName]) => ({ agentId, displayName,
  detected: !['claude-code', 'gemini-cli'].includes(agentId), roots: [],
  sessionCount: sessions.filter(s => s.agentId === agentId).length }));
const codex = providers.find(p => p.agentId === 'codex');
const partialHistory = '253 Codex paginated thread(s) have an unsupported or unresolved rollout lineage.';
codex.warning = partialHistory;
const manifest = { totalTurns: 8, retainedTurns: 8, retainedToolCalls: 1, summarizedToolCalls: 0, redactedSecretsCount: 0, estimatedTokens: 760, warningCount: 0, changedFileCount: 0 };
const config = { remoteUrl: 'https://github.com/example/synthetic.git', requirePrivateCheck: true, mirrorDir: '/synthetic/mirror' };
let failIndex = false, emptyIndex = false, failPreview = false;
const checks = [];
const rows = page.locator('.si-recent-row');
const inspector = page.getByRole('complementary', { name: '会话详情' });
const agentList = page.getByRole('navigation', { name: '本机 Agent', exact: true });
const agent = name => agentList.getByRole('button', { name: new RegExp('^' + name) });
const projectsFor = name => page.getByRole('region', { name: name + ' 的项目' });
const project = (name, title) => projectsFor(name).getByRole('button', { name: new RegExp('^' + title) });
const origin = inspector.locator('details.si-origin summary');
const lastIndex = () => requests.filter(r => r.path === 'local-index').at(-1).params;
const search = page.getByRole('searchbox', { name: '搜索本机会话' });
const btn = (name, scope = page) => scope.getByRole('button', { name, exact: true });
const waitRows = n => page.waitForFunction(size => document.querySelectorAll('.si-recent-row').length === size, n);
const readCount = path => requests.filter(r => r.path === path).length;
const assertRef = (path, expected) => assert.deepEqual(requests.filter(r => r.path === path).at(-1)?.body.ref, expected, `request ref for ${path}`);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

try {
  await mount(async (path, params, body) => {
    if (path === 'machine') return { json: { id: 'desktop', name: '设计工作站' } };
    if (path === 'relay/config') return { json: { config, defaultMirrorDir: config.mirrorDir } };
    if (path === 'source-options') return { json: { sources: providers.map(p=>({...p, mode:'auto',vendor:'Sample'})), customRoots:[] } };
    if (path === 'local-index') {
      await wait(140);
      if (failIndex) return { status: 503, json: { error: { message: 'Synthetic index unavailable' } } };
      const visible = (emptyIndex ? [] : sessions).filter(s => params.get('children') !== 'roots' || s.relation !== 'subagent');
      const countBy = (items, key) => items.map(item => ({ ...item, sessionCount: visible.filter(s => s[key] === (item.id ?? item.agentId)).length }));
      const found = visible.filter(s => (!params.has('agent') || s.agentId === params.get('agent')) &&
        (!params.has('projectId') || s.projectId === params.get('projectId')) &&
        (!params.has('q') || [s.title, s.sessionId, s.workspacePath, projects.find(p => p.id === s.projectId)?.displayName]
          .some(value => value?.includes(params.get('q')))));
      const p = Number(params.get('page')), pageSize = Number(params.get('pageSize'));
      return { json: { providers: countBy(providers, 'agentId').map(p => p.agentId === 'codex' ? { ...p, displayName: 'Codex CLI' } : p), projects: countBy(projects, 'projectId'),
        machine: { id: 'desktop', name: '设计工作站' }, indexedAt: stamp, total: found.length, page: p, pageSize,
        sessions: params.get('summary') === '1' ? [] : found.slice(pageSize * (p - 1), pageSize * p) } };
    }
    if (path === 'preview') {
      const s = sessions.find(item => item.agentId === body.ref.agentId && item.sourcePath === body.ref.sourcePath && item.sourceProfile === body.ref.sourceProfile && item.sourceSetId === body.ref.sourceSetId);
      assert.ok(s?.bodyAvailable);
      if (failPreview) return { status: 409, json: { error: { message: 'Synthetic source unreadable' } } };
      return { json: { session: { sourceAgent: s.agentId, sourceSessionId: s.sessionId, sourcePath: s.sourcePath, sourceHash: 'a'.repeat(64), title: s.sessionId },
        manifest: { ...manifest, mode: body.mode, sourceAgent: s.agentId, sourceSessionId: s.sessionId, sourceHash: 'a'.repeat(64),
          redactSecrets: body.redactSecrets, coverage: { version: 1, mode: body.mode, source: { agent: s.agentId, sessionId: s.sessionId, hash: 'a'.repeat(64) },
          observedTurns: 8, retainedRanges: [{start:1,end:8}], omittedRanges:[], importedSpan:'all-observed', originalCompleteness:'unknown', status:'unknown' } } } };
    }
    if (path === 'targets') return { json: { dshWorkspaces: [{ id: 'target', title: '合成目标', path: '/synthetic/target', sessionCount: 0 }] } };
    if (path === 'relay/preview') return { json: { mode: body.mode, remoteUrl: config.remoteUrl, confirmationToken: 'test-only', expectedHeadHash: null,
      relativePath: 'synthetic/head.json', redactedSecretsCount: 0, truncatedToolResultsCount: 0, document: { product: body.ref.agentId, projectName: '合成来源', session: { turns: [] } } } };
    if (path === 'import') return { json: { status: 'imported', dshSessionId: 'mock-import', workspaceId: 'target', workspacePath: '/synthetic/target', manifest } };
    if (path === 'relay/publish') return { json: { relativePath: 'synthetic/head.json', redactedSecretsCount: 0, truncatedToolResultsCount: 0 } };
  });
  await page.getByText('正在读取本机会话索引').waitFor();
  await agentList.waitFor();
  assert.equal(await rows.count(), 0, 'home does not render any session rows');
  assert.equal(await page.locator('.si-directory').count(), 0);
  assert.equal(readCount('preview') + readCount('targets') + readCount('workspaces'), 0);
  assert.equal(lastIndex().has('agent'), false);
  assert.equal(lastIndex().get('summary'), '1');
  assert.equal(lastIndex().get('directory'), '1');
  assert.equal(lastIndex().get('pageSize'), '12');
  assert.deepEqual(await agentList.locator('strong').allTextContents(), ['Codex','OpenCode','CodeBuddy']);
  assert.deepEqual(await agent('Codex').locator('.si-agent-count').allTextContents(), ['28 个会话', '1 个项目']);
  assert.deepEqual(await agent('OpenCode').locator('.si-agent-count').allTextContents(), ['26 个会话', '1 个项目']);
  await page.screenshot({ path: join(screenshots, '01-agents.png') });
  checks.push('Agent-only home, project and session totals, no preview or session body fetch');
  assert.equal(await agent('Codex').locator('strong svg').count(), 0, 'partial history is handled on the affected rows');
  assert.equal(await page.getByLabel('显示子会话').count(), 0);
  assert.equal(await page.getByRole('button', { name: /其他来源|收起空来源/ }).count(), 0);
  await page.getByRole('navigation', { name: '本机 Agent分页' }).getByText('1 / 1').waitFor();
  const marks = agentList.locator('.si-agent-icon img');
  assert.equal(await marks.count(), 3);
  const urls = await marks.evaluateAll(images => Promise.all(images.map(async image => { await image.decode(); return image.src; })));
  assert.ok(urls.every(src => src.startsWith('data:image/svg+xml')));
  assert.equal(new Set(urls).size, 3);
  await page.screenshot({ path: join(screenshots, 'agent-logos.png') });
  const rail = page.locator('.si-navigation');
  const label = rail.getByRole('tab', { name: '本机会话' }).locator('span');
  const surface = page.locator('.si-surface');
  const compactBounds = await surface.boundingBox();
  assert.ok((await rail.boundingBox()).width <= 60 && !(await label.isVisible()));
  await rail.hover();
  await page.waitForFunction(() => document.querySelector('.si-navigation').offsetWidth >= 168);
  assert.ok(await label.isVisible());
  assert.deepEqual(await surface.boundingBox(), compactBounds, 'hover must not move the results');
  await page.mouse.move(600, 100);
  await label.waitFor({ state: 'hidden' });
  await rail.getByRole('tab', { name: '本机会话' }).focus();
  await page.keyboard.press('Shift+Tab');
  await label.waitFor();
  assert.ok(await btn('固定侧栏').evaluate(el => el === document.activeElement));
  await page.keyboard.press('Escape');
  await label.waitFor({ state: 'hidden' });
  await page.keyboard.press('Enter');
  await label.waitFor();
  await page.mouse.move(800, 112);
  assert.ok((await surface.boundingBox()).x > compactBounds.x, 'pin reserves space for the sidebar');
  await page.reload();
  await agentList.waitFor();
  await label.waitFor();
  assert.equal(await btn('取消固定侧栏').getAttribute('aria-pressed'), 'true');
  await page.screenshot({ path: join(screenshots, 'sidebar-pinned.png') });
  await page.setViewportSize({ width: 390, height: 640 });
  assert.equal(await btn('取消固定侧栏').isVisible(), false);
  assert.ok(await label.isVisible());
  assert.equal(await btn('Git 同步设置', rail).count(), 0);
  assert.ok(await rail.getByRole('tab', { name: 'Git 同步设置' }).isVisible());
  await page.setViewportSize({ width: 1440, height: 900 });
  await btn('取消固定侧栏').click();
  await label.waitFor({ state: 'hidden' });
  await page.mouse.move(700, 110);
  await page.reload();
  await agentList.waitFor();
  assert.deepEqual(await surface.boundingBox(), compactBounds);
  assert.equal(await label.isVisible(), false);
  checks.push('collapsed rail, hover without reflow, keyboard, persisted pin, compact navigation and unpin');
  await btn('添加扫描路径').click();
  const scanDialog = page.getByRole('dialog', { name: '添加自定义扫描路径' });
  await scanDialog.locator('.si-source-item').first().waitFor();
  assert.deepEqual(await scanDialog.locator('.si-source-item strong').allTextContents(), sources.map(([, name]) => name));
  await btn('关闭', scanDialog).click();
  assert.equal(await agent('WorkBuddy').count() + await agent('Claude Code').count(), 0);
  await agent('CodeBuddy').click();
  const exportProject = project('CodeBuddy', '测试导出');
  await exportProject.waitFor();
  assert.equal(await rows.count(), 0);
  assert.equal(await project('CodeBuddy', '产品体验').count(), 0);
  await exportProject.click(); await waitRows(1);
  await rows.first().getByText('归档', { exact: true }).waitFor();
  await btn('返回全部 Agent').click();
  await agent('Codex').click();
  const product = project('Codex', '产品体验');
  await product.waitFor();
  assert.equal(await page.getByLabel('显示子会话').count(), 0);
  assert.equal(await page.getByText(/来源提示|rollout lineage/).count(), 0);
  assert.equal(await page.locator('.si-warning').count(), 0);
  assert.equal(lastIndex().get('summary'), '1');
  assert.equal(await rows.count(), 0);
  assert.equal(await project('Codex', '测试导出|^导入器').count(), 0);
  await project('Codex', '未分配项目').waitFor();
  await page.screenshot({ path: join(screenshots, '01-agent-projects.png') });
  await product.click(); await waitRows(12);
  assert.equal(lastIndex().get('agent'), 'codex');
  assert.equal(lastIndex().get('projectId'), projects[0].id);
  assert.equal(lastIndex().has('summary'), false);
  assert.equal(await product.getAttribute('aria-expanded'), 'true');
  assert.equal(await projectsFor('Codex').locator('.si-project-row[aria-expanded=true] + .si-sessions .si-recent-row').count(), 12);
  assert.equal(await page.getByRole('button', { name: '上传本机会话' }).count(), 0);
  const quickActions = rows.nth(1).locator('.si-shortcuts');
  assert.deepEqual(await quickActions.getByRole('button').allTextContents(), ['', '']);
  assert.equal(await quickActions.locator('button > svg').count(), 2);
  assert.equal(await quickActions.locator('button').first().getAttribute('title'), '导入到 DSH');
  assert.equal(await quickActions.locator('button').last().getAttribute('title'), '上传到 GitHub 共享会话仓库');
  assert.equal(await rows.first().locator('.si-shortcuts button').first().getAttribute('title'), '打开 DSH 会话');
  await page.screenshot({ path: join(screenshots, '01-project-expanded.png') });
  await product.click(); await projectsFor('Codex').waitFor();
  assert.equal(await product.getAttribute('aria-expanded'), 'false');
  assert.equal(await rows.count(), 0);
  await search.fill('导入器'); await page.getByText('没有匹配的会话', { exact: true }).waitFor();
  assert.equal(lastIndex().get('agent'), 'codex');
  await search.fill('产品体验'); await waitRows(12);
  await btn('返回全部 Agent').click();
  await agent('OpenCode').click();
  const importer = project('OpenCode', '导入器');
  await importer.waitFor();
  assert.equal(lastIndex().get('agent'), 'opencode');
  assert.equal(lastIndex().has('projectId'), false, 'switching Agent clears the previous project');
  assert.equal(await search.inputValue(), '');
  await importer.click(); await waitRows(12);
  await btn('返回全部 Agent').click(); await agentList.waitFor();
  assert.equal(lastIndex().has('agent') || lastIndex().has('projectId'), false);
  checks.push('empty and absent sources, custom path dialog, scoped projects, inline expansion, collapse and Agent navigation');

  await search.fill('synthetic'); await waitRows(12);
  assert.equal(await rows.first().locator('strong').textContent(), titles[0]);
  assert.equal(await rows.nth(1).locator('strong').textContent(), titles[1]);
  assert.equal(await rows.getByRole('checkbox').count(), 0, 'selection controls are opt-in');
  await btn('下一页').click(); await rows.first().getByText('审查合成样例 14').waitFor();
  assert.equal(lastIndex().get('page'), '2');
  await btn('上一页').click(); await rows.first().getByText(titles[0]).waitFor();
  assert.equal(await page.getByLabel('显示子会话').count(), 0);
  assert.equal(await rows.filter({ hasText: titles[5] }).count(), 0, 'omit subagent conversations');
  assert.equal(await rows.filter({ hasText: titles[4] }).count(), 1, 'retain user forks');
  await search.fill('分页边界'); await waitRows(1);
  await rows.first().locator('.si-row-open').click();
  await origin.click();
  assert.equal(await inspector.getByText('客户端').count(), 0);
  await btn('核对历史范围', inspector).click();
  await inspector.getByText('全部已观察轮次').waitFor();
  assertRef('preview', legacyRef);
  await btn('关闭详情', rows.first()).click();
  await search.fill('NO_MATCH'); await page.getByText('没有匹配的会话', { exact: true }).waitFor();
  await btn('清除搜索', page.locator('.si-result-state')).click(); await agentList.waitFor();
  await search.fill('synthetic'); await waitRows(12);
  checks.push('global recency, cross-source IDs, scoped search, pagination, child filtering and user forks');
  const beforeUnavailable = readCount('preview');
  await rows.nth(2).locator('.si-row-open').click(); await inspector.getByText('仅有索引记录').waitFor();
  assert.equal(await rows.nth(2).locator('.si-shortcuts button, .si-inline-actions button').count(), 0);
  await btn('多选').click();
  assert.ok(await rows.nth(2).getByRole('checkbox').isDisabled());
  await btn('取消多选').click();
  assert.equal(readCount('preview'), beforeUnavailable);
  for (const [index, expected] of [[4, alternateRef], [0, primaryRef]]) {
    const beforeSelection = readCount('preview');
    await rows.nth(index).locator('.si-row-open').click();
    await rows.nth(index).getByRole('complementary', { name: '会话详情' }).waitFor();
    assert.equal(await rows.nth(index).locator('.si-row-open').getAttribute('aria-expanded'), 'true');
    assert.equal(await inspector.count(), 1);
    assert.equal(await inspector.locator('details.si-origin').evaluate(el => el.open), false);
    await origin.click();
    assert.equal(await inspector.locator('dt', { hasText: '客户端' }).locator('+ dd').innerText(), index === 0 ? '桌面端' : '命令行（CLI）');
    assert.equal(readCount('preview'), beforeSelection, 'selection and metadata disclosure must not compile the session');
    await btn('核对历史范围', inspector).click();
    await inspector.getByText('全部已观察轮次').waitFor();
    assert.equal(readCount('preview'), beforeSelection + 1);
    assert.equal(await inspector.locator('dt', { hasText: '已观察轮数' }).locator('+ dd').innerText(), '8');
    assert.equal(await inspector.locator('dt', { hasText: '保留的源轮次' }).locator('+ dd').innerText(), '1–8');
    assertRef('preview', expected);
  }
  await page.evaluate(() => { window.addEventListener('dsh:open-session', e => { window.openedSynthetic = e.detail.sessionId; }, { once: true }); });
  await btn('打开 ' + titles[0], rows.first()).click(); assert.equal(await page.evaluate(() => window.openedSynthetic), 'synthetic-dsh');
  await inspector.getByText('/synthetic/different-cwd').waitFor();
  await inspector.getByText('/synthetic/product', { exact: true }).waitFor();
  await origin.click();
  for (const width of [1440, 1024, 840, 660, 390]) {
    await page.setViewportSize({ width, height: 800 });
    await rows.first().scrollIntoViewIfNeeded();
    assert.ok(await page.locator('.si-app').evaluate(el => el.scrollWidth === el.clientWidth));
    assert.ok(await page.locator('.si-results').evaluate(el => el.scrollWidth === el.clientWidth), 'session list overflow at ' + width);
    assert.ok(await btn('重新导入', inspector).evaluate(el => el.getBoundingClientRect().bottom <= innerHeight));
    await page.screenshot({ path: join(screenshots, `02-inspector-${width}.png`) });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await btn('重新导入', inspector).click();
  let dialog = page.getByRole('dialog', { name: '导入前预览' });
  await dialog.locator('.si-summary').waitFor(); assertRef('preview', primaryRef); await btn('取消', dialog).click();
  await btn('共享 ' + titles[0], rows.first()).click(); dialog = page.getByRole('dialog', { name: '上传预览' });
  await dialog.waitFor(); assertRef('relay/preview', primaryRef); await btn('取消', dialog).click();
  checks.push('inline preview and provenance, missing body guard, open imported session, desktop layout and action handoffs');
  await btn('多选').click();
  await rows.nth(4).getByRole('checkbox').check();
  assert.equal(await rows.first().getByRole('checkbox').isChecked(), false);
  await rows.first().getByRole('checkbox').check(); await rows.nth(1).getByRole('checkbox').check();
  for (const [action, name, path] of [['批量导入', '导入前预览', 'preview'], ['批量共享', '上传预览', 'relay/preview']]) {
    dialog = page.getByRole('dialog', { name });
    for (const [i, expected] of [primaryRef, legacyRef, alternateRef].entries()) {
      await btn(i === 0 ? action : '下一条').click();
      await dialog.waitFor();
      if (path === 'preview') {await dialog.locator('details.si-details summary').click();await dialog.getByText('全部已观察轮次', { exact: true }).waitFor();}
      assertRef(path, expected);
      await btn('取消', dialog).click();
    }
    await btn('结束批量操作').click();
  }
  assert.equal(readCount('import') + readCount('relay/publish'), 0);
  checks.push('batch review preserves full per-row references and never implicitly imports or publishes');
  await btn('取消多选').click();
  await rows.nth(4).locator('.si-row-open').click();
  assert.equal(await rows.nth(4).getByRole('button', {name: /^共享 /}).count(), 1);
  await btn('导入 ' + titles[4], rows.nth(4)).click();
  dialog = page.getByRole('dialog', { name: '导入前预览' });
  await btn('确认导入到 DSH', dialog).click();
  const resultDialog = page.getByRole('dialog', { name: '导入结果' });
  await resultDialog.getByText('导入完成').waitFor();
  await btn('关闭', resultDialog).click();
  assertRef('import', alternateRef);
  await btn('共享 ' + titles[4], rows.nth(4)).click();
  dialog = page.getByRole('dialog', { name: '上传预览' });
  await btn('上传到 GitHub 共享会话仓库', dialog).click();
  await dialog.waitFor({ state: 'hidden' });
  assertRef('relay/publish', alternateRef);
  checks.push('confirmed mock import and publication retain the selected profile and source set');
  await btn('关闭详情').click(); failPreview = true; await rows.first().locator('.si-row-open').click();
  await origin.click(); await btn('核对历史范围', inspector).click(); await inspector.getByText('Synthetic source unreadable').waitFor();
  failPreview = false; await btn('重新读取').click(); await inspector.getByText('全部已观察轮次').waitFor();
  await search.clear(); await agentList.waitFor();
  codex.warning = 'EACCES: permission denied; ' + partialHistory;
  await btn('刷新探测').click(); await agent('Codex').locator('strong svg').waitFor();
  await agent('Codex').click();
  await page.getByText('部分文件无法读取，请检查会话目录的访问权限。', { exact: true }).waitFor();
  codex.warning = partialHistory;
  await btn('返回全部 Agent').click(); await agentList.waitFor();
  checks.push('bundled product icons, quiet partial history, actionable permission failures');
  failIndex = true; await btn('刷新探测').click(); await page.getByText('未能读取会话索引').waitFor();
  assert.ok(requests.some(r => r.path === 'local-index' && r.params.get('refresh') === '1'));
  failIndex = false; emptyIndex = true; await btn('重试').click(); await page.getByText('尚未发现本机会话', { exact: true }).waitFor();
  assert.equal(await page.locator('.si-results-footer .si-pager').count(), 0);
  checks.push('preview and index failure recovery, forced refresh, genuine empty state');
  assert(requests.filter(r => r.path === 'local-index').every(r => r.params.get('children') === 'roots'));
  assert.deepEqual(errors, []); assert.deepEqual(unexpected, []);
  console.log(JSON.stringify({ checks, screenshots, pageErrors: errors, unexpectedRequests: unexpected }, null, 2));
} finally { await browser.close(); }
