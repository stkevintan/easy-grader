import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { api, apiBlob, session } from '../../api/client';
import type { AdminRecord, AdminRecordFilters, LedgerItem, Page } from '../../api/types';
import { Button, ledgerReason } from '../../ui';
import { LinkBtn, ListPage, OrgFilter, SearchBox, Tag, fmtNum, fmtTime, qs, type SortSpec } from './common';

const MAX_SORTS = 5;

const SORT_LABELS: Record<string, string> = {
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

const SORT_FIELDS = Object.keys(SORT_LABELS);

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
  const item = imageCache.get(recordId);
  if (item) {
    imageCache.delete(recordId);
    imageCache.set(recordId, item);
  }
  return item;
}

function putCachedImage(recordId: number, item: CachedImage): CachedImage {
  ensureImageCacheToken();
  const prev = imageCache.get(recordId);
  if (prev) {
    if (prev.url !== item.url) URL.revokeObjectURL(item.url);
    imageCache.delete(recordId);
    imageCache.set(recordId, prev);
    return prev;
  }
  imageCache.set(recordId, item);
  while (imageCache.size > IMAGE_CACHE_LIMIT) {
    const oldest = imageCache.keys().next().value;
    if (oldest === undefined) break;
    const oldItem = imageCache.get(oldest);
    if (oldItem) URL.revokeObjectURL(oldItem.url);
    imageCache.delete(oldest);
  }
  return item;
}

function loadRecordImage(recordId: number): Promise<CachedImage> {
  const tokenAtStart = ensureImageCacheToken();
  const cached = getCachedImage(recordId);
  if (cached) return Promise.resolve(cached);

  const existing = imageInFlight.get(recordId);
  if (existing) return existing;

  const p = apiBlob(`/api/admin/records/${recordId}/image`)
    .then((blob) => {
      const url = URL.createObjectURL(blob);
      const item: CachedImage = { url, ext: extFromMime(blob.type) };
      if (session.token() !== tokenAtStart) {
        URL.revokeObjectURL(url);
        throw new Error('登录态已变化');
      }
      return putCachedImage(recordId, item);
    })
    .finally(() => {
      if (imageInFlight.get(recordId) === p) imageInFlight.delete(recordId);
    });
  imageInFlight.set(recordId, p);
  return p;
}

function useRecordImageUrl(recordId: number, enabled: boolean) {
  const [image, setImage] = useState<CachedImage | null>(() => (enabled ? (getCachedImage(recordId) ?? null) : null));
  const [error, setError] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    const cached = getCachedImage(recordId);
    if (cached) {
      setImage(cached);
      setError(false);
      return;
    }
    let cancelled = false;
    setError(false);
    loadRecordImage(recordId)
      .then((item) => {
        if (!cancelled) setImage(item);
      })
      .catch(() => {
        if (!cancelled) setError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [recordId, enabled]);

  return { url: image?.url ?? null, ext: image?.ext ?? 'jpg', error };
}

function RecordImageThumb({ record, onOpen }: { record: AdminRecord; onOpen: (r: AdminRecord) => void }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === 'undefined');

  useEffect(() => {
    if (visible || !record.hasImage) return;
    const el = containerRef.current;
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
  }, [visible, record.hasImage]);

  const { url, error } = useRecordImageUrl(record.id, record.hasImage && visible);

  if (!record.hasImage) {
    return <span className="text-xs text-slate-400">无原图</span>;
  }

  return (
    <div ref={containerRef} className="flex items-center">
      <button
        type="button"
        onClick={() => onOpen(record)}
        title="点击查看原始答卷图片"
        className="group relative block h-12 w-16 overflow-hidden rounded border border-slate-200 bg-slate-100 hover:ring-2 hover:ring-brand dark:border-slate-700 dark:bg-slate-800"
      >
        {url ? (
          <img src={url} alt={`记录 #${record.id} 原始图片`} className="h-full w-full object-cover" />
        ) : error ? (
          <span className="flex h-full w-full items-center justify-center text-[10px] text-red-500">加载失败</span>
        ) : (
          <span className="flex h-full w-full items-center justify-center text-[10px] text-slate-400">加载中…</span>
        )}
      </button>
    </div>
  );
}

function RecordImageDialog({ record, onClose }: { record: AdminRecord; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const { url, ext, error } = useRecordImageUrl(record.id, record.hasImage);

  useEffect(() => {
    const d = ref.current;
    const prev = document.activeElement as HTMLElement | null;
    if (d && !d.open) d.showModal?.();
    return () => {
      if (d?.open) d.close?.();
      prev?.focus?.();
    };
  }, []);

  return (
    <dialog
      ref={ref}
      aria-label={`记录 #${record.id} 原始图片`}
      className="m-auto w-full max-w-4xl rounded-lg bg-white p-0 shadow-xl backdrop:bg-black/60 dark:bg-slate-900 dark:text-slate-100"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="flex max-h-[90vh] flex-col gap-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-2 dark:border-slate-700">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="font-semibold">#{record.id}</span>
            <span>{record.examTitle ?? '（已删除）'}</span>
            {record.questionNo && <Tag>第 {record.questionNo} 题</Tag>}
            <span className="text-slate-500">{record.username ?? `#${record.userId}`}</span>
            {record.status === 'done' ? <Tag kind="ok">成功</Tag> : <Tag kind="bad">失败</Tag>}
            {record.autoSubmitted && <Tag kind="brand">自动提交</Tag>}
            <span className="text-slate-500">
              AI {record.aiScore === null ? '—' : `${fmtNum(record.aiScore)}/${fmtNum(record.maxScore)}`} · 终分{' '}
              {record.finalScore === null ? '未确认' : fmtNum(record.finalScore)}
            </span>
          </div>
          <div className="flex items-center gap-2">
            {url && (
              <>
                <a
                  href={url}
                  target="_blank"
                  rel="noreferrer"
                  className="rounded-md border border-slate-300 px-2.5 py-1 text-xs hover:bg-slate-50 dark:border-slate-600 dark:hover:bg-slate-800"
                >
                  新标签打开
                </a>
                <a
                  href={url}
                  download={`record-${record.id}.${ext}`}
                  className="rounded-md border border-slate-300 px-2.5 py-1 text-xs hover:bg-slate-50 dark:border-slate-600 dark:hover:bg-slate-800"
                >
                  下载原图
                </a>
              </>
            )}
            <Button type="button" onClick={onClose}>关闭</Button>
          </div>
        </div>
        <div className="flex min-h-[240px] flex-1 items-center justify-center overflow-auto rounded bg-slate-100 p-2 dark:bg-slate-950">
          {url ? (
            <img src={url} alt={`记录 #${record.id} 原始答卷`} className="max-h-[72vh] max-w-full object-contain" />
          ) : error ? (
            <span className="text-sm text-red-500">原始图片加载失败</span>
          ) : (
            <span className="text-sm text-slate-500">正在加载原始图片…</span>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-between text-xs text-slate-500">
          <span>时间：{fmtTime(record.createdAt)} · 平台：{record.platformHost ?? '—'}</span>
          <span>模型：{record.modelProfile && record.modelProfile !== 'default' ? `${record.model || '—'}（${record.modelProfile}）` : record.model || '—'} · 耗时 {(record.latencyMs / 1000).toFixed(1)}s</span>
        </div>
      </div>
    </dialog>
  );
}

/** 按用户筛选变化时（含浏览器前进/后退）用 key 重建列表，页码和搜索回到初始 */
export function AdminRecordsPage() {
  const [params] = useSearchParams();
  return <AdminRecordsList key={params.get('userId') ?? ''} />;
}

const SELECT_CLS = 'rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm dark:border-slate-600 dark:bg-slate-800';

function AdminRecordsList() {
  const [params] = useSearchParams();
  const userId = params.get('userId');
  const [page, setPage] = useState(1);
  const [q, setQ] = useState('');
  const [orgId, setOrgId] = useState('');
  const [examTitle, setExamTitle] = useState('');
  const [questionNo, setQuestionNo] = useState('');
  const [status, setStatus] = useState('');
  const [autoSubmitted, setAutoSubmitted] = useState('');
  const [sorts, setSorts] = useState<SortSpec[]>(DEFAULT_SORTS);
  const [previewRecord, setPreviewRecord] = useState<AdminRecord | null>(null);
  const [searchKey, setSearchKey] = useState(0);

  const sortParam = serializeSorts(sorts);

  const filters = useQuery({
    queryKey: ['admin-record-filters', userId, orgId, examTitle],
    queryFn: () =>
      api<AdminRecordFilters>('GET', `/api/admin/records/filters?${qs({ userId, orgId, examTitle })}`),
  });

  const records = useQuery({
    queryKey: ['admin-records', page, q, userId, orgId, examTitle, questionNo, status, autoSubmitted, sortParam],
    queryFn: () =>
      api<Page<AdminRecord>>(
        'GET',
        `/api/admin/records?${qs({
          page,
          q,
          userId,
          orgId,
          examTitle,
          questionNo,
          status,
          autoSubmitted,
          sort: sortParam,
        })}`,
      ),
  });

  const onSearch = useCallback((v: string) => {
    setQ(v);
    setPage(1);
  }, []);

  const hasActiveFilters = Boolean(q || orgId || examTitle || questionNo || status || autoSubmitted);

  const resetFilters = () => {
    setQ('');
    setOrgId('');
    setExamTitle('');
    setQuestionNo('');
    setStatus('');
    setAutoSubmitted('');
    setSearchKey((k) => k + 1);
    setPage(1);
  };

  const onSortClick = useCallback((field: string, additive: boolean) => {
    setSorts((prev) => {
      const idx = prev.findIndex((s) => s.field === field);
      if (additive) {
        if (idx >= 0) {
          const cur = prev[idx];
          if (cur.dir === 'desc') {
            return prev.map((s, i) => (i === idx ? { ...s, dir: 'asc' } : s));
          }
          const next = prev.filter((_, i) => i !== idx);
          return next.length ? next : DEFAULT_SORTS;
        }
        if (prev.length >= MAX_SORTS) return prev;
        return [...prev, { field, dir: 'desc' }];
      }
      if (idx === 0 && prev.length === 1) {
        if (prev[0].dir === 'desc') return [{ field, dir: 'asc' }];
        return DEFAULT_SORTS;
      }
      return [{ field, dir: 'desc' }];
    });
    setPage(1);
  }, []);

  const toggleSortDir = (idx: number) => {
    setSorts((prev) => prev.map((s, i) => (i === idx ? { ...s, dir: s.dir === 'asc' ? 'desc' : 'asc' } : s)));
    setPage(1);
  };

  const moveSort = (idx: number, delta: -1 | 1) => {
    setSorts((prev) => {
      const target = idx + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      [next[idx], next[target]] = [next[target], next[idx]];
      return next;
    });
    setPage(1);
  };

  const removeSort = (idx: number) => {
    setSorts((prev) => {
      const next = prev.filter((_, i) => i !== idx);
      return next.length ? next : DEFAULT_SORTS;
    });
    setPage(1);
  };

  const addSortField = (field: string) => {
    if (!field) return;
    setSorts((prev) => {
      if (prev.some((s) => s.field === field) || prev.length >= MAX_SORTS) return prev;
      return [...prev, { field, dir: 'desc' }];
    });
    setPage(1);
  };

  const unusedSortFields = SORT_FIELDS.filter((f) => !sorts.some((s) => s.field === f));

  return (
    <>
      <ListPage
        title={userId ? `评分记录（用户 #${userId}）` : '评分记录'}
        search={
          <>
            <SearchBox key={searchKey} placeholder="搜索用户名 / 考试 / 题号 / 平台" onChange={onSearch} />
            <OrgFilter
              value={orgId}
              onChange={(v) => {
                setOrgId(v);
                setExamTitle('');
                setQuestionNo('');
                setPage(1);
              }}
            />
            <select
              aria-label="按考试名筛选"
              value={examTitle}
              onChange={(e) => {
                setExamTitle(e.target.value);
                setQuestionNo('');
                setPage(1);
              }}
              className={SELECT_CLS}
            >
              <option value="">全部考试</option>
              {filters.data?.examTitles.map((t) => (
                <option key={t} value={t}>{t}</option>
              ))}
            </select>
            <select
              aria-label="按第几题筛选"
              value={questionNo}
              onChange={(e) => {
                setQuestionNo(e.target.value);
                setPage(1);
              }}
              className={SELECT_CLS}
            >
              <option value="">全部题目</option>
              {filters.data?.questionNos.map((no) => (
                <option key={no} value={no}>第 {no} 题</option>
              ))}
            </select>
            <select
              aria-label="按状态筛选"
              value={status}
              onChange={(e) => {
                setStatus(e.target.value);
                setPage(1);
              }}
              className={SELECT_CLS}
            >
              <option value="">全部状态</option>
              <option value="done">成功</option>
              <option value="failed">失败</option>
            </select>
            <select
              aria-label="按自动提交筛选"
              value={autoSubmitted}
              onChange={(e) => {
                setAutoSubmitted(e.target.value);
                setPage(1);
              }}
              className={SELECT_CLS}
            >
              <option value="">全部提交方式</option>
              <option value="true">仅自动提交</option>
              <option value="false">非自动提交</option>
            </select>
            {hasActiveFilters && (
              <Button type="button" variant="ghost" onClick={resetFilters}>
                重置筛选
              </Button>
            )}
          </>
        }
        headerExtra={
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-800/50">
            <span className="font-medium text-slate-600 dark:text-slate-300">排序优先级：</span>
            {sorts.map((s, idx) => (
              <span
                key={s.field}
                className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-0.5 text-xs dark:border-slate-600 dark:bg-slate-900"
              >
                <span className="text-[10px] font-semibold text-brand">{idx + 1}.</span>
                <button
                  type="button"
                  onClick={() => toggleSortDir(idx)}
                  title="点击切换升序/降序"
                  className="font-medium hover:text-brand"
                >
                  {SORT_LABELS[s.field] ?? s.field} {s.dir === 'asc' ? '↑' : '↓'}
                </button>
                {sorts.length > 1 && (
                  <>
                    <button
                      type="button"
                      disabled={idx === 0}
                      onClick={() => moveSort(idx, -1)}
                      aria-label={`前移 ${SORT_LABELS[s.field] ?? s.field}`}
                      className="px-0.5 text-slate-400 hover:text-slate-700 disabled:opacity-30 dark:hover:text-slate-200"
                    >
                      ←
                    </button>
                    <button
                      type="button"
                      disabled={idx === sorts.length - 1}
                      onClick={() => moveSort(idx, 1)}
                      aria-label={`后移 ${SORT_LABELS[s.field] ?? s.field}`}
                      className="px-0.5 text-slate-400 hover:text-slate-700 disabled:opacity-30 dark:hover:text-slate-200"
                    >
                      →
                    </button>
                  </>
                )}
                {(!isDefaultSorts(sorts) || sorts.length > 1) && (
                  <button
                    type="button"
                    onClick={() => removeSort(idx)}
                    aria-label={`移除 ${SORT_LABELS[s.field] ?? s.field}`}
                    className="ml-0.5 text-slate-400 hover:text-red-600"
                  >
                    ×
                  </button>
                )}
              </span>
            ))}
            {sorts.length < MAX_SORTS && unusedSortFields.length > 0 && (
              <select
                aria-label="添加排序字段"
                value=""
                onChange={(e) => addSortField(e.target.value)}
                className="rounded border border-slate-300 bg-white px-2 py-0.5 text-xs dark:border-slate-600 dark:bg-slate-900"
              >
                <option value="">+ 添加排序</option>
                {unusedSortFields.map((f) => (
                  <option key={f} value={f}>{SORT_LABELS[f]}</option>
                ))}
              </select>
            )}
            {!isDefaultSorts(sorts) && (
              <button
                type="button"
                onClick={() => {
                  setSorts(DEFAULT_SORTS);
                  setPage(1);
                }}
                className="text-brand hover:underline"
              >
                恢复默认
              </button>
            )}
            <span className="ml-auto text-slate-400">提示：点表头排序，按住 Shift 点表头可叠加多级排序</span>
          </div>
        }
        query={records}
        rowKey={(r) => r.id}
        empty="没有符合条件的评分记录"
        page={page}
        onPage={setPage}
        sorts={sorts}
        onSortClick={onSortClick}
        cols={[
          { title: 'ID', sortKey: 'id', render: (r) => r.id },
          { title: '原图', render: (r) => <RecordImageThumb record={r} onOpen={setPreviewRecord} /> },
          { title: '时间', sortKey: 'createdAt', render: (r) => fmtTime(r.createdAt) },
          { title: '用户', sortKey: 'username', render: (r) => r.username ?? `#${r.userId}` },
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
          { title: '错误', render: (r) => r.error || '', wrap: true },
        ]}
      />
      {previewRecord && <RecordImageDialog record={previewRecord} onClose={() => setPreviewRecord(null)} />}
    </>
  );
}

export function AdminLedgerPage() {
  const [params] = useSearchParams();
  return <AdminLedgerList key={params.get('userId') ?? ''} />;
}

function AdminLedgerList() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const userId = params.get('userId');
  const [page, setPage] = useState(1);
  const ledger = useQuery({
    queryKey: ['admin-ledger', page, userId],
    queryFn: () => api<Page<LedgerItem>>('GET', `/api/admin/ledger?${qs({ page, userId })}`),
  });
  return (
    <ListPage
      title={userId ? `额度流水（用户 #${userId}）` : '额度流水'}
      toolbar={userId ? <Button onClick={() => { setPage(1); navigate('/admin/ledger'); }}>查看全部</Button> : undefined}
      query={ledger}
      rowKey={(l) => l.id}
      page={page}
      onPage={setPage}
      cols={[
        { title: 'ID', render: (l) => l.id },
        { title: '时间', render: (l) => fmtTime(l.createdAt) },
        { title: '用户 ID', render: (l) => <LinkBtn onClick={() => { setPage(1); navigate(`/admin/ledger?userId=${l.userId}`); }}>{String(l.userId)}</LinkBtn> },
        { title: '类型', render: (l) => <Tag kind={l.delta > 0 ? 'ok' : undefined}>{ledgerReason(l.reason)}</Tag> },
        { title: '变动', render: (l) => <span className={l.delta > 0 ? 'text-green-600' : 'text-red-600'}>{l.delta > 0 ? `+${l.delta}` : l.delta}</span> },
        { title: '余额', render: (l) => l.balanceAfter },
        { title: '备注', render: (l) => l.note || '—', wrap: true },
      ]}
    />
  );
}
