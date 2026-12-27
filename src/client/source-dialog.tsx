import { useI18n } from './locale.ts';
import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ChevronRight, LoaderCircle, Search, X } from 'lucide-react';
import { fetchSourceOptions, updateCustomRoot, type SourceOption, type SourceOptions } from './api.ts';
import { AgentIcon } from './agent-icon.tsx';
import { Pager } from './pager.tsx';
import { sharedClients } from './local-workbench-format.ts';

const SOURCES_PER_PAGE = 7;

const alternatives: Record<string, string[]> = {
  'gemini-cli': ['gemini-chat', 'gemini-apps'],
  'gemini-chat': ['gemini-apps'],
  'gemini-apps': ['gemini-chat'],
  'claude-code': ['claude-chat', 'claude-ai', 'cowork'],
  'claude-chat': ['claude-ai', 'cowork'],
  'claude-ai': ['claude-chat', 'cowork'],
  cowork: ['claude-chat', 'claude-ai'],
  codex: ['codex-cloud'],
  'codex-cloud': ['codex'],
};

const sourceKinds: Record<string, string> = {
  ...sharedClients,
  'claude-code': '本地编程会话',
  'claude-chat': '多轮对话文件',
  'claude-ai': '官方导出',
  cowork: '桌面端目录',
  'gemini-chat': '多轮对话文件',
  'gemini-apps': '单条活动',
  'codex-cloud': '离线镜像',
};
const aliases: Record<string, string> = {
  codex: 'codex desktop codex 桌面 codex cli',
  'claude-code': 'Claude Code Desktop Claude Code 桌面 Claude CLI Claude 桌面 Claude Desktop',
  'claude-chat': 'Claude 桌面 Claude Desktop Claude 网页 Claude web Claude Chat',
  'claude-ai': 'Claude 桌面 Claude Desktop Claude 网页 Claude 导出 conversations.json',
  cowork: 'Claude 桌面 Claude Desktop 协作',
  'gemini-apps': 'Gemini Desktop Gemini 桌面 Gemini 网页 Gemini 导出 Google Takeout MyActivity.html',
  'gemini-chat': 'Gemini Desktop Gemini 桌面 Gemini 网页 Gemini web Gemini Chat',
  'step-desktop': '阶跃星辰 stepchat',
  stepcode: '阶跃星辰',
  'kimi-work': '月之暗面',
  'kimi-cli': '月之暗面 kimi code',
  'kimi-chat': '月之暗面',
  'zhipu-chat': 'glm chatglm',
  zcode: '智谱 glm',
  'qwen-work': '千问办公 通义千问 阿里 qwenwork qwen办公 qwen office',
  'qwen-code': '通义千问 千问 阿里',
  qwenpaw: 'copaw 阿里',
  qoder: 'qoderwork 阿里',
  traex: 'trae 字节跳动',
  trae: '字节跳动',
  'doubao-work': '字节跳动 traework doubao work',
  'iflow-cli': '阿里 心流',
  mimocode: '小米',
  codebuddy: '腾讯',
  workbuddy: '腾讯',
  qclaw: '腾讯',
  'gongfeng-copilot': '腾讯 工蜂',
  opencodereview: '阿里',
};
const hints: Record<string, string> = {
  codex: '已自动扫描本地 Codex 历史。桌面端和 CLI 共用同一入口，无需重复添加。其他配置目录可在这里补充。',
  'codex-cloud': '请选择 AgentsView 的 Codex Cloud 离线镜像。桌面端本地项目请在 Codex 中查看。',
  'claude-code':
    '自动扫描 Claude Code 的本地项目记录，包括使用相同格式的桌面端编程会话。普通聊天和 Cowork 请另选来源。',
  'claude-ai': '从 Claude 桌面端或网页版的隐私设置导出数据。解压后选择 conversations.json，可从中挑选会话。',
  cowork: '请选择 Claude 桌面端的 local-agent-mode-sessions 目录。需要匹配的本地记录和对话正文。',
  'gemini-cli': '自动扫描 Gemini CLI 在本地保存的编程会话。导入 Gemini 桌面端或网页版的聊天，请另选下方来源。',
  'gemini-apps':
    '在 Google Takeout 的「我的活动」中选择 Gemini Apps。解压后选择英文版 MyActivity.html。每条活动单独导入，不会拼成多轮会话。',
  'gemini-chat': '将 Gemini 桌面端或网页版的一段多轮问答保存为带角色的文件。Google Takeout 活动请另选下方来源。',
  'claude-chat':
    '将 Claude 桌面端或网页版的一段多轮问答保存为带角色的文件。官方导出的 conversations.json 请另选下方来源。',
  codebuddy: '同一入口读取 CodeBuddy 的 CLI 和 IDE 本地记录。仅有索引的条目无法导入正文。',
  trae: '支持旧版 state.vscdb 和手选的明文 database.db 或 decrypted.db。不能读取加密数据库。',
  traex: '请填写 CLI 会话目录，例如 ~/.trae/cli/sessions。',
  'kimi-work': '请选择桌面端本地会话目录或单条会话的 wire.jsonl。',
  'kimi-cli': '支持 ~/.kimi、~/.kimi-code 及对应会话的 context.jsonl 或 wire.jsonl。',
  'qwen-code': '请选择包含聊天记录的目录，例如 ~/.qwen。',
  qwenpaw: '支持 ~/.qwenpaw、旧版 ~/.copaw 工作区或相应的会话文件。',
  qoder: '支持 Qoder、Qoder CN 和 QoderWork 的项目目录或会话文件。',
  zcode: '仅支持本地 CLI 数据库，例如 ~/.zcode/cli/db/db.sqlite。',
  stepcode: '请选择 Step Code 会话目录或会话文件，例如 ~/.stepcode/agent/sessions。',
  'deepseek-harness': '请只添加离线的 DSH 会话副本，避免重复导入。',
};
const modeName = { auto: '自动发现', office: '办公对话', path: '更多来源' };
const groups = ['auto', 'office', 'path'] as const;
const normalize = (v: string) =>
  v
    .toLowerCase()
    .replace(/[\s_-]/g, '')
    .replace(/(桌面|网页)[版端]/g, '$1');

export function SourceDialog({
  initialAgent,
  close,
  onChange,
}: {
  initialAgent: string;
  close: () => void;
  onChange: (agent: string) => void;
}) {
  const { t, label, errorText } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [options, setOptions] = useState<SourceOptions>();
  const [current, setCurrent] = useState(initialAgent);
  const [query, setQuery] = useState('');
  const [sourcePage, setSourcePage] = useState(1);
  const [filter, setFilter] = useState<'all' | 'office' | 'added'>('all');
  const [path, setPath] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const selected = options?.sources.find((s) => s.agentId === current);
  const related = (alternatives[current] ?? []).flatMap(
    (id) => options?.sources.filter((s) => s.agentId === id) ?? [],
  );
  const office = selected?.mode === 'office';
  const paths = options?.customRoots.filter((p) => p.agentId === current) ?? [];

  useEffect(() => {
    const el = dialog.current!;
    const controller = new AbortController();
    el.showModal();
    fetchSourceOptions(controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setOptions(data);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError('无法加载来源，请关闭后重试。');
      });
    return () => {
      controller.abort();
      el.close();
    };
  }, []);
  useEffect(() => {
    dialog.current?.querySelector('input')?.focus();
  }, [selected, options]);

  function select(id: string) {
    setCurrent(id);
    setPath('');
    setError('');
  }
  async function update(action: 'add' | 'remove', target: string) {
    if (!target || busy) return;
    setBusy(true);
    setError('');
    try {
      await updateCustomRoot(action, current, target);
      onChange(action === 'add' ? current : '');
      close();
    } catch (err) {
      const reason = err instanceof Error ? err.message : '';
      setError(
        /must be absolute/.test(reason)
          ? '请填写绝对路径，也可以用 ~/ 表示主目录。'
          : /does not exist/.test(reason)
            ? '找不到该路径，请在运行 DSH 的电脑上核对。'
            : /must be a directory/.test(reason)
              ? '文件格式不匹配，请检查所选来源或改用对应的会话目录。'
              : reason || '无法更新扫描路径。',
      );
    } finally {
      setBusy(false);
    }
  }
  const searchTerm = normalize(query);
  function matches(source: SourceOption) {
    const { agentId, vendor, displayName, mode } = source;
    if (filter === 'office' && mode !== 'office') return false;
    if (filter === 'added' && !options?.customRoots.some((p) => p.agentId === agentId)) return false;
    return [agentId, vendor, displayName, label(displayName), aliases[agentId], sourceKinds[agentId], label(sourceKinds[agentId] ?? '')].some(
      (value) => value && normalize(value).includes(searchTerm),
    );
  }
  const matchesByMode = groups.map((mode) => ({
    mode,
    rows: options?.sources.filter((source) => source.mode === mode && matches(source)) ?? [],
  }));
  const visible = matchesByMode.flatMap((group) => group.rows);
  const offset = (sourcePage - 1) * SOURCES_PER_PAGE;
  const pageRows = visible.slice(offset, offset + SOURCES_PER_PAGE);
  return (
    <dialog
      ref={dialog}
      className="si-import-dialog si-sources"
      aria-label={t('添加自定义扫描路径')}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <div className="si-modal-head">
        {selected && (
          <button
            className="si-btn si-icon-btn"
            disabled={busy}
            aria-label={t('返回来源列表')}
            onClick={() => select('')}
          >
            <ArrowLeft size={17} />
          </button>
        )}
        <h2>{office ? t('添加对话文件') : selected ? t('添加扫描路径') : t('选择会话来源')}</h2>
        <button className="si-btn si-icon-btn" aria-label={t('关闭')} disabled={busy} onClick={close}>
          <X size={17} />
        </button>
      </div>
      {!options && (
        <div className="si-modal-body">
          {error ? (
            <div role="alert" className="si-error">
              {errorText(error)}
            </div>
          ) : (
            t('正在加载来源…')
          )}
        </div>
      )}
      {options && !selected && (
        <>
          <div className="si-source-filter">
            <label className="si-search">
              <Search size={16} />
              <input
                type="search"
                aria-label={t('搜索来源')}
                placeholder={t('搜索 Agent 或厂商')}
                value={query}
                onChange={(e) => {
                  setSourcePage(1);
                  setQuery(e.target.value);
                }}
              />
            </label>
            <div>
              {(['all', 'office', 'added'] as const).map((key, i) => (
                <button
                  key={key}
                  aria-pressed={filter === key}
                  onClick={() => {
                    setSourcePage(1);
                    setFilter(key);
                  }}
                >
                  {[t('全部'), t('办公对话'), t('已添加')][i]}
                </button>
              ))}
            </div>
          </div>
          <div className="si-modal-body si-source-list" key={JSON.stringify([filter, query, sourcePage])}>
            {!visible.length && (
              <p>{filter === 'added' && !query ? t('尚未手动添加扫描路径。') : t('没有匹配的会话来源。')}</p>
            )}
            {matchesByMode.map(({ mode, rows: all }) => {
              const rows = pageRows.filter((s) => s.mode === mode);
              return rows.length ? (
                <section key={mode}>
                  <h3>
                    {label(modeName[mode])} · {all.length}
                  </h3>
                  {rows.map((s) => (
                    <button key={s.agentId} className="si-source-item" onClick={() => select(s.agentId)}>
                      <AgentIcon agentId={s.agentId} />
                      <strong>{label(s.displayName)}</strong>
                      <span>{label(sourceKinds[s.agentId] ?? s.vendor)}</span>
                      <ChevronRight size={15} />
                    </button>
                  ))}
                </section>
              ) : null;
            })}
          </div>
          <Pager
            label={t('会话来源')}
            page={sourcePage}
            pageSize={SOURCES_PER_PAGE}
            total={visible.length}
            onChange={setSourcePage}
          />
        </>
      )}
      {selected && (
        <>
          <form
            id="si-source-form"
            className="si-modal-body si-source-editor"
            onSubmit={(e) => {
              e.preventDefault();
              void update('add', path.trim());
            }}
          >
            <div className="si-source-item">
              <AgentIcon agentId={current} />
              <strong>{label(selected.displayName)}</strong>
              <span>{selected.vendor}</span>
            </div>
            {office ? (
              <>
                {hints[current] && <p>{label(hints[current])}</p>}
                <p>{t('只读取手动选择的对话文件，不连接云端账号。每个文件一条会话，使用 UTF-8 编码，最大 16 MiB。')}</p>
                <details>
                  <summary>{t('查看支持的格式和示例')}</summary>
                  <p>{t('将完整问答按顺序保存为 TXT 或 Markdown。每轮用「用户」和「助手」标明发言人。')}</p>
                  <pre>{t('用户：这周要确认什么？\n助手：周五前确认验收时间。')}</pre>
                  <p>
                    {t('JSON 使用含 role、content 的消息数组，JSONL 每行一条消息。角色按 user、assistant 成对交替。')}
                  </p>
                  {current === 'qwen-work' && (
                    <p>
                      {t('也可使用千问办公应用的历史响应 JSON。请从第一页起按顺序保存所有页，插件无法判断开头是否缺失。')}
                    </p>
                  )}
                </details>
              </>
            ) : (
              <p>
                {label(hints[current] ?? '') ||
                  (selected.mode === 'auto'
                    ? t('默认目录已自动扫描。可在此补充其他会话路径。')
                    : t('添加路径后将启用此来源，同时检测该工具支持的默认位置。'))}
              </p>
            )}
            {related.length > 0 && (
              <div className="si-source-related" role="group" aria-label={t('其他来源')}>
                <span>{t('切换来源')}</span>
                {related.map((item) => (
                  <button type="button" key={item.agentId} disabled={busy} onClick={() => select(item.agentId)}>
                    {label(item.displayName)}
                  </button>
                ))}
              </div>
            )}
            <label>
              {office ? t('对话文件路径') : t('只读扫描路径')}
              <input
                className="si-input"
                value={path}
                disabled={busy}
                autoComplete="off"
                placeholder={
                  office
                    ? '~/Downloads/chat.md'
                    : current === 'claude-ai'
                      ? '~/Downloads/conversations.json'
                      : current === 'gemini-apps'
                        ? '~/Downloads/MyActivity.html'
                        : '/path/to/sessions'
                }
                onChange={(e) => {
                  setPath(e.target.value);
                  setError('');
                }}
              />
            </label>
            {!!paths.length && (
              <div className="si-source-paths">
                <p>{t('已添加的路径。移除只会停止扫描，文件和已导入的会话会保留。')}</p>
                {paths.map((p) => (
                  <div key={p.id}>
                    <span>{p.path}</span>
                    <button
                      type="button"
                      className="si-btn"
                      disabled={busy}
                      onClick={() => void update('remove', p.path)}
                    >
                      {t('移除')}
                    </button>
                  </div>
                ))}
              </div>
            )}
            {error && (
              <div role="alert" className="si-error">
                {errorText(error)}
              </div>
            )}
          </form>
          <div className="si-modal-foot">
            <button className="si-btn" disabled={busy} onClick={close}>
              {t('取消')}
            </button>
            <button className="si-btn primary" form="si-source-form" type="submit" disabled={busy || !path.trim()}>
              {busy && <LoaderCircle size={14} className="si-spin" />}{t('添加并探测')}
            </button>
          </div>
        </>
      )}
    </dialog>
  );
}
