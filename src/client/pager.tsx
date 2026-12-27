import { useI18n } from './locale.ts';
import React from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';

type Props = {
  label: string;
  page: number;
  pageSize: number;
  total: number;
  disabled?: boolean;
  showSinglePage?: boolean;
  onChange: (page: number) => void;
};

// Mount beside the scrolling element. Only the contents of the list should move.
export function Pager({ label, page, pageSize, total, disabled = false, showSinglePage = false, onChange }: Props) {
  const { t } = useI18n();
  const pages = Math.ceil(total / pageSize);
  if (pages < 1 || (pages === 1 && !showSinglePage)) return null;
  return (
    <nav className="si-pager" aria-label={label + t('分页')}>
      <button className="si-tool" type="button" aria-label={t('上一页')} title={t('上一页')}
        disabled={disabled || page <= 1} onClick={() => onChange(page - 1)}>
        <ChevronLeft size={17} />
      </button>
      <span
        aria-live="polite"
        aria-atomic="true"
        title={t('{label} · 共 {total} 条', { label, total })}
        style={{ minWidth: Math.max(6, String(pages).length * 2 + 3) + 'ch' }}
      >
        {page} / {pages}
      </span>
      <button className="si-tool" type="button" aria-label={t('下一页')} title={t('下一页')}
        disabled={disabled || page >= pages} onClick={() => onChange(page + 1)}>
        <ChevronRight size={17} />
      </button>
    </nav>
  );
}
