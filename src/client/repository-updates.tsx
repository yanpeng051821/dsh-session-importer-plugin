import { useI18n } from './locale.ts';
import React, { useEffect, useState } from 'react';
import { Check, LoaderCircle, RefreshCw, Upload } from 'lucide-react';
import { fetchArchiveStatus, previewArchiveUpdate, publishArchiveUpdate,
  type ArchivePlan, type ArchiveStatus } from './api.ts';

const stateLabel = { new: '新增', changed: '更新', unchanged: '已同步', unavailable: '无法读取' } as const;

export function RepositoryUpdates({ refreshKey, onLock, configure }: {
  refreshKey: number;
  onLock?: (locked: boolean) => void;
  configure: () => void;
}) {
  const { t, label, locale, en, count, errorText } = useI18n();
  const [status, setStatus] = useState<ArchiveStatus | null>(null);
  const [plan, setPlan] = useState<ArchivePlan | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<string | {published:number; unchanged:number; skipped:number}>('');
  const [step, setStep] = useState<'reading' | 'preview' | 'publishing' | ''>('reading');
  const [agent, setAgent] = useState('');
  const [revision, setRevision] = useState(0);
  const busy = !!step;
  useEffect(() => {
    let active = true;
    setStep('reading'); setError(''); setPlan(null);
    fetchArchiveStatus().then(next => {
      if (!active) return;
      setStatus(next);
      setAgent(old => next.agents.some(item => item.agentId === old) ? old : '');
    }).catch(() => {
      if (active) { setStatus(null); setError('无法读取本机状态，请检查「Git 同步设置」后重试。'); }
    }).finally(() => { if (active) setStep(''); });
    return () => { active = false; };
  }, [refreshKey, revision]);
  useEffect(() => {
    onLock?.(!!plan || step === 'preview' || step === 'publishing');
    return () => onLock?.(false);
  }, [plan, step, onLock]);

  async function preview() {
    if (busy || !status) return;
    setStep('preview'); setError(''); setNotice('');
    try {
      const next = await previewArchiveUpdate(agent ? [agent] : status.agents.map(a => a.agentId));
      if (next.preview.length) setPlan(next);
      else { setNotice('已是最新版本。'); setRevision(n => n + 1); }
    } catch { setError('无法生成预览，请重新检查本机会话。'); }
    finally { setStep(''); }
  }

  async function publish() {
    if (!plan || busy) return;
    setStep('publishing'); setError('');
    try {
      const next = await publishArchiveUpdate(plan.token);
      setNotice(next);
      setRevision(n => n + 1);
    } catch (err) {
      if (err instanceof Error && /failed to verify privacy|gh auth login/i.test(err.message)) configure();
      else setError('无法确认上传结果，请拉取最新版本后重新预览。');
    }
    finally { setPlan(null); setStep(''); }
  }

  const sessions = status?.sessions.filter(row => !agent || row.agentId === agent) ?? [];
  const changed = sessions.filter(s => s.state === 'new' || s.state === 'changed');
  const missing = sessions.filter(s => s.state === 'unavailable');
  return <section className="si-gh-changes">
    <div className="si-gh-heading">
      <strong>{plan ? t('确认上传 {sessions}？', { sessions: count(plan.preview.length, '个会话') }) : t('待上传会话') + (status?.machine.name ? ' · ' + status.machine.name : '')}</strong>
      {!plan && <>
        {!!status && status.agents.length > 1 && <select aria-label={t('选择会话来源')} value={agent} disabled={busy} onChange={e => { setNotice(''); setAgent(e.target.value); }}>
          <option value="">{t('全部来源')}</option>
          {status.agents.map(a => <option key={a.agentId} value={a.agentId}>{label(a.displayName)}</option>)}
        </select>}
        <button className="si-btn si-icon-btn" title={t('重新检查本机会话')} aria-label={t('重新检查本机会话')} disabled={busy}
          onClick={() => { setNotice(''); setRevision(n => n + 1); }}><RefreshCw size={14}/></button>
      </>}
    </div>
    {notice && <p role="status">{typeof notice === "string" ? label(notice) : en ?
      `Uploaded ${notice.published}${notice.unchanged ? `, unchanged ${notice.unchanged}` : ""}${notice.skipped ? `, skipped ${notice.skipped}. Check again.` : "."}` :
      `已上传 ${notice.published} 条${notice.unchanged ? `，未变化 ${notice.unchanged} 条` : ""}${notice.skipped ? `，跳过 ${notice.skipped} 条，请重新检查。` : "。"}`}</p>}
    {error && <div className="si-gh-error" role="alert">{errorText(error)}</div>}
    {step === 'reading' ? <div className="si-gh-loading" role="status"><LoaderCircle size={15}/>{t('正在对比本机会话')}</div> :
      plan ? <>
        <p>{t('请核对以下全部会话。自动脱敏可能有遗漏，来源变化的会话会跳过。')}</p>
        <div className="si-gh-list">{plan.preview.map(row =>
          <div key={row.relativePath}><span>{row.title}<small>{row.agentId} · {t('脱敏 {n} 处', { n: row.redactedSecretsCount })} · {t('截断 {n} 处', { n: row.truncatedToolResultsCount })}</small></span>
            <em>{t(stateLabel[row.state])}</em>
          </div>)}</div>
        <footer>
          <button className="si-btn" disabled={busy} onClick={() => setPlan(null)}>{t('取消')}</button>
          <button className="si-btn primary" disabled={busy} onClick={() => void publish()}><Check size={14}/>{busy ? t('上传中…') : t('确认上传 {n} 条', { n: plan.preview.length })}</button>
        </footer>
      </> : status && <>
        {!!changed.length ? <>
          <p>{t('确认后将上传所选来源的全部变更。如需单独选择，请在项目中使用「多选」。')}</p>
          <div className="si-gh-list">{changed.map(row =>
            <div key={row.agentId + '-' + row.ref.sourcePath + '-' + row.ref.sessionId}>
              <span>{row.title}<small>{label(row.agentLabel)} · {new Date(row.updatedAt).toLocaleDateString(locale)}</small></span>
              <em>{t(stateLabel[row.state])}</em>
            </div>)}</div>
          <footer><button className="si-btn primary" disabled={busy} onClick={() => void preview()}>
            <Upload size={14}/>{busy ? t('正在预览…') : t('预览 {n} 条更新', { n: changed.length })}</button></footer>
        </> : !notice && <p>{t('暂无可上传的更新。')}</p>}
        {!!missing.length && <details><summary>{t('{n} 条会话无法读取', { n: missing.length })}</summary>
          <div className="si-gh-list">{missing.map(row => <div key={row.agentId + '-' + row.ref.sourcePath + '-' + row.ref.sessionId}>
            <span>{row.title}<small>{label(row.agentLabel)}</small></span></div>)}</div></details>}
      </>}
  </section>;
}
