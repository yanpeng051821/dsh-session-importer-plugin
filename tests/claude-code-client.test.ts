import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import { sanitizeSessionForRelay } from '../src/relay/format.ts';

test('Claude Code labels only unambiguous clients in the existing local head sample', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-clients-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  await mkdir(project);
  const put = async (id: string, entrypoint: unknown, ...rest: object[]) => {
    const first = { type: 'user', sessionId: id, cwd: root, timestamp: '2026-01-01T00:00:00Z',
      entrypoint, message: { role: 'user', content: 'First question' } };
    await writeFile(join(project, id + '.jsonl'), [first, ...rest].map(row => JSON.stringify(row)).join('\n'));
  };
  await put('a', 'desktop', { type: 'assistant', sessionId: 'a', entrypoint: 'desktop',
    message: { role: 'assistant', content: 'First answer' } });
  await put('b', 'cli', { isSidechain: true, entrypoint: 'desktop' });
  await put('c', undefined, { type: 'assistant', sessionId: 'c', entrypoint: 'ide' });
  await put('d', 'cli', { entrypoint: 'desktop' }, { entrypoint: 'cli' });
  await put('e', 'private-desktop-label', { entrypoint: 'desktop' });
  await put('f', undefined, { message: { entrypoint: 'cli' } });
  await put('g', 'ide', { sessionId: 'another', cwd: '/unrelated', entrypoint: 'ide' });
  await put('h', undefined, ...Array(29).fill({ type: 'progress' }), { entrypoint: 'desktop' });
  await put('i', { value: 'desktop' });
  const adapter = new ClaudeCodeAdapter();
  const { sessions } = await adapter.discoverLocal([root]);
  const byId = new Map(sessions.map(s => [s.sessionId, s]));
  assert.equal(sessions.length, 9);
  assert.equal(new Set(sessions.map(s => s.project?.id)).size, 1);
  assert.equal(byId.get('a')?.sourceClient, 'desktop');
  assert.equal(byId.get('b')?.sourceClient, 'cli');
  assert.equal(byId.get('c')?.sourceClient, 'ide');
  for (const id of ['d', 'e', 'f', 'g', 'h', 'i']) assert(!('sourceClient' in byId.get(id)!));
  assert.doesNotMatch(JSON.stringify(sessions), /private-desktop-label|entrypoint/);
  for (const id of ['a', 'e']) {
    const session = await adapter.readSession(byId.get(id)!);
    assert.equal(session.turns[0].userText, 'First question');
    if (id === 'a') assert.equal(session.turns[0].steps[0].assistantText, 'First answer');
    const relay = sanitizeSessionForRelay(session, { publisherHost: 'sample' });
    assert.doesNotMatch(JSON.stringify([session, relay]), /sourceClient|entrypoint|private-desktop-label/);
  }
});
