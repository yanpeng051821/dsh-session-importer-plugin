import { useI18n } from './locale.ts';
import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Archive,
  CheckCheck,
  ChevronRight,
  Download,
  FileQuestion,
  Folder,
  FolderOpen,
  GitBranch,
  Inbox,
  ArrowLeft,
  ArrowUpRight,
  RefreshCw,
  LoaderCircle,
  ListChecks,
  Plus,
  RotateCcw,
  Search,
  Share2,
  X,
} from 'lucide-react';
import type { ExternalSessionRef, LocalIndexResponse, LocalIndexSession, LocalProject } from '../ir/types.ts';
import { Pager } from './pager.tsx';
import { fetchLocalIndex, toExternalSessionRef, type LocalFilters, PROJECT_PAGE_SIZE } from './api.ts';
import { SessionInspector } from './local-workbench-inspector.tsx';
import { groupLabel, relationLabel, sharedClients, sourceIssue } from './local-workbench-format.ts';
import { AgentIcon } from './agent-icon.tsx';

const AGENTS_PER_PAGE = 8;
const defaults: LocalFilters = { agent: '', projectId: '', query: '', page: 1, projectPage: 1 };
const keyOf = (s: LocalIndexSession) => JSON.stringify(toExternalSessionRef(s));
type Props = {
  refresh: number;
  rescan: number;
  busy: boolean;
  onRefresh: () => void;
  initialAgent: string;
  openCustom: (agentId?: string) => void;
  openSession: (id: string) => void;
  onReview: (action: 'import' | 'snapshot', refs: ExternalSessionRef[]) => void;
};

export function LocalWorkbench({ refresh, rescan, busy, onRefresh, initialAgent, openCustom, openSession, onReview }: Props) {
  const { t, label, en, count, dateLabel, errorText, projectName, sessionName } = useI18n();
  const [filters, setFilters] = useState<LocalFilters>(() => ({ ...defaults, agent: initialAgent }));
  const [input, setInput] = useState('');
  const [agentPage, setAgentPage] = useState(1);
  const [multi, setMulti] = useState(false);
  const [data, setData] = useState<LocalIndexResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [active, setActive] = useState('');
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const fetched = useRef<LocalFilters | null>(null);
  const directoryTop = useRef(0);
  const lastRescan = useRef(rescan);
  const activeButton = useRef<HTMLButtonElement | null>(null);
  const scrollBox = useRef<HTMLDivElement | null>(null);
  const projectButton = useRef<HTMLButtonElement | null>(null);
  const allCheckbox = useRef<HTMLInputElement>(null);

  function apply(change: Partial<LocalFilters>) {
    setActive('');
    setChecked(new Set());
    setLoading(true);
    setError('');
    const projectPage = filters === fetched.current ? data?.projectPage ?? filters.projectPage : filters.projectPage;
    setFilters((prev) => ({ ...prev, page: 1, projectPage, ...change }));
    if (!change.page) setMulti(false);
    if (change.agent !== undefined || change.projectPage !== undefined) directoryTop.current = 0;
    else if (change.projectId && !filters.projectId) directoryTop.current = scrollBox.current?.scrollTop ?? 0;
    if (change.agent !== undefined || change.projectPage !== undefined || change.query !== undefined || (change.page && !filters.projectId))
      scrollBox.current?.scrollTo(0, 0);
  }
  function selectAgent(agent: string) {
    setInput('');
    apply({ agent, projectId: '', query: '', projectPage: 1 });
  }
  useEffect(() => {
    if (input.trim() === filters.query) return;
    const timer = window.setTimeout(() => apply({ query: input.trim(), projectId: '' }), 180);
    return () => clearTimeout(timer);
  }, [input, filters.query]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    fetchLocalIndex(filters, lastRescan.current !== rescan, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        lastRescan.current = rescan;
        const pages = Math.max(1, Math.ceil(result.total / result.pageSize));
        if (filters.page > pages) {
          apply({ page: pages });
          return;
        }
        fetched.current = filters;
        setData(result);
        if (filters.projectId && !result.projects.some((p) => p.id === filters.projectId && p.sessionCount)) {
          apply({ projectId: '', projectPage: result.projectPage ?? 1 });
          return;
        }
        const keys = new Set(result.sessions.filter((s) => s.bodyAvailable && s.sourcePath).map(keyOf));
        setChecked((prev) => new Set([...prev].filter((key) => keys.has(key))));
        setActive((prev) => (result.sessions.some((row) => keyOf(row) === prev) ? prev : ''));
        setLoading(false);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
        setActive('');
        setChecked(new Set());
      });
    return () => controller.abort();
  }, [filters, refresh, rescan, retry]);

  const providers = data?.providers ?? [];
  // Directory metadata is already in the index. Paging it must not trigger a
  // rescan or constrain searches to the providers currently on screen.
  const visible = providers.filter(p => (p.sessionCount ?? 0) > 0);
  const currentAgentPage = Math.min(agentPage, Math.max(1, Math.ceil(visible.length / AGENTS_PER_PAGE)));
  const agentOffset = (currentAgentPage - 1) * AGENTS_PER_PAGE;
  const pageAgents = visible.slice(agentOffset, agentOffset + AGENTS_PER_PAGE);
  function goToAgentPage(page: number) {
    setAgentPage(page);
    scrollBox.current?.scrollTo(0, 0);
  }
  const rows = data?.sessions ?? [];
  const projects = data?.projects ?? [];

  function providerName(id: string) {
    // An older host may still call the shared desktop/CLI store “Codex CLI”.
    const name = providers.find(p => p.agentId === id)?.displayName ?? id;
    return id === 'codex' && name === 'Codex CLI' ? 'Codex' : label(name);
  }
  const contextProjects = data?.matchedProjects ?? projects;
  const projectFor = (id: string) => contextProjects.find((p) => p.id === id);
  const agentProjects = projects.filter((p) => p.agentId === filters.agent && p.sessionCount > 0);
  const names = new Map<string, number>();
  for (const p of contextProjects) names.set(p.displayName, (names.get(p.displayName) ?? 0) + 1);
  function projectLabel(p: LocalProject) {
    const name = p.projectSource === 'unassigned' ? t('未分配项目') : projectName(p);
    if ((names.get(p.displayName) ?? 0) < 2) return name;
    return name + ' · ' + (p.path?.split('/').at(-2) || label(groupLabel[p.projectSource]));
  }
  const selectable = rows.filter((s) => s.bodyAvailable && s.sourcePath);
  const selected = selectable.filter((s) => checked.has(keyOf(s)));
  const pending = loading || input.trim() !== filters.query;
  const hasSameScope = fetched.current?.agent === filters.agent && fetched.current?.projectId === filters.projectId
    && fetched.current?.query === input.trim();
  const projectPage = pending ? filters.projectPage : data?.projectPage ?? filters.projectPage;
  useEffect(() => {
    if (allCheckbox.current) allCheckbox.current.indeterminate = selected.length > 0 && selected.length < selectable.length;
  }, [selected.length, selectable.length, pending, multi]);

  // Anchor after sessions arrive, so opening the last project does not put
  // its first page below the fold or scroll the surrounding DSH workspace.
  useEffect(() => {
    if (pending || error) return;
    if (active) activeButton.current?.closest('.si-recent-row')?.scrollIntoView({ block: 'nearest' });
    else if (filters.projectId) projectButton.current?.scrollIntoView({ block: 'start' });
    else if (!filters.query && filters.agent) scrollBox.current?.scrollTo(0, directoryTop.current);
  }, [active, pending, error, filters.projectId, filters.page]);

  function closeInspector() {
    setActive('');
    activeButton.current?.focus();
  }
  function toggleMulti() {
    setMulti(!multi);
    setChecked(new Set());
    setActive('');
  }
  const addSource = (
    <button
      className="si-tool"
      title={t('添加扫描路径或导入对话文件')}
      aria-label={t('添加扫描路径')}
      disabled={busy}
      onClick={() => openCustom(filters.agent)}
    >
      <Plus size={15} />
    </button>
  );
  const agent = providers.find((p) => p.agentId === filters.agent);
  const agentIssue = errorText(sourceIssue(agent));
  const expandedProject = agentProjects.find((p) => p.id === filters.projectId);
  const searching = !!input.trim();
  const atHome = !filters.agent && !searching && !filters.query;
  useEffect(() => {
    if (atHome && !pending && !error && data && currentAgentPage !== agentPage) {
      goToAgentPage(currentAgentPage);
    }
  }, [atHome, pending, error, data, currentAgentPage, agentPage]);
  const sessions = (
    <div className="si-sessions">
      {pending ? (
        <div className="si-result-state" role="status">
          <LoaderCircle size={25} className="si-spin" />
          <strong>{data ? t('正在更新会话列表') : t('正在读取本机会话索引')}</strong>
        </div>
      ) : error ? (
        <div className="si-result-state" role="alert">
          <AlertCircle size={26} />
          <strong>{t('未能读取会话索引')}</strong>
          <p>{errorText(error)}</p>
          <button className="si-btn" onClick={() => setRetry((n) => n + 1)}>
            <RotateCcw size={14} />
            {t('重试')}
          </button>
        </div>
      ) : !rows.length ? (
        <div className="si-result-state">
          <Inbox size={24} />
          <strong>{t('没有匹配的会话')}</strong>
          <button className="si-btn" onClick={() => selectAgent(filters.agent)}>
            {t('清除搜索')}
          </button>
        </div>
      ) : (
        rows.map((s) => {
          const key = keyOf(s),
            available = s.bodyAvailable && !!s.sourcePath;
          const expanded = active === key;
          const project = projectFor(s.projectId);
          const name = sessionName(s);
          const group = project && projectLabel(project);
          const context = [
            !filters.agent && providerName(s.agentId),
            !filters.projectId && group && !name.startsWith(group + ' · ') && group,
          ]
            .filter(Boolean)
            .join(' · ');
          return (
            <div key={key} className={'si-recent-row' + (expanded ? ' is-current' : '')}>
              <div className="si-row-main">
                {multi && (
                  <input
                    type="checkbox"
                    disabled={!available || busy}
                    aria-label={t('选择 {name}', {name})}
                    checked={checked.has(key)}
                    onChange={(e) => {
                      const next = new Set(checked);
                      if (e.target.checked) next.add(key);
                      else next.delete(key);
                      setChecked(next);
                    }}
                  />
                )}
                <button
                  className="si-row-open"
                  onKeyDown={(e) => {
                    if (e.key === 'Escape' && active) closeInspector();
                    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                      e.preventDefault();
                      const row = e.currentTarget.closest('.si-recent-row'),
                        neighbor = e.key === 'ArrowDown' ? row?.nextElementSibling : row?.previousElementSibling;
                      neighbor?.querySelector<HTMLButtonElement>('.si-row-open')?.focus();
                    }
                  }}
                  aria-expanded={expanded}
                  onClick={(e) => {
                    activeButton.current = e.currentTarget;
                    setActive(expanded ? '' : key);
                  }}
                >
                  <span className="si-row-lines">
                    <strong title={name}>{name}</strong>
                    <span className="si-row-detail">
                      {context && <span>{context}</span>}
                      {s.relation && (
                        <em>
                          <GitBranch size={11} />
                          {t(relationLabel[s.relation])}
                        </em>
                      )}
                      {s.archived && (
                        <em>
                          <Archive size={11} />
                          {t('归档')}
                        </em>
                      )}
                      {!expanded && !available && (
                        <em>
                          <FileQuestion size={11} />
                          {t('仅有索引')}
                        </em>
                      )}
                      {!expanded && s.importedDshSessionId && (
                        <em>
                          <CheckCheck size={12} />
                          {t('已导入')}
                        </em>
                      )}
                    </span>
                  </span>
                  <time title={dateLabel(s.updatedAt)}>{dateLabel(s.updatedAt, true)}</time>
                </button>
                {expanded && (
                  <button className="si-tool" aria-label={t('关闭详情')} title={t('关闭详情')} onClick={closeInspector}>
                    <X size={15} />
                  </button>
                )}
                {!multi && (
                  <div className="si-shortcuts">
                    {(available || s.importedDshSessionId) && (
                      <button
                        className="si-tool"
                        disabled={busy}
                        title={s.importedDshSessionId ? t('打开 DSH 会话') : t('导入到 DSH')}
                        aria-label={t(s.importedDshSessionId ? '打开 {name}' : '导入 {name}', {name})}
                        onClick={() => (s.importedDshSessionId ? openSession(s.importedDshSessionId) : onReview('import', [s]))}
                      >
                        {s.importedDshSessionId ? <ArrowUpRight size={16} /> : <Download size={16} />}
                      </button>
                    )}
                    {available && (
                      <button
                        className="si-tool"
                        disabled={busy}
                        aria-label={t('共享 {name}', {name})}
                        title={t('上传到 GitHub 共享会话仓库')}
                        onClick={() => onReview('snapshot', [s])}
                      >
                        <Share2 size={16} />
                      </button>
                    )}
                  </div>
                )}
              </div>
              {expanded && (
                <SessionInspector
                  session={s}
                  project={project}
                  provider={providerName(s.agentId)}
                  busy={busy}
                  close={closeInspector}
                  reimport={!multi && s.importedDshSessionId ? () => onReview('import', [s]) : undefined}
                />
              )}
            </div>
          );
        })
      )}

    </div>
  );
  const agents = (
    <nav className="si-agents" aria-label={t('本机 Agent')}>
      {pageAgents.map((p) => {
        const issue = errorText(sourceIssue(p));
        const projectCount =
          p.workspaceCount ??
          projects.filter((item) => item.agentId === p.agentId && item.sessionCount && item.projectSource !== 'unassigned')
            .length;
        return (
          <button className="si-agent-row" key={p.agentId} onClick={() => selectAgent(p.agentId)}>
            <AgentIcon agentId={p.agentId} />
            <span className="si-agent-name">
              <strong>
                {providerName(p.agentId)}
                {issue && <AlertCircle size={13} aria-label={issue} />}
              </strong>
              {sharedClients[p.agentId] && <small>{label(sharedClients[p.agentId])}</small>}
            </span>
            <span className="si-agent-count">{count(p.sessionCount ?? 0, '个会话')}</span>
            <span className="si-agent-count">{count(projectCount, '个项目')}</span>
            <ChevronRight size={16} />
          </button>
        );
      })}
      {!visible.length && (
        <div className="si-result-state">
          <Inbox size={24} />
          <strong>{t('尚未发现本机会话')}</strong>
        </div>
      )}
    </nav>
  );
  const directory = (
    <section className="si-directory" aria-label={t('{agent} 的项目', { agent: providerName(filters.agent) })}>
      {agentIssue && agentProjects.length > 0 && <p className="si-warning" role="status">{agentIssue}</p>}
      {!agentProjects.length && (
        <div className="si-result-state">
          <Folder size={24} />
          <strong>{agentIssue || (agent?.detected ? t('暂时没有会话') : t('未在默认位置找到会话'))}</strong>
          <button className="si-btn" disabled={busy} onClick={() => openCustom(filters.agent)}>
            <Plus size={14} />
            {t('添加扫描路径')}
          </button>
        </div>
      )}
      {agentProjects.map((p) => {
        const open = p.id === filters.projectId;
        const Icon = open ? FolderOpen : Folder;
        return (
          <div className="si-project-item" key={p.id}>
            <button
              className="si-project-row"
              title={p.path ?? projectName(p)}
              aria-expanded={open}
              ref={open ? projectButton : undefined}
              onClick={() => {
                apply({ projectId: open ? '' : p.id });
              }}
            >
              <Icon size={18} />
              <strong>{projectLabel(p)}</strong>
              <span>{count(p.sessionCount ?? 0, '个会话')}</span>
              <ChevronRight size={15} />
            </button>
            {open && sessions}
          </div>
        );
      })}
    </section>
  );
  return (
    <section className="si-recent" aria-label={t('本机会话')}>
      <div className="si-page-title">
        {filters.agent && (
          <button className="si-tool" title={t('返回全部 Agent')} aria-label={t('返回全部 Agent')} onClick={() => selectAgent('')}>
            <ArrowLeft size={19} />
          </button>
        )}
        <h2>{filters.agent ? providerName(filters.agent) : t('本机 Agent')}</h2>
        <div className="si-utilities">
          {addSource}
          <button className="si-tool" title={t('刷新探测')} aria-label={t('刷新探测')} disabled={busy || pending} onClick={onRefresh}>
            <RefreshCw size={15} />
          </button>
        </div>
      </div>
      <div className="si-lookup">
        <div className="si-search">
          <Search size={16} />
          <input
            type="search"
            data-session-search aria-label={t('搜索本机会话')}
            placeholder={filters.agent ? t('在 {agent} 中搜索项目或会话', { agent: providerName(filters.agent) }) : t('搜索所有会话或项目')}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'Escape') setInput('');
              if (e.key === 'ArrowDown')
                scrollBox.current?.querySelector<HTMLButtonElement>('.si-row-open,.si-agent-row,.si-project-row')?.focus();
              if (e.key === 'Enter' && searching && !busy && !pending && rows.length === 1 && selectable.length === 1)
                onReview('import', selectable);
            }}
          />
          {input && (
            <button className="si-tool" title={t('清空关键词')} onClick={() => setInput('')}>
              <X size={14} />
            </button>
          )}
        </div>

        {(filters.projectId || searching) && (
          <button className="si-btn" aria-pressed={multi} disabled={busy || pending} onClick={toggleMulti}>
            <ListChecks size={15} />
            {multi ? t('取消多选') : t('多选')}
          </button>
        )}
      </div>
      {multi && (
        <div className="si-list-bar">
          <input
            type="checkbox"
            ref={allCheckbox}
            aria-label={t('选择本页可用会话')}
            disabled={pending || !!error || !selectable.length || busy}
            checked={!!selectable.length && selected.length === selectable.length}
            onChange={(e) => setChecked(new Set(e.target.checked ? selectable.map(keyOf) : []))}
          />
          {selected.length && !pending && !error ? (
            <>
              <strong>{t('已选 {n} 条', { n: selected.length })}</strong>
              <div className="si-batch-tools">
                <button disabled={busy} className="si-btn" onClick={() => onReview('import', selected)}>
                  <Download size={13} />
                  {t('批量导入')}
                </button>
                <button disabled={busy} className="si-btn" onClick={() => onReview('snapshot', selected)}>
                  <Share2 size={13} />
                  {t('批量共享')}
                </button>
              </div>
            </>
          ) : (
            <span>{t('选择本页会话')}</span>
          )}
        </div>
      )}

      <div className="si-results" ref={scrollBox} aria-busy={pending}>
        {searching || (pending && (!data || !filters.projectId)) || error ? sessions : filters.agent ? directory : agents}
      </div>
      <footer className="si-results-footer">
        {!error && hasSameScope && data && (
          filters.projectId || searching ? (
            <Pager label={searching ? t('搜索结果') : t('会话')} page={filters.page} pageSize={data.pageSize}
              total={data.total} disabled={pending || busy} onChange={(page) => apply({ page })} />
          ) : filters.agent ? (
            <Pager label={en ? 'Projects' : t('项目')} page={projectPage} pageSize={data.projectPageSize ?? PROJECT_PAGE_SIZE}
              total={data.projectTotal ?? 0} disabled={pending || busy} onChange={(projectPage) => apply({ projectPage })} />
          ) : (
            <Pager label={t('本机 Agent')} page={currentAgentPage} pageSize={AGENTS_PER_PAGE} showSinglePage
              total={visible.length} disabled={pending || busy} onChange={goToAgentPage} />
          )
        )}
        {filters.projectId && !searching && (
          <button
            className="si-collapse-project"
            aria-label={t('收起项目')}
            title={expandedProject && projectLabel(expandedProject)}
            disabled={busy}
            onClick={() => apply({ projectId: '' })}
          >
            {expandedProject && <span>{projectLabel(expandedProject)}</span>}
            {t('收起项目')}
          </button>
        )}
      </footer>
    </section>
  );
}
