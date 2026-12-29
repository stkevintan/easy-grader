import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { useMe } from '../api/auth';
import { api, apiBlob, session } from '../api/client';
import type { Page, RecordDetail, RecordFilters, RecordItem } from '../api/types';
import { Button, Card, Empty } from '../ui';
import { ListPage, OrgFilter, SearchBox, Tag, fmtNum, fmtTime, qs, type Column, type SortSpec } from './admin/common';

const MAX_SORTS = 5;

const ALL_SORT_LABELS: Record<string, string> = {
  id: 'ID',
  createdAt: '时间',
  username: '用户',
  examTitle: '考试',
  questionNo: '第几题',
  status: '状态',
  aiScore: 'AI 分',
  finalScore: '终分',
  scoreDiff: '改分差',
  confidence: '置信度',
  autoSubmitted: '自动提交',
  latencyMs: '耗时',
};

const DEFAULT_SORTS: SortSpec[] = [{ field: 'id', dir: 'desc' }];

const isDefaultSorts = (sorts: SortSpec[]) =>
  sorts.length === 1 && sorts[0].field === 'id' && sorts[0].dir === 'desc';

const serializeSorts = (sorts: SortSpec[]) =>
  sorts.map((s) => `${s.field}:${s.dir}`).join(',');

// 内存级 Blob URL 缓存（按登录 token 隔离，防止切账号串图；LRU 上限 120）
interface CachedImage {
  url: string;
  ext: string;
}

const IMAGE_CACHE_LIMIT = 120;
let imageCacheToken = '';
const imageCache = new Map<number, CachedImage>();
const imageInFlight = new Map<number, Promise<CachedImage>>();

function extFromMime(mime: string): string {
  const m = mime.toLowerCase();
  if (m.includes('png')) return 'png';
  if (m.includes('webp')) return 'webp';
  return 'jpg';
}

function ensureImageCacheToken(): string {
  const token = session.token();
  if (token !== imageCacheToken) {
    for (const item of imageCache.values()) URL.revokeObjectURL(item.url);
    imageCache.clear();
    imageInFlight.clear();
    imageCacheToken = token;
  }
  return token;
}

function getCachedImage(recordId: number): CachedImage | undefined {
  ensureImageCacheToken();
  const hit = imageCache.get(recordId);
  if (!hit) return undefined;
  imageCache.delete(recordId);
  imageCache.set(recordId, hit);
  return hit;
}

function putCachedImage(recordId: number, item: CachedImage): CachedImage {
  ensureImageCacheToken();
  const existing = imageCache.get(recordId);
  if (existing) {
    URL.revokeObjectURL(item.url);
    imageCache.delete(recordId);
    imageCache.set(recordId, existing);
    return existing;
  }
  imageCache.set(recordId, item);
  while (imageCache.size > IMAGE_CACHE_LIMIT) {
    const oldest = imageCache.keys().next().value;
    if (oldest === undefined) break;
    const old = imageCache.get(oldest);
    if (old) URL.revokeObjectURL(old.url);
    imageCache.delete(oldest);
  }
  return item;
}

function loadRecordImage(recordId: number): Promise<CachedImage> {
  const token = ensureImageCacheToken();
  const cached = getCachedImage(recordId);
  if (cached) return Promise.resolve(cached);
  const existing = imageInFlight.get(recordId);
  if (existing) return existing;

  const p = apiBlob(`/api/records/${recordId}/image`)
    .then((blob) => {
      const url = URL.createObjectURL(blob);
      const ext = extFromMime(blob.type);
      if (session.token() !== token) {
        URL.revokeObjectURL(url);
        throw new Error('登录态已变化');
      }
      return putCachedImage(recordId, { url, ext });
    })
    .finally(() => {
      if (imageInFlight.get(recordId) === p) imageInFlight.delete(recordId);
    });
  imageInFlight.set(recordId, p);
  return p;
}

function useRecordImage(recordId: number | null, enabled: boolean) {
  const [img, setImg] = useState<CachedImage | null>(() => (recordId && enabled ? getCachedImage(recordId) ?? null : null));
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!enabled || !recordId) {
      setImg(null);
      setFailed(false);
      return;
    }
    const cached = getCachedImage(recordId);
    if (cached) {
      setImg(cached);
      setFailed(false);
      return;
    }
    let alive = true;
    setImg(null);
    setFailed(false);
    loadRecordImage(recordId)
      .then((loaded) => {
        if (alive) setImg(loaded);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, [recordId, enabled]);

  return { img, failed };
}

function RecordImageThumb({
  record,
  onOpen,
}: {
  record: RecordItem;
  onOpen: (record: RecordItem) => void;
}) {
  const holderRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === 'undefined');

  useEffect(() => {
    if (!record.hasImage || visible) return;
    const el = holderRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          io.disconnect();
        }
      },
      { rootMargin: '120px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [record.hasImage, visible]);

  const { img, failed } = useRecordImage(record.id, record.hasImage && visible);

  if (!record.hasImage) return <span className="text-slate-400">—</span>;
  if (failed) return <span className="text-xs text-slate-400">加载失败</span>;
  if (!img) {
    return (
      <div
        ref={holderRef}
        className="h-11 w-16 animate-pulse rounded border border-slate-200 bg-slate-100 dark:border-slate-700 dark:bg-slate-800"
        aria-label="原图加载中"
      />
    );
  }
  return (
    <button
      type="button"
      onClick={() => onOpen(record)}
      className="group relative block overflow-hidden rounded border border-slate-200 bg-slate-50 transition hover:border-brand dark:border-slate-700 dark:bg-slate-800"
      title="点击查看原始图片"
    >
      <img
        src={img.url}
        alt={`记录 #${record.id} 原始图片`}
        loading="lazy"
        className="h-11 w-16 object-cover transition group-hover:scale-105"
      />
    </button>
  );
}

function RecordImageDialog({
  record,
  onClose,
}: {
  record: RecordItem;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const { img, failed } = useRecordImage(record.id, true);

  useEffect(() => {
    const el = ref.current;
    if (el && !el.open) el.showModal();
  }, []);

  return (
    <dialog
      ref={ref}
      aria-label={`原始图片 · #${record.id}`}
      onClose={onClose}
      onClick={(e) => { if (e.target === ref.current) onClose(); }}
      className="m-auto w-full max-w-4xl rounded-xl border border-slate-200 bg-white p-5 text-slate-900 shadow-xl backdrop:bg-slate-950/60 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
    >
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-slate-200 pb-3 dark:border-slate-800">
        <div>
          <h2 className="text-base font-semibold">
            原始图片 · #{record.id}
            {record.examTitle ? ` · ${record.examTitle}` : ''}
            {record.questionNo ? ` 第 ${record.questionNo} 题` : ''}
          </h2>
          <p className="mt-0.5 text-xs text-slate-500">
            {record.username ? `用户：${record.username} · ` : ''}
            AI 分：{record.aiScore === null ? '—' : `${fmtNum(record.aiScore)} / ${fmtNum(record.maxScore)}`} ·
            终分：{record.finalScore === null ? '未确认' : fmtNum(record.finalScore)} ·
            {fmtTime(record.createdAt)}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {img && (
            <>
              <a
                href={img.url}
                target="_blank"
                rel="noreferrer"
                className="rounded-md border border-slate-300 px-2.5 py-1 text-xs hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
              >
                新标签打开
              </a>
              <a
                href={img.url}
                download={`record-${record.id}.${img.ext}`}
                className="rounded-md border border-slate-300 px-2.5 py-1 text-xs hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
              >
                下载原图
              </a>
            </>
          )}
          <Button onClick={onClose}>关闭</Button>
        </div>
      </div>
      <div className="mt-4 flex max-h-[75vh] items-center justify-center overflow-auto rounded-lg bg-slate-100 p-3 dark:bg-slate-950">
        {failed ? (
          <p className="text-sm text-red-600">加载原图失败，请稍后重试</p>
        ) : !img ? (
          <p className="text-sm text-slate-500">原图加载中…</p>
        ) : (
          <img src={img.url} alt={`记录 #${record.id} 原始图片`} className="max-h-[70vh] max-w-full rounded object-contain shadow-sm" />
        )}
      </div>
    </dialog>
  );
}

const selectCls =
  'h-9 rounded-md border border-slate-300 bg-white px-2.5 text-sm outline-none focus:border-brand dark:border-slate-700 dark:bg-slate-900';

export function RecordsPage() {
  const [params] = useSearchParams();
  return <RecordsList key={`${params.get('userId') ?? ''}:${params.get('taskId') ?? ''}`} />;
}

function RecordsList() {
  const me = useMe();
  const isAdmin = me.data?.role === 'admin';
  const [params] = useSearchParams();
  const navigate = useNavigate();

  const initialUserId = params.get('userId') ?? '';
  const initialTaskId = params.get('taskId') ?? '';

  const [page, setPage] = useState(1);
  const [q, setQ] = useState('');
  const [searchKey, setSearchKey] = useState(0);
  const [orgId, setOrgId] = useState('');
  const [userId, setUserId] = useState(initialUserId);
  const [taskId, setTaskId] = useState(initialTaskId);
  const [examTitle, setExamTitle] = useState('');
  const [questionNo, setQuestionNo] = useState('');
  const [status, setStatus] = useState('');
  const [autoSubmitted, setAutoSubmitted] = useState('');
  const [sorts, setSorts] = useState<SortSpec[]>(DEFAULT_SORTS);
  const [previewRecord, setPreviewRecord] = useState<RecordItem | null>(null);

  const onSearch = useCallback((v: string) => {
    setQ(v);
    setPage(1);
  }, []);

  const sortFields = Object.keys(ALL_SORT_LABELS).filter((f) => isAdmin || f !== 'username');

  const filtersQ = useQuery({
    queryKey: ['records-filters', isAdmin ? userId : '', isAdmin ? orgId : '', examTitle],
    queryFn: () =>
      api<RecordFilters>(
        'GET',
        `/api/records/filters?${qs({
          userId: isAdmin ? userId : '',
          orgId: isAdmin ? orgId : '',
          examTitle,
        })}`,
      ),
  });

  const sortParam = isDefaultSorts(sorts) ? '' : serializeSorts(sorts);

  const records = useQuery({
    queryKey: ['records', page, q, isAdmin ? userId : '', isAdmin ? orgId : '', taskId, examTitle, questionNo, status, autoSubmitted, sortParam],
    queryFn: () =>
      api<Page<RecordItem>>(
        'GET',
        `/api/records?${qs({
          page,
          q,
          userId: isAdmin ? userId : '',
          orgId: isAdmin ? orgId : '',
          taskId,
          examTitle,
          questionNo,
          status,
          autoSubmitted,
          sort: sortParam,
        })}`,
      ),
  });

  const onSortClick = useCallback((field: string, additive: boolean) => {
    setPage(1);
    setSorts((prev) => {
      const idx = prev.findIndex((s) => s.field === field);
      if (additive) {
        if (idx >= 0) {
          const cur = prev[idx];
          if (cur.dir === 'desc') {
            return prev.map((s, i) => (i === idx ? { ...s, dir: 'asc' } : s));
          }
          const next = prev.filter((_, i) => i !== idx);
          return next.length > 0 ? next : DEFAULT_SORTS;
        }
        if (prev.length >= MAX_SORTS) return prev;
        return [...prev, { field, dir: 'desc' }];
      }
      if (idx === 0 && prev.length === 1) {
        return [{ field, dir: prev[0].dir === 'desc' ? 'asc' : 'desc' }];
      }
      return [{ field, dir: 'desc' }];
    });
  }, []);

  const toggleSortDir = (idx: number) => {
    setPage(1);
    setSorts((prev) => prev.map((s, i) => (i === idx ? { ...s, dir: s.dir === 'asc' ? 'desc' : 'asc' } : s)));
  };

  const moveSort = (idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    if (target < 0 || target >= sorts.length) return;
    setPage(1);
    setSorts((prev) => {
      const next = [...prev];
      [next[idx], next[target]] = [next[target], next[idx]];
      return next;
    });
  };

  const removeSort = (idx: number) => {
    setPage(1);
    setSorts((prev) => {
      const next = prev.filter((_, i) => i !== idx);
      return next.length > 0 ? next : DEFAULT_SORTS;
    });
  };

  const addSortField = (field: string) => {
    if (!field || sorts.some((s) => s.field === field) || sorts.length >= MAX_SORTS) return;
    setPage(1);
    setSorts((prev) => [...prev, { field, dir: 'desc' }]);
  };

  const hasActiveFilter = Boolean(q || (isAdmin && (userId || orgId)) || taskId || examTitle || questionNo || status || autoSubmitted);

  const resetAllFilters = () => {
    setPage(1);
    setQ('');
    setSearchKey((k) => k + 1);
    setUserId('');
    setOrgId('');
    setTaskId('');
    setExamTitle('');
    setQuestionNo('');
    setStatus('');
    setAutoSubmitted('');
    if (params.get('userId') || params.get('taskId')) {
      navigate('/records', { replace: true });
    }
  };

  const availableAddFields = sortFields.filter((f) => !sorts.some((s) => s.field === f));
  const examOptions = filtersQ.data?.examTitles ?? [];
  const questionOptions = filtersQ.data?.questionNos ?? [];
  const userOptions = filtersQ.data?.users ?? [];

  const title = taskId
    ? `评分记录（任务 #${taskId}）`
    : isAdmin && userId
      ? `评分记录（用户 #${userId}）`
      : '评分记录';

  const cols: Column<RecordItem>[] = [
    { title: 'ID', sortKey: 'id', render: (r) => r.id },
    { title: '原图', render: (r) => <RecordImageThumb record={r} onOpen={setPreviewRecord} /> },
    { title: '时间', sortKey: 'createdAt', render: (r) => fmtTime(r.createdAt) },
    ...(isAdmin
      ? [{ title: '用户', sortKey: 'username', render: (r: RecordItem) => r.username ?? `#${r.userId}` }]
      : []),
    { title: '考试', sortKey: 'examTitle', render: (r) => r.examTitle ?? '（已删除）', wrap: true },
    { title: '第几题', sortKey: 'questionNo', render: (r) => r.questionNo || '—' },
    { title: '平台', render: (r) => r.platformHost ?? '—' },
    {
      title: '状态',
      sortKey: 'status',
      render: (r) => (r.status === 'done' ? <Tag kind="ok">成功</Tag> : <span title={r.error}><Tag kind="bad">失败</Tag></span>),
    },
    {
      title: '自动提交',
      sortKey: 'autoSubmitted',
      render: (r) => (r.autoSubmitted ? <Tag kind="brand">自动</Tag> : r.finalScore !== null ? <Tag>手动</Tag> : <span className="text-slate-400">—</span>),
    },
    {
      title: 'AI 分',
      sortKey: 'aiScore',
      render: (r) => (r.aiScore === null ? '—' : `${fmtNum(r.aiScore)} / ${fmtNum(r.maxScore)}`),
    },
    {
      title: '终分',
      sortKey: 'finalScore',
      render: (r) => {
        if (r.finalScore === null) return <span className="text-slate-500">未确认</span>;
        const diff = r.aiScore === null ? 0 : Math.abs(r.finalScore - r.aiScore);
        return (
          <span>
            {fmtNum(r.finalScore)} {diff > 0 && <Tag kind={diff >= 2 ? 'warn' : undefined}>改 {fmtNum(diff)}</Tag>}
          </span>
        );
      },
    },
    { title: '置信度', sortKey: 'confidence', render: (r) => (r.confidence === null ? '—' : `${Math.round(r.confidence * 100)}%`) },
    { title: '模型', render: (r) => (r.modelProfile && r.modelProfile !== 'default' ? `${r.model || '—'}（${r.modelProfile}）` : r.model || '—') },
    { title: '耗时', sortKey: 'latencyMs', render: (r) => `${(r.latencyMs / 1000).toFixed(1)}s` },
    {
      title: '操作',
      render: (r) => (
        <Link className="text-brand hover:underline" to={`/records/${r.gradingId}`}>
          详情
        </Link>
      ),
    },
  ];

  return (
    <>
      <ListPage
        title={title}
        toolbar={
          <>
            <SearchBox
              key={searchKey}
              onChange={onSearch}
              placeholder={isAdmin ? '搜用户 / 考试 / 题号 / 平台' : '搜考试 / 题号 / 平台'}
            />
            {isAdmin && (
              <>
                <select
                  aria-label="按用户筛选"
                  className={selectCls}
                  value={userId}
                  onChange={(e) => {
                    setPage(1);
                    setUserId(e.target.value);
                    setExamTitle('');
                    setQuestionNo('');
                  }}
                >
                  <option value="">全部用户</option>
                  {me.data && <option value={String(me.data.id)}>只看自己（{me.data.username}）</option>}
                  {userOptions
                    .filter((u) => !me.data || u.id !== me.data.id)
                    .map((u) => (
                      <option key={u.id} value={String(u.id)}>{u.username}</option>
                    ))}
                </select>
                <OrgFilter
                  value={orgId}
                  onChange={(v) => {
                    setPage(1);
                    setOrgId(v);
                    setUserId('');
                    setExamTitle('');
                    setQuestionNo('');
                  }}
                />
              </>
            )}
            <select
              aria-label="按考试名筛选"
              className={selectCls}
              value={examTitle}
              onChange={(e) => {
                setPage(1);
                setExamTitle(e.target.value);
                setQuestionNo('');
              }}
            >
              <option value="">全部考试</option>
              {examOptions.map((name) => (
                <option key={name} value={name}>{name}</option>
              ))}
            </select>
            <select
              aria-label="按第几题筛选"
              className={selectCls}
              value={questionNo}
              onChange={(e) => { setPage(1); setQuestionNo(e.target.value); }}
            >
              <option value="">全部题号</option>
              {questionOptions.map((qn) => (
                <option key={qn} value={qn}>第 {qn} 题</option>
              ))}
            </select>
            <select
              aria-label="按状态筛选"
              className={selectCls}
              value={status}
              onChange={(e) => { setPage(1); setStatus(e.target.value); }}
            >
              <option value="">全部状态</option>
              <option value="done">成功</option>
              <option value="failed">失败</option>
            </select>
            <select
              aria-label="按自动提交筛选"
              className={selectCls}
              value={autoSubmitted}
              onChange={(e) => { setPage(1); setAutoSubmitted(e.target.value); }}
            >
              <option value="">全部提交方式</option>
              <option value="true">自动提交</option>
              <option value="false">非自动提交</option>
            </select>
            {hasActiveFilter && <Button onClick={resetAllFilters}>清空筛选</Button>}
          </>
        }
        headerExtra={
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-900">
            <span className="font-medium text-slate-500">多重排序：</span>
            {sorts.map((s, idx) => (
              <span
                key={s.field}
                className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-brand/15 text-[10px] font-semibold text-brand">
                  {idx + 1}
                </span>
                <span>{ALL_SORT_LABELS[s.field] ?? s.field}</span>
                <button
                  type="button"
                  onClick={() => toggleSortDir(idx)}
                  className="rounded px-1 text-brand hover:bg-blue-50 dark:hover:bg-slate-700"
                  title="切换升序 / 降序"
                >
                  {s.dir === 'asc' ? '↑ 升序' : '↓ 降序'}
                </button>
                {sorts.length > 1 && (
                  <>
                    <button
                      type="button"
                      disabled={idx === 0}
                      onClick={() => moveSort(idx, -1)}
                      className="rounded px-1 text-slate-500 hover:bg-slate-200 disabled:opacity-30 dark:hover:bg-slate-700"
                      title="提高排序优先级"
                    >
                      ←
                    </button>
                    <button
                      type="button"
                      disabled={idx === sorts.length - 1}
                      onClick={() => moveSort(idx, 1)}
                      className="rounded px-1 text-slate-500 hover:bg-slate-200 disabled:opacity-30 dark:hover:bg-slate-700"
                      title="降低排序优先级"
                    >
                      →
                    </button>
                  </>
                )}
                {!isDefaultSorts(sorts) && (
                  <button
                    type="button"
                    onClick={() => removeSort(idx)}
                    className="rounded px-1 text-slate-400 hover:bg-slate-200 hover:text-slate-700 dark:hover:bg-slate-700"
                    title="移除该排序条件"
                    aria-label={`移除${ALL_SORT_LABELS[s.field] ?? s.field}排序`}
                  >
                    ×
                  </button>
                )}
              </span>
            ))}
            {availableAddFields.length > 0 && sorts.length < MAX_SORTS && (
              <select
                aria-label="添加排序字段"
                className="h-7 rounded border border-slate-300 bg-white px-2 text-xs outline-none focus:border-brand dark:border-slate-700 dark:bg-slate-900"
                value=""
                onChange={(e) => addSortField(e.target.value)}
              >
                <option value="">+ 添加排序…</option>
                {availableAddFields.map((f) => (
                  <option key={f} value={f}>{ALL_SORT_LABELS[f]}</option>
                ))}
              </select>
            )}
            {!isDefaultSorts(sorts) && (
              <button
                type="button"
                onClick={() => { setPage(1); setSorts(DEFAULT_SORTS); }}
                className="ml-auto text-slate-500 underline hover:text-slate-800 dark:hover:text-slate-200"
              >
                恢复默认
              </button>
            )}
            <span className="text-[11px] text-slate-400">提示：点击表头切换主排序，按住 Shift 点击表头可叠加多级排序</span>
          </div>
        }
        query={records}
        rowKey={(r) => r.id}
        page={page}
        onPage={setPage}
        sorts={sorts}
        onSortClick={onSortClick}
        cols={cols}
      />
      {previewRecord && <RecordImageDialog record={previewRecord} onClose={() => setPreviewRecord(null)} />}
    </>
  );
}

const CORRECTION_LABELS: Record<string, string> = {
  ocr_error: '识字错',
  too_lenient: '给松了/套话',
  too_strict: '扣严了',
  other: '其他',
};

export function RecordDetailPage() {
  const { gradingId = '' } = useParams();
  const detail = useQuery({
    queryKey: ['record', gradingId],
    queryFn: () => api<RecordDetail>('GET', `/api/records/${gradingId}`),
  });
  const r = detail.data;
  const { img, failed: imgFailed } = useRecordImage(r?.id ?? null, Boolean(r?.hasImage));

  if (detail.isLoading) return <p className="text-sm text-slate-500">加载中…</p>;
  if (!r) return <Empty text={detail.error instanceof Error ? detail.error.message : '加载失败'} />;
  const drift = r.modifiedScore != null && r.status === 'done' ? Math.abs(r.modifiedScore - r.score) : null;
  return (
    <div className="flex flex-col gap-3">
      <Link className="text-sm text-brand hover:underline" to="/records">← 返回评分记录</Link>
      <Card title={r.task ? `${r.task.examTitle} · 第 ${r.task.questionNo} 题` : '评分记录'}>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-2 text-sm md:grid-cols-3">
          {r.username && <Item label="提交人" value={r.username} />}
          <Item label="状态" value={r.status === 'done' ? '成功' : `失败：${r.error}`} />
          <Item label="AI 分" value={r.status === 'done' ? `${r.score} / ${r.maxScore}` : '—'} />
          <Item label="最终分" value={r.modifiedScore != null ? String(r.modifiedScore) : '未确认'} />
          <Item label="偏差" value={drift != null ? drift.toFixed(2) : '—'} />
          {r.correctionReason && (
            <Item
              label="改分原因"
              value={
                (CORRECTION_LABELS[r.correctionReason] ?? r.correctionReason) +
                (r.correctionNote ? `（${r.correctionNote}）` : '')
              }
            />
          )}
          <Item label="置信度" value={r.status === 'done' && r.confidence != null ? `${Math.round(r.confidence * 100)}%` : '—'} />
          <Item label="自动提交" value={r.isAuto ? '是' : '否'} />
          <Item label="模型" value={`${r.model || '—'}（${r.modelProfile}）`} />
          <Item label="耗时" value={`${r.latencyMs} ms`} />
          <Item label="时间" value={new Date(r.createdAt).toLocaleString()} />
        </dl>
      </Card>
      {r.hasImage && (
        <Card title="答卷原始图片">
          {img && (
            <div className="mb-2 flex items-center justify-end gap-3 text-xs">
              <a href={img.url} target="_blank" rel="noreferrer" className="text-brand hover:underline">
                新标签打开
              </a>
              <a href={img.url} download={`record-${r.id}.${img.ext}`} className="text-brand hover:underline">
                下载原图
              </a>
            </div>
          )}
          <div className="flex justify-center rounded-lg bg-slate-100 p-3 dark:bg-slate-950">
            {imgFailed ? (
              <p className="text-sm text-red-600">原图加载失败</p>
            ) : !img ? (
              <p className="text-sm text-slate-500">原图加载中…</p>
            ) : (
              <img src={img.url} alt={`记录 #${r.id} 原始图片`} className="max-h-[65vh] max-w-full rounded object-contain shadow-sm" />
            )}
          </div>
        </Card>
      )}
      {r.reasons.length > 0 && (
        <Card title="评分理由">
          <ul className="list-disc pl-5 text-sm">{r.reasons.map((x, i) => <li key={i}>{x}</li>)}</ul>
        </Card>
      )}
      {r.comment && <Card title="评语"><p className="whitespace-pre-wrap text-sm">{r.comment}</p></Card>}
      {r.ocr && <Card title="识别文本"><p className="whitespace-pre-wrap text-sm">{r.ocr}</p></Card>}
    </div>
  );
}

function Item({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs text-slate-500">{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}
