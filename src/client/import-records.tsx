import { useI18n } from './locale.ts';
import { workspaceLabel } from './workspace-label.ts';
import React, { useEffect, useState } from 'react';
import { ArrowUpRight, NotebookText, History, RefreshCw, Trash2 } from 'lucide-react';
import { deleteImportedSession, fetchImports, type ImportHistoryRecord } from './api.ts';
import { Pager } from './pager.tsx';

const pageSize = 12;

export function ImportRecords({ open, refreshKey,notebook }: { notebook?:(id:string,w:string)=>void; open: (id: string) => void; refreshKey: number }) {
  const { t, locale, en, count, errorText } = useI18n();
  const locationOf = (record: ImportHistoryRecord) => record.sourceAgent + ' · ' + workspaceLabel(record.workspacePath, undefined, t);
  const [records, setRecords] = useState<ImportHistoryRecord[]>([]);
  const [query, setQuery] = useState('');
  const [{filter, page}, setView] = useState({ filter: '', page: 1 });
  const [total, setTotal] = useState(0);
  const changing = query.trim() !== filter;
  useEffect(() => {
    if (!changing) return;
    const timer = setTimeout(() => {
      setLoading(true);
      setView({ filter: query.trim(), page: 1 });
    }, 180);
    return () => clearTimeout(timer);
  }, [query, changing]);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState('');
  useEffect(() => {
    if (changing) return;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    fetchImports(filter, page, pageSize, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      const count = result.total ?? result.records.length;
      setTotal(count);
      const last = Math.max(1, Math.ceil(count / pageSize));
      if (page > last) {
        setView({ filter, page: last });
        return;
      }
      setRecords(result.records);
      setLoading(false);
    }).catch(err => {
      if (controller.signal.aborted) return;
      setRecords([]);
      setTotal(0);
      setError(err instanceof Error ? err.message : String(err));
      setLoading(false);
    });
    return () => controller.abort();
  }, [filter, page, changing, refresh, refreshKey]);

  async function remove(record: ImportHistoryRecord) {
    const ok = window.confirm(
      en ? `Delete DSH session “${record.displayTitle || record.sourceSessionId}”?\n\nThis removes the DSH session file, workspace reference and import record. The original session in the source app is kept.` :
        `删除 DSH 会话「${record.displayTitle || record.sourceSessionId}」？\n\n会移除：DSH 会话文件、工作区引用、这条导入记录。\n不会动源工具（Codex/Claude 等）里的原始会话。`,
    );
    if (!ok) return;
    setBusyId(record.dshSessionId);
    setError('');
    try {
      await deleteImportedSession(record.dshSessionId);
      setRefresh(value => value + 1);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId('');
    }
  }

  return <section className="si-records">
    <div className="si-toolbar">
      <input className="si-input" data-session-search aria-label={t('搜索导入记录')} value={query} onChange={e=>setQuery(e.target.value)} placeholder={t('搜索来源、会话或工作区')}/>
      <button className="si-btn si-icon-btn" title={t('刷新导入记录')} onClick={()=>setRefresh(value=>value+1)}><RefreshCw size={16}/></button>
    </div>
    {error&&<div className="si-error" role="alert">{errorText(error)}</div>}
    {loading || changing ? <div className="si-empty">{t('正在读取记录…')}</div> : !records.length ? !error && <div className="si-view-empty"><History size={26}/><h2>{filter?t('没有匹配的记录'):t('暂无导入记录')}</h2></div> :
    <div className="si-record-list">{records.map(record=>
      <div className="si-record" key={record.id}>
        <details><summary><b>{record.displayTitle || locationOf(record)}</b>
          <span>{record.displayTitle && locationOf(record)+' · '}{count(record.manifest.retainedTurns, '轮')} · {record.mode==='resume-lite'?t('轻量续聊'):t('保留历史')} · {new Date(record.importedAt).toLocaleString(locale)}</span>
        </summary>
        <dl className="si-facts"><dt>{t('来源会话')}</dt><dd>{record.sourceSessionId}</dd><dt>{t('版本')}</dt><dd>{record.sourceHash}</dd>
          <dt>{t('工作区')}</dt><dd>{record.workspacePath}</dd><dt>{t('工具记录')}</dt><dd>{record.manifest.retainedToolCalls}</dd>
          {record.repositoryId&&<><dt>{t('仓库')}</dt><dd>{record.repositoryId}</dd><dt>{t('位置')}</dt><dd>{record.relativePath}</dd><dt>{t('提交')}</dt><dd>{record.commitSha}</dd></>}
        </dl>
        <button className="si-btn" disabled={!!busyId} onClick={()=>void remove(record)}><Trash2 size={14}/>{t('删除导入的会话')}</button></details>
        <div className="si-row-actions">
          {notebook&&<button className="si-btn" onClick={()=>notebook(record.dshSessionId,record.workspaceId)}><NotebookText size={14}/>{t('整理笔记')}</button>}
          <button className="si-btn" onClick={()=>open(record.dshSessionId)}><ArrowUpRight size={15}/>{t('打开会话')}</button></div>
      </div>)}</div>}
    <Pager label={t('导入记录')} page={page} pageSize={pageSize} total={total} disabled={loading || changing || !!busyId}
      onChange={next => { if (next !== page) { setLoading(true); setView({ filter, page: next }); } }}/>
  </section>;
}
