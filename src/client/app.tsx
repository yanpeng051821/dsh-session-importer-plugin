import { Language, useHostLanguage, type HostLocale, useI18n } from './locale.ts';
import React, { useEffect, useRef, useState } from 'react';
import { Cloud, Download, HardDrive, History, Pin, PinOff, X, LoaderCircle } from 'lucide-react';
import type { ExternalSessionRef } from '../ir/types.ts';
import {
  fetchRelayConfig,
  fetchTargets,
  previewRelayPublication,
  publishSessionToRelay,
  toExternalSessionRef,
  type DshWorkspaceSummary,
  type RelayConfig,
  type RelayPreviewResponse,
} from './api.ts';
import { SourceDialog } from './source-dialog.tsx';
import { ImportRecords } from './import-records.tsx';
import { LocalWorkbench } from './local-workbench.tsx';
import { PreviewModal } from './preview-modal.tsx';
import { UploadPreview } from './upload-preview.tsx';
import { GIT_SYNC_LABEL, RepositorySetup } from './repository-panel.tsx';
import { SharedPanel } from './shared-panel.tsx';

declare const __SI_CSS__: string;
const NS = 'sessionImporter';
const sidebarKey = NS + '.sidebarPinned';
function readSidebarPreference() {
  try {
    return window.localStorage.getItem(sidebarKey) === 'true';
  } catch {
    return false;
  }
}

const tabs = [
  ['local', HardDrive, '本机会话'],
  ['shared', Cloud, GIT_SYNC_LABEL],
  ['imports', History, '导入记录'],
] as const;
type Action = 'import' | 'snapshot' | 'fork';
type Review = { action: Action; refs: (ExternalSessionRef & { title?: string; generatedTitle?: boolean })[]; index: number };
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

type Host = { open?: (id: string) => void; notebook?: (id: string, workspace: string) => void };
export function SessionImporterApp({ open, notebook }: Host = {}) {
  const { t, label, locale, errorText, sessionName } = useI18n();
  const [view, setView] = useState<(typeof tabs)[number][0]>('local');
  const [pinned, setPinned] = useState(readSidebarPreference);
  const [dismissed, setDismissed] = useState(false);
  const pinLabel = pinned ? t('取消固定侧栏') : t('固定侧栏');
  function toggleSidebar() {
    setPinned(!pinned);
    setDismissed(pinned);
    try {
      window.localStorage.setItem(sidebarKey, String(!pinned));
    } catch {
      // Keep the in-memory preference when the browser blocks storage.
    }
  }
  const [localHome, setLocalHome] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [rescan, setRescan] = useState(0);
  const [initialAgent, setInitialAgent] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const reviewLock = useRef(false);
  const [queue, setQueue] = useState<Review | null>(null);
  const [preview, setPreview] = useState<{ ref: ExternalSessionRef; title?: string; generatedTitle?: boolean; targets: DshWorkspaceSummary[] } | null>(
    null
  );
  const [publication, setPublication] = useState<{ ref: ExternalSessionRef; data: RelayPreviewResponse } | null>(null);
  const [custom, setCustom] = useState(false);
  const [customAgent, setCustomAgent] = useState('');
  const [config, setConfig] = useState<RelayConfig | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [setup, setSetup] = useState<{ resume?: Review } | null>(null);
  const [retry, setRetry] = useState<Review | null>(null);
  useEffect(() => {
    let active = true;
    fetchRelayConfig()
      .then((data) => {
        if (active) setConfig(data.config);
      })
      .catch((err) => {
        if (active) setError(message(err));
      })
      .finally(() => {
        if (active) setLoaded(true);
      });
    return () => {
      active = false;
    };
  }, []);
  function openSetup() {
    setNotice('');
    setError('');
    setSetup({});
  }
  function connected(next: RelayConfig) {
    setConfig(next);
    setSetup(null);
    setRefresh((n) => n + 1);
    if (setup?.resume) void review(setup.resume, next);
    else {
      setView('shared');
      setNotice('私有仓库已连接。');
    }
  }
  function navigate(tab: typeof view) {
    if (tab === 'shared' && !config) {
      openSetup();
      return;
    }
    if (view === 'local' && tab === 'local' && !queue) {
      setInitialAgent('');
      setLocalHome((n) => n + 1);
    }
    setView(tab);
    setQueue(null);
    setError('');
    setNotice('');
    setRetry(null);
  }
  function openCustom(agentId?: string) {
    setCustomAgent(agentId || '');
    setError('');
    setCustom(true);
  }

  async function review(next: Review, repo = config) {
    if (reviewLock.current || !next.refs[next.index]) return;
    if (next.action !== 'import' && !repo) {
      setSetup({ resume: next });
      return;
    }
    setRetry(null);
    setQueue(next.refs.length > 1 ? next : null);
    const ref = toExternalSessionRef(next.refs[next.index]!);
    reviewLock.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (next.action === 'import') {
        const { dshWorkspaces } = await fetchTargets();
        const item = next.refs[next.index]!;
        setPreview({ ref, title: item.title, generatedTitle: item.generatedTitle, targets: dshWorkspaces });
      } else {
        setPublication({ ref, data: await previewRelayPublication(ref, next.action) });
      }
    } catch (err) {
      if (next.action !== 'import' && /Failed to verify privacy|gh auth login/i.test(message(err))) setSetup({ resume: next });
      else {
        setError(message(err));
        setRetry(next);
      }
    } finally {
      reviewLock.current = false;
      setBusy(false);
    }
  }

  async function confirmPublication() {
    if (!publication || reviewLock.current) return;
    reviewLock.current = true;
    setBusy(true);
    setError('');
    try {
      const data = await publishSessionToRelay(publication.ref, publication.data.confirmationToken);
      setNotice(
        data.unchanged ? '内容未发生变化，已同步。' : data.previousRevisionHash ? '已上传新版本。' : '会话已上传到 GitHub 共享会话仓库。'
      );
      setPublication(null);
      setRefresh((n) => n + 1);
    } catch (err) {
      setError(message(err));
    } finally {
      reviewLock.current = false;
      setBusy(false);
    }
  }

  function openSession(sessionId: string) {
    setPreview(null);
    if (open) open(sessionId);
    else window.dispatchEvent(new CustomEvent('dsh:open-session', { detail: { sessionId } }));
  }

  const modal = !!(preview || publication || setup || custom);
  const overlay = !!publication;
  useEffect(() => {
    if (!overlay) return;
    const current = document.querySelector<HTMLElement>('.si-app .si-modal-backdrop');
    const before = document.activeElement as HTMLElement;
    const focusable = () =>
      Array.from(
        current?.querySelectorAll<HTMLElement>('button:not([disabled]),input:not([disabled]),select:not([disabled]),summary,[tabindex="0"]') ??
          []
      ).filter((el) => el.getClientRects().length > 0);
    focusable()[0]?.focus();
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !reviewLock.current && !current?.querySelector('fieldset:disabled')) {
        e.preventDefault();
        setPublication(null);
        setError('');
      }
      if (e.key !== 'Tab') return;
      const buttons = focusable(),
        i = buttons.indexOf(document.activeElement as HTMLElement);
      if (i < 0 || i === (e.shiftKey ? 0 : buttons.length - 1)) {
        e.preventDefault();
        buttons[e.shiftKey ? buttons.length - 1 : 0]?.focus();
      }
    };
    window.addEventListener('keydown', handler);
    return () => {
      window.removeEventListener('keydown', handler);
      before?.focus();
    };
  }, [overlay]);
  useEffect(() => {
    const search = (e: KeyboardEvent) => {
      if (modal || (!e.metaKey && !e.ctrlKey) || e.key.toLowerCase() !== 'f') return;
      const input = document.querySelector<HTMLInputElement>('.si-views:not([hidden]) input[data-session-search]:not([hidden] *)');
      if (input) {
        e.preventDefault();
        input.focus();
        input.select();
      }
    };
    window.addEventListener('keydown', search);
    return () => window.removeEventListener('keydown', search);
  }, [modal]);
  return (
    <main className="si-app" lang={locale}>
      <div className="si-browser" data-pinned={pinned} inert={overlay}>
        <div
          className="si-navigation"
          data-dismissed={dismissed}
          onPointerEnter={() => setDismissed(false)}
          onFocus={() => setDismissed(false)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !pinned) setDismissed(true);
          }}
        >
          <div className="si-nav-head">
            <button type="button" aria-label={pinLabel} title={pinLabel} aria-pressed={pinned} onClick={toggleSidebar}>
              {pinned ? <PinOff size={17} /> : <Pin size={17} />}
            </button>
            <h1>{t('会话同步')}</h1>
          </div>
          <nav
            className="si-destinations"
            role="tablist"
            aria-label={t('会话同步')}
            onKeyDown={(e) => {
              const arrow = ['ArrowRight', 'ArrowDown'].includes(e.key) ? 1 : ['ArrowLeft', 'ArrowUp'].includes(e.key) ? -1 : 0;
              if (!arrow) return;
              const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button'));
              const next =
                buttons[(buttons.indexOf(document.activeElement as HTMLButtonElement) + arrow + buttons.length) % buttons.length];
              e.preventDefault();
              next.focus();
              next.click();
            }}
          >
            {tabs.map(([id, Icon, label]) => (
              <button
                key={id}
                role="tab"
                aria-label={t(label)}
                aria-selected={view === id}
                tabIndex={view === id ? 0 : -1}
                className={view === id ? 'selected' : ''}
                disabled={busy || (!loaded && id === 'shared')}
                onClick={() => navigate(id)}
              >
                <Icon size={17} />
                <span>{t(label)}</span>
              </button>
            ))}
          </nav>
        </div>
        <div className="si-surface">
          {busy && !modal && (
            <div role="status" className="si-notice">
              <LoaderCircle className="si-spin" size={14} />
              {t('正在准备预览…')}
            </div>
          )}
          {error && !modal && (
            <div className="si-error" role="alert">
              {errorText(error)}
              {retry && (
                <button className="si-btn" onClick={() => void review(retry)}>
                  {t('重试')}
                </button>
              )}
            </div>
          )}
          {notice && !modal && (
            <div className="si-notice" role="status">
              {label(notice)}
              <button className="si-tool" aria-label={t('关闭通知')} onClick={() => setNotice('')}>
                <X size={14} />
              </button>
            </div>
          )}

          <div className="si-views">
            {queue && !modal && (
              <div className="si-review-bar">
                <strong>{queue.action === 'import' ? t('批量导入') : t('批量共享')}</strong>
                <span>
                  {t('逐条确认')} · {queue.index + 1} / {queue.refs.length}
                </span>
                <button className="si-btn" disabled={busy} onClick={() => void review(queue)}>
                  {t('查看当前项')}
                </button>
                {queue.index + 1 < queue.refs.length && (
                  <button
                    className="si-btn primary"
                    disabled={busy}
                    onClick={() => void review({ ...queue, index: queue.index + 1 })}
                  >
                    {t('下一条')}
                  </button>
                )}
                <button className="si-btn si-icon-btn" disabled={busy} title={t('结束批量操作')} onClick={() => setQueue(null)}>
                  <X size={14} />
                </button>
              </div>
            )}

            <div className="si-local" hidden={view !== 'local'}>
              <LocalWorkbench
                key={localHome}
                refresh={refresh}
                rescan={rescan}
                initialAgent={initialAgent}
                openCustom={openCustom}
                onRefresh={() => setRescan((n) => n + 1)}
                busy={busy}
                openSession={openSession}
                onReview={(action, refs) => void review({ action, refs, index: 0 })}
              />
            </div>
            {view === 'imports' && (
              <div className="si-page-title">
                <h2>{t('导入记录')}</h2>
              </div>
            )}
            {view === 'shared' && (
              <SharedPanel
                key={config?.repositoryId}
                config={config}
                refreshKey={refresh}
                busy={busy}
                configure={openSetup}
                preview={(ref) => void review({ action: 'import', refs: [ref], index: 0 })}
                fork={(ref) => void review({ action: 'fork', refs: [ref], index: 0 })}
              />
            )}
            {view === 'imports' && <ImportRecords open={openSession} notebook={notebook} refreshKey={refresh} />}
          </div>
        </div>
      </div>
      {preview && (
        <PreviewModal
          title={preview.generatedTitle ? sessionName(preview) : preview.title}
          sessionRef={preview.ref}
          mirrorDir={config?.mirrorDir}
          dshWorkspaces={preview.targets}
          onClose={() => setPreview(null)}
          notebook={notebook}
          onImported={() => setRefresh((n) => n + 1)}
          onOpenSession={openSession}
        />
      )}
      {publication && (
        <UploadPreview
          data={publication.data}
          busy={busy}
          error={error}
          onClose={() => { setPublication(null); setError(''); }}
          onConfirm={() => void confirmPublication()}
        />
      )}
      {setup && (
        <RepositorySetup
          config={config}
          onClose={() => setSetup(null)}
          onConnected={connected}
        />
      )}
      {custom && (
        <SourceDialog initialAgent={customAgent} close={() => setCustom(false)} onChange={agent => {
          setInitialAgent(agent);
          setLocalHome(n => n + 1);
        }} />
      )}
    </main>
  );
}

function ImportIcon({ size = 18 }: { readonly size?: number }) {
  return <Download size={size} aria-hidden="true" />;
}

export const inject = ['slots', 'locale', 'layout', 'uiWorkspace'] as const;

export function apply(ctx: {
  effect(fn: () => (() => void) | void): void;
  locale: HostLocale & {
    register(ns: string, messages: Record<string, Record<string, string>>): () => void;
    bind(ns: string): (key: string) => string;
  };
  layout: { selectPanel(panel: string): void };
  uiWorkspace: { openSession(id: string): void };
  slots: {
    inject(slot: string, fn: () => unknown): void;
    register(meta: Record<string, unknown>, component: React.ComponentType<any>): unknown;
  };
}) {
  const style = document.createElement('style');
  style.dataset.plugin = 'session-importer';
  style.textContent = typeof __SI_CSS__ === 'string' ? __SI_CSS__ : '';
  document.head.append(style);
  ctx.effect(() => () => style.remove());
  ctx.effect(() => ctx.locale.register(NS, { zh: { panel: '会话同步' }, en: { panel: 'Session Sync' } }));
  function Entry() {
    const language = useHostLanguage(ctx.locale);
    const hasNotebook = !!document.querySelector('style[data-plugin="cognitive-secretary"]');
    return (
      <Language.Provider value={language}>
        <SessionImporterApp
          open={(id) => ctx.uiWorkspace.openSession(id)}
          notebook={
            !hasNotebook
              ? undefined
              : (sessionId, workspaceId) => {
                  window.dispatchEvent(new CustomEvent('dsh:prepare-notebook', { detail: { sessionId, workspaceId } }));
                  ctx.layout.selectPanel('cognitive-secretary');
                }
          }
        />
      </Language.Provider>
    );
  }
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'session-importer', locale: NS }, Entry));
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      {
        name: 'sidebar.panellist',
        id: 'session-importer',
        order: 15,
        label: () => ctx.locale.bind(NS)('panel'),
        locale: NS,
      },
      ImportIcon
    )
  );
}
