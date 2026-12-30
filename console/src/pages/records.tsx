import { useQuery } from '@tanstack/react-query';
import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
  type SortingState,
  type Updater,
  type VisibilityState,
} from '@tanstack/react-table';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useParams, useSearchParams } from 'react-router';
import { useMe } from '../api/auth';
import { api, apiBlob, session } from '../api/client';
import type { Page, RecordDetail, RecordFilters, RecordItem } from '../api/types';
import { Button, Card, Empty, ErrorText, Input, Pager, cn } from '../ui';
import { OrgFilter, Tag, fmtNum, fmtTime, qs } from './admin/common';
import {
  ALL_SORT_LABELS,
  DEFAULT_SORTING,
  MAX_SORTS,
  isDefaultSorting,
  parseRecordsQuery,
  serializeRecordsQuery,
  serializeSortingParam,
  type RecordsQueryState,
} from './records-query';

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

const COL_VIS_KEY = 'eg-records-col-vis';

const TOGGLEABLE_COLUMNS: { id: string; label: string }[] = [
  { id: 'id', label: 'ID' },
  { id: 'image', label: '原图' },
  { id: 'createdAt', label: '时间' },
  { id: 'username', label: '用户' },
  { id: 'examTitle', label: '考试' },
  { id: 'questionNo', label: '第几题' },
  { id: 'platformHost', label: '平台' },
  { id: 'status', label: '状态' },
  { id: 'autoSubmitted', label: '自动提交' },
  { id: 'aiScore', label: 'AI 分' },
  { id: 'finalScore', label: '终分' },
  { id: 'confidence', label: '置信度' },
  { id: 'model', label: '模型' },
  { id: 'latencyMs', label: '耗时' },
];

function loadColumnVisibility(): VisibilityState {
  try {
    const raw = localStorage.getItem(COL_VIS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function RecordsPage() {
  return <RecordsList />;
}

function RecordsList() {
  const me = useMe();
  const isAdmin = me.data?.role === 'admin';
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const [previewRecord, setPreviewRecord] = useState<RecordItem | null>(null);
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>(loadColumnVisibility);

  // URL 作为唯一数据源（SSOT）
  const queryState = useMemo(() => parseRecordsQuery(params, isAdmin), [params, isAdmin]);
  const { page, q, userId, orgId, taskId, examTitle, questionNo, status, autoSubmitted, sorting } = queryState;

  const updateQuery = useCallback(
    (patch: Partial<RecordsQueryState>, opts: { resetPage?: boolean } = {}) => {
      const next: RecordsQueryState = {
        ...queryState,
        ...patch,
        page: opts.resetPage === false ? (patch.page ?? queryState.page) : 1,
      };
      setParams(serializeRecordsQuery(next, isAdmin), { replace: true });
    },
    [queryState, isAdmin, setParams],
  );

  // 受控搜索输入框：与 URL q 双向同步，防抖 300ms 写回 URL
  const [qInput, setQInput] = useState(q);
  useEffect(() => {
    setQInput(q);
  }, [q]);
  useEffect(() => {
    const trimmed = qInput.trim();
    if (trimmed === q) return;
    const t = setTimeout(() => updateQuery({ q: trimmed }), 300);
    return () => clearTimeout(t);
  }, [qInput, q, updateQuery]);

  const sortFields = useMemo(
    () => Object.keys(ALL_SORT_LABELS).filter((f) => isAdmin || f !== 'username'),
    [isAdmin],
  );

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

  const sortParam = serializeSortingParam(sorting);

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

  // 兼容直接访问旧链接 /records?taskId=6（未带 examTitle/questionNo）：自动从首条记录回显到筛选框
  const inferredExam = !examTitle && taskId ? (records.data?.items[0]?.examTitle ?? '') : '';
  const inferredQuestion = !questionNo && taskId ? (records.data?.items[0]?.questionNo ?? '') : '';
  const displayExamTitle = examTitle || inferredExam;
  const displayQuestionNo = questionNo || inferredQuestion;

  const examOptions = useMemo(() => {
    const base = filtersQ.data?.examTitles ?? [];
    if (displayExamTitle && !base.includes(displayExamTitle)) return [displayExamTitle, ...base];
    return base;
  }, [filtersQ.data?.examTitles, displayExamTitle]);

  const questionOptions = useMemo(() => {
    const base = filtersQ.data?.questionNos ?? [];
    if (displayQuestionNo && !base.includes(displayQuestionNo)) return [displayQuestionNo, ...base];
    return base;
  }, [filtersQ.data?.questionNos, displayQuestionNo]);

  const userOptions = filtersQ.data?.users ?? [];

  const handleSortingChange = useCallback(
    (updater: Updater<SortingState>) => {
      const rawNext = typeof updater === 'function' ? updater(sorting) : updater;
      const valid = rawNext.filter((s) => sortFields.includes(s.id)).slice(0, MAX_SORTS);
      updateQuery({ sorting: valid.length > 0 ? valid : DEFAULT_SORTING });
    },
    [sorting, sortFields, updateQuery],
  );

  const toggleSortDir = (idx: number) => {
    updateQuery({
      sorting: sorting.map((s, i) => (i === idx ? { ...s, desc: !s.desc } : s)),
    });
  };

  const moveSort = (idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    if (target < 0 || target >= sorting.length) return;
    const next = [...sorting];
    [next[idx], next[target]] = [next[target], next[idx]];
    updateQuery({ sorting: next });
  };

  const removeSort = (idx: number) => {
    const next = sorting.filter((_, i) => i !== idx);
    updateQuery({ sorting: next.length > 0 ? next : DEFAULT_SORTING });
  };

  const addSortField = (field: string) => {
    if (!field || sorting.some((s) => s.id === field) || sorting.length >= MAX_SORTS) return;
    updateQuery({ sorting: [...sorting, { id: field, desc: true }] });
  };

  const resetAllFilters = () => {
    setQInput('');
    updateQuery({
      q: '',
      userId: '',
      orgId: '',
      taskId: '',
      examTitle: '',
      questionNo: '',
      status: '',
      autoSubmitted: '',
    });
  };

  const handleVisibilityChange = useCallback((updater: Updater<VisibilityState>) => {
    setColumnVisibility((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      try {
        localStorage.setItem(COL_VIS_KEY, JSON.stringify(next));
      } catch {
        // 忽略隐私模式存储失败
      }
      return next;
    });
  }, []);

  const currentListUrl = `${location.pathname}${location.search}`;

  const columns = useMemo<ColumnDef<RecordItem>[]>(
    () => [
      { id: 'id', header: 'ID', accessorKey: 'id', enableSorting: true },
      {
        id: 'image',
        header: '原图',
        enableSorting: false,
        cell: ({ row }) => <RecordImageThumb record={row.original} onOpen={setPreviewRecord} />,
      },
      {
        id: 'createdAt',
        header: '时间',
        accessorKey: 'createdAt',
        enableSorting: true,
        cell: ({ row }) => fmtTime(row.original.createdAt),
      },
      ...(isAdmin
        ? [
            {
              id: 'username',
              header: '用户',
              accessorKey: 'username',
              enableSorting: true,
              cell: ({ row }) => row.original.username ?? `#${row.original.userId}`,
            } satisfies ColumnDef<RecordItem>,
          ]
        : []),
      {
        id: 'examTitle',
        header: '考试',
        accessorKey: 'examTitle',
        enableSorting: true,
        meta: { wrap: true },
        cell: ({ row }) => row.original.examTitle ?? '（已删除）',
      },
      {
        id: 'questionNo',
        header: '第几题',
        accessorKey: 'questionNo',
        enableSorting: true,
        cell: ({ row }) => row.original.questionNo || '—',
      },
      {
        id: 'platformHost',
        header: '平台',
        accessorKey: 'platformHost',
        enableSorting: false,
        cell: ({ row }) => row.original.platformHost ?? '—',
      },
      {
        id: 'status',
        header: '状态',
        accessorKey: 'status',
        enableSorting: true,
        cell: ({ row }) =>
          row.original.status === 'done' ? (
            <Tag kind="ok">成功</Tag>
          ) : (
            <span title={row.original.error}>
              <Tag kind="bad">失败</Tag>
            </span>
          ),
      },
      {
        id: 'autoSubmitted',
        header: '自动提交',
        accessorKey: 'autoSubmitted',
        enableSorting: true,
        cell: ({ row }) =>
          row.original.autoSubmitted ? (
            <Tag kind="brand">自动</Tag>
          ) : row.original.finalScore !== null ? (
            <Tag>手动</Tag>
          ) : (
            <span className="text-slate-400">—</span>
          ),
      },
      {
        id: 'aiScore',
        header: 'AI 分',
        accessorKey: 'aiScore',
        enableSorting: true,
        cell: ({ row }) =>
          row.original.aiScore === null ? '—' : `${fmtNum(row.original.aiScore)} / ${fmtNum(row.original.maxScore)}`,
      },
      {
        id: 'finalScore',
        header: '终分',
        accessorKey: 'finalScore',
        enableSorting: true,
        cell: ({ row }) => {
          const r = row.original;
          if (r.finalScore === null) return <span className="text-slate-500">未确认</span>;
          const diff = r.aiScore === null ? 0 : Math.abs(r.finalScore - r.aiScore);
          return (
            <span>
              {fmtNum(r.finalScore)} {diff > 0 && <Tag kind={diff >= 2 ? 'warn' : undefined}>改 {fmtNum(diff)}</Tag>}
            </span>
          );
        },
      },
      {
        id: 'confidence',
        header: '置信度',
        accessorKey: 'confidence',
        enableSorting: true,
        cell: ({ row }) => (row.original.confidence === null ? '—' : `${Math.round(row.original.confidence * 100)}%`),
      },
      {
        id: 'model',
        header: '模型',
        accessorKey: 'model',
        enableSorting: false,
        cell: ({ row }) => {
          const r = row.original;
          return r.modelProfile && r.modelProfile !== 'default'
            ? `${r.model || '—'}（${r.modelProfile}）`
            : r.model || '—';
        },
      },
      {
        id: 'latencyMs',
        header: '耗时',
        accessorKey: 'latencyMs',
        enableSorting: true,
        cell: ({ row }) => `${(row.original.latencyMs / 1000).toFixed(1)}s`,
      },
      {
        id: 'actions',
        header: '操作',
        enableSorting: false,
        enableHiding: false,
        cell: ({ row }) => (
          <Link
            className="text-brand hover:underline"
            to={`/records/${row.original.gradingId}`}
            state={{ from: currentListUrl }}
          >
            详情
          </Link>
        ),
      },
    ],
    [isAdmin, currentListUrl],
  );

  const table = useReactTable({
    data: records.data?.items ?? [],
    columns,
    getCoreRowModel: getCoreRowModel(),
    getRowId: (row) => String(row.id),
    manualSorting: true,
    manualFiltering: true,
    manualPagination: true,
    enableMultiSort: true,
    maxMultiSortColCount: MAX_SORTS,
    isMultiSortEvent: (e) => Boolean((e as MouseEvent)?.shiftKey),
    sortDescFirst: true,
    state: { sorting, columnVisibility },
    onSortingChange: handleSortingChange,
    onColumnVisibilityChange: handleVisibilityChange,
  });

  // 组装可见的已激活筛选芯片（Filter Chips）
  const activeChips: { key: string; label: string; onClear: () => void }[] = [];
  if (taskId) {
    activeChips.push({
      key: 'taskId',
      label: `任务 #${taskId}`,
      onClear: () => updateQuery({ taskId: '' }),
    });
  }
  if (isAdmin && userId) {
    const uname =
      me.data && String(me.data.id) === userId
        ? me.data.username
        : userOptions.find((u) => String(u.id) === userId)?.username ?? `#${userId}`;
    activeChips.push({
      key: 'userId',
      label: `用户：${uname}`,
      onClear: () => updateQuery({ userId: '', taskId: '', examTitle: '', questionNo: '' }),
    });
  }
  if (isAdmin && orgId) {
    activeChips.push({
      key: 'orgId',
      label: `组织 #${orgId}`,
      onClear: () => updateQuery({ orgId: '', userId: '', taskId: '', examTitle: '', questionNo: '' }),
    });
  }
  if (examTitle) {
    activeChips.push({
      key: 'examTitle',
      label: `考试：${examTitle}`,
      onClear: () => updateQuery({ examTitle: '', questionNo: '', taskId: '' }),
    });
  }
  if (questionNo) {
    activeChips.push({
      key: 'questionNo',
      label: `第 ${questionNo} 题`,
      onClear: () => updateQuery({ questionNo: '', taskId: '' }),
    });
  }
  if (status) {
    activeChips.push({
      key: 'status',
      label: `状态：${status === 'done' ? '成功' : '失败'}`,
      onClear: () => updateQuery({ status: '' }),
    });
  }
  if (autoSubmitted) {
    activeChips.push({
      key: 'autoSubmitted',
      label: `自动提交：${autoSubmitted === 'true' ? '是' : '否'}`,
      onClear: () => updateQuery({ autoSubmitted: '' }),
    });
  }
  if (q) {
    activeChips.push({
      key: 'q',
      label: `关键词：${q}`,
      onClear: () => {
        setQInput('');
        updateQuery({ q: '' });
      },
    });
  }

  const availableAddFields = sortFields.filter((f) => !sorting.some((s) => s.id === f));
  const title = taskId
    ? `评分记录（任务 #${taskId}）`
    : isAdmin && userId
      ? `评分记录（用户 #${userId}）`
      : '评分记录';

  const visibleColumnsMenu = TOGGLEABLE_COLUMNS.filter((c) => isAdmin || c.id !== 'username');

  return (
    <>
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-lg font-semibold">{title}</h1>
          <div className="flex flex-wrap items-center gap-2">
            <div className="w-64">
              <Input
                type="search"
                value={qInput}
                onChange={(e) => setQInput(e.target.value)}
                placeholder={isAdmin ? '搜用户 / 考试 / 题号 / 平台' : '搜考试 / 题号 / 平台'}
                aria-label={isAdmin ? '搜用户 / 考试 / 题号 / 平台' : '搜考试 / 题号 / 平台'}
              />
            </div>
            {isAdmin && (
              <>
                <select
                  aria-label="按用户筛选"
                  className={selectCls}
                  value={userId}
                  onChange={(e) =>
                    updateQuery({
                      userId: e.target.value,
                      taskId: '',
                      examTitle: '',
                      questionNo: '',
                    })
                  }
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
                  onChange={(v) =>
                    updateQuery({
                      orgId: v,
                      userId: '',
                      taskId: '',
                      examTitle: '',
                      questionNo: '',
                    })
                  }
                />
              </>
            )}
            <select
              aria-label="按考试名筛选"
              className={selectCls}
              value={displayExamTitle}
              onChange={(e) =>
                updateQuery({
                  examTitle: e.target.value,
                  questionNo: '',
                  taskId: '',
                })
              }
            >
              <option value="">全部考试</option>
              {examOptions.map((name) => (
                <option key={name} value={name}>{name}</option>
              ))}
            </select>
            <select
              aria-label="按第几题筛选"
              className={selectCls}
              value={displayQuestionNo}
              onChange={(e) =>
                updateQuery({
                  ...(displayExamTitle && !examTitle ? { examTitle: displayExamTitle } : {}),
                  questionNo: e.target.value,
                  taskId: '',
                })
              }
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
              onChange={(e) => updateQuery({ status: e.target.value as RecordsQueryState['status'] })}
            >
              <option value="">全部状态</option>
              <option value="done">成功</option>
              <option value="failed">失败</option>
            </select>
            <select
              aria-label="按自动提交筛选"
              className={selectCls}
              value={autoSubmitted}
              onChange={(e) => updateQuery({ autoSubmitted: e.target.value as RecordsQueryState['autoSubmitted'] })}
            >
              <option value="">全部提交方式</option>
              <option value="true">自动提交</option>
              <option value="false">非自动提交</option>
            </select>
            <details className="relative">
              <summary className="inline-flex h-9 cursor-pointer list-none items-center rounded-md border border-slate-300 bg-white px-2.5 text-sm text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800">
                列显隐
              </summary>
              <div className="absolute right-0 z-20 mt-1 w-40 rounded-lg border border-slate-200 bg-white p-2 shadow-lg dark:border-slate-700 dark:bg-slate-900">
                {visibleColumnsMenu.map((c) => {
                  const col = table.getColumn(c.id);
                  if (!col) return null;
                  return (
                    <label key={c.id} className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs hover:bg-slate-50 dark:hover:bg-slate-800">
                      <input
                        type="checkbox"
                        checked={col.getIsVisible()}
                        onChange={col.getToggleVisibilityHandler()}
                      />
                      <span>{c.label}</span>
                    </label>
                  );
                })}
              </div>
            </details>
            {activeChips.length > 0 && <Button onClick={resetAllFilters}>清空筛选</Button>}
          </div>
        </div>

        {activeChips.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs" aria-label="已生效筛选">
            <span className="text-slate-500">已筛选：</span>
            {activeChips.map((chip) => (
              <span
                key={chip.key}
                className="inline-flex items-center gap-1 rounded-full border border-brand/30 bg-brand/10 px-2.5 py-0.5 text-brand"
              >
                <span>{chip.label}</span>
                <button
                  type="button"
                  onClick={chip.onClear}
                  className="rounded-full px-0.5 hover:bg-brand/20"
                  aria-label={`清除${chip.label}`}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-900">
          <span className="font-medium text-slate-500">多重排序：</span>
          {sorting.map((s, idx) => (
            <span
              key={s.id}
              className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-brand/15 text-[10px] font-semibold text-brand">
                {idx + 1}
              </span>
              <span>{ALL_SORT_LABELS[s.id] ?? s.id}</span>
              <button
                type="button"
                onClick={() => toggleSortDir(idx)}
                className="rounded px-1 text-brand hover:bg-blue-50 dark:hover:bg-slate-700"
                title="切换升序 / 降序"
              >
                {s.desc ? '↓ 降序' : '↑ 升序'}
              </button>
              {sorting.length > 1 && (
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
                    disabled={idx === sorting.length - 1}
                    onClick={() => moveSort(idx, 1)}
                    className="rounded px-1 text-slate-500 hover:bg-slate-200 disabled:opacity-30 dark:hover:bg-slate-700"
                    title="降低排序优先级"
                  >
                    →
                  </button>
                </>
              )}
              {!isDefaultSorting(sorting) && (
                <button
                  type="button"
                  onClick={() => removeSort(idx)}
                  className="rounded px-1 text-slate-400 hover:bg-slate-200 hover:text-slate-700 dark:hover:bg-slate-700"
                  title="移除该排序条件"
                  aria-label={`移除${ALL_SORT_LABELS[s.id] ?? s.id}排序`}
                >
                  ×
                </button>
              )}
            </span>
          ))}
          {availableAddFields.length > 0 && sorting.length < MAX_SORTS && (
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
          {!isDefaultSorting(sorting) && (
            <button
              type="button"
              onClick={() => updateQuery({ sorting: DEFAULT_SORTING })}
              className="ml-auto text-slate-500 underline hover:text-slate-800 dark:hover:text-slate-200"
            >
              恢复默认
            </button>
          )}
          <span className="text-[11px] text-slate-400">提示：点击表头切换主排序，按住 Shift 点击表头可叠加多级排序</span>
        </div>

        <ErrorText error={records.error} />
        {records.isLoading ? (
          <p className="text-sm text-slate-500">加载中…</p>
        ) : !records.data || records.data.items.length === 0 ? (
          <Empty text="暂无记录" />
        ) : (
          <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-slate-200 bg-slate-50 text-xs text-slate-600 dark:border-slate-800 dark:bg-slate-900/60 dark:text-slate-400">
                {table.getHeaderGroups().map((hg) => (
                  <tr key={hg.id}>
                    {hg.headers.map((header) => {
                      const canSort = header.column.getCanSort();
                      const sorted = header.column.getIsSorted();
                      const sortIndex = header.column.getSortIndex();
                      return (
                        <th
                          key={header.id}
                          scope="col"
                          aria-sort={sorted === 'asc' ? 'ascending' : sorted === 'desc' ? 'descending' : 'none'}
                          className="whitespace-nowrap px-3 py-2 font-medium"
                        >
                          {canSort ? (
                            <button
                              type="button"
                              onClick={header.column.getToggleSortingHandler()}
                              className={cn(
                                'inline-flex items-center gap-1 rounded px-1 py-0.5 hover:bg-slate-200/70 dark:hover:bg-slate-800',
                                sorted && 'font-semibold text-brand',
                              )}
                              title="点击按此列排序；按住 Shift 点击可叠加多重排序"
                            >
                              <span>{flexRender(header.column.columnDef.header, header.getContext())}</span>
                              {sorted ? (
                                <span className="inline-flex items-center gap-0.5 text-[11px]">
                                  {sorting.length > 1 && sortIndex >= 0 && (
                                    <span className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full bg-brand text-[9px] text-white">
                                      {sortIndex + 1}
                                    </span>
                                  )}
                                  <span>{sorted === 'asc' ? '↑' : '↓'}</span>
                                </span>
                              ) : (
                                <span className="text-[10px] text-slate-400">↕</span>
                              )}
                            </button>
                          ) : (
                            flexRender(header.column.columnDef.header, header.getContext())
                          )}
                        </th>
                      );
                    })}
                  </tr>
                ))}
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {table.getRowModel().rows.map((row) => (
                  <tr key={row.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                    {row.getVisibleCells().map((cell) => {
                      const wrap = Boolean((cell.column.columnDef.meta as { wrap?: boolean } | undefined)?.wrap);
                      return (
                        <td
                          key={cell.id}
                          className={cn('px-3 py-2', wrap ? 'max-w-xs break-words' : 'whitespace-nowrap')}
                        >
                          {flexRender(cell.column.columnDef.cell, cell.getContext())}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {records.data && (
          <Pager
            page={page}
            pageSize={20}
            total={records.data.total}
            onPage={(nextPage) => updateQuery({ page: nextPage }, { resetPage: false })}
          />
        )}
      </div>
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
  const location = useLocation();
  const backTo = (location.state as { from?: string } | null)?.from || '/records';
  const [compareMode, setCompareMode] = useState<'side-by-side' | 'image' | 'ocr'>('side-by-side');

  const detail = useQuery({
    queryKey: ['record', gradingId],
    queryFn: () => api<RecordDetail>('GET', `/api/records/${gradingId}`),
  });
  const r = detail.data;
  const { img, failed: imgFailed } = useRecordImage(r?.id ?? null, Boolean(r?.hasImage));

  if (detail.isLoading) return <p className="text-sm text-slate-500">加载中…</p>;
  if (!r) return <Empty text={detail.error instanceof Error ? detail.error.message : '加载失败'} />;
  const drift = r.modifiedScore != null && r.status === 'done' ? Math.abs(r.modifiedScore - r.score) : null;
  const hasBoth = Boolean(r.hasImage && r.ocr);

  const imageCard = r.hasImage ? (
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
          <img
            src={img.url}
            alt={`记录 #${r.id} 原始图片`}
            className="max-h-[65vh] max-w-full rounded object-contain shadow-sm"
          />
        )}
      </div>
    </Card>
  ) : null;

  const ocrCard = r.ocr ? (
    <Card title="识别文本">
      <p className="max-h-[65vh] overflow-y-auto whitespace-pre-wrap text-sm leading-relaxed">{r.ocr}</p>
    </Card>
  ) : null;

  return (
    <div className="flex flex-col gap-3">
      <Link className="text-sm text-brand hover:underline" to={backTo}>← 返回评分记录</Link>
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
      {hasBoth ? (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-slate-500">原图与识别对照</span>
            <div className="inline-flex rounded-md border border-slate-200 bg-white p-0.5 text-xs dark:border-slate-700 dark:bg-slate-900" role="group" aria-label="原图与识别文本视图切换">
              {(
                [
                  ['side-by-side', '并排对照'],
                  ['image', '仅看原图'],
                  ['ocr', '仅看识别文本'],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={compareMode === mode}
                  onClick={() => setCompareMode(mode)}
                  className={cn(
                    'rounded px-2.5 py-1 transition-colors',
                    compareMode === mode
                      ? 'bg-brand font-medium text-white'
                      : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800',
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          {compareMode === 'side-by-side' ? (
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2 lg:items-start">
              {imageCard}
              {ocrCard}
            </div>
          ) : compareMode === 'image' ? (
            imageCard
          ) : (
            ocrCard
          )}
        </div>
      ) : (
        <>
          {imageCard}
          {ocrCard}
        </>
      )}
      {r.reasons.length > 0 && (
        <Card title="评分理由">
          <ul className="list-disc pl-5 text-sm">{r.reasons.map((x, i) => <li key={i}>{x}</li>)}</ul>
        </Card>
      )}
      {r.comment && <Card title="评语"><p className="whitespace-pre-wrap text-sm">{r.comment}</p></Card>}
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
