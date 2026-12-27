import test from 'node:test';
import assert from 'node:assert/strict';
import { checkGithubRepoPrivate, requireGithubPrivateRepo } from '../src/relay/git-ops.ts';

test('privacy gate accepts only verified private GitHub repositories for host workflows', async () => {
  const output = (value: unknown) => async () => ({ stdout: JSON.stringify(value), stderr: '' });
  assert.equal((await checkGithubRepoPrivate('git@github.com:example/private.git', output({ isPrivate: true, visibility: 'PRIVATE' }))).checked, true);
  await assert.rejects(checkGithubRepoPrivate('https://github.com/example/internal', output({ isPrivate: false, visibility: 'INTERNAL' })), /private repository/);
  await assert.rejects(checkGithubRepoPrivate('https://github.com/example/internal', output({ visibility: 'INTERNAL' })), /private repository/);
  await assert.rejects(checkGithubRepoPrivate('https://github.com/example/public', output({ isPrivate: true, visibility: 'PUBLIC' })), /private repository/);
  await assert.rejects(checkGithubRepoPrivate('https://github.com/example/private', output(null)), /Unexpected output/);
  await assert.rejects(requireGithubPrivateRepo('/tmp/local.git'), /verified private GitHub/);
  await assert.rejects(requireGithubPrivateRepo('https://other.example/example/repo'), /verified private GitHub/);
});
