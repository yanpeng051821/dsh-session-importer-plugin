import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateRepository, githubAccount, validateRepositoryName } from '../src/relay/github-account.ts';

test('private repository creation uses confirmed account and private-only arguments', async () => {
  const commands: string[][] = [];
  const result = await createPrivateRepository('alice', 'agent-sessions', async args => {
    commands.push([...args]);
    if (args[0] === 'api') return JSON.stringify({ login: 'alice' });
    if (args[1] === 'view') return JSON.stringify({ isPrivate: true, url: 'https://github.com/alice/agent-sessions' });
    return '';
  });
  assert.equal(result.remoteUrl, 'https://github.com/alice/agent-sessions.git');
  assert.deepEqual(commands[1], ['repo', 'create', 'alice/agent-sessions', '--private']);
  assert.throws(() => validateRepositoryName('--public'), /Repository name/);
  assert.throws(() => validateRepositoryName('other/repository'), /Repository name/);
  await assert.rejects(createPrivateRepository('alice', 'repo', async () => JSON.stringify({ login: 'bob' })), /account changed/);
  await assert.rejects(githubAccount(async () => { throw new Error('missing CLI'); }), /gh auth login/);
  await assert.rejects(createPrivateRepository('alice', 'repo', async args => args[0] === 'api' ? JSON.stringify({ login: 'alice' }) : args[1] === 'view' ? JSON.stringify({ isPrivate: false }) : ''), /verified as private/);
});
