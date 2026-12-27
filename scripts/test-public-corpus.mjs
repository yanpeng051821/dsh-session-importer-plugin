import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const revision = '40eba3cf83eec6e708f121ee0edba021289b4e40';
const kimiRevision = 'af185099019e8995adaf286ec0dfcc67fbba70c5';
const [checkout, kimiCheckout, ...extra] = process.argv.slice(2);
if (!checkout || extra.length) throw new Error('Usage: node scripts/test-public-corpus.mjs <AgentsView checkout> [Kimi Code checkout]');
function verifyCheckout(path, expected, name) {
  if (execFileSync('git', ['-C', path, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() !== expected ||
      execFileSync('git', ['-C', path, 'status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8' }).trim()) {
    throw new Error(`Use an unchanged ${name} checkout at ${expected}`);
  }
}
const root = resolve(checkout);
verifyCheckout(root, revision, 'AgentsView');

const parser = join(root, 'internal/parser');
const data = (...parts) => join(parser, 'testdata', ...parts);
const corpus = (...parts) => data('data-version-corpus', ...parts);
const fixtures = {
  AMP_PUBLIC_FILES: [data('amp/thread_basic.json'), data('amp/thread_tools.json'),
    corpus('amp/T-019ca26f-aaaa-bbbb-cccc-dddddddddddd.json')],
  ANTIGRAVITY_CLI_PUBLIC_ROOT: corpus('antigravity-cli'),
  ANTIGRAVITY_IDE_PUBLIC_ROOT: corpus('antigravity'),
  AUGURE_CODE_PUBLIC_FIXTURE: corpus('augure-code/2026/09/07/rollout-2026-09-07T14-02-01-3f2b1c9a-7d51-4e0a-9b2f-1c8a4d5e6f70.jsonl'),
  AUGURE_DESKTOP_PUBLIC_DB: corpus('augure-desktop/state.db'),
  CHATGPT_PUBLIC_FIXTURE_SOURCE: join(parser, 'chatgpt_test.go'),
  CLAUDE_AI_PUBLIC_FIXTURE_SOURCE: join(parser, 'claude_ai_test.go'),
  CLAUDE_SUBAGENT_PUBLIC_ROOT: corpus('claude'),
  CODEBUFF_PUBLIC_FIXTURES: data(),
  CODEX_CLOUD_PUBLIC_FIXTURE: data('codex-cloud/thread_session.jsonl'),
  COMMANDCODE_PUBLIC_FIXTURES: [data('commandcode/v2_session.jsonl'), data('commandcode/v3_session.jsonl'), corpus('commandcode/project/sess_123.jsonl')],
  COPILOT_CLI_PUBLIC_FIXTURE: corpus('copilot/session-state/session.jsonl'),
  CORTEX_PUBLIC_FIXTURES: [data('cortex/session_basic.json'), data('cortex/session_tools.json'), corpus('cortex/11111111-2222-3333-4444-555555555555.json')],
  COWORK_PUBLIC_ROOT: corpus('cowork'),
  CRUSH_PUBLIC_DB: corpus('crush/crush.db'),
  DEVIN_PUBLIC_ROOT: corpus('devin'),
  DSH_KIRO_SQLITE_FIXTURE: corpus('kiro/data.sqlite3'),
  DSH_PUBLIC_V0_FIXTURE: data('deepseek-harness/session.jsonl'),
  EVENER_PUBLIC_FIXTURES: [corpus('evener'), data('evener')],
  FORGE_PUBLIC_FIXTURE: corpus('forge/.forge.db'),
  FACTORY_PUBLIC_TRANSCRIPT: corpus('factory/-home-dev-workspace-demo-app/0f9c1c2e-6f7d-4b3a-9c2e-1a2b3c4d5e6f.jsonl'),
  FX_PUBLIC_ROOT: corpus('fx'),
  GEMINI_APPS_PUBLIC_FIXTURE: data('gemini-apps/MyActivity.html'),
  GPTME_PUBLIC_FIXTURE: corpus('gptme/2026-06-13-write-hello-world/conversation.jsonl'),
  GOOSE_PUBLIC_DB: corpus('goose/data/sessions/sessions.db'),
  ICODEMATE_PUBLIC_DB: corpus('icodemate/icodemate.db'),
  IFLOW_PUBLIC_FIXTURE: corpus('iflow/project/session-5de701fc-7454-4858-a249-95cac4fd3b51.jsonl'),
  KIMI_LEGACY_WIRE_FIXTURE: data('kimi/wire_session.jsonl'),
  KIRO_IDE_PUBLIC_ROOT: corpus('kiro-ide'),
  KILO_CLI_BETA_PUBLIC_DB: corpus('kilo/kilo.db'),
  KILO_IDE_LEGACY_PUBLIC_ROOT: corpus('kilo-legacy'),
  MUSE_PERSONAL_PUBLIC_ROOT: corpus('muse-personal'),
  OMNIGENT_PUBLIC_DB: corpus('omnigent/chat.db'),
  OMO_PUBLIC_FIXTURE: corpus('omo'),
  OMP_PUBLIC_FIXTURE: corpus('omp/encoded-cwd/session-omp.jsonl'),
  OPEN_INTERPRETER_PUBLIC_FIXTURE: corpus('open-interpreter/2026/11/05/rollout-2026-11-05T19-12-21-01a1ad20-5c4f-7010-9529-8716a3356361.jsonl'),
  OPENCLAW_PUBLIC_ROOT: corpus('openclaw'),
  OPENCLAUDE_PUBLIC_FIXTURE: corpus('openclaude/project/valid_session.jsonl'),
  OPENCODEREVIEW_PUBLIC_FILE: data('opencodereview/Users-reviewer-src-wagtail-wagtail/efb23cb0-2f65-4f32-9f9d-310b0614b737.jsonl'),
  PIEBALD_PUBLIC_DB: corpus('piebald/app.db'),
  PI_PUBLIC_ROOT: corpus('pi'),
  POOLSIDE_PUBLIC_ROOT: data(),
  POSIT_ASSISTANT_PUBLIC_ROOT: corpus('posit-assistant'),
  POSITRON_PUBLIC_ROOT: data(),
  PRIME_PUBLIC_FIXTURE: corpus('prime-agent/session.jsonl'),
  QCLAW_PUBLIC_FIXTURES: [data('qclaw/session.jsonl'), corpus('qclaw/main/sessions/abc-123.jsonl')],
  QODER_SDK_PUBLIC_FIXTURE: corpus('qoder/project/11111111-1111-4111-8111-111111111111.jsonl'),
  ROO_PUBLIC_ROOT: corpus('roocode'),
  STEPCODE_PUBLIC_FIXTURE: corpus('stepcode/project/2026-09-01T12-00-00-000Z_0199e4c2-1111-2222-3333-444455556666.jsonl'),
  VS_COPILOT_PUBLIC_ROOT: root,
  WARP_PUBLIC_FIXTURE: corpus('warp/warp.sqlite'),
  WINDSURF_PUBLIC_DB: corpus('windsurf/workspaceStorage/workspace-hash/state.vscdb'),
  ZCODE_PUBLIC_FIXTURE: corpus('zcode/db/db.sqlite'),
  ZENCODER_PUBLIC_ROOT: data(),
};
if (kimiCheckout) {
  const kimiRoot = resolve(kimiCheckout);
  verifyCheckout(kimiRoot, kimiRevision, 'Kimi Code');
  fixtures.KIMI_CODE_PUBLIC_ROOT = join(kimiRoot, 'tests/scenarios/fixtures/released-2.6.3');
  fixtures.KIMI_WORK_PUBLIC_FIXTURES = [
    data('kimi-work/wire_session.jsonl'),
    corpus('kimi-work/wd_agentsview_e901f41e2366/conv-3fac68340656963a67a35ba9/agents/main/wire.jsonl'),
    join(kimiRoot, 'apps/vis/server/test/fixtures/sessions/sample-main/agents/main/wire.jsonl'),
  ];
}

const env = { ...process.env };
for (const [key, input] of Object.entries(fixtures)) {
  const paths = Array.isArray(input) ? input : [input];
  for (const path of paths) if (!existsSync(path)) throw new Error(`Missing public fixture for ${key}: ${path}`);
  env[key] = paths.join('\n');
}
console.log(`Using ${Object.keys(fixtures).length} fixture inputs; AgentsView ${revision}${kimiCheckout ? `, Kimi Code ${kimiRevision}` : ''}`);
const result = spawnSync('npm', ['test'], { cwd: fileURLToPath(new URL('..', import.meta.url)), env, stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
