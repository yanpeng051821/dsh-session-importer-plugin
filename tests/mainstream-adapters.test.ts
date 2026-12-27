import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, realpath, rm, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';
import { fileAgentAdapters } from '../src/adapters/file-agents.ts';
import { activeBranch } from '../src/adapters/message-records.ts';
import { CodeBuddyAdapter } from '../src/adapters/codebuddy.ts';
import { GeminiCliAdapter } from '../src/adapters/gemini-cli.ts';
import { WorkBuddyAdapter } from '../src/adapters/workbuddy.ts';
import { CursorAdapter } from '../src/adapters/cursor.ts';
import { OpenCodeAdapter } from '../src/adapters/opencode.ts';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { readHeadLines, readJsonlFile } from '../src/adapters/utils.ts';
import { compileToDshV4 } from '../src/compiler/dsh-v4.ts';
import { validateDshV4Events } from '../src/compiler/verify.ts';

async function put(path: string, content: unknown, jsonl = false) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, jsonl ? (content as unknown[]).map(v => JSON.stringify(v)).join('\n') + '\n' : JSON.stringify(content));
}

const messages = [
  { role: 'system', content: 'internal setup' },
  { role: 'user', content: [{ type: 'text', text: 'Check retry logic' }] },
  { role: 'assistant', content: [{ type: 'thinking', text: 'private' }, { type: 'text', text: 'Checking' }, { type: 'tool_use', id: 't1', name: 'read_file', input: { path: 'a.ts' } }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file contents' }] },
  { role: 'assistant', content: 'Done' },
];

const cases = [
  { id: 'qwen-code', path: 'projects/demo/chats/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl', jsonl: true,
    data: [{ type: 'user', uuid: 'u', parentUuid: null, cwd: '/tmp/project', message: { parts: [{ text: 'Check retry logic' }] } },
      { type: 'assistant', uuid: 'a', parentUuid: 'u', message: { parts: [{ text: 'private', thought: true }, { text: 'Checking' }, { functionCall: { id: 't1', name: 'read_file', args: { path: 'a.ts' } } }] } },
      { type: 'user', uuid: 'r', parentUuid: 'a', message: { parts: [{ functionResponse: { id: 't1', parts: [{ text: 'file contents' }] } }] } },
      { type: 'assistant', uuid: 'end', parentUuid: 'r', message: { parts: [{ text: 'Done' }] } }] },
  { id: 'kimi-cli', path: `sessions/${createHash('md5').update('/tmp/project').digest('hex')}/s1/context.jsonl`, jsonl: true, data: messages },
  { id: 'iflow-cli', path: 'projects/demo/s1.jsonl', jsonl: true, data: messages.slice(1).map((message,i) => ({type:message.role,uuid:`m${i}`,parentUuid:i?`m${i-1}`:null,cwd:'/tmp/project',message})) },
  { id: 'kiro-cli', path: 'sessions/cli/s1.jsonl', jsonl: true, data: [
    {version:'v1',kind:'Prompt',data:{content:[{kind:'text',data:'Check retry logic'}]}},
    {version:'v1',kind:'AssistantMessage',data:{content:[{kind:'thinking',data:{text:'private'}},{kind:'text',data:'Checking'},{kind:'toolUse',data:{toolUseId:'t1',name:'read_file',input:{}}}]}},
    {version:'v1',kind:'ToolResults',data:{content:[{kind:'toolResult',data:{toolUseId:'t1',status:'success',content:[{kind:'text',data:'file contents'}]}}]}},
  ] },
  { id: 'copilot-cli', path: 'session-state/s1/events.jsonl', jsonl: true, data: [
    {type:'session.start',data:{sessionId:'s1',context:{cwd:'/tmp/project'}}},
    {type:'user.message',data:{content:'Check retry logic'}},
    {type:'assistant.message',agentId:'child',data:{content:'Must not be flattened into root history'}},
    {type:'assistant.message',checkpoint:true,data:{content:'Replay duplicate'}},
    {type:'assistant.message',data:{content:'Checking',reasoningText:'private',toolRequests:[{toolCallId:'t1',name:'read_file',arguments:{}}]}},
    {type:'tool.execution_complete',data:{toolCallId:'t1',success:true,result:{content:'file contents'}}},
  ] },
  { id: 'pi', path: 'sessions/demo/s1.jsonl', jsonl: true, data: [{ type: 'session', version: 3, id: 's1', cwd: '/tmp/project' },
    ...[messages[0], messages[1], { role: 'assistant', content: [{ type: 'thinking', thinking: 'private' }, { type: 'text', text: 'Checking' },
      { type: 'toolCall', id: 't1', name: 'read_file', arguments: { path: 'a.ts' } }] },
    { role: 'toolResult', toolCallId: 't1', content: [{ type: 'text', text: 'file contents' }] }, messages[4]]
      .map((message, i) => ({ type: 'message', id: `m${i}`, parentId: i ? `m${i-1}` : null, message }))] },
  { id: 'openclaw', path: 'agents/second/sessions/s1.jsonl', jsonl: true, data: [{ type: 'session', version: 3, id: 's1', cwd: '/tmp/project' }, ...messages.map((message, i) => ({ type: 'message', id: `m${i}`, parentId: i ? `m${i-1}` : null, message }))] },
  { id: 'amp', path: 'threads/T-demo.json', jsonl: false, data: { id: 'T-demo', env: { initial: { trees: [{ uri: 'file:///tmp/project' }] } }, messages } },
  { id: 'factory-droid', path: 'sessions/demo/s1.jsonl', jsonl: true, data: [{ type: 'session_start', id: 's1', cwd: '/tmp/project' }, ...messages.map(message => ({ type: 'message', message }))] },
  { id: 'mistral-vibe', path: 'logs/session/s1/messages.jsonl', jsonl: true, data: messages.map(m => ({ ...m, cwd: '/tmp/project' })) },
  ...['cline', 'roo-code', 'kilo-code-legacy'].map(id => ({ id, path: 'tasks/1700000000000/api_conversation_history.json', jsonl: false, data: messages })),
];

for (const fixture of cases) test(`${fixture.id}: discover, read tools, omit reasoning, compile to DSH, keep source read-only`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-mainstream-'));
  try {
    const path = join(root, fixture.path); await put(path, fixture.data, fixture.jsonl);
    await put(join(root, 'kimi.json'), { work_dirs: [{ path: '/tmp/project', kaos: 'local' }] });
    await put(join(root, 'state/taskHistory.json'), [{ id: '1700000000000', cwdOnTaskInitialization: '/tmp/project', task: 'Retry investigation' }]);
    if (fixture.id === 'kiro-cli') await put(path.replace(/\.jsonl$/, '.json'), {cwd:'/tmp/project',title:'Retry'});
    const before = await readFile(path), mtime = (await stat(path)).mtimeMs;
    const adapter = fileAgentAdapters().find(a => a.id === fixture.id)!;
    const detected = await adapter.detect([root]);
    assert.ok(detected.roots.includes(await realpath(root)));
    const catalog = (await adapter.discoverLocal([root])).sessions;
    assert.equal(catalog.length, 1);
    assert.equal(catalog[0]?.bodyAvailable, true);
    assert.equal(catalog[0]?.project?.path, '/tmp/project');
    const workspaces = await adapter.listWorkspaces([root]);
    assert.equal(workspaces.length, 1); assert.equal(workspaces[0]!.path, '/tmp/project');
    const sessions = await adapter.listSessions(workspaces[0]!); assert.equal(sessions.length, 1);
    const session = await adapter.readSession(sessions[0]!);
    assert.equal(session.turns.length, 1); assert.equal(session.turns[0]!.userText, 'Check retry logic');
    const tools = session.turns.flatMap(t => t.steps.flatMap(s => s.toolCalls));
    assert.equal(tools.length, 1); assert.equal(tools[0]!.resultText, 'file contents');
    assert.equal(session.droppedThinkingCount, 1); assert.ok(!JSON.stringify(session.turns).includes('private'));
    const compiled = compileToDshV4(session, { mode: 'full-fidelity', sessionId: 'imported', cwd: '/tmp/project', redactSecrets: true });
    validateDshV4Events(compiled.header, compiled.events);
    assert.deepEqual(await readFile(path), before); assert.equal((await stat(path)).mtimeMs, mtime);
    if (!session.activeContext) {
      const longPrompt = `Check retry logic ${'archived source detail '.repeat(1800)}`;
      await put(path, JSON.parse(JSON.stringify(fixture.data).replace('Check retry logic', longPrompt)), fixture.jsonl);
      const long = await adapter.readSession(sessions[0]!);
      const budgeted = compileToDshV4(long, { mode: 'full-fidelity', sessionId: 'budgeted', cwd: '/tmp/project', budget: { nativeMaxTokens: 512 } });
      validateDshV4Events(budgeted.header, budgeted.events);
      assert.equal(budgeted.manifest.activeContext.kind, 'bounded-history');
      assert.ok(budgeted.manifest.activeContext.estimatedTokens <= 512);
      assert.equal(budgeted.manifest.coverage.importedSpan, 'all-observed');
      assert.ok(budgeted.events.some(event => event.type === 'user/message' && event.data.source.kind === 'user' &&
        event.data.content.some(block => block.type === 'text' && block.text === longPrompt.trim())));
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Branch reconstruction excludes abandoned siblings and refuses broken/cyclic chains', () => {
  const rows = [{ id: 'u', parentId: null }, { id: 'old', parentId: 'u' }, { id: 'new', parentId: 'u' }];
  assert.deepEqual(activeBranch(rows, 'id', 'parentId').map(r => r.id), ['u', 'new']);
  assert.throws(() => activeBranch([{ id: 'u', parentId: 'missing' }], 'id', 'parentId'), /missing parent/);
  assert.throws(() => activeBranch([{ id: 'u', parentId: 'u' }], 'id', 'parentId'), /Cyclic/);
});

test('Qwen managed journal is explicitly rejected instead of importing empty/fabricated history', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-qwen-'));
  try {
    const path = join(root, 'managed.jsonl'); await put(path, [{ subtype: 'managed_session_header_v1' }], true);
    await assert.rejects(fileAgentAdapters().find(a => a.id === 'qwen-code')!.readSession({ agentId: 'qwen-code', sessionId: 's', sourcePath: path }), /managed journal/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('CodeBuddy IDE cache keeps index order, resolves workspace through raw session and deduplicates', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cache-'));
  try {
    const raw = join(root, 'raw/s1.jsonl'); await put(raw, [{ role: 'user', content: 'Raw prompt', cwd: '/tmp/project', sessionId: 's1' }], true);
    const cache = join(root, 'cache/history/ws');
    await put(join(cache, 'index.json'), { conversations: [{ id: 's1', name: 'Raw' }, { id: 's2', name: 'Cache only' }] });
    for (const id of ['s1', 's2']) {
      await put(join(cache, id, 'index.json'), { messages: messages.map((m, i) => ({ id: `m${i}`, role: m.role })) });
      for (const [i, message] of messages.entries()) await put(join(cache, id, `messages/m${i}.json`), { role: message.role, message: JSON.stringify(message), createdAt: '2026-11-01T00:00:00Z' });
    }
    const adapter = new CodeBuddyAdapter();
    const workspaces = await adapter.listWorkspaces([root]); assert.equal(workspaces.length, 1); assert.equal(workspaces[0]!.sessionCount, 2);
    const sessions = await adapter.listSessions(workspaces[0]!); assert.equal(sessions.length, 2);
    assert.equal(sessions.find(s => s.sessionId === 's1')!.title, 'Raw');
    const cached = sessions.find(s => s.sessionId === 's2')!; assert.equal(cached.workspacePath, '/tmp/project');
    const canonical = await adapter.readSession(cached); assert.equal(canonical.title, 'Cache only'); assert.equal(canonical.turns.length, 1); assert.equal(canonical.droppedThinkingCount, 1);
    const beforeHash = canonical.sourceHash;
    await put(join(cache, 's2/messages/m4.json'), { message: JSON.stringify({ role: 'assistant', content: 'Updated' }) });
    assert.notEqual((await adapter.readSession(cached)).sourceHash, beforeHash);
    await put(join(cache, 's2/index.json'), { messages: [{ id: '../escape' }] });
    await assert.rejects(adapter.readSession(cached), /Unsafe/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('CodeBuddy does not hide a cache or catalog entry whose ID collides across workspaces', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codebuddy-scope-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = 'same-id';
  const raw = join(root, 'projects/p', `${id}.jsonl`);
  await put(raw, [{ role: 'user', content: 'First project prompt', cwd: '/tmp/left', sessionId: id }], true);
  const makeCache = async (cwd: string, title: string) => {
    const bucket = join(root, 'cache/history', createHash('md5').update(cwd).digest('hex'));
    const path = join(bucket, id, 'index.json');
    await put(join(bucket, 'index.json'), { conversations: [{ id, name: title }] });
    await put(path, { messages: [{ id: 'msg', role: 'user' }] });
    await put(join(bucket, id, 'messages/msg.json'), { message: JSON.stringify({ role: 'user', content: `${title} prompt` }) });
    return path;
  };
  await makeCache('/tmp/left', 'Left cache title');
  const foreignCache = await makeCache('/tmp/right', 'Right cache title');
  const index = join(root, 'codebuddy-sessions.vscdb');
  const db = new DatabaseSync(index);
  try {
    db.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)');
    db.prepare('INSERT INTO ItemTable VALUES (?,?)').run(`session:${id}`,
      JSON.stringify({ conversationId: id, cwd: '/tmp/other', customTitle: 'Other project name' }));
  } finally { db.close(); }
  const a = new CodeBuddyAdapter(), { sessions } = await a.discoverLocal([root, index]);
  assert.equal(sessions.length, 3);
  assert.equal(sessions.find(s => s.sourcePath === raw)?.title, 'Left cache title');
  const cached = sessions.find(s => s.sourcePath === foreignCache)!;
  assert.equal(cached.title, 'Right cache title');
  assert.equal(cached.workspacePath, undefined);
  assert.equal((await a.readSession(cached)).turns[0]?.userText, 'Right cache title prompt');
  assert.equal(sessions.find(s => s.sourcePath === index)?.bodyAvailable, false);
  assert.equal(sessions.find(s => s.sourcePath === index)?.workspacePath, '/tmp/other');
  await assert.rejects(a.readSession({ agentId: a.id, sessionId: 'wrong-id', sourcePath: raw }), /identity/i);
  await assert.rejects(a.readSession({ agentId: a.id, sessionId: id, sourcePath: raw, workspacePath: '/tmp/wrong' }), /workspace/i);
  await assert.rejects(a.readSession({ ...cached, sessionId: 'wrong-id' }), /identity/i);
  await put(raw, [{ role: 'user', content: 'First project prompt', cwd: '/tmp/left', sessionId: id },
    { role: 'user', content: 'Foreign body', cwd: '/tmp/other', sessionId: 'foreign-id' }], true);
  await assert.rejects(a.readSession({ agentId: a.id, sessionId: id, sourcePath: raw }), /mixed identities/i);
});

test('WorkBuddy cache uses its own identity and CodeBuddy native tool blocks; user query excludes injected rules', async () => {
  const root=await mkdtemp(join(tmpdir(),'dsh-workbuddy-'));
  try {
    const base=join(root,'history/ws/s1');
    await put(join(root,'history/ws/index.json'),{conversations:[{id:'s1',name:'Cached native name'}]});
    const msgs=[{role:'user',content:[{type:'text',text:'<user_info>internal</user_info><user_query>Actual question</user_query>'}]},
      {role:'assistant',content:[{type:'tool-call',toolCallId:'t1',toolName:'read_file',args:{path:'a.ts'}}]},
      {role:'tool',content:[{type:'tool-result',toolCallId:'t1',result:{success:true,result:'ok'},isError:false}]}];
    await put(join(base,'index.json'),{messages:msgs.map((m,i)=>({id:`m${i}`,role:m.role}))});
    for(const [i,message]of msgs.entries())await put(join(base,`messages/m${i}.json`),{message:JSON.stringify(message)});
    const adapter=new WorkBuddyAdapter(),workspaces=await adapter.listWorkspaces([root]);assert.equal(workspaces.length,1);
    const sessions=await adapter.listSessions(workspaces[0]!);assert.equal(sessions.length,1);
    const canonical=await adapter.readSession(sessions[0]!);assert.equal(canonical.sourceAgent,'workbuddy');assert.equal(canonical.turns[0]!.userText,'Actual question');
    assert.equal(sessions[0]!.title,'Cached native name');
    assert.equal(canonical.title,'Cached native name');
    const tool=canonical.turns[0]!.steps[0]!.toolCalls[0]!;assert.equal(tool.name,'read_file');assert.equal(tool.argumentsJson,JSON.stringify({path:'a.ts'}));assert.match(tool.resultText!,/ok/);
  }finally{await rm(root,{recursive:true,force:true});}
});

test('CodeBuddy desktop index contributes missing metadata without duplicating available transcripts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codebuddy-index-'));
  t.after(() => rm(root, {recursive:true,force:true}));
  const path = join(root, 'codebuddy-sessions.vscdb'), db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)');
    const insert = db.prepare('INSERT INTO ItemTable VALUES (?,?)');
    for (const [id, flags] of [['present',{}],['index-only',{}],['deleted',{deletedAt:10}],['playground',{isPlayground:true}]] as const) {
      insert.run(`session:${id}`, JSON.stringify({conversationId:id,cwd:'/tmp/project',title:'Registered',customTitle:'Custom',...flags}));
    }
  } finally { db.close(); }
  const raw = join(root,'projects/p/present.jsonl');
  await put(raw,[{role:'user',sessionId:'present',content:'Existing prompt',cwd:'/tmp/project'},
    {type:'ai-title',aiTitle:'Automatic'}],true);
  const adapter = new CodeBuddyAdapter();
  const { sessions } = await adapter.discoverLocal([root,path]);
  assert.deepEqual(sessions.map(s => s.sessionId).sort(), ['index-only','present']);
  assert.equal(sessions.find(s => s.sessionId === 'present')!.title, 'Custom');
  const index = sessions.find(s => s.sessionId === 'index-only')!;
  assert.equal(index.title, 'Custom');
  assert.equal(index.projectSource, 'cwd');
  assert.equal(index.bodyAvailable, false);
  const groups = await adapter.listWorkspaces([root,path]);
  assert.equal(groups[0]?.sessionCount, 2);
  assert.deepEqual((await adapter.listSessions(groups[0]!)).map(s => s.sessionId).sort(), ['index-only','present']);
  await assert.rejects(adapter.readSession(index), /no locally readable transcript/);
});

test('Gemini journal replays edits, removal, order, and rewind without replaying its legacy snapshot', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-gemini-journal-'));
  t.after(() => rm(root, {recursive:true,force:true}));
  const meta = {sessionId:'g1',projectHash:'hash',cwd:'/tmp/command-cwd'};
  const path = join(root,'tmp/demo/chats/session-demo.json');
  await put(path,{...meta,messages:[{id:'old',type:'user',content:'Stale snapshot'}]});
  await put(join(root,'tmp/demo/.project_root'),'/tmp/project');
  await writeFile(join(root,'tmp/demo/.project_root'),'/tmp/project\n');
  await put(`${path}l`, [
    meta,
    {id:'u',type:'user',content:[{text:'Check the project'}]},
    {id:'a',type:'gemini',content:'Initial reply',toolCalls:[{id:'tool',name:'read',args:{}}]},
    {id:'stale',type:'user',content:'Abandoned branch'},
    {id:'stale-a',type:'gemini',content:'Abandoned answer'},
    {$rewindTo:'stale'},
    {id:'drop',type:'gemini',content:'Removed message'},
    {id:'done',type:'gemini',content:'Finished'},
    {$patch:{updates:[{id:'a',content:'Updated reply',toolCalls:[{id:'tool',result:'Ok'}]}],removeIds:['drop'],orderIds:['a','done']}},
    {$set:{summary:'Updated title'}},
  ],true);
  const adapter = new GeminiCliAdapter(), result = await adapter.discoverLocal([join(root,'tmp')]);
  assert.equal(result.sessions.length, 1);
  const summary = result.sessions[0]!;
  assert.deepEqual((await adapter.discoverLocal([`${path}l`])).sessions, result.sessions);
  const workspaces = await adapter.listWorkspaces([path, `${path}l`, join(root, 'tmp')]);
  assert.equal(workspaces.length, 1);
  assert.equal(workspaces[0]?.sessionCount, 1);
  assert.deepEqual((await adapter.listSessions(workspaces[0]!)).map(session => session.sourcePath), [`${path}l`]);
  assert.equal(summary.projectSource, 'native');
  assert.equal(summary.project?.path, '/tmp/project');
  assert.equal(summary.workspacePath, '/tmp/command-cwd');
  assert.equal(summary.title, 'Updated title');
  const canonical = await adapter.readSession(summary);
  assert.equal(canonical.turns.length, 1);
  assert.equal(canonical.title, 'Updated title');
  assert.equal(canonical.turns[0]?.userText, 'Check the project');
  assert.deepEqual(canonical.turns[0]?.steps.map(s => s.assistantText), ['Updated reply','Finished']);
  assert.equal(canonical.turns[0]?.steps[0]?.toolCalls[0]?.resultText, 'Ok');
  const compiled = compileToDshV4(canonical, {mode:'full-fidelity',sessionId:'imported',cwd:'/tmp/project',redactSecrets:true});
  validateDshV4Events(compiled.header, compiled.events);
});

test('Gemini rejects incomplete history replay instead of feeding stale messages to DSH', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-gemini-mutations-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'chats/session-test.jsonl');
  const prefix = [{ sessionId: 'test', projectHash: 'project' }, { id: 'u', type: 'user', content: 'Old prompt' }];
  const adapter = new GeminiCliAdapter(), ref = { agentId: adapter.id, sessionId: 'test', sourcePath: path };
  for (const row of [
    { $futureMutation: {} },
    { $patch: { updates: [{ id: 'u', unexpectedDelete: true }] } },
    { $patch: { removeIds: 'u' } },
    { $rewindTo: null },
    { $set: { mutation: { removeAll: true } } },
    { id: 'u', type: 'user', content: 'Should not replace', $futureMutation: {} },
  ]) {
    await put(path, [...prefix, row], true);
    await assert.rejects(adapter.readSession(ref), /unsupported Gemini history operation/i);
  }
  await put(path, [...prefix, { $set: { sessionId: 'foreign' } }, { $set: { sessionId: 'test' } }], true);
  await assert.rejects(adapter.readSession(ref), /Gemini.*identity/i);
  await put(path, prefix, true);
  await writeFile(path, `${await readFile(path, 'utf8')}\n{"$rewindTo":`);
  await assert.rejects(adapter.readSession(ref), /malformed Gemini history/i);
  const stale = path.slice(0, -1);
  await put(stale, { sessionId: 'test', projectHash: 'project', messages: prefix.slice(1) });
  const discovery = await adapter.discoverLocal([root, stale, path]);
  assert.deepEqual(discovery.sessions, []);
  assert.match(discovery.warning ?? '', /could not be replayed/);
  await put(path, [...prefix, { $rewindTo: 'not-present' }, { id: 'new', type: 'user', content: 'Current prompt' }], true);
  const canonical = await adapter.readSession(ref);
  assert.deepEqual(canonical.turns.map(turn => turn.userText), ['Current prompt']);
});

test('Gemini keeps same-path projects and session IDs separate across local profiles', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-gemini-profiles-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profiles = [join(root, 'one'), join(root, 'two')];
  const files = profiles.map(profile => join(profile, 'tmp/demo/chats/session-example.jsonl'));
  const metadata = { sessionId: 'same', projectHash: 'same-project', projectPath: '/workspace/project', cwd: '/workspace/worktree' };
  for (const [i, path] of files.entries()) {
    await put(path, [metadata, { id: 'u', type: 'user', content: `Question ${i}` }], true);
  }
  const a = new GeminiCliAdapter(), { sessions } = await a.discoverLocal([root, ...files]);
  assert.equal(sessions.length, 2);
  const [first, second] = files.map(path => sessions.find(s => s.sourcePath === path)!);
  assert.deepEqual([first!.sourceProfile, second!.sourceProfile], profiles);
  assert.notEqual(first!.project?.id, second!.project?.id);
  assert.ok(sessions.every(s => s.workspacePath === metadata.cwd && s.project?.path === metadata.projectPath));
  const workspaces = await a.listWorkspaces([root, ...files]);
  assert.equal(workspaces.length, 2);
  assert.ok(workspaces.every(w => w.sessionCount === 1));
  for (const workspace of workspaces) {
    const [selected, ...rest] = await a.listSessions(workspace);
    assert.equal(rest.length, 0);
    const restored = await new GeminiCliAdapter().readSession(selected!);
    assert.equal(restored.turns[0]?.userText, `Question ${files.indexOf(selected!.sourcePath)}`);
  }
  await assert.rejects(a.readSession({ ...first!, sourcePath: second!.sourcePath }), /Gemini.*profile/i);
});

test('Gemini discovers nested native subagent journals and only links an unambiguous local parent', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-gemini-children-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const chats = join(root, 'tmp/project/chats'), child = join(chats, 'parent-id', 'worker_id.jsonl');
  const write = (path: string, id: string, kind: string, content: string) => put(path, [
    { sessionId: id, projectHash: 'project', kind },
    { id: 'u', type: 'user', content },
  ], true);
  await write(join(chats, 'session-parent.jsonl'), 'parent-id', 'main', 'Parent request');
  await write(child, 'worker_id', 'subagent', 'Worker request');
  await write(join(chats, 'parent-id', 'not_a_worker.jsonl'), 'not_a_worker', 'main', 'Misplaced main');
  await write(join(chats, 'parent-id', 'wrong_id.jsonl'), 'another_id', 'subagent', 'Mismatched identity');
  await write(join(chats, 'absent-parent', 'orphan_worker.jsonl'), 'orphan_worker', 'subagent', 'Orphan request');
  const a = new GeminiCliAdapter(), { sessions, warning } = await a.discoverLocal([root, child]);
  assert.ok(warning);
  assert.deepEqual(sessions.map(s => s.sessionId).sort(), ['orphan_worker', 'parent-id', 'worker_id']);
  const selected = sessions.find(s => s.sessionId === 'worker_id')!;
  assert.equal(selected.parentSessionId, 'parent-id');
  assert.equal(selected.relation, 'subagent');
  const orphan = sessions.find(s => s.sessionId === 'orphan_worker')!;
  assert.equal(orphan.parentSessionId, undefined);
  assert.equal(orphan.relation, 'subagent');
  const isolated = (await a.discoverLocal([child])).sessions;
  assert.deepEqual(isolated.map(s => [s.sessionId, s.parentSessionId]), [['worker_id', 'parent-id']]);
  const cold = new GeminiCliAdapter(), source = await cold.readSession(selected);
  assert.equal(source.parentSessionId, 'parent-id');
  assert.equal(source.relation, 'subagent');
  assert.deepEqual(source.turns.map(t => t.userText), ['Worker request']);
  const { header, events, manifest } = compileToDshV4(source, {
    sessionId: 'gemini-child', cwd: root, mode: 'full-fidelity', budget: { nativeMaxTokens: 512 },
  });
  validateDshV4Events(header, events);
  assert.equal(manifest.coverage.observedTurns, 1);
  assert.ok(manifest.activeContext.estimatedTokens <= 512);
  assert.doesNotMatch(JSON.stringify(events), /Parent request/);
  assert.equal((await cold.readSession(orphan)).relation, 'subagent');
  await assert.rejects(a.readSession({ ...selected, sourcePath: join(chats, 'parent-id', 'wrong_id.jsonl'), sessionId: 'another_id' }),
    /Gemini.*subagent/i);
  await write(join(chats, 'session-duplicate.jsonl'), 'parent-id', 'main', 'Ambiguous parent');
  const duplicate = (await a.discoverLocal([root])).sessions.find(s => s.sessionId === 'worker_id');
  assert.equal(duplicate?.parentSessionId, undefined);
  assert.equal((await cold.readSession(selected)).parentSessionId, undefined);
  await rm(join(chats, 'session-duplicate.jsonl'));
  await rm(join(chats, 'session-parent.jsonl'));
  await write(join(chats, 'session-reencoded.jsonl'), 'parent/id', 'main', 'Reencoded parent');
  const reencoded = join(chats, 'parent_id', 'reencoded_child.jsonl');
  await write(reencoded, 'reencoded:child', 'subagent', 'Reencoded child');
  const [match] = (await cold.discoverLocal([reencoded])).sessions;
  assert.equal(match?.parentSessionId, 'parent/id');
  await put(join(chats, 'session-other-project.jsonl'), [
    {sessionId: 'parent_id', projectHash: 'other', kind: 'main'},
    {id: 'u', type: 'user', content: 'Foreign project'},
  ], true);
  assert.equal((await cold.readSession(match!)).parentSessionId, 'parent/id');
  await write(join(chats, 'session-collision.jsonl'), 'parent_id', 'main', 'Colliding parent');
  assert.equal((await cold.discoverLocal([reencoded])).sessions[0]?.parentSessionId, undefined);
});

test('Gemini streams a large journal of superseded rows under a small V8 heap and binds the source hash', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-gemini-long-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'session-long.jsonl');
  const run = `
    import assert from 'node:assert/strict';
    import { createHash } from 'node:crypto';
    import { open } from 'node:fs/promises';
    import { GeminiCliAdapter } from ${JSON.stringify(new URL('../src/adapters/gemini-cli.ts', import.meta.url).href)};
    import { compileToDshV4 } from ${JSON.stringify(new URL('../src/compiler/dsh-v4.ts', import.meta.url).href)};
    import { validateDshV4Events } from ${JSON.stringify(new URL('../src/compiler/verify.ts', import.meta.url).href)};
    const path = process.argv[1];
    const hash = createHash('sha256'), file = await open(path, 'w');
    async function put(row) {
      const line = JSON.stringify(row) + '\\n';
      hash.update(line);
      await file.writeFile(line);
    }
    await put({ sessionId: 'long', projectHash: 'p' });
    await put({ id: 'first', type: 'user', content: 'ORIGINAL_VISIBLE' });
    const old = 'OBSOLETE_' + 'x'.repeat(1024 * 1024);
    for (let i = 0; i < 270; i++) {
      await put({ id: 'replaceable', type: 'gemini', content: old });
    }
    await put({ $rewindTo: 'replaceable' });
    await put({ id: 'latest', type: 'user', content: 'CURRENT_VISIBLE' });
    await file.close();
    const source = await new GeminiCliAdapter().readSession({ agentId: 'gemini-cli', sessionId: 'long', sourcePath: path });
    assert.equal(source.sourceHash, hash.digest('hex'));
    assert.deepEqual(source.turns.map(turn => turn.userText), ['ORIGINAL_VISIBLE', 'CURRENT_VISIBLE']);
    const { header, events, manifest } = compileToDshV4(source,
      { sessionId: 'gemini-long', cwd: process.cwd(), mode: 'full-fidelity', budget: { nativeMaxTokens: 512 } });
    validateDshV4Events(header, events);
    assert.equal(manifest.coverage.observedTurns, 2);
    assert.ok(manifest.activeContext.estimatedTokens <= 512);
    assert.doesNotMatch(JSON.stringify(events), /OBSOLETE_/);
  `;
  await promisify(execFile)(process.execPath, ['--max-old-space-size=64', '--input-type=module', '-e', run, path],
    { timeout: 30_000 });
});

test('WorkBuddy native spaces preserve project identity, membership and metadata-only sessions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-workbuddy-native-'));
  try {
    const path = join(root, 'workbuddy.db'), db = new DatabaseSync(path);
    try {
      db.exec(`
        CREATE TABLE spaces (id TEXT, user_id TEXT, name TEXT, status TEXT, transport TEXT, deleted_at INTEGER, primary_folder_path TEXT);
        CREATE TABLE space_folders (space_id TEXT, path TEXT, sort_order INTEGER);
        CREATE TABLE sessions (id TEXT, user_id TEXT, space_id TEXT, cwd TEXT, transport TEXT, deleted_at INTEGER,
          is_playground INTEGER, title TEXT, custom_title TEXT, created_at INTEGER, updated_at INTEGER);
        INSERT INTO spaces VALUES ('p1','acct','Same','active','local',-1,'/tmp/project'),
          ('p2','acct','Same','active','local',-1,'/tmp/project'), ('empty','acct','Empty','active','local',-1,NULL),
          ('deleted','acct','Deleted','active','local',1,NULL);
        INSERT INTO space_folders VALUES ('p1','/tmp/second-folder',0);
        INSERT INTO sessions VALUES ('good','acct','p1','/tmp/different-cwd','local',-1,0,'Auto','User title',1,2),
          ('generated','acct','p2','/tmp/project','local',-1,0,NULL,NULL,1,2),
          ('missing','acct','p2','/tmp/project','local',NULL,0,'Missing',NULL,1,2),
          ('ambiguous','acct','p2','/tmp/project','local',-1,0,'Ambiguous',NULL,1,2),
          ('foreign','other','p1','/tmp/project','local',-1,0,'Foreign account',NULL,1,2),
          ('removed','acct','p1','/tmp/project','local',100,0,NULL,NULL,1,2),
          ('cloud','acct','p1','/tmp/project','cloud',-1,0,NULL,NULL,1,2),
          ('play','acct','p1','/tmp/project','local',-1,1,NULL,NULL,1,2);
      `);
    } finally { db.close(); }
    const before = await readFile(path);
    const rows = [
      {type:'message',sessionId:'good',role:'user',content:[{type:'input_text',text:'<user_query>Native question</user_query>'}]},
      {type:'function_call',sessionId:'good',callId:'tool',name:'read_file',arguments:{path:'a.ts'}},
      {type:'function_call_result',sessionId:'good',callId:'tool',output:'Missing',status:'error'},
      {type:'message',sessionId:'good',role:'assistant',content:[{type:'output_text',text:'Native answer'}]},
      {type:'ai-title',sessionId:'good',aiTitle:'Transcript title'},
    ];
    await put(join(root, 'projects/p/good.jsonl'), rows, true);
    await put(join(root, 'projects/p/generated.jsonl'),
      [rows[0], rows.at(-1)!].map(row => ({...row, sessionId:'generated'})), true);
    await put(join(root, 'projects/p/missing.ndjson'), rows, true);
    for (const group of ['a','b']) await put(join(root, `projects/${group}/ambiguous.jsonl`), rows, true);
    for (const id of ['good','removed']) {
      await put(join(root, `cache/history/ws/${id}/index.json`), {messages:[{id:'m',role:'user'}]});
      await put(join(root, `cache/history/ws/${id}/messages/m.json`), {message:{role:'user',content:'Do not use stale cache'}});
    }
    const other = join(dirname(root), `${basename(root)}-other`);
    const alternate = join(other, 'history/ws/good/index.json');
    try {
      await put(alternate, {messages:[{id:'m',role:'user'}]});
      await put(join(dirname(alternate), 'messages/m.json'), {message:{role:'user',content:'Other profile prompt'}});
      const a = new WorkBuddyAdapter(), separated = await a.discoverLocal([root, join(root, 'cache'), other]);
      assert.equal(separated.sessions.filter(s => s.sessionId === 'good').length, 2);
      assert.equal((await a.readSession(separated.sessions.find(s => s.sourcePath === alternate)!)).turns[0]?.userText,
        'Other profile prompt');
      assert.ok(!separated.sessions.some(s => s.sessionId === 'removed'));
    } finally { await rm(other, { recursive: true, force: true }); }
    const adapter = new WorkBuddyAdapter(), roots = [root, join(root, 'cache'), path];
    const discovery = await adapter.discoverLocal(roots);
    assert.deepEqual(discovery.projects?.map(p => p.displayName).sort(), ['Empty','Same','Same']);
    assert.equal(new Set(discovery.projects?.map(p => p.id)).size, 3);
    assert.deepEqual(discovery.sessions.map(s => s.sessionId).sort(), ['ambiguous','foreign','generated','good','missing']);
    const good = discovery.sessions.find(s => s.sessionId === 'good')!;
    assert.equal(good.title, 'User title');
    assert.equal(good.workspacePath, '/tmp/different-cwd');
    assert.deepEqual(good.project?.roots, ['/tmp/project','/tmp/second-folder']);
    assert.equal(discovery.sessions.find(s => s.sessionId === 'foreign')?.projectSource, 'unassigned');
    assert.deepEqual(discovery.sessions.filter(s => s.bodyAvailable).map(s => s.sessionId).sort(), ['generated','good']);
    const generated = discovery.sessions.find(s => s.sessionId === 'generated')!;
    assert.equal(generated.title, 'Transcript title');
    assert.equal((await new WorkBuddyAdapter().readSession(generated)).title, 'Transcript title');
    const native = await adapter.readSession(good);
    assert.equal(native.title, good.title);
    assert.equal((await new WorkBuddyAdapter().readSession({
      agentId: good.agentId, sessionId: good.sessionId, sourcePath: good.sourcePath,
    })).title, good.title);
    assert.equal(native.turns[0]?.userText, 'Native question');
    assert.equal(native.turns[0]?.steps.at(-1)?.assistantText, 'Native answer');
    assert.equal(native.turns[0]?.steps[0]?.toolCalls[0]?.isError, true);
    const compiled = compileToDshV4(native, {mode:'full-fidelity',sessionId:'imported',cwd:'/tmp/project',redactSecrets:true});
    validateDshV4Events(compiled.header, compiled.events);
    assert.equal(compiled.events.find(event => event.type === 'session/title')?.data.title, good.title);
    await assert.rejects(adapter.readSession(discovery.sessions.find(s => s.sessionId === 'missing')!), /no uniquely located/);
    await put(good.sourcePath, [{...rows[0],sessionId:'other'}], true);
    await assert.rejects(adapter.readSession(good), /identity/);
    const workspace = (await adapter.listWorkspaces(roots)).find(w => w.id === good.project?.id)!;
    assert.deepEqual((await adapter.listSessions(workspace)).map(s => s.sessionId), ['good']);
    assert.deepEqual(await readFile(path), before);
  } finally { await rm(root, {recursive:true,force:true}); }
});

test('WorkBuddy uses one matching cache when the native catalog lacks a transcript and revalidates eligibility on cold read', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-workbuddy-fallback-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'workbuddy.db'), db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE spaces (id TEXT, user_id TEXT, name TEXT, status TEXT, transport TEXT, deleted_at INTEGER, primary_folder_path TEXT);
    CREATE TABLE sessions (id TEXT, user_id TEXT, space_id TEXT, cwd TEXT, transport TEXT, deleted_at INTEGER,
      is_playground INTEGER, title TEXT, created_at INTEGER, updated_at INTEGER);
    INSERT INTO spaces VALUES ('p','acct','Native project','active','local',-1,'/tmp/project');
    INSERT INTO sessions VALUES ('missing','acct','p','/tmp/project','local',-1,0,'Native name',1,2),
      ('duplicate','acct','p','/tmp/project','local',-1,0,'First copy',1,2),
      ('duplicate','other','p','/tmp/project','cloud',-1,0,'Second copy',1,2);
  `);
  const makeCache = async (where: string, id: string) => {
    const cache = join(root, where, createHash('md5').update('/tmp/project').digest('hex'), id, 'index.json');
    await put(cache, {messages:[{id:'m',role:'user'}]});
    await put(join(dirname(cache), 'messages/m.json'), {message:{role:'user',content:'Observed only in cache'}});
    return cache;
  };
  const cache = await makeCache('history', 'missing'), ambiguous = await makeCache('history', 'duplicate');
  const adapter = new WorkBuddyAdapter(), { sessions } = await adapter.discoverLocal([root]);
  const row = sessions.find(s => s.sessionId === 'missing')!;
  assert.equal(row.sourcePath, cache);
  assert.equal(row.sourceProfile, root);
  assert.equal(row.title, 'Native name');
  assert.equal(row.project?.displayName, 'Native project');
  assert.equal(row.bodyAvailable, true);
  const read = await new WorkBuddyAdapter().readSession(row);
  assert.equal(read.title, row.title);
  assert.equal(read.turns[0]?.userText, 'Observed only in cache');
  assert.equal(read.activeContext, undefined);
  assert.equal(sessions.find(s => s.sessionId === 'duplicate')?.bodyAvailable, false);
  await assert.rejects(adapter.readSession({ agentId: adapter.id, sessionId: 'duplicate', sourcePath: ambiguous }), /ambiguous/i);
  db.exec("UPDATE sessions SET title='Native rename' WHERE id='missing'");
  assert.notEqual((await adapter.readSession(row)).sourceHash, read.sourceHash);
  await makeCache('second/history', 'missing');
  const revised = await adapter.discoverLocal([root, join(root, 'second')]);
  assert.equal(revised.sessions.find(s => s.sessionId === 'missing')?.bodyAvailable, false);
  db.exec("UPDATE sessions SET deleted_at=99 WHERE id='missing'");
  await assert.rejects(adapter.readSession(row), /eligible local session/i);
  assert.ok(!(await adapter.discoverLocal([root])).sessions.some(s => s.sessionId === 'missing'));
});

test('Codex legacy event messages are supported without duplicating modern response_item messages across roots', async()=>{
  const root=await mkdtemp(join(tmpdir(),'dsh-codex-roots-'));
  try{
    const data=[{type:'session_meta',payload:{id:'s1',cwd:'/tmp/project'}},{type:'event_msg',payload:{type:'user_message',message:'Legacy prompt'}},{type:'event_msg',payload:{type:'agent_message',message:'Legacy answer'}}];
    await put(join(root,'one/legacy.jsonl'),data,true);
    await put(join(root,'two/modern.jsonl'),[...data,{type:'session_meta',payload:{id:'s2',cwd:'/tmp/project'}},{type:'response_item',payload:{type:'message',role:'user',content:'Modern prompt'}}],true);
    const adapter=new CodexAdapter(),workspaces=await adapter.listWorkspaces([join(root,'one'),join(root,'two')]);assert.equal(workspaces.length,1);assert.equal(workspaces[0]!.sessionCount,2);
    const sessions=await adapter.listSessions(workspaces[0]!);assert.equal(sessions.length,2);
    const legacy=await adapter.readSession(sessions.find(s=>s.sessionId==='s1')!);assert.equal(legacy.turns[0]!.steps[0]!.assistantText,'Legacy answer');
    const modern=await adapter.readSession(sessions.find(s=>s.sessionId==='s2')!);assert.equal(modern.turns.length,1);assert.equal(modern.turns[0]!.userText,'Modern prompt');
  }finally{await rm(root,{recursive:true,force:true});}
});

test('Cursor workspace/global composer discovery does not duplicate sessions; conversationMap fallback works', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cursor-'));
  try {
    await put(join(root, 'workspaceStorage/ws/workspace.json'), { folder: 'file:///tmp/project' });
    const ws = new DatabaseSync(join(root, 'workspaceStorage/ws/state.vscdb'));
    ws.exec('CREATE TABLE ItemTable(key TEXT PRIMARY KEY, value TEXT)');
    ws.prepare('INSERT INTO ItemTable VALUES (?,?)').run('composer.composerData', JSON.stringify({ allComposers: [{ composerId: 'c1', name: 'Test' }] })); ws.close();
    await mkdir(join(root, 'globalStorage'));
    const db = new DatabaseSync(join(root, 'globalStorage/state.vscdb')); db.exec('CREATE TABLE cursorDiskKV(key TEXT PRIMARY KEY,value TEXT)');
    db.prepare('INSERT INTO cursorDiskKV VALUES (?,?)').run('composerData:c1', JSON.stringify({ conversationMap: { a: { type: 1, text: 'Hello' }, b: { type: 2, text: 'World' } } })); db.close();
    const adapter = new CursorAdapter(), workspaces = await adapter.listWorkspaces([root]);
    assert.equal(workspaces.length, 1); assert.equal(workspaces[0]!.sessionCount, 1);
    const sessions = await adapter.listSessions(workspaces[0]!); assert.equal(sessions.length, 1);
    const canonical = await adapter.readSession(sessions[0]!); assert.equal(canonical.turns[0]!.userText, 'Hello'); assert.equal(canonical.turns[0]!.steps[0]!.assistantText, 'World');
    const writable = new DatabaseSync(join(root, 'globalStorage/state.vscdb'));
    try {
      const add = writable.prepare('INSERT INTO cursorDiskKV VALUES (?,?)');
      add.run('composerData:no-text',JSON.stringify({fullConversationHeadersOnly:[{bubbleId:'absent'}]}));
      add.run('composerData:modern',JSON.stringify({fullConversationHeadersOnly:[{bubbleId:'u'},{bubbleId:'a'}]}));
      add.run('bubbleId:modern:u',JSON.stringify({type:1,text:'Modern prompt'}));
      add.run('bubbleId:modern:a',JSON.stringify({type:2,text:'Modern response'}));
    } finally { writable.close(); }
    const discovered = (await adapter.discoverLocal([root])).sessions;
    assert.deepEqual(discovered.filter(s => s.bodyAvailable).map(s => s.sessionId).sort(), ['c1','modern']);
    await assert.rejects(adapter.readSession(discovered.find(s => s.sessionId === 'no-text')!), /no locally readable/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('OpenCode SQLite public parts and completed/error tools are readable without database writes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-opencode-'));
  try {
    const path = join(root, 'opencode.db'), db = new DatabaseSync(path);
    db.exec('CREATE TABLE session(id TEXT,directory TEXT,title TEXT,time_created INTEGER,time_updated INTEGER); CREATE TABLE message(id TEXT,session_id TEXT,time_created INTEGER,data TEXT); CREATE TABLE part(id TEXT,message_id TEXT,time_created INTEGER,data TEXT)');
    db.prepare('INSERT INTO session VALUES (?,?,?,?,?)').run('s','/tmp/project','Test',1700000000000,1700000000001);
    db.prepare('INSERT INTO message VALUES (?,?,?,?)').run('m1','s',1700000000000,JSON.stringify({role:'user'}));
    db.prepare('INSERT INTO message VALUES (?,?,?,?)').run('m2','s',1700000000001,JSON.stringify({role:'assistant'}));
    const p = db.prepare('INSERT INTO part VALUES (?,?,?,?)');
    p.run('p1','m1',0,JSON.stringify({type:'text',text:'Hello'})); p.run('p2','m2',1,JSON.stringify({type:'reasoning',text:'private'}));
    p.run('p3','m2',2,JSON.stringify({type:'tool',callID:'t1',tool:'read_file',state:{input:{},output:'ok',status:'completed'}})); db.close();
    const before = await readFile(path), adapter = new OpenCodeAdapter();
    const workspaces = await adapter.listWorkspaces([path]), sessions = await adapter.listSessions(workspaces[0]!);
    const canonical = await adapter.readSession(sessions[0]!); assert.equal(canonical.droppedThinkingCount,1); assert.equal(canonical.turns[0]!.steps[0]!.toolCalls[0]!.resultText,'ok');
    assert.deepEqual(await readFile(path),before);
  } finally { await rm(root, { recursive:true,force:true }); }
});

test('OpenCode session_v2 is discovered with native project identity and read in seq/ordinal order', async t => {
  const root = await mkdtemp(join(tmpdir(),'opencode-v2-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const path = join(root,'opencode.db'), db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE project (id TEXT, worktree TEXT, name TEXT);
      INSERT INTO project VALUES ('project','/tmp/project','Native project');
      CREATE TABLE session_v2 (id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER,
        project_id TEXT, parent_id TEXT, time_archived INTEGER);
      INSERT INTO session_v2 VALUES ('s','/tmp/checkout','New format',1,20,'project',NULL,NULL),
        ('reasoning-only','/tmp/checkout','No public text',1,21,'project','s',22);
      CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);
      INSERT INTO session_message VALUES ('answer','s','assistant',2,10,'{}'),
        ('prompt','s','user',1,20,'{"text":"V2 prompt"}'), ('private','reasoning-only','assistant',1,1,'{}');
      CREATE TABLE session_part (message_id TEXT, type TEXT, ordinal INTEGER, call_id TEXT, data TEXT);
      INSERT INTO session_part VALUES ('answer','text',2,NULL,'{"text":"V2 answer"}'),
        ('answer','tool',1,'call','{"name":"read","state":{"status":"completed","content":[{"type":"text","text":"Ok"}]}}'),
        ('private','reasoning',1,NULL,'{"text":"Do not export"}');
    `);
  } finally { db.close(); }
  const adapter = new OpenCodeAdapter();
  const {sessions} = await adapter.discoverLocal([path]);
  assert.equal(sessions.length,2);
  const good = sessions.find(s => s.sessionId === 's')!;
  assert.equal(good.project?.path,'/tmp/project');
  assert.equal(good.workspacePath,'/tmp/checkout');
  assert.equal(good.bodyAvailable,true);
  const metadata = sessions.find(s => s.sessionId === 'reasoning-only')!;
  assert.equal(metadata.bodyAvailable,false);
  assert.equal(metadata.archived,true);
  await assert.rejects(adapter.readSession(metadata),/no locally readable/);
  const result = await adapter.readSession(good);
  assert.equal(result.turns[0]?.userText,'V2 prompt');
  assert.equal(result.turns[0]?.steps[0]?.assistantText,'V2 answer');
  assert.equal(result.turns[0]?.steps[0]?.toolCalls[0]?.resultText,'Ok');
});

test('Zstd JSONL discovery/reading handles corrupt files and inflated byte limits without hangs', { timeout: 5000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-zstd-'));
  try {
    const path = join(root, 'session.jsonl.zst');
    await writeFile(path,zstdCompressSync(Buffer.from(JSON.stringify({type:'session_meta',payload:{id:'s',cwd:'/tmp/project'}})+'\n'+JSON.stringify({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'Hi'}]}})+'\n')));
    assert.equal((await readHeadLines(path)).length,2); assert.equal((await readJsonlFile(path)).rows.length,2);
    const adapter = new CodexAdapter(), workspaces = await adapter.listWorkspaces([root]); assert.equal(workspaces[0]!.sessionCount,1);
    const sessions = await adapter.listSessions(workspaces[0]!); assert.equal((await adapter.readSession(sessions[0]!)).turns[0]!.userText,'Hi');
    await writeFile(path,zstdCompressSync(Buffer.from(JSON.stringify({text:'a'.repeat(10000)})+'\n')));
    await assert.rejects(readJsonlFile(path,1000),/size limit/);
    await writeFile(path,'corrupt zstd'); await assert.rejects(readJsonlFile(path)); await assert.rejects(readHeadLines(path));
  } finally { await rm(root,{recursive:true,force:true}); }
});

test('Registry exposes compatibility and isolates unsupported schema failures', async () => {
  const adapter = fileAgentAdapters()[0]!;
  const registry = new AdapterRegistry([{ ...adapter, id:'broken', displayName:'Broken', vendor:'Test', storageKind:'json',
    detect: async () => { throw new Error('unsupported'); }, listWorkspaces: async () => [], listSessions: async () => [], readSession: async () => { throw new Error(); } }, adapter]);
  const results = await registry.detectAll({},false); assert.equal(results[0]!.warning,'unsupported'); assert.equal(results[1]!.compatibility,'partial');
});
