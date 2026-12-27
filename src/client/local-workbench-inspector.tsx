import { useI18n } from './locale.ts';
import React, { useEffect, useState } from 'react';
import { Download, FileQuestion, ListTree, LoaderCircle, RotateCcw } from 'lucide-react';
import type { LocalIndexSession, LocalProject } from '../ir/types.ts';
import { previewImport, toExternalSessionRef } from './api.ts';
import { CoverageFacts, reviewedCoverage } from './local-workbench-coverage.tsx';
import { groupLabel, relationLabel } from './local-workbench-format.ts';
import type { ImportCoverageV1 } from '../compiler/coverage.ts';

type Props = {
  session: LocalIndexSession;
  project?: LocalProject;
  provider: string;
  busy: boolean;
  close: () => void;
  reimport?: () => void;
};

function Field({ name, value }: { name: string; value?: string | number | null }) {
  if (value === undefined || value === null || value === '') return null;
  return (
    <>
      <dt>{name}</dt>
      <dd>{value}</dd>
    </>
  );
}

export function SessionInspector({ session, project, provider, busy, close, reimport }: Props) {
  const { t, label, locale, count, dateLabel, errorText, projectName } = useI18n();
  const [coverage, setCoverage] = useState<ImportCoverageV1 | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const { sessionId, sourcePath, workspacePath } = session;
  const available = session.bodyAvailable && !!sourcePath;
  useEffect(() => {
    if (!attempt || !available) return;
    const controller = new AbortController();
    const ref = toExternalSessionRef(session);
    previewImport(ref, 'full-fidelity', true, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        const coverage = reviewedCoverage(result, ref, 'full-fidelity', true);
        if (!coverage) throw new Error('覆盖记录与所选会话或预览选项不匹配。');
        setCoverage(coverage);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
      });
    return () => controller.abort();
  }, [session, available, attempt]);

  return (
    <aside
      className="si-inspector"
      aria-label={t('会话详情')}
      onKeyDown={(e) => {
        if (e.key === 'Escape') close();
      }}
    >
      {!available ? (
        <div className="si-inline-info">{t('仅有索引记录，未找到可导入的会话正文。')}</div>
      ) : (
        <div className="si-inline-info">
          {session.importedDshSessionId
            ? session.importedAt ? t('{date} 已导入', { date: dateLabel(session.importedAt) }) : t('已导入 DSH')
            : session.createdAt ? t('{date} 创建', { date: dateLabel(session.createdAt) }) : null}
          {!!session.estimatedTurns && session.estimatedTurns > 0 && <span>{t('约 {turns}', { turns: count(session.estimatedTurns, '轮') })}</span>}
        </div>
      )}
      {available && reimport && (
        <div className="si-inline-actions">
          <button className="si-btn" disabled={busy} onClick={reimport}>
            <Download size={14} />
            {t('重新导入')}
          </button>
        </div>
      )}
      <details className="si-origin">
        <summary>{t('来源信息')}</summary>
        <dl className="si-facts">
          <Field name={t('来源')} value={provider} />
          {session.sourceClient && (
            <Field name={t('客户端')} value={{ desktop: t('桌面端'), cli: t('命令行（CLI）'), ide: 'IDE' }[session.sourceClient]} />
          )}
          <Field name={t('会话 ID')} value={sessionId} />
          <Field name={t('项目归属')} value={label(groupLabel[session.projectSource])} />
          <Field name={t('项目')} value={session.projectSource !== 'unassigned' ? project && projectName(project) : null} />
          <Field name={t('项目根目录')} value={project?.roots?.length ? project.roots.join('\n') : project?.path} />
          <Field name={t('运行目录')} value={workspacePath || t('未记录')} />
          <Field name={t('正文位置')} value={available ? sourcePath : t('未找到')} />
          <Field name={t('创建时间')} value={dateLabel(session.createdAt)} />
          <Field name={t('最后活动')} value={dateLabel(session.updatedAt)} />
          <Field name={t('关系')} value={session.relation ? t(relationLabel[session.relation]) : undefined} />
          <Field name={t('父会话')} value={session.parentSessionId} />
          <Field name={t('根会话')} value={session.rootSessionId} />
          <Field name={t('代理标记')} value={session.agentLabel} />
          <Field name={t('归档')} value={session.archived ? t('已归档') : undefined} />
          <Field name={t('来源片段')} value={session.segmentCount} />
          <Field
            name={t('正文大小')}
            value={available && session.sizeBytes > 0 ? `${session.sizeBytes.toLocaleString(locale)} B` : undefined}
          />
          <Field name={t('导入时间')} value={session.importedAt ? dateLabel(session.importedAt) : undefined} />
        </dl>
        {available && (
          <section className="si-scope-summary">
            {coverage ? (
              <CoverageFacts coverage={coverage} />
            ) : error ? (
              <div className="si-preview-status" role="alert">
                <FileQuestion size={18} />
                <strong>{t('无法核对历史范围')}</strong>
                <p>{errorText(error)}</p>
                <button
                  className="si-btn"
                  onClick={() => {
                    setError('');
                    setAttempt((n) => n + 1);
                  }}
                >
                  <RotateCcw size={13} />
                  {t('重新读取')}
                </button>
              </div>
            ) : attempt ? (
              <div className="si-preview-status" role="status">
                <LoaderCircle className="si-spin" size={16} />
                {t('正在核对历史范围…')}
              </div>
            ) : (
              <button className="si-btn" onClick={() => setAttempt(1)}>
                <ListTree size={14} />
                {t('核对历史范围')}
              </button>
            )}
          </section>
        )}
      </details>
    </aside>
  );
}
