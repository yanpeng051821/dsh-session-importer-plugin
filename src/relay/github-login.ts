import { spawn } from 'node:child_process';
import { fail } from '../ir/types.ts';

// The gh process owns OAuth. Only its short-lived user code can cross the
// authenticated DSH route, scoped to the window that initiated the flow.
type LoginState = { state: 'waiting'; code?: string } | { state: 'done' | 'failed' | 'cancelled' | 'expired' | 'missing' };
type Launch = (write: (text: string) => void, finish: (result: LoginState) => void) => () => void;

const launchGh: Launch = (write, finish) => {
  const cli = spawn('gh', ['auth', 'login', '--hostname', 'github.com', '--web'], {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
    env: { ...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', NO_COLOR: '1', GH_DEBUG: '' },
  });
  cli.stderr.setEncoding('utf8').on('data', write);
  cli.once('error', (error: NodeJS.ErrnoException) => finish({ state: error.code === 'ENOENT' ? 'missing' : 'failed' }));
  cli.once('close', code => finish({ state: code === 0 ? 'done' : 'failed' }));
  return () => { cli.kill(); };
};

interface Attempt {
  id: string;
  state: LoginState;
  stop: () => void;
  timer?: NodeJS.Timeout;
}

export class GithubWebLogin {
  private current?: Attempt;
  private launch: Launch;
  private delay: number;

  constructor(launch = launchGh, delay = 9 * 60_000) {
    this.launch = launch;
    this.delay = delay;
  }

  dispose() {
    const attempt = this.current;
    if (!attempt) return;
    this.current = undefined;
    clearTimeout(attempt.timer);
    if (attempt.state.state === 'waiting') attempt.stop();
  }

  handle({ id, action }: Record<string, unknown>): LoginState {
    if (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) fail('invalid', '无效的登录请求');
    const existing = this.current;
    if (action === 'cancel') {
      if (existing?.id === id) this.dispose();
      return { state: 'cancelled' };
    }
    if (action === 'poll') return existing?.id === id ? existing.state : { state: 'expired' };
    if (action !== 'start') fail('invalid', '未知的登录操作');
    if (existing?.state.state === 'waiting') {
      if (existing.id === id) return existing.state;
      fail('conflict', '另一个窗口正在登录 GitHub，请在该窗口完成或取消。');
    }
    this.dispose();
    const attempt: Attempt = { id, state: { state: 'waiting' }, stop: () => {} };
    this.current = attempt;
    let tail = '';
    const finish = (result: LoginState) => {
      if (attempt.state.state !== 'waiting') return;
      clearTimeout(attempt.timer);
      attempt.state = result;
      tail = '';
    };
    const read = (s: string) => {
      if (attempt.state.state !== 'waiting' || attempt.state.code) return;
      const text = (tail + s).replace(/\x1b\[[0-9;]*m/g, '');
      const code = text.match(/one-time code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})(?![\w-])/i)?.[1];
      if (code) attempt.state = { state: 'waiting', code };
      tail = code ? '' : text.slice(-80);
    };
    attempt.timer = setTimeout(() => { finish({ state: 'expired' }); attempt.stop(); }, this.delay);
    attempt.timer.unref();
    try { attempt.stop = this.launch(read, finish); }
    catch { finish({ state: 'failed' }); }
    return attempt.state;
  }
}
