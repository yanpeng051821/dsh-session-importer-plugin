import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { LOCAL_AGENT_IDS } from '../src/adapters/local-agent-ids.ts';
import type { HostContext } from '../src/host.ts';
import type { ImportResult } from '../src/importer.ts';
import type {
  CanonicalSession,
  ExternalSessionRef,
  ExternalWorkspace,
  LocalIndexResponse,
} from '../src/ir/types.ts';
import type { MachineArchivePlan } from '../src/relay/archive-updates.ts';
import type { RelayCanonicalDocument } from '../src/relay/format.ts';

const agents = [
  'claude-code',
  'codex',
  'gemini-cli',
  'opencode',
  'workbuddy',
  'codebuddy',
  'kimi-cli',
  'kimi-work',
  'qwen-code',
  'qwenpaw',
  'trae',
  'traex',
  'qoder',
  'zcode',
  'stepcode',
  'qclaw',
  'mimocode',
  'iflow-cli',
  'gongfeng-copilot',
  'opencodereview',
] as const;

const timestamp = '2026-09-01T10:00:00Z';
const stamp = Date.parse(timestamp);
const uuid = '019fcf70-1111-7000-8000-000000000001';
const marker = 'fake-value-for-redaction';
const question = (agent: string) => agent + ' 的演示任务何时开始？';
const answer = (agent: string) => agent + ' 计划在周三下午三点开始。';
const text = (value: string) => ({ type: 'text', text: value });
const jsonl = (rows: readonly object[]) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n';

// Use the same project and reuse IDs across providers. Distinct conversations
// let us catch a cross-provider lookup even if both stores contain valid data.
async function seed(home: string, agent: (typeof agents)[number]) {
  const cwd = join(home, 'sample-project'),
    ask = question(agent),
    reply = answer(agent) + ' password=' + marker;
  const messages = [
    { role: 'user', content: ask },
    { role: 'assistant', content: reply },
  ];
  const put = async (relative: string, data: object) => {
    const path = join(home, relative);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, Array.isArray(data) ? jsonl(data) : JSON.stringify(data));
    return path;
  };
  const sqlite = async (relative: string, fill: (db: DatabaseSync) => void) => {
    const path = join(home, relative);
    await mkdir(dirname(path), { recursive: true });
    const db = new DatabaseSync(path);
    try {
      fill(db);
    } finally {
      db.close();
    }
    return path;
  };
  switch (agent) {
    case 'claude-code':
      return put(
        '.claude/projects/-sample-project/' + uuid + '.jsonl',
        messages.map((message, i) => ({
          type: message.role,
          uuid: 'm' + i,
          parentUuid: i ? 'm0' : null,
          timestamp,
          cwd,
          sessionId: uuid,
          message,
        })),
      );
    case 'gemini-cli':
      return put('.gemini/tmp/demo/chats/session-' + uuid + '.json', {
        sessionId: uuid,
        projectHash: 'demo',
        cwd,
        projectPath: cwd,
        startTime: timestamp,
        lastUpdated: timestamp,
        messages: messages.map(({ content }, i) => ({
          id: 'm' + i,
          timestamp,
          type: i ? 'gemini' : 'user',
          content,
        })),
      });
    case 'opencode':
      return sqlite('.local/share/opencode/opencode.db', (db) => {
        db.exec(`CREATE TABLE project(id TEXT PRIMARY KEY, worktree TEXT, name TEXT);
          CREATE TABLE session_v2(id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER,
            project_id TEXT, parent_id TEXT, time_archived INTEGER);
          CREATE TABLE session_message(id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);
          CREATE TABLE session_part(message_id TEXT, type TEXT, ordinal INTEGER, call_id TEXT, data TEXT)`);
        db.prepare("INSERT INTO project VALUES ('demo',?,'Demo')").run(cwd);
        db.prepare("INSERT INTO session_v2 VALUES (?,?,'Sample',?,?,'demo',NULL,NULL)").run(
          uuid,
          cwd,
          stamp,
          stamp + 1,
        );
        db.prepare("INSERT INTO session_message VALUES ('m0',?,'user',1,?,?)").run(
          uuid,
          stamp,
          JSON.stringify({ text: ask }),
        );
        db.prepare("INSERT INTO session_message VALUES ('m1',?,'assistant',2,?,'{}')").run(uuid, stamp + 1);
        db.prepare("INSERT INTO session_part VALUES ('m1','text',1,NULL,?)").run(JSON.stringify({ text: reply }));
      });
    case 'workbuddy':
    case 'codebuddy': {
      if (agent === 'workbuddy') {
        await sqlite('.workbuddy/workbuddy.db', (db) => {
          db.exec(`CREATE TABLE spaces(id TEXT, user_id TEXT, name TEXT, status TEXT, transport TEXT,
                deleted_at INTEGER, primary_folder_path TEXT);
            CREATE TABLE sessions(id TEXT, user_id TEXT, space_id TEXT, cwd TEXT, transport TEXT,
                deleted_at INTEGER, is_playground INTEGER, created_at INTEGER, updated_at INTEGER, title TEXT)`);
          db.prepare("INSERT INTO spaces VALUES ('demo','user','Demo','active','local',NULL,?)").run(cwd);
          db.prepare("INSERT INTO sessions VALUES (?,'user','demo',?,'local',NULL,0,?,?,'Sample')").run(
            uuid,
            cwd,
            stamp,
            stamp + 1,
          );
        });
      }
      return put(
        '.' + agent + '/projects/demo/' + uuid + '.jsonl',
        messages.map(({ role, content }, i) => ({
          type: 'message',
          sessionId: uuid,
          cwd,
          timestamp: stamp + i,
          role,
          content: [{ type: i ? 'output_text' : 'input_text', text: content }],
        })),
      );
    }
    case 'kimi-cli':
    case 'kimi-work': {
      const cli = agent === 'kimi-cli',
        id = cli ? 'session_' + uuid : 'conv-sample';
      const base = cli
        ? '.kimi-code/sessions'
        : '.config/kimi-desktop/daimon-share/daimon/runtime/kimi-code/home/sessions';
      const dir = join(base, 'wd_book_a01122334455', id);
      await put(join(dir, cli ? 'state.json' : 'session-meta/state.json'), {
        version: 2,
        id,
        cwd,
        title: 'Demo',
        createdAt: stamp,
        agents: { main: { type: 'main' } },
      });
      return put(join(dir, 'agents/main/wire.jsonl'), [
        { type: 'metadata', protocol_version: cli ? '1.5' : '1.4', created_at: stamp },
        { type: 'turn.prompt', turnId: 1, time: stamp, origin: { kind: 'user' }, input: [text(ask)] },
        {
          type: 'context.append_loop_event',
          time: stamp,
          event: { type: 'content.part', turnId: 1, part: text(reply) },
        },
      ]);
    }
    case 'qwen-code':
      return put(
        '.qwen/projects/demo/chats/' + uuid + '.jsonl',
        messages.map(({ role, content }, i) => ({
          type: role,
          sessionId: uuid,
          uuid: 'm' + i,
          parentUuid: i ? 'm0' : null,
          timestamp,
          cwd,
          message: { role: i ? 'model' : 'user', parts: [{ text: content }] },
        })),
      );
    case 'qwenpaw':
      return put('.qwenpaw/workspaces/demo/sessions/chat.json', {
        agent: {
          memory: {
            content: messages.map(({ role, content }) => [{ role, content: [text(content)], timestamp }, []]),
          },
        },
      });
    case 'trae':
      return sqlite('exports/database.db', (db) => {
        db.exec(`CREATE TABLE project (id INTEGER PRIMARY KEY, project_id TEXT, absolute_path TEXT);
          CREATE TABLE chat_session (session_id TEXT, project_id TEXT, session_title TEXT, created_at INTEGER, updated_at INTEGER, deleted_at INTEGER);
          CREATE TABLE history_v2 (id INTEGER, session_id TEXT, messages TEXT, created_at INTEGER)`);
        db.prepare("INSERT INTO project VALUES (1,'demo',?)").run(cwd);
        db.prepare("INSERT INTO chat_session VALUES (?,'demo','Sample',?,?,0)").run(uuid, stamp, stamp);
        db.prepare('INSERT INTO history_v2 VALUES (1,?,?,?)').run(
          uuid,
          JSON.stringify({ raw_messages: messages }),
          stamp,
        );
      });
    case 'codex':
    case 'traex': {
      const base = agent === 'codex' ? '.codex' : '.trae/cli';
      return put(base + '/sessions/2026/09/01/rollout-2026-09-01T10-00-00-' + uuid + '.jsonl', [
        { type: 'session_meta', timestamp, payload: { id: uuid, cwd, thread_name: 'Sample' } },
        ...messages.map(({ role, content }, i) => ({
          type: 'response_item',
          timestamp,
          payload: { type: 'message', role, content: [{ type: i ? 'output_text' : 'input_text', text: content }] },
        })),
      ]);
    }
    case 'qoder':
    case 'iflow-cli': {
      const base = agent === 'qoder' ? '.qoderwork' : '.iflow';
      return put(
        base + '/projects/demo/session-demo.jsonl',
        messages.map((message, i) => ({
          type: message.role,
          uuid: 'm' + i,
          parentUuid: i ? 'm0' : null,
          timestamp,
          cwd,
          sessionId: 'session-demo',
          version: '1.0.0',
          message,
        })),
      );
    }
    case 'zcode':
    case 'mimocode': {
      const z = agent === 'zcode';
      return sqlite(z ? '.zcode/cli/db/db.sqlite' : '.local/share/mimocode/mimocode.db', (db) => {
        if (z) {
          db.exec(`CREATE TABLE session(id TEXT PRIMARY KEY, project_id TEXT, workspace_id TEXT, directory TEXT,
              title TEXT, time_created INTEGER, time_updated INTEGER);
            CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, sequence INTEGER, data TEXT);
            CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, sequence INTEGER, data TEXT)`);
          db.prepare("INSERT INTO session VALUES (?,'demo','ws',?,'Sample',?,?)").run(uuid, cwd, stamp, stamp + 1);
        } else {
          db.exec(`CREATE TABLE project(id TEXT PRIMARY KEY, worktree TEXT, name TEXT);
            CREATE TABLE session(id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER,
                project_id TEXT, parent_id TEXT, time_archived INTEGER, revert TEXT, context_from TEXT);
            CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, agent_id TEXT, time_created INTEGER, data TEXT);
            CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT)`);
          db.prepare("INSERT INTO project VALUES ('demo',?,'Demo')").run(cwd);
          db.prepare("INSERT INTO session VALUES (?,?,'Sample',?,?,'demo',NULL,NULL,NULL,NULL)").run(
            uuid,
            cwd,
            stamp,
            stamp + 1,
          );
        }
        for (const [i, { role, content }] of messages.entries()) {
          const data = JSON.stringify({ role }),
            part = JSON.stringify(text(content));
          db.prepare('INSERT INTO message VALUES (?,?,?,?,?)').run(
            'm' + i,
            uuid,
            z ? stamp : 'main',
            z ? i : stamp + i,
            data,
          );
          if (z) db.prepare('INSERT INTO part VALUES (?,?,?,?,0,?)').run('p' + i, 'm' + i, uuid, stamp + i, part);
          else db.prepare('INSERT INTO part VALUES (?,?,?,?)').run('p' + i, 'm' + i, uuid, part);
        }
      });
    }
    case 'qclaw':
    case 'stepcode':
      return put(
        agent === 'qclaw'
          ? '.qclaw/agents/main/sessions/demo.jsonl'
          : '.stepcode/agent/sessions/--demo--/demo.jsonl',
        [
          { type: 'session', id: 'demo', version: 3, timestamp, cwd },
          ...messages.map(({ role, content }, i) => ({
            type: 'message',
            id: 'm' + i,
            parentId: i ? 'm0' : null,
            timestamp,
            message: { role, content: [text(content)], timestamp: stamp + i },
          })),
        ],
      );
    case 'gongfeng-copilot': {
      const workspace = '.config/Code/User/workspaceStorage/demo',
        chat = workspace + '/gongfeng.gongfeng-copilot/gongfeng-chat';
      await put(workspace + '/workspace.json', { folder: pathToFileURL(cwd).href });
      await put(chat + '/chat_history_list.json', [{ conversationId: 'demo', sessionName: 'Sample' }]);
      return put(chat + '/demo.json', { sessionId: 'demo', messages });
    }
    case 'opencodereview': {
      const task = { sessionId: 'demo', taskType: 'main_task', filePath: 'demo.ts' };
      return put('.opencodereview/sessions/project/demo.jsonl', [
        { type: 'session_start', sessionId: 'demo', timestamp, cwd, reviewMode: 'commit', diffCommit: 'aabbccd' },
        {
          ...task,
          type: 'llm_request',
          request_no: 1,
          messages: [
            {
              role: 'user',
              content:
                '<user_task>\n### Requirement Background (Optional)\n' +
                ask +
                '\n### Review Checklist\n</user_task>',
            },
          ],
        },
        { ...task, type: 'llm_response', content: reply },
      ]);
    }
  }
}

type Route = Parameters<HostContext['connection']['fetch']['register']>[0];

// Keep the real route handlers, SQLite ledger, adapters and v4 compiler. The
// only stand-ins for the desktop host are the workspace and a JSONL file store.
async function startHost(home: string, cleanup: (() => void | Promise<void>)[]) {
  const { apply } = await import('../src/host.ts');
  const routes = new Map<string, Route>();
  const workspace = join(home, 'destination'),
    sessionIds: string[] = [];
  const log = (id: string) => join(workspace, id, 'session.v4.jsonl');
  await mkdir(workspace);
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
            title: 'Test',
            path: workspace,
            sessionIds,
            async attachSession(id) {
              sessionIds.push(id);
            },
          },
        ],
        async create() {
          throw new Error('Unexpected workspace');
        },
      },
      sessionPersistence: {
        async create(header) {
          const file = log(header.id);
          await mkdir(dirname(file));
          await writeFile(file, jsonl([{ type: 'session', ...header }]));
          return {
            append: (events) => appendFile(file, jsonl(events)),
            async flush() {},
            async close() {},
          };
        },
        async open(id) {
          return {
            async read() {
              const [first, ...events] = (await readFile(log(id), 'utf8'))
                .trim()
                .split('\n')
                .map((line) => JSON.parse(line));
              const { type, ...header } = first;
              assert.equal(type, 'session');
              return { header, events };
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
  async function request(path: string, payload?: object) {
    const url = new URL('http://local/api/session-importer/' + path);
    const route = routes.get(url.pathname);
    assert.ok(route);
    const response = await route.fetch(
      new Request(url, payload && { method: 'POST', body: JSON.stringify(payload) }),
    );
    const result = await response.json();
    assert.equal(response.status, 200, path + ' ' + result?.error?.message);
    return result;
  }
  return { request, sessionIds, workspace, log };
}

function checkConversation(restored: CanonicalSession, agent: string) {
  assert.equal(restored.turns.length, 1);
  const turn = restored.turns[0]!;
  assert.ok(turn.userText.endsWith(question(agent)), turn.userText);
  assert.deepEqual(turn.steps.map((s) => s.assistantText).filter(Boolean), [
    answer(agent) + ' password=[REDACTED]',
  ]);
}

async function checkImport(host: Awaited<ReturnType<typeof startHost>>, ref: ExternalSessionRef, agent: string) {
  const { request, sessionIds, workspace, log } = host;
  const { DeepSeekHarnessAdapter } = await import('../src/adapters/deepseek-harness.ts');
  const preview = await request('preview', { ref });
  assert.equal(preview.session.sourceAgent, agent);
  assert.equal(preview.manifest.coverage.observedTurns, 1);
  assert.ok(!JSON.stringify(preview).includes(answer(agent)));
  assert.ok(!JSON.stringify(preview).includes(marker));
  const payload = {
    ref,
    target: { kind: 'existing-workspace', workspaceId: 'target' },
    expectedSourceHash: preview.session.sourceHash,
    expectedActiveContext: preview.manifest.activeContext,
  };
  const result: ImportResult = await request('import', payload);
  assert.equal(result.status, 'imported');
  assert.equal(result.workspacePath, workspace);
  assert.match(result.dshSessionId, /^imported-/);
  assert.equal(sessionIds.at(-1), result.dshSessionId);

  // Reopen using the released DSH format catalog and Session.fromRestore.
  const restored = await new DeepSeekHarnessAdapter().readSession({
    agentId: 'deepseek-harness',
    sourcePath: log(result.dshSessionId),
    sessionId: result.dshSessionId,
    workspacePath: workspace,
  });
  checkConversation(restored, agent);
  assert.ok(!(await readFile(log(result.dshSessionId), 'utf8')).includes(marker));
  assert.equal(result.record.sourceAgent, agent);
  assert.equal(result.record.sourceSessionId, ref.sessionId);
  const again = await request('import', payload);
  assert.equal(again.status, 'skipped');
  assert.equal(again.dshSessionId, result.dshSessionId);
  return result;
}

test('short sessions reach DSH via the local catalog and a second Git mirror', async (t) => {
  assert.deepEqual([...agents].sort(), [...LOCAL_AGENT_IDS].sort());
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-short-')));
  const home = join(root, 'sender'),
    receiver = join(root, 'receiver');
  await mkdir(home);
  await mkdir(receiver);
  const cleanup: (() => void | Promise<void>)[] = [];
  // Use neither the developer's home nor any per-agent environment overrides.
  const saved = { ...process.env };
  t.after(async () => {
    try {
      for (const dispose of cleanup.reverse()) await dispose();
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
      await rm(root, { recursive: true, force: true });
    }
  });
  for (const k of Object.keys(process.env))
    if (!['PATH', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR'].includes(k)) delete process.env[k];
  process.env.HOME = process.env.USERPROFILE = home;
  assert.equal(homedir(), home);
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_ALLOW_PROTOCOL = 'file';
  await mkdir(join(home, 'sample-project'));
  const sources = new Map<string, string>();
  for (const agent of agents) sources.set(agent, await seed(home, agent));
  const sender = await startHost(home, cleanup);
  const { request, sessionIds } = sender;
  // A plaintext TRAE export requires explicit user selection.
  await request('custom-roots', { agentId: 'trae', path: sources.get('trae') });
  const catalog: LocalIndexResponse = await request('local-index?directory=1&children=roots');
  for (const agent of agents)
    await t.test(agent, async () => {
      const provider = catalog.providers.find((p) => p.agentId === agent);
      assert.ok(provider, agent + ' missing from default catalog');
      assert.equal(provider.sessionCount, 1, provider.warning);
      const path = sources.get(agent)!;
      const before = await readFile(path);
      assert.ok(before.includes(marker));
      const search = 'local-index?agent=' + agent + '&projectPage=1&children=roots';
      const byProject: LocalIndexResponse = await request(search);
      assert.equal(byProject.projects.length, 1);
      const project = byProject.projects[0]!;
      assert.equal(project.agentId, agent);
      assert.equal(project.sessionCount, 1);
      const page: LocalIndexResponse = await request(
        search + '&projectId=' + encodeURIComponent(project.id) + '&pageSize=1',
      );
      assert.equal(page.total, 1);
      const ref = page.sessions[0]!;
      assert.equal(ref.sourcePath, path);
      assert.ok(ref.bodyAvailable);
      const match: LocalIndexResponse = await request(search + '&q=' + encodeURIComponent(ref.sessionId));
      assert.equal(match.sessions[0]?.sourcePath, path);
      assert.equal((await request(search + '&q=unknown-agent-no-match')).total, 0);

      const result = await checkImport(sender, ref, agent);
      assert.equal((await request(search)).sessions[0].importedDshSessionId, result.dshSessionId);
      assert.deepEqual(await readFile(path), before);
    });
  assert.equal(new Set(sessionIds).size, agents.length);
  assert.equal(sessionIds.length, agents.length);

  // The only remote is a disposable bare repository. Use independent host
  // databases, working trees and DSH stores to catch accidental local reads.
  const { IndexDb } = await import('../src/index-db.ts');
  const { initializeSessionRepository, ensureMirrorRepo } = await import('../src/relay/git-ops.ts');
  const bare = join(root, 'archive.git'),
    from = join(home, 'mirror'),
    to = join(receiver, 'mirror');
  await promisify(execFile)('git', ['init', '--bare', bare]);
  const { contract } = await initializeSessionRepository(bare, from);
  function configure(directory: string, mirrorDir: string, machine: string) {
    const db = new IndexDb(join(directory, 'host', 'index.sqlite'));
    try {
      db.setMachineName(machine);
      db.saveRelayConfig({
        remoteUrl: bare,
        mirrorDir,
        repositoryId: contract.repositoryId,
        declaredAt: contract.createdAt,
      });
    } finally {
      db.close();
    }
  }
  configure(home, from, 'sender');
  const plan: MachineArchivePlan = await request('archive/preview', { agents });
  assert.deepEqual(plan.preview.map((p) => p.agentId).sort(), [...agents].sort());
  assert.ok(plan.preview.every((p) => p.state === 'new' && p.redactedSecretsCount > 0));
  const published = await request('archive/publish', { confirmationToken: plan.token });
  assert.ok(published.pushed && published.commitSha);
  assert.equal(published.skipped, 0);
  assert.equal(published.published, agents.length);
  assert.deepEqual((await request('archive/preview', { agents })).preview, []);

  process.env.HOME = process.env.USERPROFILE = receiver;
  assert.equal(homedir(), receiver);
  const cloned = await ensureMirrorRepo(bare, to, true);
  assert.ok(cloned.cloned);
  assert.equal(cloned.repositoryId, contract.repositoryId);
  const remote = await startHost(receiver, cleanup);
  configure(receiver, to, 'receiver');
  const list: ExternalWorkspace[] = (await remote.request('workspaces?agent=github-relay')).workspaces;
  assert.equal(list.length, agents.length);
  for (const snapshot of plan.preview)
    await t.test('Git → DSH · ' + snapshot.agentId, async () => {
      const revision = join(to, snapshot.relativePath);
      const raw = await readFile(revision, 'utf8');
      assert.ok(!raw.includes(marker));
      const document: RelayCanonicalDocument = JSON.parse(raw);
      assert.equal(document.session.sourceAgent, snapshot.agentId);
      assert.equal(document.session.sourceSessionId, snapshot.sessionId);
      checkConversation(document.session, snapshot.agentId);

      const project = list.find((w) => w.originalAgent === snapshot.agentId);
      assert.ok(project);
      assert.equal(project.machine, 'sender');
      const page = await remote.request(
        'sessions?agent=github-relay&workspaceId=' + encodeURIComponent(project.id),
      );
      assert.equal(page.total, 1);
      const ref = page.sessions[0];
      assert.equal(ref.lineage.originAgent, snapshot.agentId);
      assert.equal(ref.revisionHash, snapshot.revisionHash);
      assert.equal(ref.sessionId, snapshot.sessionId);
      assert.equal(ref.sourcePath, join(dirname(revision), '..', 'head.json'));
      const { record } = await checkImport(remote, ref, snapshot.agentId);
      assert.equal(record.repositoryId, contract.repositoryId);
      assert.equal(record.commitSha, published.commitSha);
      assert.equal(record.lineageId, ref.lineage.id);
    });
  assert.equal(new Set(remote.sessionIds).size, agents.length);
  assert.equal(remote.sessionIds.length, agents.length);
});
