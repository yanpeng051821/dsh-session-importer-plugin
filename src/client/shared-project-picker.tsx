import { useI18n } from './locale.ts';
import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Folder, FolderOpen, Search } from 'lucide-react';
import type { ExternalWorkspace } from '../ir/types.ts';

const agentNames = new Map([
  ['claude-code', 'Claude Code'], ['claude-ai', 'Claude.ai'], ['cowork', 'Claude Cowork'],
  ['claude-chat', 'Claude 聊天'], ['gemini-chat', 'Gemini 聊天'], ['gemini-apps', 'Gemini Apps (Takeout)'],
  ['codex-cloud', 'Codex Cloud'],
  ['codex', 'Codex'],
  ['gemini', 'Gemini CLI'], ['gemini-cli', 'Gemini CLI'],
  ['kimi-cli', 'Kimi CLI'], ['kimi-work', 'Kimi Work'], ['kimi-chat', 'Kimi Chat'],
  ['trae', 'TRAE IDE'], ['traex', 'TRAE CLI'], ['doubao-work', '豆包工作'],
  ['qwen-code', 'Qwen Code'], ['qwen-work', '千问办公'], ['qwenpaw', 'QwenPaw'], ['qoder', 'Qoder'],
  ['zcode', 'ZCode'], ['zhipu-chat', '智谱清言'], ['stepcode', 'Step Code'], ['step-desktop', '阶跃 AI'],
  ['mimocode', 'MiMo Code'], ['iflow-cli', 'iFlow CLI'], ['qclaw','QClaw'],
  ['gongfeng-copilot', '工蜂 Copilot'], ['opencodereview', 'OpenCodeReview'],
  ['opencode', 'OpenCode'],
  ['workbuddy', 'WorkBuddy'],
  ['codebuddy', 'CodeBuddy'],
  ['custom-jsonl', 'JSONL'],
]);

export function describeSharedProject(item: ExternalWorkspace, label = (name: string) => name) {
  // Old mirrors used either "Agent / project" or "machine / Agent / project".
  const parts = item.displayName.split(' / ');
  const machine = item.machine ?? (parts.length >= 3 ? parts[0] : '');
  const agent = item.originalAgent ?? parts.at(-2) ?? '';
  const raw = item.projectName || parts.at(-1);
  const name = !raw || raw === 'default-project' ? label('默认项目') : raw;
  const product = agentNames.get(agent.toLowerCase());
  const source = [product ? label(product) : agent, machine].filter(Boolean).join(' · ');
  const search = [name, source, raw, agent, item.displayName].join(' ').toLowerCase();
  return { id: item.id, name, source, machine, agent, search, count: item.sessionCount };
}

interface Props {
  items: ExternalWorkspace[];
  selected: string;
  disabled: boolean;
  onChange(id: string): void;
}

export function SharedProjectPicker({ items, selected, disabled, onChange }: Props) {
  const { t, label, count } = useI18n();
  const projects = useMemo(() => items.map(item => describeSharedProject(item, label)), [items, label]);
  const current = projects.find((item) => item.id === selected);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const listId = useId();
  const searchable = projects.length > 6;
  const filter = query.trim().toLowerCase();
  const visible = filter ? projects.filter((item) => item.search.includes(filter)) : projects;
  const optionId = visible[active] ? listId + '-' + active : undefined;

  function show() {
    setQuery('');
    setActive(
      Math.max(
        0,
        projects.findIndex((p) => p.id === selected)
      )
    );
    setOpen(true);
  }

  function close(id?: string) {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
    if (id && id !== selected) onChange(id);
  }

  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (!container.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (disabled) setOpen(false);
    else if (open) (search.current ?? list.current)?.focus({ preventScroll: true });
  }, [open, disabled]);

  useLayoutEffect(() => {
    const el = list.current;
    const option = el?.children[active];
    if (!el || !option) return;
    const { top, bottom } = el.getBoundingClientRect();
    const row = option.getBoundingClientRect();
    if (row.top < top) el.scrollTop += row.top - top;
    if (row.bottom > bottom) el.scrollTop += row.bottom - bottom;
  }, [open, active, filter]);

  function onKey(event: React.KeyboardEvent) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') close();
    else if (event.key === 'Enter' || (!searchable && event.key === ' ')) {
      if (visible[active]) close(visible[active].id);
    } else if (event.key === 'ArrowDown') setActive((i) => Math.max(0, Math.min(visible.length - 1, i + 1)));
    else if (event.key === 'ArrowUp') setActive((i) => Math.max(0, i - 1));
    else if (!searchable && event.key === 'Home') setActive(0);
    else if (!searchable && event.key === 'End') setActive(visible.length - 1);
    else return;
    event.stopPropagation();
    event.preventDefault();
  }

  if (!current) return null;
  return (
    <div className="si-project-picker" ref={container}>
      <button
        ref={trigger}
        type="button"
        className="si-picker-trigger"
        disabled={disabled}
        aria-label={t('切换共享项目')}
        aria-describedby={listId + '-current'}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onKeyDown={(event) => {
          if (['ArrowUp', 'ArrowDown'].includes(event.key)) {
            event.preventDefault();
            show();
          }
        }}
        onClick={() => (open ? close() : show())}
      >
        <FolderOpen size={17} />
        <span id={listId + '-current'} className="si-picker-copy">
          <strong title={current.name}>{current.name}</strong>
          {current.source && <small title={current.source}>{current.source}</small>}
        </span>
        <ChevronDown size={15} />
      </button>
      {open && (
        <div className="si-picker-popover" onKeyDown={onKey}>
          {searchable && (
            <div className="si-picker-filter">
              <Search size={15} />
              <input
                type="text"
                role="combobox"
                ref={search}
                value={query}
                aria-expanded="true"
                aria-label={t('查找共享项目')}
                placeholder={t('搜索项目、Agent 或设备')}
                autoComplete="off"
                aria-controls={listId}
                aria-activedescendant={optionId}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setActive(0);
                }}
              />
            </div>
          )}
          <div
            className="si-picker-options"
            ref={list}
            id={listId}
            role="listbox"
            aria-label={t('共享项目')}
            tabIndex={-1}
            aria-activedescendant={searchable ? undefined : optionId}
          >
            {visible.map((item, index) => (
              <div
                key={item.id}
                role="option"
                id={listId + '-' + index}
                aria-selected={item.id === current.id}
                data-active={index === active}
                onMouseMove={() => setActive(index)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => close(item.id)}
              >
                <Folder size={16} />
                <span className="si-picker-copy">
                  <strong title={item.name}>{item.name}</strong>
                  {item.source && <small title={item.source}>{item.source}</small>}
                </span>
                <span className="si-picker-count">{count(item.count, '条')}</span>
                {item.id === current.id && <Check size={16} aria-hidden="true" />}
              </div>
            ))}
          </div>
          {!visible.length && (
            <div className="si-picker-empty" role="status">
              {t('没有匹配的项目')}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
