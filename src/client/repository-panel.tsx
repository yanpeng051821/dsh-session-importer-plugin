import { useI18n } from './locale.ts';
import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { ArrowUpRight, Check, ChevronDown, CircleAlert, Copy, LoaderCircle, LockKeyhole, RefreshCw, X } from 'lucide-react';
import { createRepository, fetchGithubRepositories, fetchGithubStatus, fetchMachine, fetchRelayConfig, githubLogin,
  previewRepository, saveMachineName, saveRelayConfig, testRelayConnection, type RelayConnectionTest, type GithubLogin, type GithubStatus, type RelayConfig,
  type RepositoryCandidate, type RepositoryPreview } from './api.ts';
import { repositorySlug as slug } from './local-workbench-format.ts';
import { RepositoryUpdates } from './repository-updates.tsx';

export const GIT_SYNC_LABEL = 'Git 同步设置';

const normalRemote = (input: string) => {
  const value = input.trim();
  if (!/^(?:(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:))?[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,104}\/?$/i.test(value)) return '';
  if (!/^[a-z0-9-]+\/(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/i.test(slug(value))) return '';
  return /^(?:git@|ssh:|https:)/i.test(value) ? value : 'https://github.com/' + slug(value) + '.git';
};
const describe = (error: unknown) => {
  const text = error instanceof Error ? error.message : '';
  if (/another remote/i.test(text)) return '这个目录已关联其他仓库，请在高级设置中换用空目录。';
  if (/uncommitted/i.test(text)) return '本机目录还有未提交的修改，请处理后重试。';
  if (/account changed|preview and confirm/i.test(text)) return '账号变更或确认已过期，请重新检查。';
  if (/created, but local/i.test(text)) return '仓库已创建，本机连接失败。请先检查仓库，避免重复创建。';
  if (/public github|private github/i.test(text)) return '请选择 GitHub 上的私有仓库。';
  if (/failed to verify/i.test(text)) return '无法确认仓库权限，请检查地址和 GitHub 登录状态。';
  if (/[\u4e00-\u9fff]/.test(text) && !/Command failed|stderr|token/i.test(text)) return text;
  return '操作未完成，请检查网络、仓库地址和访问权限后重试。';
};

function useGithub() {
  const [status, setStatus] = useState<GithubStatus | null>(null);
  const [auth, setAuth] = useState<GithubLogin | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState('');
  const [reload, setReload] = useState(0);
  const retry = () => { setError(''); setStatus(null); setReload(n => n + 1); };
  useEffect(() => {
    if (attempt) return;
    const ctrl = new AbortController();
    let timer: number, checking = false, delay = 4000;
    const check = async () => {
      if (checking || ctrl.signal.aborted || document.hidden) return;
      window.clearTimeout(timer);
      checking = true;
      let next: GithubStatus;
      try { next = await fetchGithubStatus(ctrl.signal); }
      catch { next = { state: 'unavailable' }; }
      checking = false;
      if (ctrl.signal.aborted) return;
      setStatus(next);
      if (next.state === 'ready') {
        window.removeEventListener('focus', check);
        document.removeEventListener('visibilitychange', check);
        setError('');
      } else {
        timer = window.setTimeout(check, next.state === 'unavailable' ? 30_000 : delay);
        delay = Math.min(delay * 2, 60_000);
      }
    };
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    void check();
    return () => { ctrl.abort(); window.clearTimeout(timer); window.removeEventListener('focus', check); document.removeEventListener('visibilitychange', check); };
  }, [attempt, reload]);

  useEffect(() => {
    if (!attempt) return;
    let active = true, timer: number;
    const cancel = () => void githubLogin('cancel', attempt).catch(() => {});
    const poll = async (action: 'start' | 'poll') => {
      try {
        const result = await githubLogin(action, attempt);
        if (!active) { if (action === 'start') cancel(); return; }
        if (result.state === 'waiting') {
          setAuth(result);
          timer = window.setTimeout(() => void poll('poll'), result.code ? 2200 : 650);
          return;
        }
        if (result.state === 'done') retry();
        if (result.state === 'failed' || result.state === 'expired') setError('登录未完成。可重新登录，或在终端完成授权。');
      } catch (err) { if (active) setError(describe(err)); }
      if (active) { setAttempt(''); setAuth(null); }
    };
    void poll('start');
    window.addEventListener('pagehide', cancel);
    return () => { active = false; window.clearTimeout(timer); window.removeEventListener('pagehide', cancel); cancel(); };
  }, [attempt]);
  return { status, auth, error, retry,
    login: () => { setError(''); setAuth({ state: 'waiting' }); setAttempt(crypto.randomUUID()); },
    cancel: () => { setAuth(null); setAttempt(''); } };
}

function DeviceLogin({ account }: { account: ReturnType<typeof useGithub> }) {
  const { t, errorText } = useI18n();
  const [copied, setCopied] = useState(false);
  const { status, auth, error, retry, login, cancel } = account;
  if (!status) return <div className="si-gh-loading" role="status"><LoaderCircle size={16}/>{t('正在检查 GitHub 登录状态')}</div>;
  if (auth?.state === 'waiting') {
    const code = auth.code;
    return <>
      {code ? <>
        <p>{t('在 GitHub 授权页输入此一次性代码。完成后会自动继续。')}</p>
        <div className="si-gh-device"><code>{code}</code>
          <button className="si-btn" onClick={async () => {
            try { await navigator.clipboard.writeText(code); setCopied(true); }
            catch { const node = document.querySelector('.si-gh-device code'); if (node) window.getSelection()?.selectAllChildren(node); }
          }}>{copied ? <Check size={14}/> : <Copy size={14}/>}{copied ? t('已复制') : t('复制')}</button>
        </div>
      </> : <div className="si-gh-loading" role="status"><LoaderCircle size={16}/>{t('正在申请一次性代码')}</div>}
      <footer><button className="si-btn" onClick={cancel}>{t('取消登录')}</button>
        {code && <a className="si-btn primary" href="https://github.com/login/device" target="_blank" rel="noopener noreferrer"
          onClick={() => { if (!copied) void navigator.clipboard?.writeText(code).then(() => setCopied(true)).catch(() => {}); }}>
          {!copied && navigator.clipboard ? t('复制并打开 GitHub') : t('打开 GitHub')} <ArrowUpRight size={14}/>
        </a>}
      </footer>
    </>;
  }
  return <>
    {status.state === 'missing' ? <p>{t('需要在运行 DSH 的电脑上安装 GitHub CLI。安装后回到这里，插件会自动检查。')}</p> :
      status.state === 'unavailable' ? <p>{t('暂时无法访问 GitHub。检查网络后重试，本机导入仍可使用。')}</p> :
        <><p>{t('通过本机 GitHub CLI 登录，随后可选择或创建私有仓库。登录不会上传会话。')}</p>
          <details><summary>{t('在终端登录')}</summary><code>gh auth login --web --hostname github.com</code></details></>}
    {error && <div role="alert" className="si-gh-error">{errorText(error)}</div>}
    <footer>
      <button className={'si-btn' + (status.state === 'unavailable' ? ' primary' : '')} onClick={retry}>{t('重新检查')}</button>
      {status.state === 'missing' && <a href="https://cli.github.com/" target="_blank" rel="noopener noreferrer" className="si-btn primary">{t('安装 GitHub CLI')} <ArrowUpRight size={14}/></a>}
      {status.state === 'signed-out' && <button className="si-btn primary" onClick={() => { setCopied(false); login(); }}>{t('登录 GitHub')}</button>}
    </footer>
  </>;
}

function RepositoryPicker({ items, address, onSelect }: {
  items: RepositoryCandidate[];
  address: string;
  onSelect: (url: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const selected = items.findIndex(item => slug(item.remoteUrl).toLowerCase() === slug(address).toLowerCase());

  useLayoutEffect(() => {
    if (!open) return;
    const options = list.current!;
    (options.querySelector<HTMLButtonElement>('[aria-selected="true"]') ?? options.querySelector('button'))?.focus();
    function dismiss(event: Event) {
      const target = event.target as Node;
      if (!trigger.current?.contains(target) && !options.contains(target)) setOpen(false);
    }
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('focusin', dismiss, true);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('focusin', dismiss, true);
    };
  }, [open]);

  function close() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }

  function navigate(event: React.KeyboardEvent<HTMLDivElement>) {
    const options = list.current!.querySelectorAll('button');
    const index = [...options].findIndex(item => item === event.target);
    if (event.key === 'Escape') close();
    else if (event.key === 'ArrowDown') options[Math.min(index + 1, options.length - 1)].focus();
    else if (event.key === 'ArrowUp') options[Math.max(index - 1, 0)].focus();
    else if (event.key === 'Home') options[0].focus();
    else if (event.key === 'End') options[options.length - 1].focus();
    else return;
    event.preventDefault();
    event.stopPropagation();
  }

  return <>
    <button type="button" className="si-gh-choose" ref={trigger} aria-haspopup="listbox"
      aria-controls={open ? id : undefined} aria-expanded={open}
      onKeyDown={e => {
        if (open && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
        if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); }
      }}
      onClick={() => setOpen(!open)}>
      {t('选择已有仓库')} <ChevronDown size={14}/>
    </button>
    {open && <div className="si-gh-options" ref={list} id={id} role="listbox" aria-label={t('已有私有会话仓库')}
      onKeyDown={navigate}>
      {items.map((item, i) => (
        <button type="button" role="option" key={item.remoteUrl} aria-selected={i === selected}
          tabIndex={-1} title={item.repoSlug}
          onClick={() => {
            close();
            if (i !== selected) onSelect(item.remoteUrl);
          }}>
          <LockKeyhole size={14}/><span>{item.repoSlug}</span>{i === selected && <Check size={15}/>}
        </button>
      ))}
    </div>}
  </>;
}

interface SetupProps {
  config: RelayConfig | null;
  onClose: () => void;
  onConnected: (config: RelayConfig) => void;
}

export function RepositorySetup({config, onClose, onConnected}: SetupProps) {
  const { t, label: translateNotice, errorText } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const account = useGithub();
  const login = account.status?.state === 'ready' ? account.status.login : '';
  const [machine, setMachine] = useState('');
  const [original, setOriginal] = useState('');
  const [mirror, setMirror] = useState('');
  const [defaultDir, setDefaultDir] = useState('');
  const [address, setAddress] = useState(config?.remoteUrl ?? '');
  const [name, setName] = useState(slug(address).split('/')[1] ?? '');
  const draftOwner = useRef('');
  const [items, setItems] = useState<RepositoryCandidate[]>([]);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [action, setAction] = useState<'preview' | 'create' | 'bind' | ''>('');
  const busy = !!action;
  const [connected, setConnected] = useState<RelayConfig | null>(null);
  const [review, setReview] = useState<RepositoryPreview | null>(null);
  const checking = useRef<AbortController | null>(null);
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState<RelayConnectionTest | null>(null);
  const [hint, setHint] = useState<{id: string; pinned: boolean; above: boolean; space: number} | null>(null);

  function fieldHeading(id: string, title: string, description: string, path?: string) {
    const visible = hint?.id === id;
    function show(button: HTMLButtonElement, pinned: boolean) {
      if (visible && hint.pinned) {
        if (pinned) setHint(null);
        return;
      }
      const field = button.getBoundingClientRect();
      const bounds = dialog.current!.getBoundingClientRect();
      const top = field.top - bounds.top;
      const bottom = bounds.bottom - field.bottom;
      setHint({id, pinned, above: top >= bottom, space: Math.max(top, bottom) - 12});
    }
    return <div className="si-gh-field-head" onBlur={e => {
      if (visible && !e.currentTarget.contains(e.relatedTarget)) setHint(null);
    }}>
      <label htmlFor={id}>{title}</label>
      <button type="button" className="si-gh-help" aria-label={t('{title}说明', { title })}
        aria-describedby={id + '-help'} aria-expanded={visible}
        onPointerEnter={e => { if (e.pointerType !== 'touch' && !hint?.pinned) show(e.currentTarget, false); }}
        onPointerLeave={() => { if (visible && !hint.pinned) setHint(null); }}
        onFocus={e => show(e.currentTarget, false)}
        onClick={e => show(e.currentTarget, true)}>
        <CircleAlert size={14} aria-hidden="true"/>
      </button>
      <div id={id + '-help'} className="si-gh-tooltip" role="tooltip" tabIndex={-1} hidden={!visible}
        data-above={visible && hint.above} style={visible ? {maxHeight: hint.space} : undefined}>
        {description}
        {path && <code>{path}</code>}
      </div>
    </div>;
  }

  function invalidate() {
    checking.current?.abort();
    checking.current = null;
    setTesting(false);
    setTested(null);
    setError('');
    setNotice('');
  }
  function fillAddress(value: string) {
    setAddress(value);
    setName(slug(normalRemote(value)).split('/')[1] ?? '');
  }
  function markEdited() {
    draftOwner.current = login;
    invalidate();
  }
  function editAddress(value: string) {
    markEdited();
    fillAddress(value);
  }
  function editName(value: string) {
    markEdited();
    // Retain the owner and transport, even while the name is temporarily empty.
    const prefix = address.trim().match(/^(?:(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:))?[a-z0-9][a-z0-9-]{0,38}(?=\/|$)/i)?.[0];
    const base = prefix && /^(?:git@|https?:|ssh:)/i.test(prefix) ? prefix : 'https://github.com/' + (prefix || login);
    setName(value);
    setAddress(base + '/' + value.trim() + (value.trim() ? '.git' : ''));
  }

  // Close while the dialog is still attached so the browser restores focus to its trigger.
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    el.focus({preventScroll:true});
    return () => { checking.current?.abort(); el.close(); };
  }, []);

  useEffect(() => {
    if (!login) return;
    const ctrl = new AbortController();
    setReady(false); setItems([]); setReview(null);
    const load = async () => {
      try {
        const [relay, device] = await Promise.all([fetchRelayConfig(), fetchMachine()]);
        if (ctrl.signal.aborted) return;
        setDefaultDir(relay.defaultMirrorDir);
        setOriginal(device.name);
        // A saved URL should be editable without waiting for repository discovery.
        const current = relay.config ?? config;
        const keepDraft = draftOwner.current === login;
        if (keepDraft) setReady(true);
        else {
          draftOwner.current = '';
          setMachine(device.name);
          setMirror('');
          if (current) { fillAddress(current.remoteUrl); setReady(true); }
        }
        // Slow discovery must not block manual entry or overwrite a visible draft.
        const base = relay.defaultRepositoryName ?? 'Agent-session-sync';
        const fallback = 'https://github.com/' + login + '/' + base;
        let suggest = !current && !keepDraft;
        const timer = window.setTimeout(() => {
          if (!suggest || ctrl.signal.aborted) return;
          suggest = false;
          fillAddress(fallback + '.git');
          setReady(true);
        }, 800);
        const discovered = await fetchGithubRepositories(ctrl.signal).catch(() => null);
        window.clearTimeout(timer);
        if (ctrl.signal.aborted) return;
        if (discovered?.account && discovered.account !== login) {
          invalidate(); setReady(false); setError('GitHub 账号已改变，请重新检查。'); return;
        }
        const candidates = discovered?.repositories.filter(item => item.marker && item.isPrivate) ?? [];
        setItems(list => [...candidates, ...list.filter(r => !candidates.some(item => item.remoteUrl === r.remoteUrl))]);
        if (suggest) {
          const taken = discovered?.repositories.some(item => item.name.toLowerCase() === base.toLowerCase());
          fillAddress(candidates[0]?.remoteUrl || fallback + (taken ? '-private' : '') + '.git');
          setReady(true);
        }
      } catch (err) { if (!ctrl.signal.aborted) setError(describe(err)); }
    };
    void load();
    return () => ctrl.abort();
  }, [login]);

  useEffect(() => {
    if (!tested) return;
    const timer = window.setTimeout(() => {
      setTested(null);
      setNotice('测试结果已过期，请重新测试。');
    }, Math.max(0, tested.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [tested]);

  const remote = normalRemote(address);
  const label = slug(remote);
  const switched = config && config.remoteUrl !== remote;
  const suggested = switched ? defaultDir + '-' + label.replace(/[^a-z0-9._-]+/gi, '-') : config?.mirrorDir || defaultDir;
  const mirrorDir = mirror.trim() || suggested;
  const valid = !!remote && !!name.trim() && name.trim() === label.split('/')[1] && !!mirrorDir;
  const known = (target: string) => slug(target).toLowerCase() === label.toLowerCase();
  const canCreate = valid && !tested && /^[a-z0-9][a-z0-9._-]{0,99}$/i.test(name.trim()) &&
    label.split('/')[0]?.toLowerCase() === login.toLowerCase() && !(config && known(config.remoteUrl)) &&
    !items.some(item => known(item.remoteUrl));

  async function checkConnection() {
    if (busy || !valid || checking.current) return;
    invalidate();
    const ctrl = new AbortController();
    checking.current = ctrl;
    setTesting(true);
    try {
      const result = await testRelayConnection(remote, mirrorDir, login, ctrl.signal);
      if (ctrl.signal.aborted) return;
      if (!result.testToken || !result.repositoryId || result.login !== login || result.repoSlug?.toLowerCase() !== label.toLowerCase() ||
        !Number.isFinite(result.expiresAt) || result.expiresAt <= Date.now()) {
        throw Error('测试结果与当前仓库不匹配，请重新测试。');
      }
      setTested(result);
    } catch (err) {
      if (!ctrl.signal.aborted) setError(describe(err));
    } finally {
      if (checking.current === ctrl) { checking.current = null; setTesting(false); }
    }
  }

  async function create() {
    if (busy || testing || (!review && !canCreate)) return;
    invalidate();
    setAction(review ? 'create' : 'preview');
    try {
      if (!review) {
        const result = await previewRepository(name.trim(), mirrorDir);
        if (result.repoSlug !== login + '/' + name.trim() || result.visibility !== 'private') throw Error('账号已变更，请重新检查后再创建。');
        setReview(result);
        return;
      }
      const result = await createRepository(review.confirmationToken);
      if (!known(result.remoteUrl) || result.repoSlug !== review.repoSlug) throw Error('请重新检查创建结果。');
      setItems(list => [...list, {...result, marker: true, isPrivate: true, name: name.trim()}]);
      fillAddress(result.remoteUrl);
      if (result.mirrorDir !== mirrorDir) setMirror(result.mirrorDir);
      setNotice('私有仓库已创建，请测试连接。');
    } catch (err) { setError(describe(err)); }
    finally { if (review) setReview(null); setAction(''); }
  }

  async function bind() {
    if (busy || testing || !valid || !tested) return;
    invalidate();
    if (tested.expiresAt <= Date.now()) { setNotice('测试结果已过期，请重新测试。'); return; }
    setAction('bind');
    try {
      const result = await saveRelayConfig({remoteUrl: remote, mirrorDir, testToken: tested.testToken, requirePrivateCheck: true});
      if (machine.trim() && machine.trim() !== original) {
        try { await saveMachineName(machine.trim()); }
        catch { setConnected(result.config); return; }
      }
      onConnected(result.config);
    } catch (err) { setError(describe(err)); }
    finally { setAction(''); }
  }

  if (connected) return <dialog ref={dialog} className="si-gh" aria-label={t('已绑定仓库')} onCancel={e => { e.preventDefault(); onConnected(connected); }}>
    <p>{t('仓库已绑定。本机名称未更新，请稍后在「Git 同步设置」中修改。')}</p>
    <footer><button className="si-btn primary" onClick={() => onConnected(connected)}>{t('完成')}</button></footer>
  </dialog>;
  return <dialog ref={dialog} className="si-gh" aria-labelledby="si-gh-title" onCancel={e => {
    e.preventDefault();
    if (hint) setHint(null);
    else if (!busy) onClose();
  }}>
    <header><h2 id="si-gh-title">{review ? t('创建私有仓库？') : t(GIT_SYNC_LABEL)}</h2>
      <button className="si-btn si-icon-btn" disabled={busy} aria-label={t('关闭')} onClick={onClose}><X size={17}/></button>
    </header>
    {!login ? <DeviceLogin account={account}/> : review ? <>
      <div className="si-gh-target"><LockKeyhole size={16}/><strong>{review.repoSlug}</strong></div>
      <p>{t('创建时只写入仓库声明。测试连接通过后，可将此仓库绑定到本机。')}</p>
      <footer><button className="si-btn" disabled={busy} onClick={() => setReview(null)}>{t('返回')}</button>
        <button className="si-btn primary" disabled={busy} onClick={() => void create()}>{busy ? t('正在创建…') : t('确认创建')}</button></footer>
    </> : <>
      <div className="si-gh-id">
        <span>{t('已登录 GitHub 账号')} · <strong>{login}</strong></span>
        <button aria-label={t('重新检查')} title={t('重新检查账号')} disabled={busy} className="si-btn si-icon-btn" onClick={() => {invalidate(); account.retry();}}>
          <RefreshCw size={14}/>
        </button>
      </div>
      {!ready && !error && <div className="si-gh-loading" role="status"><LoaderCircle size={16}/>{t('正在读取仓库设置')}</div>}
      {ready && <fieldset disabled={busy}>
        <div className="si-gh-address">
          <label htmlFor="si-gh-remote">{t('GitHub 仓库地址')}</label>
          {items.length > 0 && <RepositoryPicker items={items} address={address} onSelect={editAddress}/>}
          <input id="si-gh-remote" className="si-input" value={address} autoComplete="off" spellCheck={false}
            placeholder="https://github.com/owner/repo.git" aria-describedby="si-gh-remote-help"
            aria-invalid={!!address && !remote} onChange={e => editAddress(e.target.value)}/>
          <small id="si-gh-remote-help">
            {address && !remote ? t('请填写完整仓库地址，例如 owner/repo。账号主页无法绑定。')
              : t('粘贴完整仓库链接，或填写「所有者/仓库名」。')}
          </small>
        </div>
        <div className="si-gh-repo">
          <label>{t('仓库名')}
            <input className="si-input" value={name} autoComplete="off" maxLength={100} spellCheck={false}
              placeholder="Agent-session-sync" onChange={e => editName(e.target.value)}/>
          </label>
          {canCreate && <button className="si-btn si-gh-create" disabled={testing} onClick={() => void create()}>
            {action === 'preview' ? t('正在检查…') : t('新建私有仓库')}
          </button>}
        </div>
        <details onToggle={() => setHint(null)}><summary>{t('高级设置')} <ChevronDown size={14}/></summary>
          {fieldHeading('si-gh-machine', t('本机名称'), t('上传的会话会标注这个名称，仓库成员可见。可以用「办公电脑」等别名，不会更改系统设备名。'))}
          <input id="si-gh-machine" className="si-input" maxLength={80} value={machine}
            onChange={e => {markEdited(); setMachine(e.target.value);}}/>
          {fieldHeading('si-gh-mirror', t('本机镜像目录'), t('这里保存共享仓库的本机副本，用于拉取、浏览和上传会话。建议保留默认位置。如需更改，请选专用空目录，避开项目和会话目录。'), mirrorDir)}
          <input id="si-gh-mirror" className="si-input" placeholder={suggested} value={mirror} title={mirrorDir}
            onChange={e => {markEdited(); setMirror(e.target.value);}}/>
        </details>
        <div className="si-gh-test">
          <button className="si-btn" disabled={!valid || testing} onClick={() => void checkConnection()}>
            {testing && <LoaderCircle className="si-spin" size={14}/>}{testing ? t('测试中…') : t('测试连接')}
          </button>
          <div role="status" aria-live="polite">
            {tested ? <span className="si-gh-pass"><Check size={14}/>{t('连接成功')}</span>
              : translateNotice(notice) || (!error && !testing && (switched ? t('切换后保留原仓库的本机副本。') : t('仅支持 GitHub 私有会话仓库。')))}
          </div>
        </div>
      </fieldset>}
      {error && <div role="alert" className="si-gh-error">{errorText(error)}</div>}
      <footer>
        <button className="si-btn" disabled={busy} onClick={onClose}>{t('取消')}</button>
        {ready && <button className="si-btn primary" disabled={!tested || busy || !valid} onClick={() => void bind()}>
          {action === 'bind' ? t('绑定中…') : t('绑定配置')}
        </button>}
      </footer>
    </>}
  </dialog>;
}

interface PanelProps {
  onLock?: (locked: boolean) => void;
  refreshKey: number;
  config: RelayConfig | null;
  configure: () => void;
}

export function RepositoryPanel({ refreshKey, config, configure, onLock }: PanelProps) {
  const { t } = useI18n();
  if (!config) return null;
  return <section className="si-repository-view si-gh-panel">
    <div className="si-gh-heading">
      <LockKeyhole size={15}/><span>{t('目标仓库')}</span><strong>{slug(config.remoteUrl)}</strong>
    </div>
    <RepositoryUpdates key={config.repositoryId} onLock={onLock} configure={configure} refreshKey={refreshKey}/>
  </section>;
}
