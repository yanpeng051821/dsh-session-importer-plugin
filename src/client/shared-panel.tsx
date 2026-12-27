import { useI18n } from './locale.ts';
import React, { useCallback, useEffect, useState } from 'react';
import { CloudDownload, GitFork, GitBranch, RefreshCw, Search, Settings2, X } from 'lucide-react';
import { repositorySlug } from './local-workbench-format.ts';
import type { ExternalSessionRef, ExternalWorkspace } from '../ir/types.ts';
import { SharedProjectPicker, describeSharedProject } from './shared-project-picker.tsx';
import { GIT_SYNC_LABEL } from './repository-panel.tsx';
import { Pager } from './pager.tsx';
import { SESSION_PAGE_SIZE, fetchSessions, fetchWorkspaces, syncRelay, type RelayConfig, type SessionListItem } from './api.ts';

export function SharedPanel({
  config,
  busy,
  configure,
  preview,
  fork,
  refreshKey,
}: {
  config: RelayConfig | null;
  busy: boolean;
  configure: () => void;
  refreshKey: number;
  preview: (ref: ExternalSessionRef & { title?: string }) => void;
  fork: (session: SessionListItem) => void;
}) {
  const { t, locale, count, dateLabel, errorText } = useI18n();
  const [workspaces, setWorkspaces] = useState<ExternalWorkspace[]>([]);
  const [selected, setSelected] = useState('');
  const [sessions, setSessions] = useState<SessionListItem[]>([]);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState('');
  const [lastSync, setLastSync] = useState<Date>();
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [pageSize, setPageSize] = useState(SESSION_PAGE_SIZE);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [listError, setListError] = useState('');
  const [generation, setGeneration] = useState(0);
  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const result = await fetchWorkspaces('github-relay');
      setWorkspaces(result.workspaces);
      setSelected((old) => (result.workspaces.some((w) => w.id === old) ? old : (result.workspaces[0]?.id ?? '')));
      setGeneration((value) => value + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    if (config) void load();
  }, [config, load, refreshKey]);
  useEffect(() => {
    let active = true;
    setListError('');
    if (!selected) {
      setSessions([]);
      setTotal(0);
      setSessionLoading(false);
      return;
    }
    setSessionLoading(true);
    fetchSessions('github-relay', selected, query, page)
      .then((result) => {
        if (!active) return;
        setTotal(result.total);
        const size = result.pageSize ?? SESSION_PAGE_SIZE;
        setPageSize(size);
        const last = Math.max(1, Math.ceil(result.total / size));
        if (page > last) {
          setPage(last);
          return;
        }
        setSessions(result.sessions);
      })
      .catch((err) => {
        if (!active) return;
        setTotal(0);
        setListError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setSessionLoading(false);
      });
    return () => {
      active = false;
    };
  }, [selected, query, page, generation]);
  async function sync() {
    setSyncing(true);
    setError('');
    try {
      await syncRelay();
      setLastSync(new Date());
      await load();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/Failed to verify privacy|gh auth login/i.test(message)) configure();
      else setError(message);
    } finally {
      setSyncing(false);
    }
  }
  if (!config) return null;
  const repository = repositorySlug(config.remoteUrl);
  const workspace = workspaces.find((item) => item.id === selected);
  const source = workspace && describeSharedProject(workspace);
  function search(text: string) {
    setQuery(text);
    setPage(1);
  }

  return (
    <section className="si-shared-view">
      <header className="si-page-title si-shared-title">
        <div>
          <h2>{t(GIT_SYNC_LABEL)}</h2>
          <div className="si-shared-repo">
            <GitBranch size={13} aria-hidden="true" />
            <span title={repository}>{repository}</span>
          </div>
        </div>
        {lastSync && <small role="status">{t('上次拉取')} {lastSync.toLocaleTimeString(locale)}</small>}
        <button className="si-btn" title={t('从仓库拉取最新会话')} disabled={syncing || loading} onClick={() => void sync()}>
          <RefreshCw size={14} className={syncing ? 'si-spin' : ''} />
          {syncing ? t('拉取中…') : t('拉取更新')}
        </button>
        <button
          className="si-tool"
          aria-label={t(GIT_SYNC_LABEL)}
          title={t(GIT_SYNC_LABEL)}
          aria-haspopup="dialog"
          disabled={busy || syncing}
          onClick={configure}
        >
          <Settings2 size={17} aria-hidden="true" />
        </button>
      </header>
      {error && (
        <div className="si-error" role="alert">
          {errorText(error)}
        </div>
      )}
      {workspace && (
        <div className="si-shared-controls">
          <SharedProjectPicker
            items={workspaces}
            selected={selected}
            disabled={loading || syncing}
            onChange={(id) => {
              setSelected(id);
              setPage(1);
            }}
          />
          <div className="si-search">
            <Search size={15} aria-hidden="true" />
            <input
              type="search"
              data-session-search aria-label={t('搜索共享会话')}
              placeholder={t('搜索当前项目中的会话')}
              value={query}
              onChange={(event) => search(event.target.value)}
            />
            {query && (
              <>
                {!sessionLoading && !listError && <span role="status">{count(total, '条')}</span>}
                <button className="si-tool" aria-label={t('清空搜索')} onClick={() => search('')}>
                  <X size={14} />
                </button>
              </>
            )}
          </div>
        </div>
      )}
      <div key={selected + '/' + page} className="si-list" aria-busy={loading || sessionLoading}>
        {listError ? (
          <div className="si-error" role="alert">
            {errorText(listError)}
          </div>
        ) : sessionLoading || (loading && !workspace) ? (
          <div className="si-empty" role="status">
            {t('正在读取…')}
          </div>
        ) : !sessions.length && !error ? (
          <div className="si-empty" role="status">
            {!workspace ? t('仓库尚无共享会话') : query.trim() ? t('当前项目没有匹配的会话') : t('当前项目暂无共享会话')}
          </div>
        ) : (
          sessions.map((session) => (
            <div className="si-session-row" key={session.sourcePath}>
              <div className="si-session-body">
                <strong className="si-item-title" title={session.title}>
                  {session.title || t('未命名会话')}
                </strong>
                <div
                  className="si-item-meta"
                  title={session.revisionHash ? t('版本') + ' ' + session.revisionHash : undefined}
                  data-version={session.revisionHash}
                >
                  <span>
                    {[
                      session.machine !== source?.machine && session.machine,
                      session.originalAgent?.toLowerCase() !== source?.agent.toLowerCase() && session.originalAgent,
                      dateLabel(session.updatedAt),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                  {session.lineage?.parentId && <span>{t('独立副本')}</span>}
                  {session.importedDshSessionId && <span>{t('已导入 DSH')}</span>}
                </div>
              </div>
              <div className="si-row-actions">
                <button
                  className="si-btn"
                  onClick={() =>
                    preview({
                      title: session.title,
                      agentId: 'github-relay',
                      sessionId: session.sessionId,
                      sourcePath: session.sourcePath,
                      workspacePath: session.workspacePath,
                    })
                  }
                >
                  <CloudDownload size={14} />
                  {t('预览导入')}
                </button>
                <button className="si-btn si-shared-fork" title={t('预览并上传独立副本')} onClick={() => fork(session)}>
                  <GitFork size={14} />
                  {t('独立副本')}
                </button>
              </div>
            </div>
          ))
        )}
      </div>
      <Pager
        label={t('共享会话')}
        page={page}
        total={total}
        pageSize={pageSize}
        disabled={sessionLoading || loading || syncing}
        onChange={setPage}
      />
    </section>
  );
}
