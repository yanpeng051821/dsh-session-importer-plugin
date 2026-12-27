import { useI18n } from './locale.ts';
import React, { useState } from 'react';
import { LockKeyhole, X } from 'lucide-react';
import { readableLabel } from '../session-label.ts';
import type { RelayPreviewResponse } from './api.ts';
import { repositorySlug } from './local-workbench-format.ts';
import { Pager } from './pager.tsx';

type Props = {
  data: RelayPreviewResponse;
  busy: boolean;
  error: string;
  onClose: () => void;
  onConfirm: () => void;
};

export function UploadPreview({ data, busy, error, onClose, onConfirm }: Props) {
  const { t, en, count, errorText } = useI18n();
  const [page, setPage] = useState(1);
  const [showJson, setShowJson] = useState(false);
  const { document: snapshot, redactedSecretsCount, truncatedToolResultsCount } = data;
  const { session, projectName, product, machine } = snapshot;
  const title = readableLabel(session.title, session.sourceSessionId) ?? t('未命名会话');
  const repository = repositorySlug(data.remoteUrl);
  const turn = session.turns[page - 1];
  const toolCount = turn?.steps.reduce((sum, step) => sum + step.toolCalls.length, 0) ?? 0;
  const extras = [
    toolCount && count(toolCount, '条工具记录'),
    turn?.attachments?.length && count(turn.attachments.length, '条附件记录'),
  ].filter(Boolean).join(en ? ', ' : '、');

  return (
    <div className="si-modal-backdrop" role="dialog" aria-modal="true" aria-label={t('上传预览')}>
      <div className="si-modal si-upload">
        <div className="si-modal-head">
          <h2>{t('上传预览')}</h2>
          <button className="si-tool" aria-label={t('关闭')} title={t('关闭')} disabled={busy} onClick={onClose}>
            <X size={17} />
          </button>
        </div>
        <div className="si-modal-body">
          <div className="si-upload-target">
            <LockKeyhole size={14} />
            <span>{t('目标仓库')}</span>
            <strong>{repository}</strong>
          </div>
          <h3>{title}</h3>
          <div className="si-upload-meta">
            {data.mode === 'fork' && <span>{t('独立副本')}</span>}
            {[projectName, product, machine?.name, count(session.turns.length, '轮对话')].filter(Boolean).join(' · ')}
          </div>
          {turn && (
            <section className="si-upload-conversation" aria-label={t('对话预览')}>
              <header>
                <strong>{t('对话预览')}</strong>
                <Pager label={t('对话')} page={page} pageSize={1} total={session.turns.length} onChange={setPage} />
              </header>
              <div key={page} role="group" className="si-upload-turn" tabIndex={0} aria-label={t('第 {n} 轮对话', { n: page })}>
                {turn.userText && <><b>{t('用户')}</b><p>{turn.userText}</p></>}
                {turn.steps.map((step, index) => step.assistantText && (
                  <React.Fragment key={index}><b>{t('助手')}</b><p>{step.assistantText}</p></React.Fragment>
                ))}
                {extras && <small>{t('本轮含 {extras}，详见完整上传内容。', { extras })}</small>}
              </div>
            </section>
          )}
          <p className="si-publish-info">
            {t('已脱敏 {n} 处', { n: redactedSecretsCount })}{truncatedToolResultsCount > 0 && t('，截短 {n} 条工具结果', { n: truncatedToolResultsCount })}{t('。请检查完整上传内容中的工具记录和路径，自动脱敏可能有遗漏。')}
          </p>
          <details onToggle={(event) => setShowJson(event.currentTarget.open)}>
            <summary>{t('完整上传内容（JSON）')}</summary>
            {showJson && (
              <pre className="si-publication-json" tabIndex={0} aria-label={t('完整上传内容')}>
                {JSON.stringify(snapshot, null, 2)}
              </pre>
            )}
          </details>
          <details>
            <summary>{t('版本及保存位置')}</summary>
            <div className="si-upload-version">
              {data.expectedHeadHash ? t('上一版本') + ' ' + data.expectedHeadHash.slice(0, 12) : t('首个版本')}
              <code>{data.relativePath}</code>
            </div>
          </details>
        </div>
        {error && <div className="si-error" role="alert">{errorText(error)}</div>}
        <div className="si-modal-foot">
          <button className="si-btn" disabled={busy} onClick={onClose}>{t('取消')}</button>
          <button className="si-btn primary" disabled={busy} onClick={onConfirm}>
            {busy ? t('上传中…') : t('上传到 GitHub 共享会话仓库')}
          </button>
        </div>
      </div>
    </div>
  );
}
