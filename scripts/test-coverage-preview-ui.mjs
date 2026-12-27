import assert from 'node:assert/strict';
import { syntheticWorkbench } from './ui-test-harness.mjs';

const { browser, page, mount, requests, errors, unexpected } = await syntheticWorkbench();
const source = { agent: 'codex', sessionId: 'synthetic', hash: 'a'.repeat(64) };
const workspace = { id: 'test', displayName: 'Test', path: '/synthetic', sessionCount: 1 };
let changePreview = () => {};
let holdPreview;
try {
  await mount(async (path, _params, body) => {
    if (path === 'machine') return { json: { id: 'test', name: 'Test' } };
    if (path === 'local-index') return { json: { providers: [], projects: [], sessions: [], page: 1, pageSize: 50, indexedAt: 1, total: 0, machine: { id: 'test', name: 'Test' } } };
    if (path === 'relay/config') return { json: { config: { remoteUrl: 'fixture', mirrorDir: '/synthetic' } } };
    if (path === 'workspaces') return { json: { workspaces: [workspace] } };
    if (path === 'targets') return { json: { dshWorkspaces: [{ ...workspace, path: '/local-project', title: '本地工作区' }] } };
    if (path === 'sessions') return { json: { total: 1, sessions: [{ agentId: 'github-relay', sessionId: 'synthetic',
      title: 'Synthetic', updatedAt: 1, sourcePath: '/synthetic/ref', workspacePath: workspace.path }] } };
    if (path !== 'preview') throw new Error(`Unexpected request: ${path}`);
    const lite = body.mode === 'resume-lite';
    const coverage = { version: 1, mode: body.mode, source: { ...source }, observedTurns: 2400, status: 'unknown', originalCompleteness: 'unknown',
      importedSpan: lite ? 'partial' : 'all-observed',
      retainedRanges: lite ? [{ start: 1, end: 1 }, { start: 2400, end: 2400 }] : [{ start: 1, end: 2400 }],
      omittedRanges: lite ? [{ start: 2, end: 2399 }] : [] };
    const identity = { sourceAgent: source.agent, sourceSessionId: source.sessionId, sourceHash: source.hash };
    const data = { session: { ...identity, sourcePath: body.ref.sourcePath, title: source.sessionId }, manifest: {
      ...identity, mode: body.mode,
      totalTurns: 2400, retainedTurns: lite ? 2 : 2400, retainedToolCalls: 0, summarizedToolCalls: 0, droppedThinkingCount: 0,
      droppedSystemInjections: 0, redactedSecretsCount: 0, warningCount: 0, estimatedTokens: lite ? 200 : 250_000,
      redactSecrets: body.redactSecrets, coverage,
    } };
    await changePreview(data);
    if (holdPreview) await holdPreview;
    return { json: data };
  });
  await page.getByRole('tab', { name: 'Git 同步设置', exact: true }).click();
  await page.getByRole('button', { name: '预览导入', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '导入前预览' });
  await dialog.locator('.si-details summary').click();
  const field = (label) => dialog.locator('dt', { hasText: label }).locator('+ dd');
  const confirm = dialog.getByRole('button', { name: '确认导入到 DSH' });
  const modes = () => requests.filter(r => r.path === 'preview').map(r => r.body.mode);
  await dialog.getByText('全部已观察轮次', { exact: true }).waitFor();
  await dialog.getByText(/可能超出单次续聊上下文/).waitFor();
  assert.equal(await dialog.getByRole('radio', { name: /完整历史建模/ }).isChecked(), true);
  assert.equal(await field('来源会话状态').innerText(), '未知');
  assert.equal(await field('原始会话是否完整').innerText(), '未知');
  assert.equal(await field('保留的源轮次').innerText(), '1–2400');
  assert.equal(await confirm.isEnabled(), true);
  assert.deepEqual(modes(), ['full-fidelity']);
  let release;
  holdPreview = new Promise(resolve => { release = resolve; });
  await dialog.getByRole('radio', { name: /轻量续聊/ }).check();
  await dialog.getByText('正在核对历史范围…').waitFor();
  assert.equal(await confirm.isDisabled(), true, 'old full-fidelity review cannot confirm the pending lite request');
  release(); holdPreview = undefined;
  await dialog.getByText('部分已观察轮次', { exact: true }).waitFor();
  assert.equal(await confirm.isEnabled(), true);
  assert.equal(await field('保留的源轮次').innerText(), '1、2400');
  assert.equal(await field('省略的源轮次').innerText(), '2–2399');
  await dialog.getByRole('radio', { name: /完整历史建模/ }).check();
  await dialog.getByText('全部已观察轮次', { exact: true }).waitFor();
  assert.equal(await field('省略的源轮次').innerText(), '无');
  assert.equal(await confirm.isEnabled(), true);
  assert.deepEqual(modes(), ['full-fidelity', 'resume-lite', 'full-fidelity']);
  changePreview = data => {
    if (data.manifest.mode === 'full-fidelity') {
      data.manifest.activeContext = { kind: 'native-snapshot', estimatedTokens: 18_000, budgetTokens: 300_000, omittedItems: 1 };
    }
  };
  await dialog.getByRole('radio', { name: /轻量续聊/ }).check();
  await dialog.getByText('部分已观察轮次', { exact: true }).waitFor();
  await dialog.getByRole('radio', { name: /完整历史建模/ }).check();
  await dialog.getByText('已恢复源端活动快照 · 18k tokens · 跳过 1 项不可迁移内容', { exact: true }).waitFor();
  assert.equal(await dialog.getByText(/可能超出单次续聊上下文/).count(), 0);
  assert.equal(await confirm.isEnabled(), true);
  changePreview = data => {
    if (data.manifest.mode === 'full-fidelity') {
      data.manifest.activeContext = { kind: 'bounded-history', estimatedTokens: 5_500, budgetTokens: 6_000, excerptFrom: 'source-window' };
    }
  };
  await dialog.getByRole('radio', { name: /轻量续聊/ }).check();
  await dialog.getByText('部分已观察轮次', { exact: true }).waitFor();
  await dialog.getByRole('radio', { name: /完整历史建模/ }).check();
  await dialog.getByText(/取自已验证的源端窗口/).waitFor();
  assert.equal(await field('保留的源轮次').innerText(), '1–2400');
  assert.equal(await confirm.isEnabled(), true);
  changePreview = data => {
    if (data.manifest.mode === 'full-fidelity') {
      data.manifest.activeContext = { kind: 'bounded-history', estimatedTokens: 5_500, budgetTokens: 6_000, excerptFrom: 'archive' };
    }
  };
  await dialog.getByRole('radio', { name: /轻量续聊/ }).check();
  await dialog.getByText('部分已观察轮次', { exact: true }).waitFor();
  await dialog.getByRole('radio', { name: /完整历史建模/ }).check();
  await dialog.getByText(/取自归档，未验证源端续聊窗口/).waitFor();
  const redact = dialog.getByRole('checkbox', { name: /凭据脱敏/ });
  const replies = new Map([false, true].map(value => [value, Promise.withResolvers()]));
  changePreview = data => replies.get(data.manifest.redactSecrets).promise;
  const toggle = async value => {
    const sent = page.waitForRequest(req => new URL(req.url()).pathname === '/api/session-importer/preview' &&
      req.postDataJSON()?.redactSecrets === value);
    await redact.setChecked(value);
    return sent;
  };
  try {
    assert.equal(await redact.isChecked(), true);
    const stale = await toggle(false);
    assert.equal(await confirm.isDisabled(), true, 'changing redaction invalidates the prior review');
    await toggle(true);
    replies.get(false).resolve();
    await stale.response(); // May be null when the superseded request was aborted.
    await dialog.getByText('正在核对历史范围…').waitFor();
    assert.equal(await confirm.isDisabled(), true, 'the superseded unchecked preview cannot authorize the checked setting');
    replies.get(true).resolve();
    await dialog.getByText('全部已观察轮次', { exact: true }).waitFor();
    assert.equal(await confirm.isEnabled(), true, 'the matching redaction review enables confirmation');
  } finally {
    for (const reply of replies.values()) reply.resolve();
    changePreview = () => {};
  }
  for (const [reason, change] of [
    ['missing coverage', p => { delete p.manifest.coverage; }],
    ['unsupported version', p => { p.manifest.coverage.version = 2; }],
    ['wrong coverage mode', p => { p.manifest.coverage.mode = 'resume-lite'; }],
    ['stale manifest mode', p => { p.manifest.mode = 'resume-lite'; }],
    ['wrong coverage hash', p => { p.manifest.coverage.source.hash = 'b'.repeat(64); }],
    ['stale manifest hash', p => { p.manifest.sourceHash = 'b'.repeat(64); }],
    ['wrong source session', p => { p.manifest.coverage.source.sessionId = 'other'; }],
    ['different selected session', p => { p.session.sourceSessionId = p.manifest.sourceSessionId = p.manifest.coverage.source.sessionId = 'other'; }],
    ['wrong source agent', p => { p.manifest.coverage.source.agent = 'github-relay'; }],
    ['wrong source path', p => { p.session.sourcePath = '/synthetic/other'; }],
    ['stale redaction option', p => { p.manifest.redactSecrets = false; }],
    ['zero-based range', p => { p.manifest.coverage.retainedRanges[0].start = 0; }],
    ['range beyond observed turns', p => { p.manifest.coverage.retainedRanges[0].end++; }],
  ]) {
    await dialog.getByRole('button', { name: '取消' }).click();
    changePreview = change;
    await page.getByRole('button', { name: '预览导入', exact: true }).click();
    await dialog.getByRole('alert').waitFor();
    assert.equal(await confirm.isDisabled(), true, reason);
    assert.equal(await dialog.getByText('全部已观察轮次', { exact: true }).count(), 0, reason);
  }
  const repeat = async sameSource => {
    await dialog.getByRole('button', { name: '取消' }).click();
    changePreview = data => {data.existingImport = {sameSource, dshSessionId:'imported-example',workspaceId:'test',importedAt:1};};
    await page.getByRole('button', { name: '预览导入', exact: true }).click();
  };
  await repeat(true);
  await dialog.getByRole('button',{name:'打开已有会话'}).waitFor();
  assert.equal(await dialog.getByLabel('目标工作区').count(),0);
  assert.equal(await confirm.count(),0);
  await dialog.getByLabel('另存为独立副本').check();
  await dialog.getByRole('radio',{name:/轻量续聊/}).check();
  await dialog.getByText('导入副本',{exact:true}).waitFor();
  assert.equal(await dialog.getByLabel('另存为独立副本').isChecked(),true);
  await repeat(false);
  await dialog.getByText('导入新版本',{exact:true}).waitFor();
  assert.equal(await dialog.getByRole('button',{name:'打开已有会话'}).count(),0);
  assert.equal(requests.filter(r => r.path === 'import').length, 0);
  assert.deepEqual([...errors, ...unexpected], []);
  console.log('Full/lite coverage enabled confirmation; pending, missing, stale, mismatched or invalid coverage disabled it. Inclusive ranges and unknown source state verified; zero imports.');
} finally { await browser.close(); }
