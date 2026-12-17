/**
 * 结构化得分要点（docs/point-grading.md 第 3 节）：
 * - Rubric / RubricPoint 类型定义
 * - scoreFromPoints：汇总规则（sum / best n）→ 按步长取整 → 夹到 [0, 满分]
 * - validateRubric：保存/变更满分步长时校验要点合法性
 * - rubricBasisHash：依据文本哈希，用于检测评分标准是否改过
 */
import { createHash } from 'node:crypto';
import type { GradingTask } from '../entities';

export interface RubricPoint {
  /** 'p1'、'p2'…；改文字、调顺序都不变，用来对齐历史记录 */
  id: string;
  /** 显示用标号，如「①」「要点一」 */
  label: string;
  /** 要点句（可以带解释） */
  text: string;
  /** 标准里「如……」举的典型事例，可空 */
  examples: string;
  /** 该点分值 */
  score: number;
  /** 能否给部分分，默认 true */
  allowPartial: boolean;
}

export type RubricRule = { kind: 'sum' } | { kind: 'best'; n: number };

export interface Rubric {
  /** 1 到 12 点 */
  points: RubricPoint[];
  rule: RubricRule;
  /** 修订号：要点列表、汇总规则、任务的满分或步长任一改动都 +1；只增不减 */
  version: number;
  /** 生成时依据文本的哈希，用来发现评分标准改过 */
  basis: string;
  /** 是否从参考答案归纳生成（无评分标准时提示老师重点核对） */
  fromReference?: boolean;
  /** 老师确认后才生效 */
  confirmedBy: number | null;
  confirmedAt: string | null;
}

const EPS = 1e-6;

/** 判断数值是否为步长的整数倍（允许浮点误差） */
export function isMultipleOfStep(value: number, step: number): boolean {
  if (!Number.isFinite(value) || !Number.isFinite(step) || step <= 0) return false;
  const ratio = value / step;
  return Math.abs(ratio - Math.round(ratio)) < EPS;
}

/** 按步长取整并夹到 [0, maxScore]（与模型评分的 snapScore 完全一致） */
export function snapScore(raw: number, maxScore: number, step: number): number {
  const s = step > 0 ? step : 1;
  const snapped = Math.round(raw / s) * s;
  const clamped = Math.max(0, Math.min(maxScore, snapped));
  return Math.round(clamped * 100) / 100;
}

/**
 * 判断某要点是否允许给部分分（docs/point-grading.md 第 4 节）：
 * allowPartial 为 true 且分值至少是两个步长。
 */
export function canGivePartial(point: Pick<RubricPoint, 'score' | 'allowPartial'>, step: number): boolean {
  const s = step > 0 ? step : 1;
  return Boolean(point.allowPartial) && point.score >= 2 * s - EPS;
}

/**
 * 根据要点列表与各点得分计算总分（docs/point-grading.md 第 3.2 节）：
 * 汇总值 → 按步长取整 → 夹到 [0, 满分]。
 */
export function scoreFromPoints(
  rubric: Pick<Rubric, 'points' | 'rule'>,
  pointScores: Record<string, number>,
  maxScore: number,
  step: number,
): number {
  const vals = rubric.points.map((p) => {
    const v = Number(pointScores[p.id] ?? 0);
    return Number.isFinite(v) ? Math.max(0, Math.min(p.score, v)) : 0;
  });
  let sum = 0;
  if (rubric.rule.kind === 'best') {
    const sorted = [...vals].sort((a, b) => b - a);
    const n = Math.max(0, Math.min(sorted.length, rubric.rule.n));
    for (let i = 0; i < n; i++) sum += sorted[i];
  } else {
    for (const v of vals) sum += v;
  }
  return snapScore(sum, maxScore, step);
}

/**
 * 校验要点列表（docs/point-grading.md 第 3.3 节）。
 * 合法返回 null，否则返回中文错误原因。
 */
export function validateRubric(
  rubric: Pick<Rubric, 'points' | 'rule'>,
  maxScore: number,
  step: number,
): string | null {
  if (!rubric || !Array.isArray(rubric.points)) return '缺少要点列表';
  if (rubric.points.length < 1 || rubric.points.length > 12) return '得分要点数量需在 1 到 12 条之间';
  const s = step > 0 ? step : 1;
  const seenIds = new Set<string>();
  for (let i = 0; i < rubric.points.length; i++) {
    const p = rubric.points[i];
    if (!p || typeof p.id !== 'string' || !p.id.trim() || p.id.length > 32) return `第 ${i + 1} 条要点缺少合法 id`;
    if (seenIds.has(p.id)) return `要点 id「${p.id}」重复`;
    seenIds.add(p.id);
    if (typeof p.text !== 'string' || !p.text.trim() || p.text.length > 500) return `第 ${i + 1} 条要点内容不能为空且不超过 500 字`;
    if (typeof p.label !== 'string' || p.label.length > 32) return `第 ${i + 1} 条要点标号不合法`;
    if (typeof p.examples !== 'string' || p.examples.length > 500) return `第 ${i + 1} 条要点事例不超过 500 字`;
    if (!Number.isFinite(p.score) || p.score <= 0) return `第 ${i + 1} 条要点分值必须大于 0`;
    if (!isMultipleOfStep(p.score, s)) return `第 ${i + 1} 条要点分值（${p.score}）必须是步长（${s}）的整数倍`;
  }

  const rule = rubric.rule;
  if (!rule || (rule.kind !== 'sum' && rule.kind !== 'best')) return '汇总规则不合法';
  if (rule.kind === 'sum') {
    const total = rubric.points.reduce((a, p) => a + p.score, 0);
    if (total + EPS < maxScore) return `各点分值之和（${total}）小于满分（${maxScore}），全部答对也拿不到满分`;
  } else {
    if (!Number.isInteger(rule.n) || rule.n < 1 || rule.n > rubric.points.length) {
      return `任选点数 n 需为 1 到 ${rubric.points.length} 的整数`;
    }
    const topSum = [...rubric.points]
      .map((p) => p.score)
      .sort((a, b) => b - a)
      .slice(0, rule.n)
      .reduce((a, v) => a + v, 0);
    if (topSum + EPS < maxScore) {
      return `得分最高的 ${rule.n} 点分值之和（${topSum}）小于满分（${maxScore}），全部答对也拿不到满分`;
    }
  }
  return null;
}

/** 计算题目依据文本的 sha256 短哈希（纳入题干、材料、作答要求、参考答案、主评分输入、细则及补充说明） */
export function rubricBasisHash(
  task: Pick<GradingTask, 'questionText' | 'referenceAnswer' | 'rubric' | 'question'>,
): string {
  const c = task.question?.content ?? {};
  const cmd = typeof c.command === 'string' ? c.command : '';
  const targetCmd = typeof c.target_command === 'string' ? c.target_command : '';
  const resource = typeof c.resource === 'string' ? c.resource : '';
  const target = typeof c.target === 'string' ? c.target : '';
  const extra = typeof task.question?.extra === 'string' ? task.question.extra : '';
  const payload = [
    task.questionText ?? '',
    resource,
    target,
    task.referenceAnswer ?? '',
    task.rubric ?? '',
    cmd,
    targetCmd,
    extra,
  ].join('\n---\n');
  return createHash('sha256').update(payload).digest('hex').slice(0, 16);
}
