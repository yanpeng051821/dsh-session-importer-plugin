import { mkdir, writeFile, symlink, lstat, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const home = resolve(process.env.IMPORTER_DEV_HOME || join(root, '.runtime/dsh-home'));
const original = join(homedir(), '.dsh');

const canonical = async (path) => {
  try {
    return await realpath(path);
  } catch (error) {
    if (error && error.code !== 'ENOENT') throw error;
    return path;
  }
};

if ((await canonical(home)) === (await canonical(original))) {
  throw new Error('Development launcher refuses the original ~/.dsh; use an isolated directory.');
}

const profile = join(home, 'profiles/session-importer-dev');
await mkdir(profile, { recursive: true, mode: 0o700 });
await mkdir(join(profile, 'node_modules'), { recursive: true });

const link = join(profile, 'node_modules/dsh-session-importer');
try {
  await lstat(link);
} catch (error) {
  if (error && error.code !== 'ENOENT') throw error;
  await symlink(root, link);
}

await writeFile(
  join(profile, 'package.json'),
  JSON.stringify(
    {
      name: 'dsh-profile-session-importer-dev',
      private: true,
      dependencies: { 'dsh-session-importer': `link:${root}` },
      dsh: {
        profile: {
          bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-session-importer'],
        },
      },
    },
    null,
    2,
  ),
);

await writeFile(
  join(profile, 'cordis.patch.yml'),
  `- id: session-log-deepseek\n  config:\n    enabled: false\n- id: session-telemetry-otel\n  disabled: true\n`,
);

const safeEnvKeys = ['HOME', 'PATH', 'TMPDIR', 'LANG', 'SHELL', 'TERM', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'CODEBUDDY_HOME', 'GEMINI_HOME'];
const safe = Object.fromEntries(safeEnvKeys.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));

const child = spawn(
  'dsh',
  [
    '--profile',
    'session-importer-dev',
    '--host',
    '127.0.0.1',
    '--port',
    process.env.IMPORTER_PORT ?? '3082',
    '--no-open',
  ],
  {
    cwd: home,
    env: { ...safe, DSH_HOME: home, DSH_TELEMETRY_MODE: 'DISABLED' },
    stdio: 'inherit',
  },
);

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => child.kill(sig));
}
child.on('exit', (code) => {
  process.exitCode = code ?? 1;
});
