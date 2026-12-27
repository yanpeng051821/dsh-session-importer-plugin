import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { isOfficeExportId, officeExportAdapters, validateOfficeExport } from '../src/adapters/office-export.ts';
import { qwenWorkEvents } from '../src/adapters/qwen-work-events.ts';
import { GitHubRepoAdapter } from '../src/adapters/github-relay.ts';
import { MachineArchiveService } from '../src/relay/archive-updates.ts';
import { initializeSessionRepository, ensureMirrorRepo } from '../src/relay/git-ops.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import { LocalSessionIndex } from '../src/local-index.ts';
import { apply, type HostContext } from '../src/host.ts';
import { sanitizeSessionForRelay } from '../src/relay/format.ts';

const example = (file: string) => join(import.meta.dirname, '..', 'docs', 'examples', file);
const fixture = async (t: TestContext) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'office-export-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
};
const registry = new AdapterRegistry(officeExportAdapters());
const officeIds = [
  'doubao-work',
  'qwen-work',
  'step-desktop',
  'zhipu-chat',
  'kimi-chat',
  'gemini-chat',
  'claude-chat',
];

for (const agent of officeIds) {
  test(
    agent + ' only indexes selected transcripts, compiles two turns and leaves sources unchanged',
    async (t) => {
      const root = await fixture(t);
      const adapter = registry.get(agent)!;
      assert.equal(adapter.compatibility, 'export-only');
      assert.equal((await adapter.detect()).detected, false);
      const paths = ['office-chat.md', 'office-chat.json', 'office-chat-sample.jsonl'].map(example);
      const before = await Promise.all(paths.map((path) => readFile(path)));
      const detection = await adapter.detect([root, ...paths, paths[0]]);
      assert.deepEqual(detection.roots, paths);
      assert.equal((await adapter.listWorkspaces([root])).length, 0);
      const groups = await adapter.listWorkspaces(paths);
      assert.equal(groups.length, 1);
      assert.equal(groups[0].sessionCount, 3);
      assert.equal((await adapter.listSessions(groups[0])).length, 3);
      const index = new LocalSessionIndex(registry, () => ({ [agent]: paths }));
      const page = await index.query(new URLSearchParams({ agent, pageSize: '2', page: '1', projectPage: '1' }));
      assert.equal(page.total, 3);
      assert.equal(page.projectTotal, 1);
      assert.equal(page.sessions.length, 2);
      const matching = await index.query(new URLSearchParams({ agent, q: '读书会' }));
      assert.equal(matching.total, 1);
      for (const row of (await index.snapshot()).sessions) {
        assert.equal(row.estimatedTurns, 2);
        const result = await adapter.readSession(row);
        assert.equal(result.sourceAgent, agent);
        assert.equal(result.originalCwd, undefined);
        assert.equal(result.turns.length, 2);
        assert.ok(
          result.turns.every(
            (turn) =>
              turn.userText &&
              turn.steps.length === 1 &&
              turn.steps[0].assistantText &&
              !turn.steps[0].toolCalls.length,
          ),
        );
        const { header, events, manifest } = compileToDshV4(result, {
          sessionId: 'imported-office-test',
          cwd: root,
          mode: 'full-fidelity',
          budget: { nativeMaxTokens: 2048 },
        });
        validateDshV4Events(header, events);
        assert.equal(manifest.coverage.observedTurns, 2);
        assert.equal(manifest.coverage.originalCompleteness, 'unknown');
        if (process.env.DSH_CONTRACT_MODULE && process.env.DSH_SESSION_MODULE && process.env.DSH_FORMAT_MODULE) {
          const sdk = {
            ...(await import(process.env.DSH_CONTRACT_MODULE)),
            ...(await import(process.env.DSH_SESSION_MODULE)),
            ...(await import(process.env.DSH_FORMAT_MODULE)),
          };
          const stored = sdk.validateStoredEvents(header, JSON.parse(JSON.stringify(events)));
          sdk.assertReleasedV4Relationships(
            { header, events: stored, inheritedEventCount: 0 },
            sdk.KNOWN_SESSION_EVENT_TYPES,
          );
          const messages = JSON.stringify(new sdk.Session(header.id, stored, header, 'restore').deriveMessages());
          assert.ok(messages.includes(result.turns[1].userText));
        }
      }
      assert.deepEqual(await Promise.all(paths.map((path) => readFile(path))), before);
    },
  );
}

test('office exports accept bilingual labels and keep fenced examples as inert text', async (t) => {
  const root = await fixture(t),
    path = join(root, 'copy.txt');
  const transcript = [
    '用户：示例',
    '助手：如下',
    '```txt',
    '用户：这行是示例内容',
    '助手：这行不是新回答',
    '```',
    'User: Another example?',
    'Assistant: Done.',
  ].join('\r\n');
  await writeFile(path, '\uFEFF' + transcript);
  const adapter = registry.get('kimi-chat')!;
  const [ref] = (await adapter.discoverLocal!([path])).sessions;
  const result = await adapter.readSession(ref);
  assert.equal(result.turns.length, 2);
  assert.match(result.turns[0].steps[0].assistantText!, /这行是示例内容/);
  assert.equal(result.turns[1].userText, 'Another example?');
});

test('office sources reject arbitrary files, tools, hidden roles, mixed formats, oversized bodies and links', async (t) => {
  const root = await fixture(t),
    agent = 'doubao-work',
    path = join(root, 'chat.md');
  const valid = '用户：Hi\n助手：Hello';
  for (const text of [
    '# Notes\nOrdinary markdown.',
    '用户：Only a request',
    '助手：First\n用户：Second',
    '用户：Q\n助手：A\n工具：run',
    '## 用户\nQ\n助手：A',
    '用户：Q\n助手：<think>PRIVATE</think>A',
    '用户：Hi\n助手：',
    '## 用户\n## 助手\nA',
    '用户：Hi\n助手：A\n```unclosed',
    Buffer.from([255, 0, 1]),
  ]) {
    await writeFile(path, text);
    await assert.rejects(validateOfficeExport(path, agent), { code: 'invalid' });
  }
  const js = join(root, 'sample.json');
  const u = { role: 'user', content: 'Hello' },
    a = { role: 'assistant', content: 'Hi' };
  for (const data of [
    [{ ...u, role: 'system' }, a],
    [u, { ...a, channel: 'analysis' }],
    [u, { ...a, tool_calls: [] }],
    [u, { ...a, content: [{ type: 'thinking', text: 'PRIVATE' }] }],
    [u, u, a],
    { messages: [u, a], extra: {} },
    [u, { ...a, role: 'tool' }],
  ]) {
    await writeFile(js, JSON.stringify(data));
    await assert.rejects(validateOfficeExport(js, agent), { code: 'invalid' });
  }
  await writeFile(path, valid);
  const link = join(root, 'link.md');
  await symlink(path, link);
  for (const p of [link, 'relative.md', root, js + '.zip']) {
    await assert.rejects(validateOfficeExport(p, agent), { code: 'invalid' });
  }
  await truncate(path, 16 * 1024 * 1024 + 1);
  await assert.rejects(validateOfficeExport(path, agent), { code: 'too-large' });
  assert.ok(!isOfficeExportId('github-relay'));
});

test('office export identities bind the provider, file and first question and protect titles', async (t) => {
  const root = await fixture(t),
    file = join(root, 'sample.json'),
    other = join(root, 'other.json');
  const secret = 'PRIVATE_EXAMPLE',
    first = { role: 'user', content: 'password=' + secret };
  const message = (text: string) => JSON.stringify([first, { role: 'assistant', content: text }]);
  await writeFile(file, message('Hello'));
  await writeFile(other, message('Hello'));
  const adapter = registry.get('step-desktop')!;
  const [ref] = (await adapter.discoverLocal!([file])).sessions;
  assert.doesNotMatch(JSON.stringify(ref), /PRIVATE_EXAMPLE/);
  const result = await adapter.readSession(ref);
  assert.doesNotMatch(JSON.stringify(sanitizeSessionForRelay(result)), /PRIVATE_EXAMPLE/);
  await assert.rejects(registry.get('zhipu-chat')!.readSession({ ...ref, agentId: 'zhipu-chat' }), {
    code: 'conflict',
  });
  await assert.rejects(adapter.readSession({ ...ref, sourcePath: other }), { code: 'conflict' });
  await assert.rejects(adapter.readSession({ ...ref, workspacePath: root }), { code: 'invalid' });
  await writeFile(file, message('Revised answer'));
  assert.notEqual((await adapter.readSession(ref)).sourceHash, result.sourceHash);
  await writeFile(file, message('Different conversation').replace(secret, 'CHANGED'));
  await assert.rejects(adapter.readSession(ref), { code: 'conflict' });
  await writeFile(file, 'bad JSON ' + secret);
  await assert.rejects(adapter.readSession(ref), (e) => !String(e).includes(secret));
  const discovery = await adapter.discoverLocal!([file, other]);
  assert.equal(discovery.sessions.length, 1);
  assert.doesNotMatch(JSON.stringify(discovery), /PRIVATE_EXAMPLE/);
});

test('QwenWork history uses outer identities, replaces aggregated text and excludes private events', async (t) => {
  const root = await fixture(t),
    file = join(root, 'pages.json'),
    adapter = registry.get('qwen-work')!;
  const original = JSON.parse(await readFile(example('qwen-work-events.json'), 'utf8'));
  const [q1, a1, q2, a2] = original.items;
  const one = (await adapter.discoverLocal!([example('qwen-work-events.json')])).sessions[0];
  assert.equal((await adapter.readSession(one)).turns[1].steps[0].assistantText, '现在每桌 4 本，一共 16 本。');
  const first = structuredClone(a1);
  first.raw.params.update.content.text = '需要 ';
  a1.seq_ids = [2, 3];
  const thought = {
    ...a1,
    id: 'hidden',
    seq_id: 4,
    seq_ids: [4],
    sub_type: 'agent_thought_chunk',
    raw: {
      params: {
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'PRIVATE_THINKING' } },
      },
    },
  };
  const tool = {
    ...thought,
    id: 'tool',
    seq_id: 5,
    seq_ids: [5],
    sub_type: 'tool_call',
    raw: { params: { text: 'PRIVATE_TOOL' } },
  };
  Object.assign(q2, { seq_id: 6, seq_ids: [6], created_at: '2025-01-01T00:00:00Z' });
  Object.assign(a2, { seq_id: 7, seq_ids: [7] });
  const pages = [
    { items: [q1, first], has_more: true, next_cursor: 2 },
    { items: [a1, thought, tool, q2, a2], has_more: false, next_cursor: 7 },
  ];
  await writeFile(file, JSON.stringify(pages));
  const [ref] = (await adapter.discoverLocal!([file])).sessions;
  const result = await adapter.readSession(ref);
  assert.equal(result.turns[0].steps[0].assistantText, '需要 12 本书。');
  assert.equal(result.turns[1].userText, '每桌再加 1 本呢？');
  assert.equal(result.droppedThinkingCount, 1);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/);
  await assert.rejects(validateOfficeExport(file, 'doubao-work'));
  for (const wrong of [
    { session_id: 'bogus' },
    { turn_id: 'bogus' },
    { seq_ids: [6, 6] },
    { seq_id: 1 },
    { raw: { ...a2.raw, method: 'session/prompt' } },
    { raw: thought.raw },
  ]) {
    await writeFile(
      file,
      JSON.stringify([pages[0], { ...pages[1], items: [a1, thought, tool, q2, { ...a2, ...wrong }] }]),
    );
    await assert.rejects(validateOfficeExport(file, 'qwen-work'));
  }
  await writeFile(file, JSON.stringify(pages[0]));
  await assert.rejects(validateOfficeExport(file, 'qwen-work'));
});

test('QwenWork rejects contradictory history cursors, replayed pages and mixed sequence ownership', async () => {
  const original = JSON.parse(await readFile(example('qwen-work-events.json'), 'utf8'));
  const [q1, a1, q2, a2] = original.items;
  const head = { items: [q1, a1], has_more: true, next_cursor: 2 };
  const tail = { items: [q2, a2], has_more: false, next_cursor: 4 };
  const empty = { items: [], has_more: false, next_cursor: 0 };
  assert.deepEqual(qwenWorkEvents([head, tail]), qwenWorkEvents([original]));
  assert.deepEqual(qwenWorkEvents([head, empty]), qwenWorkEvents([{ ...head, has_more: false }]));
  const hidden = { ...a1, id: 'hidden', sub_type: 'tool_call' };
  for (const pages of [
    [{ ...original, next_cursor: 3 }],
    [
      { ...tail, has_more: true, next_cursor: 3 },
      { ...head, has_more: false, next_cursor: 4 },
    ],
    [
      { ...tail, has_more: true },
      { ...head, has_more: false, next_cursor: 5 },
    ],
    [{ ...head, next_cursor: 3 }, tail],
    [head, { ...tail, items: [a1, q2, a2] }],
    [head, { ...tail, items: [hidden, q2, a2] }],
    [head, { ...tail, items: [{ ...hidden, seq_ids: [2, 3] }, q2, a2] }],
    [{ ...original, items: [q1, a1, hidden, q2, a2] }],
    [head, { ...tail, next_cursor: 2 }],
    [head, { ...empty, next_cursor: 3 }],
    [{ ...empty, has_more: true }, tail],
    [head],
    [empty],
  ])
    assert.throws(() => qwenWorkEvents(pages), { code: 'invalid' });
});

test('QwenWork filtering may skip leading and intermediate numbers across pages', async () => {
  const { items } = JSON.parse(await readFile(example('qwen-work-events.json'), 'utf8'));
  const [q1, a1, q2, a2] = items;
  // No request cursor is recorded. A single page starting at 3 cannot be
  // distinguished from a filtered history where 1 and 2 were never returned.
  const tail = { items: [q2, a2], has_more: false, next_cursor: 4 };
  assert.equal(qwenWorkEvents([tail]).rows.length, 2);
  const head = { items: [q1, a1], has_more: true, next_cursor: 2 };
  const after = {
    items: [
      { ...q2, seq_id: 10, seq_ids: [10] },
      { ...a2, seq_id: 13, seq_ids: [13, 16] },
    ],
    has_more: false,
    next_cursor: 13,
  };
  assert.deepEqual(qwenWorkEvents([head, after]), qwenWorkEvents([head, tail]));
});

test('host authorizes the exact selected file until removal, including a system path alias', async (t) => {
  const root = await fixture(t);
  const alias = join(root, 'alias');
  await symlink(root, alias, 'dir');
  const file = join(root, 'chat.txt'),
    path = join(alias, 'chat.txt');
  await writeFile(file, '用户：测试\n助手：PRIVATE_REPLY\n用户：继续\n助手：第二轮');
  const known = officeExportAdapters();
  t.mock.method(AdapterRegistry.prototype, 'list', () => known);
  const routes = new Map<string, Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const disposers: Array<() => void | Promise<void>> = [];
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
        list: async () => [],
        create: async () => {
          throw Error('Not part of preview');
        },
      },
      sessionPersistence: {
        create: async () => {
          throw Error('Not part of preview');
        },
        open: async () => {
          throw Error('Not part of preview');
        },
      },
      effect(fn) {
        const dispose = fn();
        if (dispose) disposers.push(dispose);
      },
    },
    { directory: join(root, 'host') },
  );
  t.after(async () => {
    for (const dispose of disposers) await dispose();
  });
  async function call(endpoint: string, body?: object, status = 200) {
    const url = new URL('http://local/api/session-importer/' + endpoint);
    const result = await routes
      .get(url.pathname)!
      .fetch(new Request(url, body && { method: 'POST', body: JSON.stringify(body) }));
    assert.equal(result.status, status);
    return result.json();
  }
  assert.deepEqual(
    (await call('source-options')).sources
      .filter((s: { mode: string }) => s.mode === 'office')
      .map((s: { agentId: string }) => s.agentId),
    officeIds,
  );
  for (const agentId of officeIds) {
    await call('custom-roots', { agentId, path: root }, 400);
    await call('custom-roots', { agentId, path });
    const repeat = await call('custom-roots', { agentId, path });
    assert.equal(repeat.customRoots.length, 1);
    const index = await call('local-index');
    assert.equal(index.total, 1);
    const [ref] = index.sessions;
    assert.equal(ref.sourcePath, path);
    assert.equal(ref.agentId, agentId);
    const preview = await call('preview', { ref });
    assert.equal(preview.manifest.coverage.observedTurns, 2);
    assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_REPLY/);
    await call('preview', { ref: { ...ref, sourcePath: file } }, 403);
    await call('custom-roots', { agentId, path, action: 'remove' });
    await call('preview', { ref }, 403);
    assert.equal((await call('local-index')).total, 0);
  }
  assert.match(await readFile(file, 'utf8'), /PRIVATE_REPLY/);
});

test('two-turn office histories survive a private local Git round trip with their original source', async (t) => {
  const root = await fixture(t);
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_ALLOW_PROTOCOL = 'file';
  process.env.HOME = process.env.USERPROFILE = process.env.XDG_CONFIG_HOME = root;
  const bare = join(root, 'office.git'),
    sender = join(root, 'sender'),
    receiver = join(root, 'receiver');
  await promisify(execFile)('git', ['init', '--bare', bare]);
  const { contract } = await initializeSessionRepository(bare, sender);
  const roots: Record<string, string[]> = {};
  const expected = new Map<string, unknown>();
  for (const adapter of registry.list()) {
    const native = adapter.id === 'qwen-work';
    const path = join(root, adapter.id + (native ? '.json' : '.md'));
    const original = await readFile(example(native ? 'qwen-work-events.json' : 'office-chat.md'), 'utf8');
    const answer = native ? '需要 12 本书。' : '分享环节一共需要 30 分钟。';
    await writeFile(path, original.replace(answer, answer + ' password=PRIVATE_EXAMPLE'));
    roots[adapter.id] = [path];
    const [ref] = (await adapter.discoverLocal!([path])).sessions;
    const session = await adapter.readSession(ref);
    expected.set(adapter.id, sanitizeSessionForRelay(session).document.session.turns);
  }
  const service = new MachineArchiveService(registry, new LocalSessionIndex(registry, () => roots), {
    getRelayConfig: () => ({ remoteUrl: bare, mirrorDir: sender, repositoryId: contract.repositoryId }),
    getMachine: () => ({ id: 'office-sender', name: 'sender' }),
  });
  const plan = await service.preview();
  assert.equal(plan.preview.length, officeIds.length);
  assert.ok(plan.preview.every((row) => row.redactedSecretsCount > 0));
  const published = await service.publish(plan.token);
  assert.equal(published.published, officeIds.length);
  assert.ok(published.pushed);
  assert.deepEqual((await service.preview()).preview, []);
  const clone = await ensureMirrorRepo(bare, receiver, true);
  assert.equal(clone.repositoryId, contract.repositoryId);
  const remote = new GitHubRepoAdapter();
  const groups = await remote.listWorkspaces([receiver]);
  assert.equal(groups.length, officeIds.length);
  for (const row of plan.preview)
    await t.test(row.agentId, async () => {
      const group = groups.find((x) => x.originalAgent === row.agentId);
      assert.ok(group);
      const [ref] = await remote.listSessions(group);
      assert.equal(ref.revisionHash, row.revisionHash);
      assert.equal(ref.sessionId, row.sessionId);
      const restored = await remote.readSession(ref);
      assert.equal(restored.sourceAgent, row.agentId);
      assert.equal(restored.turns.length, 2);
      assert.deepEqual(restored.turns, expected.get(row.agentId));
      const snapshot = await readFile(join(receiver, row.relativePath), 'utf8');
      assert.doesNotMatch(snapshot, /PRIVATE_EXAMPLE/);
      assert.ok(!snapshot.includes(root));
      const { header, events } = compileToDshV4(restored, {
        sessionId: 'imported-office-received',
        cwd: receiver,
        mode: 'full-fidelity',
        budget: { nativeMaxTokens: 2048 },
      });
      validateDshV4Events(header, events);
    });
});
