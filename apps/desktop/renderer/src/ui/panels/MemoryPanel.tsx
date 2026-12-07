/** 人工记忆管理不产生 Agent Effect；记住、修订与遗忘使用稳定标识，错误后不自动重试写入。 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Button,
  FormField,
  Input,
  NativeSelect,
  RecordRow,
  ScrollArea,
  SearchInput,
  SegmentedControl,
  Switch,
  Textarea,
} from '@archer/ui';
import type {
  ExperienceRef,
  MemoryForgetInput,
  MemoryForgetMode,
  MemoryKind,
  MemoryRememberInput,
  MemoryRevise,
  MemoryScope,
} from '@archer/contracts';
import { ApiError } from '@archer/client';
import { client } from '../../lib/api';

type KindFilter = MemoryKind | 'all';
type FormMode = 'create' | 'revise';

const KIND_LABELS: Record<MemoryKind, string> = {
  semantic: '语义',
  episodic: '情景',
  procedural: '程序性',
};

const KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;

interface ReviseBaseline {
  kind: MemoryKind;
  key: string;
  context: string;
  tags: string[];
  pinned: boolean;
  content: string;
}

function parseTags(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/[,，\s]+/)
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}

function formatOrigins(origins: readonly ExperienceRef[]): string {
  if (!origins.length) return '未提供来源';
  return origins
    .map((origin) => {
      if (origin.label) return origin.label;
      if (origin.agentId) return `${origin.type}:${origin.agentId}`;
      return origin.type;
    })
    .join('、');
}

function isClientRejection(error: unknown): boolean {
  return (
    error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408
  );
}

export function MemoryPanel({ agentId, workspace }: { agentId: string; workspace?: string }) {
  const queries = useQueryClient();
  const [scope, setScope] = useState<MemoryScope>('personal');
  const [query, setQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [includeInvalidated, setIncludeInvalidated] = useState(false);
  const [selection, setSelection] = useState('');

  const [formMode, setFormMode] = useState<FormMode | null>(null);
  const [editingId, setEditingId] = useState('');
  const [expectedVersion, setExpectedVersion] = useState(1);
  const [editingFaded, setEditingFaded] = useState(false);
  const [reviseBaseline, setReviseBaseline] = useState<ReviseBaseline | null>(null);
  const [kind, setKind] = useState<MemoryKind>('semantic');
  const [keyText, setKeyText] = useState('');
  const [contextText, setContextText] = useState('');
  const [tagsText, setTagsText] = useState('');
  const [pinned, setPinned] = useState(false);
  const [content, setContent] = useState('');

  const [payload, setPayload] = useState<Omit<MemoryRememberInput, 'origins'> | null>(null);
  const [revisePayload, setRevisePayload] = useState<Omit<MemoryRevise, 'id' | 'origins'> | null>(
    null,
  );
  const [forgetting, setForgetting] = useState(false);
  const [forgetMode, setForgetMode] = useState<MemoryForgetMode>('invalidate');
  const [forgetReason, setForgetReason] = useState('');
  const [forgetPayload, setForgetPayload] = useState<Omit<MemoryForgetInput, 'id'> | null>(null);

  const recallOptions =
    kindFilter !== 'all' || includeInvalidated
      ? {
          ...(kindFilter !== 'all' ? { kind: kindFilter } : {}),
          ...(includeInvalidated ? { includeInvalidated: true } : {}),
        }
      : undefined;

  const entries = useQuery({
    queryKey: ['memory', agentId, scope, query, kindFilter, includeInvalidated],
    queryFn: () =>
      recallOptions
        ? client.recallMemory(agentId, scope, query, recallOptions)
        : client.recallMemory(agentId, scope, query),
    retry: false,
  });

  const detail = useQuery({
    queryKey: ['memory-entry', agentId, scope, selection],
    queryFn: () => client.readMemory(agentId, scope, selection),
    enabled: !!selection,
    retry: false,
  });

  const clearForm = () => {
    setFormMode(null);
    setEditingId('');
    setExpectedVersion(1);
    setEditingFaded(false);
    setReviseBaseline(null);
    setKind('semantic');
    setKeyText('');
    setContextText('');
    setTagsText('');
    setPinned(false);
    setContent('');
    setPayload(null);
    setRevisePayload(null);
  };

  const remember = useMutation({
    mutationFn: (input: Omit<MemoryRememberInput, 'origins'>) =>
      client.rememberMemory(agentId, scope, input),
    retry: false,
    onError: (error) => {
      // 明确拒绝允许修正文案；断连或服务端错误保持原载荷，避免重试生成重复条目。
      if (isClientRejection(error)) setPayload(null);
    },
    onSuccess: async (result) => {
      setSelection(result.trace.id);
      clearForm();
      await queries.invalidateQueries({ queryKey: ['memory'] });
    },
  });

  const revise = useMutation({
    mutationFn: (input: { id: string; body: Omit<MemoryRevise, 'id' | 'origins'> }) =>
      client.reviseMemory(agentId, scope, input.id, input.body),
    retry: false,
    onError: (error) => {
      if (isClientRejection(error)) setRevisePayload(null);
    },
    onSuccess: async (result) => {
      setSelection(result.trace.id);
      clearForm();
      queries.setQueryData(['memory-entry', agentId, scope, result.trace.id], {
        namespace: result.namespace,
        trace: result.trace,
      });
      await queries.invalidateQueries({ queryKey: ['memory'] });
    },
  });

  const forget = useMutation({
    mutationFn: (input: { id: string; body: Omit<MemoryForgetInput, 'id'> }) =>
      client.forgetMemory(agentId, scope, input.id, input.body),
    retry: false,
    onError: (error) => {
      if (isClientRejection(error)) setForgetPayload(null);
    },
    onSuccess: async (result) => {
      setForgetting(false);
      setForgetMode('invalidate');
      setForgetReason('');
      setForgetPayload(null);
      queries.setQueryData(['memory-entry', agentId, scope, result.trace.id], {
        namespace: result.namespace,
        trace: result.trace,
      });
      await queries.invalidateQueries({ queryKey: ['memory'] });
    },
  });

  const check = useMutation({
    mutationFn: (id: string) => client.readMemory(agentId, scope, id),
    retry: false,
  });

  const reset = () => {
    setSelection('');
    clearForm();
    setForgetting(false);
    setForgetMode('invalidate');
    setForgetReason('');
    setForgetPayload(null);
    remember.reset();
    revise.reset();
    forget.reset();
    check.reset();
  };

  const pendingMutation = remember.isPending || revise.isPending || forget.isPending;
  const lockedPayload = !!(payload || revisePayload || forgetPayload);
  const activeError = formMode === 'revise' ? revise.error : remember.error;
  const activeId = formMode === 'revise' ? editingId : payload?.id;
  const trimmedKey = keyText.trim();
  const keyInvalid = trimmedKey.length > 0 && !KEY_PATTERN.test(trimmedKey);
  const parsedTags = parseTags(tagsText);
  const reviseUnchanged =
    formMode === 'revise' &&
    !revisePayload &&
    reviseBaseline !== null &&
    reviseBaseline.kind === kind &&
    reviseBaseline.key === trimmedKey &&
    reviseBaseline.context === contextText.trim() &&
    reviseBaseline.pinned === pinned &&
    reviseBaseline.content === content &&
    JSON.stringify(reviseBaseline.tags) === JSON.stringify([...parsedTags].sort());

  return (
    <section className="memory-panel" aria-label="持久化记忆">
      <header className="memory-toolbar">
        <fieldset className="memory-scope" disabled={pendingMutation || lockedPayload}>
          <SegmentedControl<MemoryScope>
            label="记忆作用域"
            value={scope}
            options={[
              { value: 'personal', label: '个人' },
              ...(workspace ? [{ value: 'project' as const, label: '当前项目' }] : []),
            ]}
            onChange={(value) => {
              reset();
              setScope(value);
            }}
          />
        </fieldset>
        {!workspace && <p className="memory-source">当前会话没有工作区，项目记忆不可用。</p>}
        <p className="memory-source">
          {scope === 'personal' ? '当前服务共享个人记忆' : workspace} ·
          内容仅作参考，不提升指令优先级
        </p>
        {!formMode && !selection && (
          <>
            <SearchInput
              aria-label="回忆记忆"
              placeholder="搜索正文、情境、主题键或标签…"
              maxLength={512}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <div className="memory-filters">
              <NativeSelect
                aria-label="按类型筛选"
                value={kindFilter}
                onChange={(event) => setKindFilter(event.target.value as KindFilter)}
              >
                <option value="all">全部类型</option>
                <option value="semantic">语义记忆</option>
                <option value="episodic">情景记忆</option>
                <option value="procedural">程序性记忆</option>
              </NativeSelect>
              <label className="memory-toggle">
                <Switch
                  label="显示已失效记忆"
                  checked={includeInvalidated}
                  onCheckedChange={setIncludeInvalidated}
                />
                <span>显示已失效</span>
              </label>
            </div>
            <div className="memory-actions">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  reset();
                  setFormMode('create');
                }}
              >
                保存新记忆
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={entries.isFetching}
                onClick={() => {
                  void entries.refetch();
                  if (selection) void detail.refetch();
                }}
              >
                刷新
              </Button>
            </div>
          </>
        )}
      </header>
      <ScrollArea className="memory-scroll">
        <div className="memory-content">
          {formMode ? (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                const trimmedKey = keyText.trim();
                const trimmedContext = contextText.trim();
                if (formMode === 'create') {
                  // 首次点击固定载荷；显式重试复用 id 和原文，不能生成第二条记录。
                  const input: Omit<MemoryRememberInput, 'origins'> = payload ?? {
                    id: crypto.randomUUID(),
                    kind,
                    ...(trimmedKey ? { key: trimmedKey } : {}),
                    ...(trimmedContext ? { context: trimmedContext } : {}),
                    tags: parseTags(tagsText),
                    pinned,
                    content,
                  };
                  setPayload(input);
                  remember.mutate(input);
                  return;
                }
                const body: Omit<MemoryRevise, 'id' | 'origins'> = revisePayload ?? {
                  operationId: crypto.randomUUID(),
                  expectedVersion,
                  kind,
                  key: trimmedKey ? trimmedKey : null,
                  context: trimmedContext ? trimmedContext : null,
                  tags: parseTags(tagsText),
                  pinned,
                  content,
                };
                setRevisePayload(body);
                revise.mutate({ id: editingId, body });
              }}
            >
              <FormField label="记忆类型">
                <NativeSelect
                  aria-label="记忆类型"
                  value={kind}
                  disabled={pendingMutation || lockedPayload}
                  onChange={(event) => setKind(event.target.value as MemoryKind)}
                >
                  <option value="semantic">语义记忆（知识/事实/偏好）</option>
                  <option value="episodic">情景记忆（经历/故障记录）</option>
                  <option value="procedural">程序性记忆（方法/排查步骤）</option>
                </NativeSelect>
              </FormField>
              <FormField label="主题键（可选）">
                <Input
                  placeholder="例如 auth.strategy（仅小写字母、数字及 ._-）"
                  maxLength={128}
                  value={keyText}
                  disabled={pendingMutation || lockedPayload}
                  onChange={(event) => setKeyText(event.target.value)}
                />
                {keyInvalid && (
                  <p role="alert">主题键仅支持小写字母或数字开头，且只能包含 a-z、0-9、.、_、-。</p>
                )}
              </FormField>
              <FormField label="适用情境（可选）">
                <Input
                  placeholder="例如：仅适用于 Archer 持久化模块"
                  maxLength={512}
                  value={contextText}
                  disabled={pendingMutation || lockedPayload}
                  onChange={(event) => setContextText(event.target.value)}
                />
              </FormField>
              <FormField label="标签（可选）">
                <Input
                  placeholder="用空格或逗号分隔，例如 auth, security"
                  value={tagsText}
                  disabled={pendingMutation || lockedPayload}
                  onChange={(event) => setTagsText(event.target.value)}
                />
              </FormField>
              <label className="memory-toggle">
                <Switch
                  label="标记为核心记忆"
                  checked={pinned}
                  disabled={pendingMutation || lockedPayload}
                  onCheckedChange={setPinned}
                />
                <span>核心记忆（推理前优先注入，受配额限制）</span>
              </label>
              <FormField label="记忆内容">
                <Textarea
                  required
                  rows={8}
                  maxLength={8192}
                  value={content}
                  disabled={pendingMutation || lockedPayload}
                  onChange={(event) => setContent(event.target.value)}
                />
                <small>
                  {formMode === 'create'
                    ? '最多 8192 字符且不超过 16 KiB；追加后不覆盖旧条目，来源记录为当前会话。'
                    : editingFaded
                      ? `正在基于 v${expectedVersion} 提交修订；提交后将恢复为活跃状态。`
                      : `正在基于 v${expectedVersion} 提交修订；日志追加新事件，不覆盖历史记录。`}
                </small>
              </FormField>
              {reviseUnchanged && <p className="memory-source">请修改至少一项内容后再提交修订。</p>}
              {payload && <p className="memory-source">条目 ID：{payload.id}</p>}
              {revisePayload && (
                <p className="memory-source">操作 ID：{revisePayload.operationId}</p>
              )}
              {activeError && (
                <>
                  <p role="alert">{activeError.message}</p>
                  {!lockedPayload && <p>保存已被明确拒绝，请修正内容后重新保存。</p>}
                  {lockedPayload && activeId && (
                    <>
                      <p>错误或断连不代表未保存。请先核对结果；重试只确认同一条记忆。</p>
                      <Button
                        type="button"
                        variant="secondary"
                        disabled={check.isPending}
                        onClick={() => check.mutate(activeId)}
                      >
                        检查保存结果
                      </Button>
                      {check.error && <p role="alert">{check.error.message}</p>}
                      {check.data && (
                        <p role="status">
                          {check.data.trace
                            ? '已查到同 ID 条目；读取不替代写入确认。若服务报告结果未知，请重启服务后再核对。'
                            : '暂未查到条目，这不能证明先前写入没有发生。'}
                        </p>
                      )}
                      {check.data?.trace && (
                        <>
                          <p className="memory-source">
                            来源：{formatOrigins(check.data.trace.origins)} · v
                            {check.data.trace.version}
                          </p>
                          <p className="memory-text">{check.data.trace.content}</p>
                        </>
                      )}
                    </>
                  )}
                </>
              )}
              <div className="memory-actions">
                <Button type="button" variant="ghost" disabled={pendingMutation} onClick={reset}>
                  返回列表
                </Button>
                <Button
                  type="submit"
                  disabled={pendingMutation || !content.trim() || keyInvalid || reviseUnchanged}
                >
                  {pendingMutation
                    ? '正在保存…'
                    : lockedPayload
                      ? '重试确认同一条记忆'
                      : formMode === 'revise'
                        ? '提交修订'
                        : '保存记忆'}
                </Button>
              </div>
            </form>
          ) : (
            <>
              {!selection && (
                <>
                  {entries.isPending && <p role="status">正在读取记忆…</p>}
                  {entries.error && <p role="alert">读取失败：{entries.error.message}</p>}
                  {entries.data && (
                    <>
                      <p className="memory-count">
                        {entries.data.total} 条匹配 · 显示前 {entries.data.matches.length} 条
                      </p>
                      {!entries.data.matches.length && <p>暂无匹配记忆</p>}
                      <ul className="memory-list">
                        {entries.data.matches.map((entry) => (
                          <li key={entry.id}>
                            <RecordRow
                              className="memory-entry"
                              onClick={() => {
                                setForgetting(false);
                                setForgetPayload(null);
                                forget.reset();
                                setSelection(entry.id);
                              }}
                            >
                              <span className="memory-record">
                                <span className="memory-record-meta">
                                  <span>{KIND_LABELS[entry.kind]}记忆</span>
                                  {entry.pinned && <span>核心</span>}
                                  {entry.retention === 'faded' && <span>已淡化</span>}
                                  {entry.validity === 'invalidated' && <span>已失效</span>}
                                </span>
                                <span className="memory-excerpt">{entry.excerpt}</span>
                                <small>
                                  {entry.key ?? formatOrigins(entry.origins)} ·{' '}
                                  {new Date(entry.updatedAt).toLocaleDateString()}
                                </small>
                              </span>
                            </RecordRow>
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                </>
              )}
              {selection && (
                <section className="memory-detail memory-reader" aria-label="记忆详情">
                  <div className="memory-detail-heading">
                    <Button variant="ghost" size="sm" onClick={reset}>
                      返回列表
                    </Button>
                    <span className="memory-source">记忆详情</span>
                  </div>
                  {detail.isPending && <p>正在读取全文…</p>}
                  {detail.error && <p role="alert">{detail.error.message}</p>}
                  {detail.data &&
                    (detail.data.trace ? (
                      <>
                        <h3>
                          {KIND_LABELS[detail.data.trace.kind]}记忆
                          {detail.data.trace.pinned ? ' · 核心' : ''}
                        </h3>
                        <p className="memory-text">{detail.data.trace.content}</p>
                        {!!detail.data.trace.tags.length && (
                          <div className="memory-tags" aria-label="记忆标签">
                            {detail.data.trace.tags.map((tag) => (
                              <span key={tag}>{tag}</span>
                            ))}
                          </div>
                        )}
                        <div className="memory-metadata">
                          <p className="memory-source">
                            ID：{detail.data.trace.id} · v{detail.data.trace.version} ·{' '}
                            {KIND_LABELS[detail.data.trace.kind]}
                            {detail.data.trace.pinned ? ' · 核心' : ''}
                            {detail.data.trace.retention === 'faded' ? ' · 已淡化' : ''}
                            {detail.data.trace.validity === 'invalidated' ? ' · 已失效' : ''}
                          </p>
                          <p className="memory-source">
                            更新于：{new Date(detail.data.trace.updatedAt).toLocaleString()}
                          </p>
                          {detail.data.trace.key && (
                            <p className="memory-source">主题键：{detail.data.trace.key}</p>
                          )}
                          {detail.data.trace.context && (
                            <p className="memory-source">适用情境：{detail.data.trace.context}</p>
                          )}
                          <p className="memory-source">
                            来源：{formatOrigins(detail.data.trace.origins)} ·{' '}
                            {scope === 'personal' ? '个人' : '当前项目'} · 已回忆{' '}
                            {detail.data.trace.recallHistory.count} 次
                          </p>
                          {detail.data.trace.invalidatedReason && (
                            <p className="memory-source">
                              失效原因：{detail.data.trace.invalidatedReason}
                            </p>
                          )}
                        </div>
                        {detail.data.trace.validity === 'valid' && !forgetting && (
                          <div className="memory-actions">
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => {
                                const trace = detail.data!.trace!;
                                remember.reset();
                                revise.reset();
                                check.reset();
                                setPayload(null);
                                setRevisePayload(null);
                                setEditingId(trace.id);
                                setExpectedVersion(trace.version);
                                setEditingFaded(trace.retention === 'faded');
                                setReviseBaseline({
                                  kind: trace.kind,
                                  key: trace.key ?? '',
                                  context: trace.context ?? '',
                                  tags: [...trace.tags].sort(),
                                  pinned: trace.pinned,
                                  content: trace.content,
                                });
                                setKind(trace.kind);
                                setKeyText(trace.key ?? '');
                                setContextText(trace.context ?? '');
                                setTagsText(trace.tags.join(', '));
                                setPinned(trace.pinned);
                                setContent(trace.content);
                                setFormMode('revise');
                              }}
                            >
                              修订记忆
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => {
                                forget.reset();
                                setForgetPayload(null);
                                setForgetMode('invalidate');
                                setForgetReason('');
                                setForgetting(true);
                              }}
                            >
                              遗忘处理
                            </Button>
                          </div>
                        )}
                        {detail.data.trace.validity === 'valid' && forgetting && (
                          <div className="memory-detail">
                            <FormField label="遗忘方式">
                              <NativeSelect
                                aria-label="遗忘方式"
                                value={forgetMode}
                                disabled={forget.isPending || !!forgetPayload}
                                onChange={(event) =>
                                  setForgetMode(event.target.value as MemoryForgetMode)
                                }
                              >
                                <option value="invalidate">失效（认识过时，排除默认召回）</option>
                                <option value="fade">淡化（降低主动召回优先级）</option>
                              </NativeSelect>
                            </FormField>
                            <FormField label="原因（可选）">
                              <Input
                                placeholder="例如：架构已变更"
                                maxLength={512}
                                value={forgetReason}
                                disabled={forget.isPending || !!forgetPayload}
                                onChange={(event) => setForgetReason(event.target.value)}
                              />
                            </FormField>
                            {forget.error && <p role="alert">{forget.error.message}</p>}
                            <div className="memory-actions">
                              <Button
                                variant="ghost"
                                size="sm"
                                disabled={forget.isPending}
                                onClick={() => {
                                  setForgetting(false);
                                  setForgetPayload(null);
                                  forget.reset();
                                }}
                              >
                                取消
                              </Button>
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={forget.isPending}
                                onClick={() => {
                                  const trace = detail.data!.trace!;
                                  const trimmed = forgetReason.trim();
                                  const body: Omit<MemoryForgetInput, 'id'> = forgetPayload ?? {
                                    operationId: crypto.randomUUID(),
                                    expectedVersion: trace.version,
                                    mode: forgetMode,
                                    ...(trimmed ? { reason: trimmed } : {}),
                                  };
                                  setForgetPayload(body);
                                  forget.mutate({ id: trace.id, body });
                                }}
                              >
                                {forget.isPending
                                  ? '正在处理…'
                                  : forgetPayload
                                    ? '重试确认遗忘'
                                    : '确认遗忘'}
                              </Button>
                            </div>
                          </div>
                        )}
                      </>
                    ) : (
                      <p>条目不存在</p>
                    ))}
                </section>
              )}
            </>
          )}
        </div>
      </ScrollArea>
    </section>
  );
}
