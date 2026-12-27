import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CursorAdapter } from '../src/adapters/cursor.ts';
import { GongfengCopilotAdapter } from '../src/adapters/gongfeng-copilot.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';
import type { CanonicalSession } from '../src/ir/types.ts';

async function put(path: string, text: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path,text);
}

function validate(canonical: CanonicalSession) {
  const compiled = compileToDshV4(canonical, { sessionId:'test', cwd:'/tmp', mode:'full-fidelity' });
  validateDshV4Events(compiled.header, compiled.events);
}

test('default detection includes known secondary histories and the Claude environment override', async t => {
  const root = await mkdtemp(join(tmpdir(),'native-agent-home-'));
  t.after(() => rm(root,{ recursive:true, force:true }));
  const previous = { HOME:process.env.HOME, USERPROFILE:process.env.USERPROFILE, CLAUDE_CONFIG_DIR:process.env.CLAUDE_CONFIG_DIR,
    CODEX_HOME:process.env.CODEX_HOME, CODEBUDDY_HOME:process.env.CODEBUDDY_HOME };
  t.after(() => {
    for (const [key,value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.HOME = process.env.USERPROFILE = root;
  process.env.CLAUDE_CONFIG_DIR = join(root,'explicit-claude');
  delete process.env.CODEX_HOME;
  delete process.env.CODEBUDDY_HOME;
  const expected = {
    'claude-code':['explicit-claude/projects','.claude/projects','.claude-internal/projects','.tclaude/projects'],
    codex:['.codex/sessions','.tcodex/sessions','.codex-internal/sessions'],
    codebuddy:['.codebuddy/projects','.codebuddy-code/projects'],
  };
  const registry = new AdapterRegistry();
  for (const [agent,folders] of Object.entries(expected)) {
    const paths = folders.map(dir=>join(root,dir));
    for (const path of paths) await mkdir(path,{recursive:true});
    assert.deepEqual((await registry.get(agent)!.detect()).roots, await Promise.all(paths.map(path => realpath(path))));
  }
});

test('Cursor merges local transcripts by exact session ID and keeps subagent and fallback project evidence', async t => {
  const root = await mkdtemp(join(tmpdir(),'cursor-native-transcripts-'));
  t.after(() => rm(root,{ recursive:true, force:true }));
  const projectRoot = join(root,'projects'), user = join(root,'User');
  const base = join(projectRoot,'recorded-slug','agent-transcripts');
  const id = '00000000-0000-0000-0000-000000000001', child = '00000000-0000-0000-0000-000000000002';
  const external = '00000000-0000-0000-0000-000000000003', orphan = '00000000-0000-0000-0000-000000000004';
  const existing = '00000000-0000-0000-0000-000000000005';
  const text = (role: string, value: string) => ({role, message:{content:[{type:'text',text:value},{type:'thinking',text:'Private'}]}});
  const write = (path: string, answer: string) => put(path,
    [text('user','Question'),text('assistant',answer),{type:'turn_ended'}].map(row => JSON.stringify(row)).join('\n')+'\n');
  const selected = join(base,id,`${id}.jsonl`);
  await write(selected,'Recovered reply');
  await write(join(base,`${id}.jsonl`),'Duplicate reply');
  await write(join(base,id,'subagents',`${child}.jsonl`),'Child reply');
  await write(join(base,`${orphan}.jsonl`),'File-only reply');
  await write(join(base,`${existing}.jsonl`),'Not merged into SQLite reply');
  await write(join(root,`${external}.jsonl`),'Outside transcript');
  await symlink(join(root,`${external}.jsonl`),join(base,`${external}.jsonl`));
  await put(join(user,'workspaceStorage/ws/workspace.json'),JSON.stringify({folder:'file:///tmp/source'}));
  const workspace = new DatabaseSync(join(user,'workspaceStorage/ws/state.vscdb'));
  workspace.exec('CREATE TABLE ItemTable(key,value)');
  workspace.prepare('INSERT INTO ItemTable VALUES (?,?)').run('composer.composerData',
    JSON.stringify({allComposers:[{composerId:id,name:'Indexed title'}]}));
  workspace.close();
  await mkdir(join(user,'globalStorage'));
  const db = new DatabaseSync(join(user,'globalStorage/state.vscdb'));
  db.exec('CREATE TABLE cursorDiskKV(key,value)');
  const insert = db.prepare('INSERT INTO cursorDiskKV VALUES (?,?)');
  insert.run(`composerData:${id}`,JSON.stringify({workspaceIdentifier:{id:'ws'}}));
  insert.run(`composerData:${existing}`,JSON.stringify({conversation:[{type:1,text:'SQLite question'},{type:2,text:'SQLite answer'}]}));
  db.close();
  const adapter = new CursorAdapter(), roots = [user,projectRoot];
  const found = (await adapter.discoverLocal(roots)).sessions;
  assert.equal(found.length,4);
  const parent = found.find(s=>s.sessionId===id)!;
  assert.equal(parent.sourcePath,selected);
  assert.equal(parent.workspacePath,'/tmp/source');
  assert.equal(parent.title,'Indexed title');
  const subordinate = found.find(s=>s.sessionId===child)!;
  assert.equal(subordinate.parentSessionId,id);
  assert.equal(subordinate.relation,'subagent');
  assert.equal(subordinate.project?.id,parent.project?.id);
  const childRead = await new CursorAdapter().readSession(subordinate);
  assert.equal(childRead.parentSessionId,id);
  assert.equal(childRead.relation,'subagent');
  assert.equal(childRead.turns[0]?.steps[0]?.assistantText,'Child reply');
  assert.equal(found.find(s=>s.sessionId===orphan)!.project?.displayName,'recorded-slug');
  assert.equal(found.find(s=>s.sessionId===orphan)!.workspacePath,undefined);
  const fileRead = await new CursorAdapter().readSession(parent);
  assert.equal(fileRead.turns[0]?.steps[0]?.assistantText,'Recovered reply');
  assert.equal(fileRead.turns[0]?.userText,'Question');
  validate(fileRead);
  const sqliteRead = await new CursorAdapter().readSession(found.find(s=>s.sessionId===existing)!);
  assert.equal(sqliteRead.turns[0]?.steps[0]?.assistantText,'SQLite answer');
  await assert.rejects(adapter.readSession({...parent,sessionId:child}),/identity/);
  const native = (await adapter.listWorkspaces(roots)).find(row=>row.path==='/tmp/source')!;
  assert.equal((await adapter.listSessions(native)).length,2);
});

test('Cursor keeps transcripts with the same ID in independent projects and profiles', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cursor-project-isolation-')));
  t.after(() => rm(root, { recursive:true, force:true }));
  const main = '00000000-0000-0000-0000-000000000011', child = '00000000-0000-0000-0000-000000000012';
  const roots = [join(root, 'one', 'projects'), join(root, 'two', 'projects')];
  const files = [join(roots[0]!, 'alpha', 'agent-transcripts'), join(roots[0]!, 'beta', 'agent-transcripts'),
    join(roots[1]!, 'alpha', 'agent-transcripts')];
  const write = (path: string, label: string) => put(path, JSON.stringify({
    role: 'user', message: { content: [{ type: 'text', text: label }] },
  }) + '\n');
  for (const [i, folder] of files.entries()) {
    await write(join(folder, `${main}.jsonl`), `Root ${i}`);
    await write(join(folder, main, 'subagents', `${child}.jsonl`), `Child ${i}`);
  }
  const a = new CursorAdapter(), { sessions } = await a.discoverLocal(roots);
  assert.equal(sessions.length, 6);
  assert.equal(new Set(sessions.map(s => s.project?.id)).size, 3);
  const selected = sessions.find(s => s.sessionId === child && s.sourceProfile === roots[0])!;
  const other = sessions.find(s => s.sessionId === child && s.sourceProfile === roots[1])!;
  await assert.rejects(a.readSession({ ...selected, sourcePath: other.sourcePath }), /profile/i);
  assert.deepEqual((await Promise.all(sessions.map(s => new CursorAdapter().readSession(s))))
    .map(source => source.turns[0]?.userText).sort(), ['Child 0', 'Child 1', 'Child 2', 'Root 0', 'Root 1', 'Root 2']);
});

test('Gongfeng restores ordered public assistant output from saved events and keeps index-only entries unavailable', async t => {
  const root = await mkdtemp(join(tmpdir(),'gongfeng-native-'));
  t.after(() => rm(root,{ recursive:true, force:true }));
  const workspace = join(root,'workspaceStorage/project-id');
  const dir = join(workspace,'gongfeng.gongfeng-copilot','gongfeng-chat');
  await put(join(workspace,'workspace.json'),JSON.stringify({folder:'file:///tmp/gongfeng-project'}));
  await put(join(dir,'chat_history_list.json'),JSON.stringify([{conversationId:'history-id',sessionName:'Test'},{conversationId:'missing'},{conversationId:'../outside'}]));
  const wrap = (type: string, id: string, content?: string, role?: string) =>
    ({type,role,rawEvent:{message_id:id,content}});
  await put(join(dir,'history-id.json'),JSON.stringify({sessionId:'history-id',messages:[
    {role:'user',content:'Prompt'},
    {role:'assistant',content:'',parser:{events:[
      wrap('TEXT_MESSAGE_CONTENT','orphan','Ignored orphan'),
      wrap('TEXT_MESSAGE_START','private',undefined,'reasoning'),
      wrap('TEXT_MESSAGE_CONTENT','private','Ignored private'),
      wrap('TEXT_MESSAGE_START','public',undefined,'assistant'),
      wrap('TEXT_MESSAGE_CONTENT','public','Part one'),
      wrap('TOOL_CALL_RESULT','public','Ignored tool result'),
      wrap('TEXT_MESSAGE_CONTENT','public',' and part two'),
      wrap('TEXT_MESSAGE_END','public'),
    ]}},
    {role:'user',content:'Second prompt'},
    {role:'assistant',content:'Direct reply',parser:{events:[wrap('TEXT_MESSAGE_START','1'),wrap('TEXT_MESSAGE_CONTENT','1','Not duplicated')]}},
    {role:'user',content:'Internal injection',visible:false},
  ]}));
  const adapter = new AdapterRegistry().get('gongfeng-copilot') as GongfengCopilotAdapter;
  assert.ok(adapter instanceof GongfengCopilotAdapter);
  const store = await realpath(root);
  const { sessions } = await adapter.discoverLocal((await adapter.detect([root])).roots.filter(dir=>dir===store));
  assert.equal(sessions.length,2);
  const available = sessions.find(s=>s.sessionId==='history-id')!;
  assert.equal(available.bodyAvailable,true);
  assert.equal(available.project?.path,'/tmp/gongfeng-project');
  const canonical = await new GongfengCopilotAdapter().readSession(available);
  assert.deepEqual(canonical.turns.map(turn=>[turn.userText,turn.steps[0]?.assistantText]),[
    ['Prompt','Part one and part two'],['Second prompt','Direct reply'],
  ]);
  validate(canonical);
  const missing = sessions.find(s=>s.sessionId==='missing')!;
  assert.equal(missing.bodyAvailable,false);
  await assert.rejects(adapter.readSession(missing),/not available/);
  await assert.rejects(adapter.readSession({...available,sessionId:'missing'}),/identity/);
});
