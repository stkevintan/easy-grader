import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api } from '../api/client';
import type { Rubric, RubricPoint, RubricRule, TaskAnalytics, TaskAnalyticsReport, TaskInfo } from '../api/types';
import { Button, Card, Empty, ErrorText, Field, Input, TextArea } from '../ui';

/** 服务端 keywords 上限是 2000，其余内容字段是 8000 */
const fieldLimit = (key: string) => (key === 'keywords' ? 2000 : 8000);

const CONTENT_FIELDS: [string, string][] = [
  ['title', '题目'],
  ['reference', '参考答案'],
  ['command', '评分要求'],
  ['resource', '材料'],
  ['target', '作答要求'],
  ['target_command', '作答评分要求'],
  ['keywords', '关键词'],
];

export function TasksPage() {
  const tasks = useQuery({ queryKey: ['tasks'], queryFn: () => api<TaskInfo[]>('GET', '/api/tasks') });
  // 从扩展「在控制台查看此题」进来时带 ?taskId=，定位到那一题
  const focusId = Number(useSearchParams()[0].get('taskId')) || null;
  // 列表只有最近更新的 200 题：要定位的题不在里面时单独取一次
  const missing = !!focusId && !!tasks.data && !tasks.data.some((t) => t.taskId === focusId);
  const extra = useQuery({
    queryKey: ['task', focusId],
    queryFn: () => api<TaskInfo>('GET', `/api/tasks/${focusId}`),
    enabled: missing,
  });
  // 刷新失败（比如刚被删掉）时不再展示旧数据
  const extraTask = missing && extra.data && !extra.isError ? extra.data : null;
  const list = tasks.data ? (extraTask ? [extraTask, ...tasks.data] : tasks.data) : undefined;
  return (
    <div className="flex flex-col gap-3">
      <h1 className="text-lg font-semibold">阅卷任务</h1>
      <p className="text-sm text-slate-500">任务在扩展里阅卷时自动创建；这里可以修改评分标准和参考答案。考试名称和题号是任务的标识，改动请在阅卷页完成。</p>
      <ErrorText error={tasks.error} />
      {missing && extra.isError && (
        <p className="text-sm text-amber-600" role="alert">找不到要查看的题（#{focusId}），可能已被删除或不属于当前账号。</p>
      )}
      {list && list.length === 0 && <Empty text="还没有阅卷任务" />}
      {list?.map((t) => (
        <TaskCard key={t.taskId} task={t} focused={t.taskId === focusId} />
      ))}
    </div>
  );
}

function TaskCard({ task, focused = false }: { task: TaskInfo; focused?: boolean }) {
  const [panel, setPanel] = useState<'none' | 'edit' | 'rubric' | 'analytics'>('none');
  const togglePanel = (next: 'edit' | 'rubric' | 'analytics') =>
    setPanel((cur) => (cur === next ? 'none' : next));
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focused) ref.current?.scrollIntoView?.({ block: 'start' });
  }, [focused]);
  const qc = useQueryClient();
  const remove = useMutation({
    mutationFn: () => api('DELETE', `/api/tasks/${task.taskId}`),
    onSuccess: () => {
      // 单独取来的题也重新取：删掉后会 404，页面就不再把旧数据插回列表
      qc.invalidateQueries({ queryKey: ['task', task.taskId] });
      return qc.invalidateQueries({ queryKey: ['tasks'] });
    },
  });
  const rp = task.rubricPoints;
  return (
    <div ref={ref} data-task={task.taskId} className={focused ? 'rounded-lg ring-2 ring-brand' : undefined}>
    <Card>
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2 font-medium">
            <span>{task.exam.exam || '未命名考试'} · 第 {task.exam.q_index} 题</span>
            {rp?.confirmedAt && (
              <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-xs font-normal text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
                要点 v{rp.version}（{rp.points.length}点）
              </span>
            )}
            {rp && !rp.confirmedAt && (
              <span className="rounded bg-amber-50 px-1.5 py-0.5 text-xs font-normal text-amber-700 dark:bg-amber-950/60 dark:text-amber-300">
                要点待确认
              </span>
            )}
            {task.rubricBasisChanged && (
              <span className="rounded bg-amber-50 px-1.5 py-0.5 text-xs font-normal text-amber-700 dark:bg-amber-950/60 dark:text-amber-300">
                评分标准已改，建议核对要点
              </span>
            )}
          </div>
          <div className="text-xs text-slate-500">
            {task.exam.subject} · {task.question.type || '未分题型'} · 满分 {task.question.content.score ?? '—'} · 步长 {task.scoreStep} · {task.platformHost}
          </div>
          <div className="mt-1 text-xs text-slate-500">已评 {task.judged} 份，已确认 {task.confirmed} 份</div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link
            className="text-sm text-brand"
            to={`/records?${new URLSearchParams({
              taskId: String(task.taskId),
              ...(task.exam.exam ? { examTitle: task.exam.exam } : {}),
              ...(task.exam.q_index ? { questionNo: task.exam.q_index } : {}),
            }).toString()}`}
          >
            记录
          </Link>
          <Button onClick={() => togglePanel('rubric')}>{panel === 'rubric' ? '收起要点' : '得分要点'}</Button>
          <Button onClick={() => togglePanel('analytics')}>{panel === 'analytics' ? '收起考情' : '考情分析'}</Button>
          <Button onClick={() => togglePanel('edit')}>{panel === 'edit' ? '收起' : '编辑'}</Button>
          <Button
            variant="danger"
            disabled={remove.isPending}
            onClick={() => {
              if (confirm('删除任务会同时删除它的评分记录，确定？')) remove.mutate();
            }}
          >删除</Button>
        </div>
      </div>
      <ErrorText error={remove.error} />
      {panel === 'edit' && <TaskEditor task={task} onDone={() => setPanel('none')} />}
      {panel === 'rubric' && <RubricEditor task={task} />}
      {panel === 'analytics' && <AnalyticsPanel task={task} />}
    </Card>
    </div>
  );
}

function TaskEditor({ task, onDone }: { task: TaskInfo; onDone: () => void }) {
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: (body: unknown) => api('PUT', '/api/tasks', body),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['tasks'] });
      qc.invalidateQueries({ queryKey: ['task', task.taskId] });
      onDone();
    },
  });
  const onSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    // 从原内容出发，只覆盖表单里的字段，避免丢掉表单没展示的字段
    const content: Record<string, string | number> = { ...task.question.content, score: Number(data.score) };
    for (const [key] of CONTENT_FIELDS) {
      if (key === task.majorInput.key) continue;
      const value = data[key]?.trim() ?? '';
      if (value) content[key] = value;
      else delete content[key];
    }
    // 评分标准是 majorInput.key 指向的字段的唯一编辑入口，避免和内容字段互相覆盖
    const rubric = data.rubric.trim();
    if (rubric) content[task.majorInput.key] = rubric;
    else delete content[task.majorInput.key];
    save.mutate({
      platformHost: task.platformHost,
      exam: { exam: task.exam.exam, subject: task.exam.subject, q_index: task.exam.q_index },
      question: { type: data.type, content, extra: data.extra || undefined },
      majorInput: { key: task.majorInput.key, name: data.rubricName, content: rubric },
      scoreStep: Number(data.scoreStep),
    });
  };
  return (
    <form className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2" onSubmit={onSubmit}>
      <Field label="考试名称"><Input value={task.exam.exam} readOnly /></Field>
      <Field label="题号"><Input value={task.exam.q_index} readOnly /></Field>
      <Field label="题型"><Input name="type" defaultValue={task.question.type} maxLength={50} /></Field>
      <Field label="满分"><Input name="score" type="number" step="0.5" min={0.5} max={200} defaultValue={task.question.content.score} required /></Field>
      <Field label="步长">
        <select name="scoreStep" defaultValue={task.scoreStep} className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm dark:border-slate-600 dark:bg-slate-800">
          {[0.5, 1, 2, 5].map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
      </Field>
      {CONTENT_FIELDS.filter(([key]) => key !== task.majorInput.key).map(([key, label]) => (
        <div key={key} className="md:col-span-2">
          <Field label={label}><TextArea name={key} defaultValue={String(task.question.content[key] ?? '')} maxLength={fieldLimit(key)} /></Field>
        </div>
      ))}
      <div className="md:col-span-2">
        <Field label="补充说明"><TextArea name="extra" defaultValue={task.question.extra ?? ''} maxLength={8000} /></Field>
      </div>
      <Field label="评分标准名称"><Input name="rubricName" defaultValue={task.majorInput.name} maxLength={50} /></Field>
      <div className="md:col-span-2">
        <Field label="评分标准"><TextArea name="rubric" defaultValue={task.majorInput.content} maxLength={fieldLimit(task.majorInput.key)} /></Field>
      </div>
      <div className="flex items-center gap-3 md:col-span-2">
        <Button variant="primary" type="submit" disabled={save.isPending}>{save.isPending ? '保存中…' : '保存'}</Button>
        <ErrorText error={save.error} />
      </div>
    </form>
  );
}

/** 结构化得分要点编辑器（docs/point-grading.md A 期） */
function RubricEditor({ task }: { task: TaskInfo }) {
  const qc = useQueryClient();
  const initial = task.rubricPoints;
  const [points, setPoints] = useState<RubricPoint[]>(
    () =>
      initial?.points?.length
        ? initial.points.map((p) => ({ ...p }))
        : [{ id: 'p1', label: '要点1', text: '', examples: '', score: task.scoreStep || 1, allowPartial: false }],
  );
  const [rule, setRule] = useState<RubricRule>(() => initial?.rule ?? { kind: 'sum' });
  const [fromRef, setFromRef] = useState<boolean>(Boolean(initial?.fromReference));
  const [basis, setBasis] = useState<string | undefined>(() => task.rubricBasis ?? initial?.basis);
  const [version, setVersion] = useState<number>(() => task.rubricVersion ?? initial?.version ?? 0);
  const [savedMsg, setSavedMsg] = useState('');

  const draft = useMutation({
    mutationFn: () => api<{ draft: Rubric }>('POST', `/api/tasks/${task.taskId}/rubric/draft`),
    onSuccess: ({ draft: d }) => {
      setPoints(d.points.map((p) => ({ ...p })));
      setRule(d.rule);
      setFromRef(Boolean(d.fromReference));
      setBasis(d.basis);
      setVersion(Math.max(0, d.version - 1));
      setSavedMsg('已生成 AI 草稿，请核对修改后点击「确认生效」');
    },
  });

  const save = useMutation({
    mutationFn: () =>
      api<TaskInfo>('PUT', `/api/tasks/${task.taskId}/rubric`, {
        points,
        rule,
        fromReference: fromRef,
        expectedVersion: version,
        ...(basis ? { basis } : {}),
      }),
    onSuccess: (updated) => {
      if (updated.rubricBasis) setBasis(updated.rubricBasis);
      if (typeof updated.rubricVersion === 'number') setVersion(updated.rubricVersion);
      setSavedMsg('得分要点已确认生效');
      qc.invalidateQueries({ queryKey: ['tasks'] });
      qc.invalidateQueries({ queryKey: ['task', task.taskId] });
    },
  });

  const clear = useMutation({
    mutationFn: () => api<TaskInfo>('DELETE', `/api/tasks/${task.taskId}/rubric?expectedVersion=${version}`),
    onSuccess: (updated) => {
      setPoints([{ id: 'p1', label: '要点1', text: '', examples: '', score: task.scoreStep || 1, allowPartial: false }]);
      setRule({ kind: 'sum' });
      setFromRef(false);
      if (updated.rubricBasis) setBasis(updated.rubricBasis);
      if (typeof updated.rubricVersion === 'number') setVersion(updated.rubricVersion);
      setSavedMsg('已清除要点列表，恢复普通评分模式');
      qc.invalidateQueries({ queryKey: ['tasks'] });
      qc.invalidateQueries({ queryKey: ['task', task.taskId] });
    },
  });

  const busy = draft.isPending || save.isPending || clear.isPending;

  const updatePoint = (idx: number, patch: Partial<RubricPoint>) => {
    setPoints((prev) => prev.map((p, i) => (i === idx ? { ...p, ...patch } : p)));
    setSavedMsg('');
  };

  const addPoint = () => {
    if (points.length >= 12) return;
    let nextIdx = points.length + 1;
    const ids = new Set(points.map((p) => p.id));
    while (ids.has(`p${nextIdx}`)) nextIdx += 1;
    setPoints((prev) => [
      ...prev,
      { id: `p${nextIdx}`, label: `要点${nextIdx}`, text: '', examples: '', score: task.scoreStep || 1, allowPartial: false },
    ]);
    setSavedMsg('');
  };

  const removePoint = (idx: number) => {
    if (points.length <= 1) return;
    const nextLen = points.length - 1;
    setPoints((prev) => prev.filter((_, i) => i !== idx));
    setRule((r) => (r.kind === 'best' && r.n > nextLen ? { kind: 'best', n: nextLen } : r));
    setSavedMsg('');
  };

  const totalScore = Math.round(points.reduce((a, p) => a + (Number(p.score) || 0), 0) * 100) / 100;
  const maxScore = Number(task.question.content.score ?? 0);

  return (
    <div className="mt-3 border-t border-slate-200 pt-3 dark:border-slate-700">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="text-sm font-medium">结构化得分要点（1~12 条）</div>
        <div className="flex flex-wrap gap-2">
          <Button disabled={busy} onClick={() => draft.mutate()}>
            {draft.isPending ? '生成草稿中…' : 'AI 生成草稿'}
          </Button>
          {task.rubricPoints && (
            <Button variant="danger" disabled={busy} onClick={() => clear.mutate()}>
              清除要点
            </Button>
          )}
        </div>
      </div>

      {fromRef && (
        <p className="mb-2 rounded bg-amber-50 px-2.5 py-1.5 text-xs text-amber-800 dark:bg-amber-950/50 dark:text-amber-200">
          此草稿是根据参考答案归纳生成的，请务必核对每条要点与分值后再确认。
        </p>
      )}

      <div className="flex flex-col gap-2">
        {points.map((p, idx) => (
          <div key={p.id} className="grid grid-cols-1 gap-2 rounded-md border border-slate-200 p-2.5 md:grid-cols-12 dark:border-slate-700">
            <div className="md:col-span-2">
              <Input
                value={p.label}
                maxLength={32}
                placeholder="标号"
                onChange={(e) => updatePoint(idx, { label: e.target.value })}
              />
            </div>
            <div className="md:col-span-5">
              <Input
                value={p.text}
                maxLength={500}
                placeholder="要点描述（必填）"
                onChange={(e) => updatePoint(idx, { text: e.target.value })}
              />
            </div>
            <div className="md:col-span-2">
              <Input
                value={p.examples}
                maxLength={500}
                placeholder="典型事例（可选）"
                onChange={(e) => updatePoint(idx, { examples: e.target.value })}
              />
            </div>
            <div className="flex items-center gap-1.5 md:col-span-2">
              <Input
                aria-label={`要点 ${idx + 1} 分值`}
                type="number"
                step={task.scoreStep || 0.5}
                min={task.scoreStep || 0.5}
                max={200}
                value={p.score}
                onChange={(e) => updatePoint(idx, { score: Number(e.target.value) })}
              />
              <span className="shrink-0 text-xs text-slate-500">分</span>
            </div>
            <div className="flex items-center justify-between gap-2 md:col-span-1">
              <label className="flex items-center gap-1 text-xs text-slate-600 dark:text-slate-300" title="允许给部分分">
                <input
                  type="checkbox"
                  checked={p.allowPartial}
                  onChange={(e) => updatePoint(idx, { allowPartial: e.target.checked })}
                />
                半分
              </label>
              {points.length > 1 && (
                <button
                  type="button"
                  className="text-xs text-red-500 hover:underline"
                  onClick={() => removePoint(idx)}
                >
                  删
                </button>
              )}
            </div>
          </div>
        ))}
      </div>

      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-600 dark:text-slate-300">
        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={addPoint} disabled={points.length >= 12}>+ 添加要点</Button>
          <label className="flex items-center gap-1.5">
            汇总规则：
            <select
              className="rounded border border-slate-300 px-2 py-1 text-xs dark:border-slate-600 dark:bg-slate-800"
              value={rule.kind}
              onChange={(e) =>
                setRule(e.target.value === 'best' ? { kind: 'best', n: Math.min(2, points.length) } : { kind: 'sum' })
              }
            >
              <option value="sum">全部相加（上限满分）</option>
              <option value="best">任答 N 点取最高分</option>
            </select>
          </label>
          {rule.kind === 'best' && (
            <label className="flex items-center gap-1">
              N =
              <input
                type="number"
                min={1}
                max={points.length}
                value={rule.n}
                onChange={(e) => setRule({ kind: 'best', n: Math.max(1, Math.min(points.length, Number(e.target.value) || 1)) })}
                className="w-14 rounded border border-slate-300 px-2 py-1 text-xs dark:border-slate-600 dark:bg-slate-800"
              />
            </label>
          )}
          <span>
            各点合计 <strong>{totalScore}</strong> 分 / 满分 <strong>{maxScore}</strong> 分（步长 {task.scoreStep}）
          </span>
        </div>
        <Button variant="primary" disabled={busy} onClick={() => save.mutate()}>
          {save.isPending ? '保存中…' : '确认生效'}
        </Button>
      </div>

      {savedMsg && <p className="mt-2 text-xs text-emerald-600 dark:text-emerald-400">{savedMsg}</p>}
      <ErrorText error={draft.error || save.error || clear.error} />
    </div>
  );
}

/** 控制台考情分析报告面板（得分分布 + 高频评分说明 + AI 教学诊断与变式训练） */
function AnalyticsPanel({ task }: { task: TaskInfo }) {
  const analytics = useQuery({
    queryKey: ['task-analytics', task.taskId],
    queryFn: () => api<TaskAnalytics>('GET', `/api/tasks/${task.taskId}/analytics`),
  });
  const [reportSnapshot, setReportSnapshot] = useState<{ stats: TaskAnalytics; report: TaskAnalyticsReport } | null>(null);
  const genReport = useMutation({
    mutationFn: () => api<{ stats: TaskAnalytics; report: TaskAnalyticsReport }>('POST', `/api/tasks/${task.taskId}/analytics/report`),
    onSuccess: (res) => setReportSnapshot(res),
  });

  // 展示报告时使用报告同次统计快照，保证图表与报告口径一致
  const d = reportSnapshot?.stats ?? analytics.data;
  const report = reportSnapshot?.report ?? null;
  const maxBucketCount = d?.distribution.reduce((m, b) => Math.max(m, b.count), 0) || 1;

  return (
    <div className="mt-3 border-t border-slate-200 pt-3 dark:border-slate-700">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="text-sm font-medium">考情分析与讲评报告</div>
        <Button
          variant="primary"
          disabled={genReport.isPending || !d || d.total === 0}
          onClick={() => genReport.mutate()}
        >
          {genReport.isPending ? 'AI 生成报告中…' : report ? '重新生成 AI 考情报告' : '生成 AI 考情报告'}
        </Button>
      </div>

      <ErrorText error={analytics.error || genReport.error} />

      {analytics.isLoading && <p className="text-xs text-slate-500">正在汇总评分数据…</p>}

      {d && d.total === 0 && <Empty text="该题暂无已完成的评分记录，完成阅卷后即可查看考情分析" />}

      {d && d.total > 0 && (
        <div className="flex flex-col gap-3">
          <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
            <div className="rounded-md bg-slate-50 p-2.5 dark:bg-slate-800/70">
              <div className="text-xs text-slate-500">平均分（共 {d.total} 份）</div>
              <div className="mt-0.5 text-lg font-semibold">
                {d.avgScore.toFixed(1)} <span className="text-xs font-normal text-slate-400">/ {d.maxScore}</span>
              </div>
            </div>
            <div className="rounded-md bg-slate-50 p-2.5 dark:bg-slate-800/70">
              <div className="text-xs text-slate-500">满分率</div>
              <div className="mt-0.5 text-lg font-semibold text-emerald-600">{(d.fullRate * 100).toFixed(1)}%</div>
            </div>
            <div className="rounded-md bg-slate-50 p-2.5 dark:bg-slate-800/70">
              <div className="text-xs text-slate-500">及格率（≥60%）</div>
              <div className="mt-0.5 text-lg font-semibold text-brand">{(d.passRate * 100).toFixed(1)}%</div>
            </div>
            <div className="rounded-md bg-slate-50 p-2.5 dark:bg-slate-800/70">
              <div className="text-xs text-slate-500">AI 与终分平均偏差</div>
              <div className="mt-0.5 text-lg font-semibold">
                {d.avgDrift == null ? '—' : `${d.avgDrift.toFixed(2)} 分`}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <div className="rounded-md border border-slate-200 p-3 dark:border-slate-700">
              <div className="mb-2 text-xs font-medium text-slate-600 dark:text-slate-300">得分分布</div>
              <div className="flex flex-col gap-1.5">
                {d.distribution.map((b) => (
                  <div key={b.score} className="flex items-center gap-2 text-xs">
                    <span className="w-12 shrink-0 text-right font-mono">{b.score} 分</span>
                    <div className="h-3 flex-1 overflow-hidden rounded bg-slate-100 dark:bg-slate-800">
                      <div
                        className="h-full rounded bg-brand"
                        style={{ width: `${Math.max(4, Math.round((b.count / maxBucketCount) * 100))}%` }}
                      />
                    </div>
                    <span className="w-20 shrink-0 text-slate-500">
                      {b.count} 份 ({(b.ratio * 100).toFixed(0)}%)
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-md border border-slate-200 p-3 dark:border-slate-700">
              <div className="mb-2 text-xs font-medium text-slate-600 dark:text-slate-300">非满分答卷高频评分说明</div>
              {d.topReasons.length === 0 ? (
                <p className="text-xs text-slate-400">暂无非满分评分说明</p>
              ) : (
                <ul className="flex flex-col gap-1.5 text-xs">
                  {d.topReasons.map((r, i) => (
                    <li key={i} className="flex items-start justify-between gap-2">
                      <span className="text-slate-700 dark:text-slate-200">{i + 1}. {r.reason}</span>
                      <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-slate-500 dark:bg-slate-800">
                        {r.count} 次
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          {report && (
            <div className="rounded-md border border-brand/30 bg-brand/5 p-3 text-xs leading-relaxed">
              <div className="mb-1.5 text-sm font-semibold text-brand">AI 考情诊断与讲评建议</div>
              <p className="mb-2 text-slate-700 dark:text-slate-200">{report.summary}</p>
              {report.weakPoints.length > 0 && (
                <div className="mb-2">
                  <div className="font-medium text-slate-700 dark:text-slate-200">待核实薄弱方向（基于得分分布推演）：</div>
                  <ul className="list-disc pl-4 text-slate-600 dark:text-slate-300">
                    {report.weakPoints.map((w, i) => <li key={i}>{w}</li>)}
                  </ul>
                </div>
              )}
              {report.teachingAdvice.length > 0 && (
                <div className="mb-2">
                  <div className="font-medium text-slate-700 dark:text-slate-200">课堂讲评建议：</div>
                  <ul className="list-disc pl-4 text-slate-600 dark:text-slate-300">
                    {report.teachingAdvice.map((a, i) => <li key={i}>{a}</li>)}
                  </ul>
                </div>
              )}
              {report.practiceQuestions.length > 0 && (
                <div>
                  <div className="font-medium text-slate-700 dark:text-slate-200">针对性变式巩固题：</div>
                  <div className="mt-1 flex flex-col gap-1.5">
                    {report.practiceQuestions.map((q, i) => (
                      <div key={i} className="rounded bg-white/80 p-2 dark:bg-slate-900/60">
                        <div className="font-medium text-slate-800 dark:text-slate-100">{q.title}</div>
                        {q.focus && <div className="mt-0.5 text-slate-500">训练目标：{q.focus}</div>}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
