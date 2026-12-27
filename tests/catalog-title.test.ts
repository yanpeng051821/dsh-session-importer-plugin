import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { catalogName } from '../src/catalog-title.ts';
import { LocalSessionIndex } from '../src/local-index.ts';

const uuid = '5cb4fc95-3744-4eef-9cd2-6ff21bcbaa01';
const machine = 'sample-project-developer-1782725537158-anthropic.claude-example-v1';

test('catalog distinguishes opaque labels from real technical titles', () => {
  for (const name of [uuid, machine, machine.slice(0,-3) + '…', 'a'.repeat(32), '', '   ', 'New Session', '未命名会话']) {
    assert.equal(catalogName(name), undefined);
  }
  assert.equal(catalogName('native-thread-22', 'native-thread-22'), undefined);
  for (const label of ['排查 UUID 冲突', '升级 anthropic.claude-example', 'agent-service-v1', 'QPS 1234567890123', 'Review ' + uuid]) {
    assert.equal(catalogName(label), label);
  }
  assert.equal(catalogName('ssh alice@example.test HIDDEN'), 'SSH connection');
  assert.equal(catalogName('排查 password=HIDDEN 超时'), '排查 password=[REDACTED] 超时');
});

test('Claude local index prefers valid existing names without displaying hidden prompts or other sessions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'fixture-titles-'));
  t.after(() => rm(root, { recursive:true, force:true }));
  const dir = join(root, 'demo');
  await mkdir(dir);
  const transcripts = [
    { id:'renamed', records:[{type:'custom-title',customTitle:'改名后的标题'}, {type:'ai-title',aiTitle:'自动标题'}] },
    { id:'auto', records:[{type:'custom-title',customTitle:machine}, {type:'ai-title',aiTitle:'有效自动标题'},
      {type:'custom-title',sessionId:'other',customTitle:'HIDDEN_FOREIGN'}, {type:'custom-title',isSidechain:true,customTitle:'HIDDEN_CHILD'}] },
    { id:'summary', records:[{type:'custom-title',customTitle:machine}, {type:'summary',summary:'梳理历史问题'}] },
    { id:'indexed', records:[{type:'ai-title',aiTitle:machine}] },
    { id:'unlabelled', records:[{type:'ai-title',aiTitle:machine}] },
    { id:'redacted', records:[{type:'ai-title',aiTitle:'排查 password=HIDDEN 超时'}] },
  ];
  for (const {id,records} of transcripts) {
    const body = [
      {type:'user',message:{content:'HIDDEN_BODY'},sessionId:id,cwd:'/example/demo',timestamp:'2026-10-22T09:00:00Z'},
      ...records,
    ];
    await writeFile(join(dir,id+'.jsonl'), body.map(row=>JSON.stringify(row)).join('\n'));
  }
  await writeFile(join(dir,'sessions-index.json'),JSON.stringify({
    entries:[{sessionId:'indexed',summary:'来自原索引'}, {sessionId:uuid,projectPath:'/example/notes'},
      {sessionId:'header',customTitle:'离线项目',summary:'旧摘要'}],
  }));
  const adapter = new ClaudeCodeAdapter();
  adapter.detect = async () => ({agentId:adapter.id,displayName:adapter.displayName,vendor:adapter.vendor,storageKind:'jsonl',detected:true,roots:[root]});
  const index = new LocalSessionIndex(new AdapterRegistry([adapter]), () => ({}));
  const { sessions } = await index.snapshot();
  const names = Object.fromEntries(sessions.map(row=>[row.sessionId,row.title]));
  assert.deepEqual(names, {renamed:'改名后的标题', auto:'有效自动标题', summary:'梳理历史问题', indexed:'来自原索引',
    unlabelled:'demo · 未命名会话',redacted:'排查 password=[REDACTED] 超时',header:'离线项目',[uuid]:'notes · 未命名会话'});
  assert.equal(sessions.find(s=>s.sessionId===uuid)?.bodyAvailable, false);
  assert.equal((await index.query(new URLSearchParams({q:uuid}))).sessions[0]?.sessionId, uuid);
  assert.doesNotMatch(JSON.stringify(sessions), /HIDDEN/);
});

test('fallback labels are stable across pages, ordering, scope and cached history, without additional scans', async () => {
  const adapter = new ClaudeCodeAdapter();
  adapter.detect = async () => ({agentId:adapter.id,displayName:adapter.displayName,vendor:adapter.vendor,storageKind:'jsonl',detected:true,roots:[]});
  const at = new Date(2026,5,21,15,20).getTime();
  const rows = ['a','b','c','d'].map((sessionId,i) => ({
    sessionId, title:machine, agentId:adapter.id, bodyAvailable:true, sizeBytes:100, archived:false,
    createdAt:at, updatedAt:at+60_000*(i>1?1:0), sourcePath:'/hidden/'+sessionId,
    projectSource:'native' as const, project:i===3 ? undefined : {projectSource:'native' as const,
      agentId:adapter.id, id:'project', path:'/demo', displayName:'示例'},
  }));
  let scans=0;
  adapter.discoverLocal=async()=>({sessions:++scans===1 ? rows : [...rows].reverse()});
  const index = new LocalSessionIndex(new AdapterRegistry([adapter]), () => ({}));
  const {sessions} = await index.snapshot();
  const names = Object.fromEntries(sessions.map(s=>[s.sessionId,s.title]));
  assert.match(names.a, /^示例 · 未命名会话 15:20 · [a-f0-9]{6}$/);
  assert.notEqual(names.a,names.b);
  assert.equal(names.c,'示例 · 未命名会话 15:21');
  assert.equal(names.d,'未命名会话 · 06/21 15:21');
  assert.equal((await index.cachedTitleLookup())(adapter.id,'a','/hidden/a'), names.a);
  assert.equal((await index.query(new URLSearchParams({pageSize:'1'}))).sessions[0]!.title,names.c);
  assert.equal(scans,1);
  assert.deepEqual((await index.snapshot(true)).sessions,sessions);
});
