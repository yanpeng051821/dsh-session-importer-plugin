import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { CodeBuddyAdapter } from '../src/adapters/codebuddy.ts';
import { GeminiCliAdapter } from '../src/adapters/gemini-cli.ts';
import { computeFileHash } from '../src/ir/normalize.ts';

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

async function snapshotFileIntegrity(filePath: string): Promise<{ mtimeMs: number; sha256: string }> {
  const st = await stat(filePath);
  const sha256 = await computeFileHash(filePath);
  return { mtimeMs: st.mtimeMs, sha256 };
}

test('ClaudeCodeAdapter parses turns, drops thinking/signature & local noise, tolerates bad JSONL line, and stays strictly read-only', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-imp-claude-'));
  try {
    const projectDir = join(tmp, '-tmp-demo-project');
    await mkdir(projectDir, { recursive: true });
    const sessionFile = join(projectDir, 'claude-sess-001.jsonl');
    await copyFile(join(fixturesDir, 'claude-sample.jsonl'), sessionFile);

    const before = await snapshotFileIntegrity(sessionFile);

    const adapter = new ClaudeCodeAdapter();
    const detect = await adapter.detect([tmp]);
    assert.equal(detect.detected, true);
    assert.ok(detect.roots.includes(await realpath(tmp)));

    const workspaces = await adapter.listWorkspaces([tmp]);
    assert.equal(workspaces.length, 1);
    assert.equal(workspaces[0]!.path, '/tmp/demo-project');
    assert.equal(workspaces[0]!.sessionCount, 1);

    const sessions = await adapter.listSessions(workspaces[0]!);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]!.sessionId, 'claude-sess-001');
    assert.match(sessions[0]!.title, /Fix the retry backoff bug/);

    const canonical = await adapter.readSession({
      agentId: adapter.id,
      sessionId: sessions[0]!.sessionId,
      sourcePath: sessions[0]!.sourcePath,
      workspacePath: workspaces[0]!.path,
    });

    assert.equal(canonical.sourceAgent, 'claude-code');
    assert.equal(canonical.turns.length, 2);
    assert.equal(canonical.droppedThinkingCount, 1);
    assert.ok(canonical.droppedSystemInjections >= 1);
    assert.equal(canonical.compactions.length, 1);
    assert.deepEqual(canonical.changedFiles, ['src/client.ts']);
    assert.equal(canonical.turns[0]!.steps[0]!.toolCalls.length, 1);
    assert.equal(canonical.turns[0]!.steps[0]!.toolCalls[0]!.resultText, 'Successfully updated src/client.ts');
    assert.ok(canonical.warnings.some((w) => w.includes('malformed')));

    const after = await snapshotFileIntegrity(sessionFile);
    assert.deepEqual(after, before);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('CodexAdapter strips AGENTS.md, environment_context, developer permissions, and reasoning', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-imp-codex-'));
  try {
    const datedDir = join(tmp, '2026', '11', '21');
    await mkdir(datedDir, { recursive: true });
    const sessionFile = join(datedDir, 'rollout-codex-001.jsonl');
    await copyFile(join(fixturesDir, 'codex-sample.jsonl'), sessionFile);

    const before = await snapshotFileIntegrity(sessionFile);

    const adapter = new CodexAdapter();
    const workspaces = await adapter.listWorkspaces([tmp]);
    assert.equal(workspaces.length, 1);
    assert.equal(workspaces[0]!.path, '/tmp/codex-project');

    const sessions = await adapter.listSessions(workspaces[0]!);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]!.sessionId, 'codex-sess-001');
    assert.match(sessions[0]!.title, /Refactor parser\.ts/);

    const canonical = await adapter.readSession({
      agentId: adapter.id,
      sessionId: sessions[0]!.sessionId,
      sourcePath: sessions[0]!.sourcePath,
      workspacePath: workspaces[0]!.path,
    });

    assert.equal(canonical.turns.length, 1);
    assert.equal(canonical.turns[0]!.userText, 'Refactor parser.ts to stream lines instead of readFileSync');
    assert.equal(canonical.droppedThinkingCount, 1);
    assert.equal(canonical.droppedSystemInjections, 3);
    assert.deepEqual(canonical.changedFiles, ['src/parser.ts']);

    const after = await snapshotFileIntegrity(sessionFile);
    assert.deepEqual(after, before);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('CodeBuddyAdapter parses messages, function_call pairs, unclosed calls, and strips reasoning', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-imp-cb-'));
  try {
    const sessionFile = join(tmp, 'cb-sess-001.jsonl');
    await copyFile(join(fixturesDir, 'codebuddy-sample.jsonl'), sessionFile);

    const before = await snapshotFileIntegrity(sessionFile);

    const adapter = new CodeBuddyAdapter();
    const workspaces = await adapter.listWorkspaces([tmp]);
    assert.equal(workspaces.length, 1);

    const sessions = await adapter.listSessions(workspaces[0]!);
    assert.equal(sessions.length, 1);

    const canonical = await adapter.readSession({
      agentId: adapter.id,
      sessionId: sessions[0]!.sessionId,
      sourcePath: sessions[0]!.sourcePath,
      workspacePath: workspaces[0]!.path,
    });

    assert.equal(canonical.turns.length, 1);
    assert.equal(canonical.droppedThinkingCount, 1);
    assert.deepEqual(canonical.changedFiles, ['deploy.sh']);
    const toolCalls = canonical.turns[0]!.steps.flatMap((s) => s.toolCalls);
    assert.equal(toolCalls.length, 2);
    assert.equal(toolCalls[0]!.resultText, 'Wrote deploy.sh successfully');
    assert.equal(toolCalls[1]!.resultText, undefined);

    const after = await snapshotFileIntegrity(sessionFile);
    assert.deepEqual(after, before);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('GeminiCliAdapter discovers project chats JSON, drops thoughts, and extracts tool calls', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-imp-gemini-'));
  try {
    const chatsDir = join(tmp, 'abc123hash', 'chats');
    await mkdir(chatsDir, { recursive: true });
    const sessionFile = join(chatsDir, 'session-2026-11-22.json');
    await copyFile(join(fixturesDir, 'gemini-sample.json'), sessionFile);

    const before = await snapshotFileIntegrity(sessionFile);

    const adapter = new GeminiCliAdapter();
    const workspaces = await adapter.listWorkspaces([tmp]);
    assert.equal(workspaces.length, 1);
    assert.equal(workspaces[0]!.path, '/tmp/gemini-project');

    const sessions = await adapter.listSessions(workspaces[0]!);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]!.sessionId, 'gemini-sess-001');

    const canonical = await adapter.readSession({
      agentId: adapter.id,
      sessionId: sessions[0]!.sessionId,
      sourcePath: sessions[0]!.sourcePath,
      workspacePath: workspaces[0]!.path,
    });

    assert.equal(canonical.turns.length, 1);
    assert.equal(canonical.droppedThinkingCount, 1);
    assert.equal(canonical.turns[0]!.steps[0]!.toolCalls.length, 1);
    assert.equal(canonical.turns[0]!.steps[0]!.toolCalls[0]!.name, 'read_file');

    const after = await snapshotFileIntegrity(sessionFile);
    assert.deepEqual(after, before);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
