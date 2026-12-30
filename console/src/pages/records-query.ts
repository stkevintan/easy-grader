import type { SortingState } from '@tanstack/react-table';

export const MAX_SORTS = 5;

export const ALL_SORT_LABELS: Record<string, string> = {
  id: 'ID',
  createdAt: '时间',
  username: '用户',
  examTitle: '考试',
  questionNo: '第几题',
  status: '状态',
  aiScore: 'AI 分',
  finalScore: '终分',
  scoreDiff: '分差',
  confidence: '置信度',
  autoSubmitted: '自动提交',
  latencyMs: '耗时',
};

export const DEFAULT_SORTING: SortingState = [{ id: 'id', desc: true }];

export interface RecordsQueryState {
  page: number;
  q: string;
  userId: string;
  orgId: string;
  taskId: string;
  examTitle: string;
  questionNo: string;
  status: '' | 'done' | 'failed';
  autoSubmitted: '' | 'true' | 'false';
  sorting: SortingState;
}

export function isDefaultSorting(sorting: SortingState): boolean {
  return sorting.length === 1 && sorting[0].id === 'id' && sorting[0].desc === true;
}

export function parseSortingParam(raw: string | null, isAdmin: boolean): SortingState {
  if (!raw) return DEFAULT_SORTING;
  const out: SortingState = [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const [rawField, rawDir] = part.trim().split(':');
    const field = (rawField ?? '').trim();
    if (!field || !Object.prototype.hasOwnProperty.call(ALL_SORT_LABELS, field)) continue;
    if (!isAdmin && field === 'username') continue;
    if (seen.has(field)) continue;
    seen.add(field);
    out.push({ id: field, desc: (rawDir ?? 'desc').trim().toLowerCase() !== 'asc' });
    if (out.length >= MAX_SORTS) break;
  }
  return out.length > 0 ? out : DEFAULT_SORTING;
}

export function serializeSortingParam(sorting: SortingState): string {
  if (sorting.length === 0 || isDefaultSorting(sorting)) return '';
  return sorting
    .slice(0, MAX_SORTS)
    .map((s) => `${s.id}:${s.desc ? 'desc' : 'asc'}`)
    .join(',');
}

export function parseRecordsQuery(params: URLSearchParams, isAdmin: boolean): RecordsQueryState {
  const rawPage = Number(params.get('page') ?? '1');
  const page = Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;
  const rawStatus = params.get('status') ?? '';
  const status = rawStatus === 'done' || rawStatus === 'failed' ? rawStatus : '';
  const rawAuto = params.get('autoSubmitted') ?? '';
  const autoSubmitted = rawAuto === 'true' || rawAuto === 'false' ? rawAuto : '';
  return {
    page,
    q: params.get('q') ?? '',
    userId: isAdmin ? (params.get('userId') ?? '') : '',
    orgId: isAdmin ? (params.get('orgId') ?? '') : '',
    taskId: params.get('taskId') ?? '',
    examTitle: params.get('examTitle') ?? '',
    questionNo: params.get('questionNo') ?? '',
    status,
    autoSubmitted,
    sorting: parseSortingParam(params.get('sort'), isAdmin),
  };
}

export function serializeRecordsQuery(state: RecordsQueryState, isAdmin: boolean): URLSearchParams {
  const next = new URLSearchParams();
  if (state.page > 1) next.set('page', String(state.page));
  if (state.q) next.set('q', state.q);
  if (isAdmin && state.userId) next.set('userId', state.userId);
  if (isAdmin && state.orgId) next.set('orgId', state.orgId);
  if (state.taskId) next.set('taskId', state.taskId);
  if (state.examTitle) next.set('examTitle', state.examTitle);
  if (state.questionNo) next.set('questionNo', state.questionNo);
  if (state.status) next.set('status', state.status);
  if (state.autoSubmitted) next.set('autoSubmitted', state.autoSubmitted);
  const sortStr = serializeSortingParam(state.sorting);
  if (sortStr) next.set('sort', sortStr);
  return next;
}
