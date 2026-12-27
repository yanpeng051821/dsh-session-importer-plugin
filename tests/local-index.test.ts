import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { OpenCodeAdapter } from '../src/adapters/opencode.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { sourceIssue } from '../src/client/local-workbench-format.ts';
import { LocalSessionIndex } from '../src/local-index.ts';
import { openReadOnly } from '../src/adapters/sqlite-utils.ts';
import { apply, type HostContext } from '../src/host.ts';
import { localProject, searchText } from '../src/adapters/local-project.ts';
import type { DiscoveredSession, LocalProject, SessionRelation } from '../src/ir/types.ts';
import { GeminiCliAdapter } from '../src/adapters/gemini-cli.ts';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import { CursorAdapter } from '../src/adapters/cursor.ts';
import { WorkBuddyAdapter } from '../src/adapters/workbuddy.ts';
import { IndexDb } from '../src/index-db.ts';
import { SessionImporterService } from '../src/importer.ts';

test('Claude and Codex keep short metadata-only logs visible without offering an empty import', async t => {
  const root = await mkdtemp(join(tmpdir(), 'index-public-body-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const claude = join(root, 'projects'), project = join(claude, '-fixture');
  const codex = join(root, 'sessions');
  await mkdir(project, { recursive: true });
  await mkdir(codex, { recursive: true });
  const jsonl = (...rows: object[]) => rows.map(row => JSON.stringify(row)).join('\n');
  const claudeUser = (sessionId: string, content: unknown) => ({ type: 'user', sessionId, message: { content } });
  const local = claudeUser('claude-empty', '<local-command-stdout>Local help</local-command-stdout>');
  await writeFile(join(project, 'claude-empty.jsonl'), jsonl(local,
    claudeUser('claude-empty', [{ type: 'tool_result', tool_use_id: 'unmatched', content: 'Result only' }])));
  await writeFile(join(project, 'claude-late.jsonl'), jsonl(
    ...Array.from({ length: 40 }, () => ({ type: 'file-history-snapshot' })), claudeUser('claude-late', 'Actual request')));
  const header = (id: string) => ({ type: 'session_meta', payload: { id } });
  const legacy = { type: 'event_msg', payload: { type: 'user_message', message: 'Legacy request' } };
  await writeFile(join(codex, 'empty.jsonl.zst'), zstdCompressSync(jsonl(header('codex-empty'),
    { type: 'response_item', payload: { type: 'reasoning', content: 'Reasoning only' } })));
  await writeFile(join(codex, 'prefixed.jsonl'), jsonl(header('ancestor'), legacy, header('codex-prefixed')));
  await writeFile(join(codex, 'visible.jsonl'), jsonl(header('codex-visible'), legacy));
  await writeFile(join(codex, 'late.jsonl'), jsonl(header('codex-late'),
    { type: 'turn_context', payload: { extra: 'x'.repeat(560 * 1024) } }, legacy));

  const c = new ClaudeCodeAdapter(), x = new CodexAdapter();
  const { sessions: claudeRows } = await c.discoverLocal([claude]);
  const { sessions: codexRows } = await x.discoverLocal([codex]);
  const available = (rows: { sessionId: string; bodyAvailable: boolean }[]) =>
    Object.fromEntries(rows.map(row => [row.sessionId, row.bodyAvailable]));
  assert.deepEqual(available(claudeRows), { 'claude-empty': false, 'claude-late': true });
  assert.deepEqual(available(codexRows), { 'codex-empty': false, 'codex-prefixed': false, 'codex-visible': true, 'codex-late': true });
  for (const row of codexRows.filter(row => row.bodyAvailable)) {
    assert.equal((await x.readSession(row)).turns[0]?.userText, 'Legacy request');
  }
});

test('opening live and checkpointed WAL sources sees committed rows and leaves native sidecars unchanged', async t => {
  const root = await mkdtemp(join(tmpdir(), 'index-wal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'native #?.sqlite');
  const writer = new DatabaseSync(path);
  writer.exec('PRAGMA journal_mode=WAL; CREATE TABLE threads(id); INSERT INTO threads VALUES (1)');
  async function check() {
    const snapshot = async () => Promise.all((await readdir(root)).sort().map(async name => [name, await readFile(join(root, name))]));
    const before = await snapshot();
    const reader = openReadOnly(path);
    try { assert.equal(reader.prepare('SELECT count(*) AS n FROM threads').get()!.n, 1); }
    finally { reader.close(); }
    assert.deepEqual(await snapshot(), before);
  }
  try { await check(); } finally { writer.close(); }
  await check();
});

test('Codex unions both homes, archives and custom rollouts without inventing native membership or a body', async t => {
  const root = await mkdtemp(join(tmpdir(), 'index-codex-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const homes = [join(root, '.codex'), join(root, '.tcodex')];
  for (const home of homes) await mkdir(join(home, 'sessions'), { recursive: true });
  const path = join(homes[0]!, 'state_5.sqlite');
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE projects(id TEXT, name TEXT);
    CREATE TABLE project_roots(project_id TEXT, position INTEGER, path TEXT);
    CREATE TABLE threads(id TEXT, project_id TEXT, cwd TEXT, rollout_path TEXT, name TEXT, updated_at INTEGER, archived INTEGER);
    CREATE TABLE thread_spawn_edges(parent_thread_id TEXT, child_thread_id TEXT);
    INSERT INTO projects VALUES ('p','Native label');
    INSERT INTO project_roots VALUES ('p',1,'/second'),('p',0,'/project');
    INSERT INTO threads VALUES ('one','p','/different/cwd','sessions/moved.jsonl','Renamed',10,1),
      ('two',NULL,'/project','sessions/missing.jsonl','Metadata only',12,0);
    INSERT INTO thread_spawn_edges VALUES ('one','two')`);
  db.close();
  const body = (id: string, cwd?: string) => JSON.stringify({type:'session_meta',payload:{id,cwd}}) + '\n';
  await mkdir(join(homes[1]!, 'archived_sessions'));
  const moved = join(homes[1]!, 'archived_sessions/elsewhere.jsonl');
  await writeFile(moved, body('one', '/from-file'));
  await writeFile(join(homes[1]!, 'sessions/third.jsonl'), body('three', '/third'));
  await writeFile(join(homes[0]!, 'history.jsonl'), body('not-a-session'));
  const custom = join(root, 'export');
  await mkdir(custom);
  await writeFile(join(custom, 'custom.jsonl'), body('four'));
  const before = await readFile(path);
  const adapter = new CodexAdapter();
  const result = await adapter.discoverLocal([...homes, custom, join(homes[1]!, 'archived_sessions')]);
  const byId = new Map(result.sessions.map(s => [s.sessionId, s]));
  assert.equal(result.sessions.length, 5);
  const one = result.sessions.find(s => s.sessionId === 'one' && s.sourceProfile === homes[0])!;
  assert.equal(one.project?.displayName, 'Native label');
  assert.deepEqual(one.project?.roots, ['/project','/second']);
  assert.equal(one.projectSource, 'native');
  assert.equal(one.workspacePath, '/different/cwd');
  assert.equal(one.sourcePath, '');
  assert.equal(one.title, 'Renamed');
  assert.equal(one.segmentCount, 0);
  assert.equal(one.archived, true);
  assert.equal(one.bodyAvailable, false);
  const copy = result.sessions.find(s => s.sourcePath === moved)!;
  assert.equal(copy.sessionId,'one');
  assert.equal(copy.segmentCount,1);
  assert.equal(copy.bodyAvailable,false, 'a moved transcript with only a header is still metadata-only');
  assert.equal(copy.projectSource,'cwd');
  const two = byId.get('two')!;
  assert.equal(two.bodyAvailable, false);
  assert.equal(two.sourcePath, '');
  assert.equal(two.workspacePath, '/project');
  assert.equal(two.projectSource, 'unassigned');
  assert.equal(two.parentSessionId, 'one');
  assert.equal(two.rootSessionId, 'one');
  assert.equal(two.relation, 'subagent');
  assert.equal(byId.get('three')?.projectSource, 'cwd');
  assert.equal(byId.get('four')?.projectSource, 'unassigned');
  assert.deepEqual(await readFile(path), before);
  assert.deepEqual((await readdir(homes[0]!)).sort(), ['history.jsonl','sessions','state_5.sqlite']);
});

test('OpenCode non-global project IDs stay distinct at the same cwd, global falls back to directory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'index-open-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'opencode.db');
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE project(id TEXT, name TEXT, worktree TEXT);
    CREATE TABLE session(id TEXT, project_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message(id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part(id TEXT, message_id TEXT, time_created INTEGER, data TEXT);
    INSERT INTO project VALUES ('a','Alpha','/root'),('b','Beta','/root'),('global',NULL,'/');
    INSERT INTO session VALUES ('1','a','/same','One',1,2),('2','b','/same','Two',1,2),
      ('3','global','/same','Three',1,2);
    INSERT INTO message VALUES ('m','1',1,'{"role":"user"}');
    INSERT INTO part VALUES ('p','m',1,'{"type":"text","text":"Question"}')`);
  db.close();
  const rows = (await new OpenCodeAdapter().discoverLocal([path])).sessions;
  const [a,b,c] = rows.sort((x,y) => x.sessionId.localeCompare(y.sessionId));
  assert.equal(a!.project?.displayName, 'Alpha');
  assert.notEqual(a!.project?.id, b!.project?.id);
  assert.equal(a!.project?.path, '/root');
  assert.equal(a!.workspacePath, '/same');
  assert.equal(a!.bodyAvailable, true);
  assert.equal(b!.bodyAvailable, false);
  assert.equal(c!.projectSource, 'cwd');
});

test('discovered Codex ref reads continuations across roots once and rejects a reused rollout path', async t => {
  const home = await mkdtemp(join(tmpdir(),'index-cont-'));
  t.after(() => rm(home,{recursive:true,force:true}));
  const active = join(home,'sessions'), archive = join(home,'archived_sessions');
  for (const dir of [active,archive]) await mkdir(dir);
  const first = 'rollout-2026-01-01T10-00-00-one.jsonl';
  const second = 'rollout-2026-01-02T10-00-00-one.jsonl';
  for (const [dir,name,day] of [[active,first,'01'],[archive,first,'01'],[archive,second,'02']]) {
    await writeFile(join(dir!,name!), [
      {type:'session_meta',timestamp:`2026-01-${day}T10:00:00Z`,payload:{id:'one'}},
      {type:'event_msg',payload:{type:'user_message',message:`part-${day}`}}
    ].map(r => JSON.stringify(r)).join('\n'));
  }
  const db = new DatabaseSync(join(home,'state_5.sqlite'));
  db.exec('CREATE TABLE threads(id TEXT, rollout_path TEXT)');
  db.prepare('INSERT INTO threads VALUES (?,?)').run('wrong',join(active,first));
  db.close();
  const adapter = new CodexAdapter(), result = await adapter.discoverLocal([home]);
  const good = result.sessions.find(s => s.sessionId === 'one')!;
  assert.equal(result.sessions.find(s => s.sessionId === 'wrong')!.bodyAvailable,false);
  assert.equal(good.segmentCount,2);
  assert.deepEqual((await adapter.readSession(good)).turns.map(t => t.userText),['part-01','part-02']);
  const ref = {agentId:'codex',sessionId:'one',sourcePath:good.sourcePath};
  const cold = await new CodexAdapter().readSession(ref);
  assert.deepEqual(cold.turns.map(t => t.userText),['part-01','part-02']);
  const other = await mkdtemp(join(tmpdir(),'index-profile-'));
  t.after(() => rm(other,{recursive:true,force:true}));
  await mkdir(join(other,'sessions'));
  await writeFile(join(other,'sessions/custom.jsonl'),JSON.stringify({type:'session_meta',payload:{id:'one'}})+'\n'+
    JSON.stringify({type:'event_msg',payload:{type:'user_message',message:'other-profile'}}));
  const rows = (await adapter.discoverLocal([home,other])).sessions.filter(s => s.sessionId === 'one');
  assert.equal(rows.length,2);
  const original = rows.find(s => s.sourcePath === good.sourcePath)!;
  assert.equal(original.segmentCount,2);
  assert.equal((await adapter.readSession(original)).sourceHash,cold.sourceHash);
  assert.deepEqual((await adapter.readSession(rows.find(s => s !== original)!)).turns.map(t => t.userText),['other-profile']);
  const index = new IndexDb(join(home,'ledger.sqlite'));
  t.after(() => index.close());
  const service = new SessionImporterService(new AdapterRegistry([adapter]),index,{
    workspaceRegistry:{list:async () => [],create:async () => { throw Error('unexpected creation'); }},
    sessionPersistence:{create:async () => { throw Error('unexpected write'); },open:async () => { throw Error(); }}});
  const preview = await service.preview({ref:original,mode:'full-fidelity'});
  assert.equal(preview.session.sourceHash,cold.sourceHash);
  assert.equal(preview.manifest.totalTurns,2);
  assert.equal((await new CodexAdapter().readSession(original)).sourceHash,cold.sourceHash);
  assert.ok(original.sourceSetId);
  await assert.rejects(adapter.readSession({...original,sourceSetId:'stale'}),/source set changed/);
  await writeFile(join(active,first), [
    {type:'session_meta',timestamp:'2026-01-01T10:00:00Z',payload:{id:'one'}},
    {type:'event_msg',payload:{type:'user_message',message:'edited prefix'}}
  ].map(r => JSON.stringify(r)).join('\n'));
  // The copy chosen at discovery is the only copy imported and hashed.
  await writeFile(join(archive,first),await readFile(join(active,first)));
  const changed = await adapter.readSession(original);
  assert.notEqual(changed.sourceHash,cold.sourceHash);
  assert.deepEqual(changed.turns.map(t => t.userText),['edited prefix','part-02']);
});

test('Codex legacy membership fills null/absent SQLite assignments but never overrides an explicit project or projectless marker', async t => {
  const home = await mkdtemp(join(tmpdir(),'legacy-projects-'));
  t.after(() => rm(home,{recursive:true,force:true}));
  await mkdir(join(home,'sessions'));
  const db = new DatabaseSync(join(home,'state_5.sqlite'));
  db.exec(`CREATE TABLE threads(id TEXT, project_id TEXT, cwd TEXT);
    CREATE TABLE projects(id TEXT, name TEXT);
    INSERT INTO projects VALUES ('modern',''),('other','Other');
    INSERT INTO threads VALUES ('assigned',NULL,'/other/cwd'),('ordered',NULL,NULL),('override','other',NULL),
      ('excluded',NULL,'/research'),('remote',NULL,NULL)`);
  db.close();
  await writeFile(join(home,'sessions/file.jsonl'),JSON.stringify({type:'session_meta',payload:{id:'file-only'}}));
  await writeFile(join(home,'.codex-global-state.json'),JSON.stringify({
    'local-projects':{old:{id:'old',name:'【研究】AI',rootPaths:['/research']},empty:{id:'empty',name:'Empty'}},
    'thread-project-assignments':{assigned:{projectId:'old',projectKind:'local'},override:{projectId:'old',projectKind:'local'},
      excluded:{projectId:'old',projectKind:'local'},remote:{projectId:'old',projectKind:'cloud'},'file-only':{projectId:'old',projectKind:'local'}},
    'sidebar-project-thread-orders':{old:['ordered','excluded','stale']},
    'projectless-thread-ids':['excluded'],
    'project-appearances':{empty:{name:'Renamed empty'}},
    'app-server-project-id-by-legacy-project-id-by-host':{['local:'+home]:{old:'modern'}},
    ignored:{sensitive:'MUST_NOT_ESCAPE'}
  }));
  const result = await new CodexAdapter().discoverLocal([home]);
  const rows = new Map(result.sessions.map(s => [s.sessionId,s]));
  for (const id of ['assigned','ordered','file-only']) {
    const row = rows.get(id)!;
    assert.equal(row.project?.displayName,'【研究】AI');
    assert.equal(row.project?.path,'/research');
    assert.equal(row.projectSource,'native');
  }
  assert.equal(rows.get('assigned')!.workspacePath,'/other/cwd');
  assert.equal(rows.get('override')!.project?.displayName,'Other');
  assert.equal(rows.get('excluded')!.projectSource,'unassigned');
  assert.equal(rows.get('remote')!.projectSource,'unassigned');
  assert.equal(rows.has('stale'),false);
  assert.equal(result.projects?.length,3);
  assert.ok(result.projects?.some(p => p.displayName === 'Renamed empty'));
  assert.ok(!JSON.stringify(result).includes('MUST_NOT_ESCAPE'));
  assert.ok(searchText('【研究】AI').includes(searchText('研究 AI')));
});

test('directory counts follow child visibility globally and summary avoids returning session rows', async t => {
  const codex = new CodexAdapter(), claude = new ClaudeCodeAdapter();
  const registry = new AdapterRegistry([codex, claude]);
  const active = localProject(codex.id, 'native', 'primary', null);
  const nested = localProject(codex.id, 'native', 'children', null);
  const empty = localProject(codex.id, 'native', 'empty', null);
  const other = localProject(claude.id, 'cwd', '/demo', '/demo');
  const row = (sessionId: string, project?: LocalProject, relation?: SessionRelation): DiscoveredSession => ({
    agentId: project?.agentId ?? codex.id, sessionId, title: 'Demo ' + sessionId, relation,
    project, projectSource: project?.projectSource ?? 'unassigned', sourcePath: '/demo/' + sessionId,
    createdAt: 0, updatedAt: 1, sizeBytes: 10, bodyAvailable: true, archived: false,
  });
  let scans = 0;
  for (const adapter of [codex, claude]) {
    t.mock.method(adapter, 'detect', async () => ({
      agentId: adapter.id, displayName: adapter.displayName, vendor: adapter.vendor,
      storageKind: adapter.storageKind, detected: true, roots: [],
    }));
    t.mock.method(adapter, 'discoverLocal', async () => {
      scans++;
      return adapter === codex ? {
        projects: [empty, active, nested],
        sessions: [row('alpha', active), row('beta', active, 'fork'), row('sub', active, 'subagent'),
          row('nested', nested, 'child'), row('free')],
      } : { sessions: [row('gamma', other), row('delta', other, 'revert')] };
    });
  }
  const index = new LocalSessionIndex(registry, () => ({}));
  const query = (params: string) => index.query(new URLSearchParams(params));
  const before = await query('children=roots');
  const opts = 'directory=1&children=roots';
  const visible = await query(opts);
  const counts = (result: typeof visible) => result.providers.map(p => [p.agentId, p.sessionCount, p.workspaceCount]);
  assert.equal(visible.total, 5);
  assert.deepEqual(visible.projects.filter(p => p.sessionCount).map(p => p.id),
    [...new Set(visible.sessions.map(s => s.projectId))], 'active projects follow their most recent visible session');
  assert.deepEqual(counts(visible), [[claude.id, 2, 1], [codex.id, 3, 1]]);
  const byId = new Map(visible.projects.map(p => [p.id, p.sessionCount]));
  assert.deepEqual([byId.get(active.id), byId.get(nested.id), byId.get(empty.id), byId.get(other.id)], [2, 0, 0, 2]);
  assert.equal(visible.projects.find(p => p.projectSource === 'unassigned')?.sessionCount, 1);
  const narrow = opts + '&agent=codex&projectId=' + encodeURIComponent(active.id) + '&q=beta&pageSize=1';
  const filtered = await query(narrow);
  assert.equal(filtered.total, 1);
  assert.equal(filtered.sessions[0]?.sessionId, 'beta');
  assert.deepEqual(filtered.providers, visible.providers);
  assert.deepEqual(filtered.projects, visible.projects);
  assert.deepEqual(await query(narrow + '&summary=1'), { ...filtered, sessions: [] });
  assert.deepEqual(await query('summary=1&children=roots'), { ...before, sessions: [] });
  const all = await query('directory=1&children=all&pageSize=1&page=2');
  assert.equal(all.total, 7);
  assert.equal(all.sessions.length, 1);
  assert.deepEqual(counts(all), [[claude.id, 2, 1], [codex.id, 5, 2]]);
  assert.equal(all.projects.find(p => p.id === nested.id)?.sessionCount, 1);
  assert.deepEqual(counts(before), [[claude.id, 2, 1], [codex.id, 5, 4]]);
  assert.deepEqual(await query('children=roots'), before);
  assert.equal(scans, 2);
});

test('project pages follow activity and expanded folders independently of session pagination', async t => {
  const codex = new CodexAdapter(), claude = new ClaudeCodeAdapter();
  const folders = Array.from({ length: 11 }, (_, i) => {
    const path = '/fixture/p' + i + '/demo';
    return { ...localProject(codex.id, 'native', String(i), path), roots: [path, path + '-extra'] };
  });
  const empty = localProject(codex.id, 'native', 'empty', null);
  const child = localProject(codex.id, 'native', 'child', null);
  const other = localProject(claude.id, 'cwd', '/other', '/other');
  const row = (id: string, updatedAt: number, project?: LocalProject, relation?: SessionRelation): DiscoveredSession => ({
    agentId: project?.agentId ?? codex.id, sessionId: id, title: 'Sample ' + id, sourcePath: '/fixture/' + id,
    createdAt: 0, updatedAt, sizeBytes: 10, bodyAvailable: true, archived: false, relation, project,
    projectSource: project?.projectSource ?? 'unassigned',
  });
  const anchor = folders[10];
  let rows = folders.map((p,i) => row('row-' + i, 90 - i, p));
  rows.push(row('second',79,anchor), row('free',1), row('hidden',101,child,'subagent'));
  for (const adapter of [codex, claude]) {
    t.mock.method(adapter, 'detect', async () => ({
      agentId: adapter.id, displayName: adapter.displayName, vendor: adapter.vendor,
      storageKind: adapter.storageKind, detected: true, roots: [],
    }));
    t.mock.method(adapter, 'discoverLocal', async () => adapter === codex
      ? { projects: [...folders, child, empty], sessions: rows } : { sessions: [row('claude',100,other)] });
  }
  const index = new LocalSessionIndex(new AdapterRegistry([codex, claude]), () => ({}));
  const query = (params: string) => index.query(new URLSearchParams('directory=1&children=roots&' + params));
  const home = await query('summary=1&projectPage=1');
  assert.deepEqual(home.projects, []);
  assert.deepEqual(home.sessions, []);
  assert.equal(home.projectTotal, 0);
  assert.equal(home.total,14);
  assert.equal(home.providers.find(p => p.agentId === codex.id)?.workspaceCount, 11);
  const first = await query('agent=codex&summary=1&projectPage=1');
  assert.deepEqual([first.projectPage,first.projectPageSize,first.projectTotal], [1,10,12]);
  assert.deepEqual(first.projects.map(p => p.id), folders.slice(0,10).map(p => p.id));
  const last = await query('agent=codex&summary=1&projectPage=99');
  assert.equal(last.projectPage,2);
  assert.deepEqual(last.projects.map(p => [p.displayName,p.sessionCount]), [['demo',2],['未分配项目',1]]);
  assert.equal((await query('agent=codex&projectPageSize=900')).projectPageSize,100);
  const expanded = 'agent=codex&projectId=' + encodeURIComponent(anchor.id) + '&pageSize=1&page=2&projectPage=1';
  const detail = await query(expanded);
  assert.deepEqual([detail.projectPage,detail.projectTotal,detail.page,detail.total], [2,12,2,2]);
  assert.equal(detail.sessions[0].sessionId,'second');

  // Identically named folders on different pages must resolve by ID and
  // retain every native root, without sending metadata from other pages.
  const search = await query('agent=codex&q=demo&projectPage=1&page=6&pageSize=2');
  assert.deepEqual(search.projects, []);
  assert.deepEqual(search.matchedProjects, [anchor]);
  assert.equal(search.projectTotal,12);
  assert.equal(search.total,12);
  assert.deepEqual((await query('q=demo&projectPage=2&pageSize=2')).matchedProjects, folders.slice(0,2));
  assert.equal((await query('q=未分配项目&projectPage=1')).matchedProjects?.[0].displayName,'未分配项目');
  assert.equal((await query('agent=codex&projectPageSize=10&q=none')).matchedProjects?.length,0);

  rows = [row('recent',104,anchor), ...rows];
  const moved = await query(expanded.replace('projectPage=1','projectPage=2') + '&refresh=1');
  assert.equal(moved.projectPage,1);
  assert.equal(moved.projects[0].id,anchor.id);
  rows = rows.filter(r => r.project?.id !== anchor.id);
  const gone = await query(expanded + '&refresh=1');
  assert.equal(gone.projectTotal,11);
  assert.equal(gone.total,0);
  assert.deepEqual(gone.sessions,[]);
  assert.equal((await query('agent=codex&summary=1')).projects.some(p => p.id === empty.id), true);
});

test('global snapshot singleflights queries and refreshes; invalidation does not restore an obsolete in-flight scan', async () => {
  let scans = 0;
  const gates: Array<() => void> = [];
  const adapter = new CodexAdapter();
  adapter.detect = async () => ({agentId:'codex',displayName:'Codex',vendor:'OpenAI',storageKind:'jsonl',detected:true,roots:[]});
  adapter.discoverLocal = async () => {
    const n = ++scans;
    await new Promise<void>(resolve => gates.push(resolve));
    return { sessions: [{agentId:'codex',sessionId:`s${n}`,title:'Unique result',createdAt:0,updatedAt:1,sizeBytes:1,
      sourcePath:'/data/file',bodyAvailable:true,archived:false,projectSource:'unassigned'}] };
  };
  const cache = new LocalSessionIndex(new AdapterRegistry([adapter]), () => ({}));
  assert.equal((await cache.cachedTitleLookup())('codex','s1','/data/file'), undefined);
  assert.equal(scans, 0);
  const a = cache.snapshot(), b = cache.snapshot(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(scans, 1);
  cache.invalidate();
  const c = cache.snapshot();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(scans, 2);
  gates[1]!();
  const newest = await c;
  gates[0]!();
  assert.equal(await a, await b);
  assert.equal(await cache.snapshot(), newest);
  assert.equal(newest.sessions[0]?.sessionId, 's2');
  const titleOf = await cache.cachedTitleLookup();
  assert.equal(titleOf('codex','s2','/data/file'), 'Unique result');
  assert.equal(titleOf('codex','s1','/data/file'), undefined);
  assert.equal(titleOf('codex','s2','/other/file'), undefined);
  assert.equal(titleOf('claude','s2','/data/file'), undefined);
  cache.invalidate();
  assert.equal((await cache.cachedTitleLookup())('codex','s2','/data/file'), undefined);
  assert.equal(scans, 2);
});

test('Gemini and Claude native project metadata does not replace cwd; Cursor index-only headers are unavailable', async t => {
  const root = await mkdtemp(join(tmpdir(),'local-other-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  await mkdir(join(root,'tmp/hash/chats'),{recursive:true});
  await writeFile(join(root,'tmp/hash/chats/session-1.json'),JSON.stringify({
    sessionId:'g',projectHash:'hash',cwd:'/cwd',projectPath:'/native',messages:[{type:'user',content:'Question'}]}));
  const [g] = (await new GeminiCliAdapter().discoverLocal([join(root,'tmp')])).sessions;
  assert.equal(g!.project?.path,'/native');
  assert.equal(g!.workspacePath,'/cwd');
  assert.equal(g!.projectSource,'native');
  const slug = join(root,'projects/-tmp-other');
  await mkdir(slug,{recursive:true});
  await writeFile(join(slug,'a.jsonl'),JSON.stringify({sessionId:'a',cwd:'/real/cwd',type:'user',message:{content:'Question'}}));
  await writeFile(join(slug,'sessions-index.json'),JSON.stringify({originalPath:'/claude-project',
    entries:[{sessionId:'a',projectPath:'/claude-project',summary:'Indexed title'}]}));
  const [a] = (await new ClaudeCodeAdapter().discoverLocal([join(root,'projects')])).sessions;
  assert.equal(a!.project?.path,'/claude-project');
  assert.equal(a!.workspacePath,'/real/cwd');
  assert.equal(a!.projectSource,'native');
  await mkdir(join(root,'globalStorage'));
  const db = new DatabaseSync(join(root,'globalStorage/state.vscdb'));
  db.exec(`CREATE TABLE composerHeaders(composerId,workspaceId,createdAt,lastUpdatedAt,value);
    CREATE TABLE cursorDiskKV(key,value);
    INSERT INTO composerHeaders VALUES ('c',NULL,1,2,'{}')`);
  db.close();
  const [c] = (await new CursorAdapter().discoverLocal([root])).sessions;
  assert.equal(c!.bodyAvailable,false);
  assert.equal(c!.projectSource,'unassigned');
});

test('HTTP catalog scans default and explicitly configured sources once, excluding the Git mirror', async t => {
  const root = await mkdtemp(join(tmpdir(),'index-host-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const sessions = join(root,'export');
  await mkdir(sessions);
  const body = (id: string) => JSON.stringify({type:'session_meta',payload:{id,cwd:'/source/'+id}})+'\n';
  await writeFile(join(sessions,'a.jsonl'),body('alpha'));
  await writeFile(join(sessions,'b.jsonl'),body('beta'));
  const adapter = new CodexAdapter();
  let detects = 0;
  t.mock.method(adapter,'detect',async (roots: string[]) => {
    detects++;
    return {agentId:'codex',displayName:'Codex',vendor:'OpenAI',storageKind:'jsonl',detected:!!roots.length,roots};
  });
  const defaults = ['claude-code', 'codex', 'gemini-cli', 'opencode', 'workbuddy', 'codebuddy',
    'kimi-cli','kimi-work','trae','traex','qoder','qwen-code','qwenpaw','zcode','stepcode',
    'qclaw','mimocode','iflow-cli','gongfeng-copilot','opencodereview'];
  const expectedAgents = [...defaults, 'cursor'];
  const registry = new AdapterRegistry();
  const others = ['custom-jsonl', 'github-relay', ...expectedAgents.filter(id => id !== 'codex')].map(id => registry.get(id)!);
  const probes = new Set<string>();
  for (const other of others) {
    t.mock.method(other, 'detect', async () => {
      probes.add(other.id);
      return { agentId: other.id, displayName: other.displayName, vendor: other.vendor,
        storageKind: other.storageKind, detected: false, roots: [] };
    });
  }
  t.mock.method(AdapterRegistry.prototype,'list',() => [adapter, ...others]);
  const routes = new Map<string,Parameters<HostContext['connection']['fetch']['register']>[0]>();
  const cleanup: Array<() => void|Promise<void>> = [];
  apply({connection:{fetch:{register(spec) { routes.set(spec.path,spec); }}},
    workspaceRegistry:{list:async () => [],create:async () => { throw Error(); }},
    sessionPersistence:{create:async () => { throw Error(); },open:async () => { throw Error(); }},
    effect(fn) { const cb = fn(); if (cb) cleanup.push(cb); }}, {directory:join(root,'host')});
  t.after(async () => { for (const cb of cleanup) await cb(); });
  async function call(path: string, data?: object) {
    const url = new URL(`http://local/api/session-importer/${path}`);
    const route = routes.get(url.pathname);
    assert.ok(route, `Expected ${url.pathname}`);
    const response = await route.fetch(new Request(url,data && {method:'POST',body:JSON.stringify(data)}));
    assert.equal(response.status,200);
    return response.json();
  }
  const options = await call('source-options');
  assert.equal(detects,0);
  assert.ok(!options.sources.some((s: {agentId: string}) => s.agentId === 'github-relay'));
  assert.deepEqual(options.sources.filter((s: {mode:string}) => s.mode === 'auto').map((s: {agentId:string})=>s.agentId).sort(),[...defaults].sort());
  assert.ok(options.sources.some((s: {agentId:string; mode:string}) => s.agentId === 'cursor' && s.mode === 'path'));
  const added = await call('custom-roots',{action:'add',agentId:'cursor',path:sessions});
  const empty = await call('local-index');
  assert.equal(empty.total,0);
  assert.deepEqual(empty.providers.map((p: {agentId: string}) => p.agentId), expectedAgents);
  assert.deepEqual([...probes].sort(), expectedAgents.filter(id => id !== 'codex').sort());
  assert.deepEqual(await call('providers'), { providers: empty.providers, customRoots: added.customRoots });
  assert.equal(detects,1);
  await call('custom-roots',{action:'add',agentId:'codex',path:sessions});
  const first = await call('local-index?pageSize=1');
  assert.equal(first.total,2); assert.equal(first.sessions.length,1);
  assert.ok(first.machine.id);
  assert.equal(first.providers.find((p: {agentId: string}) => p.agentId === 'codex').sessionCount,2);
  const p = first.projects.find((v: {path: string}) => v.path === '/source/beta');
  await rm(join(sessions,'b.jsonl'));
  for (const params of ['q=BETA',`agent=codex&project=${encodeURIComponent(p.id)}`,`projectId=${encodeURIComponent(p.id)}`]) {
    const page = await call(`local-index?${params}`);
    assert.equal(page.total,1); assert.equal(page.sessions[0].sessionId,'beta');
    assert.equal(page.sessions[0].importedAt,null);
  }
  assert.equal((await call('local-index?pageSize=1&page=2')).sessions.length,1);
  assert.equal(detects,2);
  assert.equal((await call('local-index?refresh=1')).total,1);
  const legacy = await call('local-index?agent=cursor');
  assert.deepEqual(legacy.providers.map((p: {agentId: string}) => p.agentId), expectedAgents);
  assert.ok(probes.has('cursor'));
  assert.ok(!probes.has('github-relay'));
  await call('custom-roots',{action:'remove',agentId:'codex',path:sessions});
  assert.equal((await call('local-index')).total,0);
  assert.equal(detects,4);
  await call('custom-roots',{action:'remove',agentId:'cursor',path:sessions});
  const after = await call('local-index');
  assert.deepEqual(after.providers.map((p: {agentId:string})=>p.agentId),defaults);
  assert.ok(!probes.has('custom-jsonl'));
});

test('IDE cache index without all referenced message files is metadata only', async t => {
  const root = await mkdtemp(join(tmpdir(),'local-cache-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const dir = join(root,'history/ws/s');
  await mkdir(join(dir,'messages'),{recursive:true});
  await writeFile(join(dir,'index.json'),JSON.stringify({messages:[{id:'m1',role:'user'},{id:'m2',role:'assistant'}]}));
  await writeFile(join(dir,'messages/m1.json'),'{}');
  const result = await new WorkBuddyAdapter().discoverLocal([root]);
  assert.equal(result.sessions[0]?.bodyAvailable,false);
  assert.equal(result.sessions[0]?.projectSource,'fallback');
});

test('custom roots only deduplicate byte-identical ordered copies, never join divergent transcripts by UUID or size', async t => {
  const root = await mkdtemp(join(tmpdir(),'local-copy-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const dirs = ['a','b','c'].map(name => join(root,name));
  const body = (prompt: string) => [JSON.stringify({type:'session_meta',payload:{id:'shared',cwd:'/same'}}),
    JSON.stringify({type:'event_msg',payload:{type:'user_message',message:prompt}})].join('\n');
  for (const [i,dir] of dirs.entries()) {
    await mkdir(dir);
    await writeFile(join(dir,'transcript.jsonl'),body(i === 2 ? 'RIGHT' : 'FIRST'));
  }
  const adapter = new CodexAdapter();
  const rows = (await adapter.discoverLocal(dirs)).sessions;
  assert.equal(rows.length,2);
  assert.deepEqual(rows.map(s => s.segmentCount),[1,1]);
  assert.deepEqual((await Promise.all(rows.map(async s => (await adapter.readSession(s)).turns[0]!.userText))).sort(),['FIRST','RIGHT']);
  const [workspace] = await adapter.listWorkspaces(dirs);
  assert.equal(workspace!.sessionCount,2);
  assert.equal((await adapter.listSessions(workspace!)).length,2);
});

test('office files from different folders share a project and missing files stay actionable', async t => {
  const root = await mkdtemp(join(tmpdir(), 'office-folders-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agent = 'kimi-chat';
  const registry = new AdapterRegistry([new AdapterRegistry().get(agent)!]);
  const paths = ['first', 'second'].map(dir => join(root, dir, 'chat.txt'));
  for (const [i, file] of paths.entries()) {
    await mkdir(join(file, '..'));
    await writeFile(file, 'User: Question ' + i + '\nAssistant: Answer ' + i);
  }
  const index = new LocalSessionIndex(registry, () => ({ [agent]: paths }));
  const snapshot = await index.snapshot();
  assert.equal(snapshot.projects.length, 1);
  assert.equal(snapshot.sessions.length, 2);
  for (const invalid of ['missing', 'invalid']) {
    if (invalid === 'missing') await rm(paths[0]);
    else await writeFile(paths[0], 'invalid');
    const next = await index.snapshot(true);
    assert.equal(next.sessions.length, 1);
    assert.match(sourceIssue(next.providers[0]), /文件无法读取/);
  }
});
