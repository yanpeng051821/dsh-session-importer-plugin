import { useI18n } from './locale.ts';
import { readableLabel } from '../session-label.ts';
import { isMirrorPath, workspaceLabel } from './workspace-label.ts';
import { Check, NotebookText, X, ArrowUpRight, LoaderCircle } from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';
import type { CompileMode, ExternalSessionRef } from '../ir/types.ts';
import { CoverageFacts, reviewedCoverage } from './local-workbench-coverage.tsx';
import {
  executeImport,
  previewImport,
  type DshWorkspaceSummary,
  type ImportApiResponse,
  type PreviewApiResponse,
} from './api.ts';

/** A continuation warning, never a limit on history retained for modeling. */
const FULL_FIDELITY_TOKEN_LIMIT = 200_000;

const formatTokens = (tokens: number): string =>
  tokens >= 1_000_000 ? `${(tokens / 1_000_000).toFixed(1)}M tokens` : `${Math.round(tokens / 1000)}k tokens`;

export interface PreviewModalProps {
  readonly notebook?: (id:string,workspace:string)=>void;
  readonly title?:string;
  readonly mirrorDir?: string;
  readonly sessionRef: ExternalSessionRef;
  readonly dshWorkspaces: readonly DshWorkspaceSummary[];
  readonly onClose: () => void;
  readonly onImported: (result: ImportApiResponse) => void;
  readonly onOpenSession?: (sessionId: string) => void;
}

export function PreviewModal({
  sessionRef,
  dshWorkspaces,
  onClose,
  onImported,
  onOpenSession, notebook, title, mirrorDir,
}: PreviewModalProps) {
  const { t, count, errorText } = useI18n();
  const dialog=useRef<HTMLDialogElement>(null);
  const [reload,setReload]=useState(0);
  useEffect(()=>{const el=dialog.current!;el.showModal();return()=>el.close();},[]);
  const [mode, setMode] = useState<CompileMode>('full-fidelity');
  const [redactSecrets, setRedactSecrets] = useState<boolean>(true);
  const targets = dshWorkspaces.filter(w => !isMirrorPath(w.path, mirrorDir));
  const initialDir = isMirrorPath(sessionRef.workspacePath, mirrorDir) ? '' : sessionRef.workspacePath ?? '';
  const [targetKind, setTargetKind] = useState<'existing-workspace' | 'new-workspace'>(
    targets.length ? 'existing-workspace' : 'new-workspace',
  );
  const [existingWorkspaceId, setExistingWorkspaceId] = useState(
    targets.find(w => w.path === initialDir)?.id ?? targets[0]?.id ?? ''
  );
  const [newWorkspaceDir, setNewWorkspaceDir] = useState(initialDir);
  const [newWorkspaceTitle, setNewWorkspaceTitle] = useState<string>('');
  const [conflictStrategy, setConflictStrategy] = useState<'skip' | 'fork'>('skip');

  const [loading, setLoading] = useState<boolean>(true);
  const [preview, setPreview] = useState<PreviewApiResponse | null>(null);
  const [error, setError] = useState<string>('');
  const [importing, setImporting] = useState<boolean>(false);
  const [result, setResult] = useState<ImportApiResponse | null>(null);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setLoading(true);
    setPreview(null);
    setError('');
    previewImport(sessionRef, mode, redactSecrets, controller.signal)
      .then((data) => {
        if (!active) return;
        setPreview(data);
        const cwd = data.session.originalCwd;
        if (cwd && !isMirrorPath(cwd, mirrorDir)) {
          setNewWorkspaceDir(current => current || cwd);
        }
      })
      .catch((err: unknown) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [sessionRef.agentId, sessionRef.sessionId, sessionRef.sourcePath, sessionRef.sourceProfile, sessionRef.sourceSetId,
    sessionRef.workspacePath, mode, redactSecrets, reload, mirrorDir]);

  const previous = preview?.existingImport;
  const reuse = !loading && previous?.sameSource && conflictStrategy === 'skip' ? previous : null;
  const manifest = preview?.manifest;
  const coverage = reviewedCoverage(preview, sessionRef, mode, redactSecrets);

  const mirrorTarget = targetKind === 'new-workspace' && isMirrorPath(newWorkspaceDir.trim(), mirrorDir);
  async function handleConfirmImport() {
    if (mirrorTarget || importing || reuse || !preview || !coverage || loading || error) return;
    setImporting(true);
    setError('');
    try {
      const target =
        targetKind === 'existing-workspace'
          ? { kind: 'existing-workspace' as const, workspaceId: existingWorkspaceId }
          : {
              kind: 'new-workspace' as const,
              targetDir: newWorkspaceDir.trim(),
              title: newWorkspaceTitle.trim() || undefined,
            };

      const res = (await executeImport({
        ref: sessionRef,
        target,
        mode,
        redactSecrets,
        conflictStrategy,
        requestId: crypto.randomUUID(),
        expectedSourceHash: coverage.source.hash,
        expectedResumeBudgetTokens: preview.manifest.resumeBudgetTokens ?? undefined,
        expectedActiveContext: preview.manifest.activeContext && {
          kind: preview.manifest.activeContext.kind, budgetTokens: preview.manifest.activeContext.budgetTokens,
          excerptFrom: preview.manifest.activeContext.excerptFrom,
        },
      })) as ImportApiResponse;

      setResult(res);
      onImported(res);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  }

  const canSubmit =
    !loading &&
    coverage &&
    !error &&
    !importing &&
    !result && !mirrorTarget &&
    (targetKind === 'existing-workspace'
      ? Boolean(existingWorkspaceId)
      : Boolean(newWorkspaceDir.trim()));

  const name = readableLabel(title, sessionRef.sessionId)
    ?? readableLabel(preview?.session.title, sessionRef.sessionId)
    ?? t('未命名会话');
  const workspace = result && workspaceLabel(result.workspacePath,
    dshWorkspaces.find(w => w.id === result.workspaceId)?.title ??
      (result.status === 'imported' && targetKind === 'new-workspace' ? newWorkspaceTitle : undefined), t);
  return <dialog className="si-import-dialog" ref={dialog} aria-label={result ? t('导入结果') : t('导入前预览')}
    onCancel={e=>{e.preventDefault();if(!importing)onClose();}}>
    <div className="si-modal-head">
      <h2>{result ? <span className="si-import-outcome" role="status">
        <Check size={16} aria-hidden="true"/>{result.status === 'skipped' ? t('已找到原会话') : t('导入完成')}
      </span> : t('导入到 DSH')}</h2>
      <button className="si-tool" aria-label={t('关闭')} disabled={importing} onClick={onClose}><X size={17}/></button>
    </div>
    {result?<><div className="si-modal-body si-import-success">
      <p title={name}>{name}</p>
      <small>{count(result.manifest.retainedTurns, '轮对话')} · {workspace}</small>
    </div><div className="si-modal-foot">
      {onOpenSession&&<button className="si-btn" onClick={()=>onOpenSession(result.dshSessionId)}><ArrowUpRight size={15}/>{t('打开会话')}</button>}
      {notebook&&<button className="si-btn primary" onClick={()=>{onClose();notebook(result.dshSessionId,result.workspaceId);}}><NotebookText size={15}/>{t('用秘书整理')}</button>}
    </div></>:<>
    <div className="si-modal-body">
      <h3>{name}</h3>
      <fieldset className="si-import-options" disabled={importing}>
        {previous?.sameSource && <div className="si-repeat">
          <p>{t('这条会话已导入，来源内容没有变化。')}</p>
          <label><input type="checkbox" checked={conflictStrategy==='fork'} onChange={e=>setConflictStrategy(e.target.checked?'fork':'skip')}/>{t('另存为独立副本')}</label>
        </div>}
        {previous?.sameSource===false && <p>{t('来源已有更新。本次将创建新会话，原会话保留。')}</p>}
        {!reuse && <>
        <label>{t('保存位置')}<select className="si-select" aria-label={t('目标工作区')} value={targetKind==='new-workspace'?'':existingWorkspaceId} onChange={e=>{
          setExistingWorkspaceId(e.target.value);setTargetKind(e.target.value?'existing-workspace':'new-workspace');
        }}>{targets.map(ws=><option key={ws.id} value={ws.id} title={ws.path}>{workspaceLabel(ws.path, ws.title, t)}{targets.some(w=>w!==ws&&workspaceLabel(w.path,w.title,t)===workspaceLabel(ws.path,ws.title,t))?' · '+ws.path:''}</option>)}
        <option value="">{t('新建工作区…')}</option></select></label>
        {targetKind==='new-workspace'&&<>
          <input className="si-input" aria-label={t('工作区目录')} placeholder={t('已有本地目录的完整路径')} value={newWorkspaceDir} onChange={e=>setNewWorkspaceDir(e.target.value)}/>
          <input className="si-input" aria-label={t('工作区名称')} placeholder={t('工作区名称（可选）')} value={newWorkspaceTitle} onChange={e=>setNewWorkspaceTitle(e.target.value)}/>
          {mirrorTarget && <p className="si-error">{t('请选择同步仓库以外的工作区目录。')}</p>}
          {!mirrorTarget && preview?.session.originalCwd&&!preview.session.originalCwdExists&&newWorkspaceDir===preview.session.originalCwd&&<p className="si-error">{t('原目录不存在，请指定本机目录。')}</p>}
        </>}
        <div className="si-modes" role="radiogroup" aria-label={t('导入范围')}>
          <label><input type="radio" aria-label={t('完整历史建模')} checked={mode==='full-fidelity'} onChange={()=>setMode('full-fidelity')}/>{t('保留历史')}</label>
          <label><input type="radio" checked={mode==='resume-lite'} onChange={()=>setMode('resume-lite')}/>{t('轻量续聊')}</label>
        </div>
        {loading?<div className="si-loading" role="status"><LoaderCircle className="si-spin" size={16}/>{t('正在核对历史范围…')}</div>
          :manifest&&coverage?<div className="si-summary">
            <p><b>{count(manifest.retainedTurns, '轮对话')}</b> · {count(manifest.retainedToolCalls, '条工具记录')} · {redactSecrets?(manifest.redactedSecretsCount?t('已遮盖 {n} 处', { n: manifest.redactedSecretsCount }):t('已启用脱敏')):t('未脱敏')}</p>
            <p>{t('来源共识别 {turns}。', { turns: count(coverage.observedTurns, '轮') })}{coverage.importedSpan==='partial'?t('本次只保留部分内容。'):t('无法确认来源是否完整。')}</p>
            {manifest.activeContext?.kind==='bounded-history'&&<p>{t('保留历史。续聊加载 {tokens} 以内的摘录，', { tokens: formatTokens(manifest.activeContext.budgetTokens??0) })}
              {manifest.activeContext.excerptFrom==='source-window'?t('取自已验证的源端窗口。'):manifest.activeContext.excerptFrom==='archive'?t('取自归档，未验证源端续聊窗口。'):t('来源未验证。')}</p>}
            {mode==='full-fidelity'&&(!manifest.activeContext||manifest.activeContext.kind==='unverified-history')&&manifest.estimatedTokens>FULL_FIDELITY_TOKEN_LIMIT&&
              <p>{t('历史约 {tokens}，可能超出单次续聊上下文。', { tokens: formatTokens(manifest.estimatedTokens) })}</p>}
            {manifest.tokenWarning&&<p>{errorText(manifest.tokenWarning)}</p>}
            {manifest.warningCount>0&&<p>{t('读取或转换时有 {n} 条提示。', { n: manifest.warningCount })}</p>}
          </div>:!error&&<p role="alert" className="si-error">{t('覆盖记录缺失或与当前预览不匹配，不能确认导入。')}</p>}
        <details className="si-details"><summary>{t('导入详情与选项')}</summary>
          <label><input type="checkbox" checked={redactSecrets} onChange={e=>setRedactSecrets(e.target.checked)}/>{t('凭据脱敏（尽可能隐藏密钥）')}</label>
          {coverage&&manifest&&<>
            <CoverageFacts coverage={coverage}/>
            <p>{t('历史约 {tokens} · 折叠 {tools} 条工具记录 · 跳过 {blocks} 个系统块', { tokens: formatTokens(manifest.estimatedTokens), tools: manifest.summarizedToolCalls, blocks: manifest.droppedSystemInjections })}</p>
            {manifest.activeContext&&<p>{manifest.activeContext.kind === 'native-resume' ? t('已恢复源端磁盘续聊') :
                            manifest.activeContext.kind === 'bounded-history' ? t('完整归档，按预算加载续聊') :
                            manifest.activeContext.kind === 'native-snapshot' ? t('已恢复源端活动快照') : manifest.activeContext.kind === 'native-checkpoint' ? t('已恢复源端活动链') :
                            manifest.activeContext.kind === 'resume-lite' ? t('轻量续聊') : t('未验证源端活动链')}
                          {' · '}{formatTokens(manifest.activeContext.estimatedTokens)}
                          {manifest.activeContext.omittedItems ? ' · ' + t('跳过 {n} 项不可迁移内容', { n: manifest.activeContext.omittedItems }) : ''}
                        </p>}
          </>}
        </details>
        </>}
      </fieldset>
      {error&&<div className="si-error" role="alert"><span>{errorText(error)}</span> <button className="si-btn" onClick={()=>setReload(n=>n+1)}>{t('重新预览')}</button></div>}
    </div>
    <div className="si-modal-foot"><button className="si-btn" disabled={importing} onClick={onClose}>{t('取消')}</button>
      {reuse?<>{onOpenSession&&<button className="si-btn" onClick={()=>onOpenSession(reuse.dshSessionId)}>{t('打开已有会话')}</button>}
        {notebook&&<button className="si-btn primary" onClick={()=>{onClose();notebook(reuse.dshSessionId,reuse.workspaceId);}}><NotebookText size={15}/>{t('用秘书整理')}</button>}</>:
      <button className="si-btn primary" aria-label={t('确认导入到 DSH')} disabled={!canSubmit} onClick={()=>void handleConfirmImport()}>
        {importing?t('正在写入并校验…'):previous?.sameSource===false?t('导入新版本'):conflictStrategy==='fork'?t('导入副本'):t('确认导入')}</button>}
    </div></>}
  </dialog>;
}
