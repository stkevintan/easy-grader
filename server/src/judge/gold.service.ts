import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { APP_CONFIG, AppConfig } from '../config';
import { JudgeRecord } from '../entities';
import { CORRECTION_REASON_LABELS, type CorrectionReason, type TeacherPointAdjustment } from './correction';
import type { VerdictPoint } from './model.service';

/** 一条老师确认过的评分示例 */
export interface GoldExample {
  recordId: number;
  score: number;
  ocrText: string;
  aiScore?: number | null;
  correctionReason?: CorrectionReason | null;
  correctionNote?: string;
  pointCorrections?: string[];
}

const OCR_LIMIT = 600;
const NOTE_LIMIT = 120;

const LEVEL_ZH: Record<string, string> = { none: '0分', partial: '部分分', full: '满分' };

function summarizePointCorrections(
  aiPoints?: VerdictPoint[] | null,
  finalPoints?: TeacherPointAdjustment[] | null,
): string[] {
  if (!finalPoints?.length) return [];
  const byRubric = new Map<string, VerdictPoint>();
  for (const p of aiPoints ?? []) {
    if (!p.rubric) continue;
    const existing = byRubric.get(p.rubric);
    if (!existing || (existing.delta <= 0 && p.delta > 0)) byRubric.set(p.rubric, p);
  }
  const diffs: string[] = [];
  for (const fp of finalPoints) {
    const prev = byRubric.get(fp.rubric);
    if (!prev) {
      if (fp.level !== 'none' || fp.delta > 0) {
        diffs.push(`${fp.rubric}→${LEVEL_ZH[fp.level] ?? fp.level}(${fp.delta}分)`);
      }
      continue;
    }
    const prevLevel = prev.delta <= 0 ? 'none' : prev.level;
    if (prevLevel !== fp.level || prev.delta !== fp.delta) {
      diffs.push(`${fp.rubric}: ${LEVEL_ZH[prevLevel] ?? prevLevel}→${LEVEL_ZH[fp.level] ?? fp.level}(${fp.delta}分)`);
    }
  }
  return diffs.slice(0, 6);
}

/** 格式化单条校准示例，带入老师改分原因与逐点改判信号 */
export function formatGoldExample(e: GoldExample, index: number): string {
  const tags: string[] = [];
  const changed = typeof e.aiScore === 'number' && Number.isFinite(e.aiScore) && e.aiScore !== e.score;
  const header = changed
    ? `示例${index + 1}（老师改判 ${e.score} 分，原 AI 给 ${e.aiScore} 分`
    : `示例${index + 1}（${e.score} 分`;
  if (e.correctionReason) {
    tags.push(`原因：${CORRECTION_REASON_LABELS[e.correctionReason] ?? e.correctionReason}`);
  }
  if (e.pointCorrections?.length) {
    tags.push(`要点改判：${e.pointCorrections.join('；')}`);
  }
  if (e.correctionNote?.trim()) {
    tags.push(`备注：${e.correctionNote.trim().slice(0, NOTE_LIMIT)}`);
  }
  const suffix = tags.length ? `；${tags.join('；')}）：` : '）：';
  return `${header}${suffix}${e.ocrText}`;
}

/**
 * 从同一任务已确认的记录里挑示例，给模型提供本题的评分尺度。
 *
 * 只取老师人工确认过的（autoSubmitted=false）：自动提交的 finalScore 只是模型自己的分，
 * 拿来当示例等于让模型自我强化，没有任何信息量。
 *
 * 挑选规则：
 * 1. 排除标记为「识字错（ocr_error）」的记录：其 ocrText 本身识别有误，不能用来校准评分尺度；
 * 2. 按分数升序分组后轮转取，优先覆盖 0 分 / 低分段，避免示例全是高分把模型往上锚；
 * 3. 同分桶内优先挑「AI 曾经打高了但老师压低了（aiScore > finalScore）」的防放水纠偏样卷（按纠偏幅度倒序），
 *    其次优先挑带有老师明确改分原因/逐点改判的纠偏样卷；
 * 4. 在低分桶内再次优先挑字数更长的作答（「写满套话但老师给 0 分/低分」的陷阱样卷）。
 */
export function pickGoldExamples(
  rows: (Pick<JudgeRecord, 'id' | 'finalScore' | 'ocrText'> & {
    aiScore?: number | null;
    correctionReason?: CorrectionReason | null;
    correctionNote?: string | null;
    points?: VerdictPoint[] | null;
    finalPoints?: TeacherPointAdjustment[] | null;
  })[],
  max: number,
): GoldExample[] {
  interface Candidate extends GoldExample {
    overScore: number;
    hasCorrectionSignal: number;
    textLen: number;
    order: number;
  }
  const byScore = new Map<number, Candidate[]>();
  let order = 0;
  for (const r of rows) {
    if (r.correctionReason === 'ocr_error') continue;
    const score = r.finalScore;
    const text = (r.ocrText ?? '').trim();
    if (!Number.isFinite(score) || !text) continue;
    const s = score as number;
    const ai = r.aiScore;
    const overScore = typeof ai === 'number' && Number.isFinite(ai) && ai > s ? ai - s : 0;
    const pointCorrections = summarizePointCorrections(r.points, r.finalPoints);
    const note = (r.correctionNote ?? '').trim().slice(0, NOTE_LIMIT);
    const hasCorrectionSignal =
      r.correctionReason || note || pointCorrections.length || (typeof ai === 'number' && Number.isFinite(ai) && ai !== s)
        ? 1
        : 0;
    const list = byScore.get(s) ?? [];
    list.push({
      recordId: r.id,
      score: s,
      ocrText: text.slice(0, OCR_LIMIT),
      ...(typeof ai === 'number' && Number.isFinite(ai) ? { aiScore: ai } : {}),
      ...(r.correctionReason ? { correctionReason: r.correctionReason } : {}),
      ...(note ? { correctionNote: note } : {}),
      ...(pointCorrections.length ? { pointCorrections } : {}),
      overScore,
      hasCorrectionSignal,
      textLen: text.length,
      order: order++,
    });
    byScore.set(s, list);
  }
  const scores = [...byScore.keys()].sort((a, b) => a - b);
  const highestScore = scores.length ? scores[scores.length - 1] : 0;
  for (const [s, bucket] of byScore) {
    const isLowBucket = s === 0 || (scores.length > 1 && s < highestScore);
    bucket.sort((a, b) => {
      if (b.overScore !== a.overScore) return b.overScore - a.overScore;
      if (b.hasCorrectionSignal !== a.hasCorrectionSignal) return b.hasCorrectionSignal - a.hasCorrectionSignal;
      if (isLowBucket && b.textLen !== a.textLen) return b.textLen - a.textLen;
      return a.order - b.order;
    });
  }
  const picked: GoldExample[] = [];
  for (let round = 0; picked.length < max; round++) {
    let advanced = false;
    for (const s of scores) {
      const bucket = byScore.get(s)!;
      if (round >= bucket.length) continue;
      const { recordId, score, ocrText, aiScore, correctionReason, correctionNote, pointCorrections } = bucket[round];
      picked.push({
        recordId,
        score,
        ocrText,
        ...(aiScore !== undefined ? { aiScore } : {}),
        ...(correctionReason ? { correctionReason } : {}),
        ...(correctionNote ? { correctionNote } : {}),
        ...(pointCorrections?.length ? { pointCorrections } : {}),
      });
      advanced = true;
      if (picked.length >= max) break;
    }
    if (!advanced) break;
  }
  // 按分数排序，提示词更稳定，也方便人看
  return picked.sort((a, b) => a.score - b.score || a.recordId - b.recordId);
}

@Injectable()
export class GoldService {
  private readonly log = new Logger('Gold');

  constructor(
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    @InjectRepository(JudgeRecord) private readonly records: Repository<JudgeRecord>,
  ) {}

  get enabled(): boolean {
    return this.cfg.gold.enabled && this.cfg.gold.maxExamples > 0;
  }

  async forTask(userId: number, taskId: number, excludeRecordId?: number): Promise<GoldExample[]> {
    if (!this.enabled) return [];
    try {
      const qb = this.records
        .createQueryBuilder('r')
        .where('r.userId = :userId AND r.taskId = :taskId', { userId, taskId })
        .andWhere('r.status = :status', { status: 'done' })
        .andWhere('r.autoSubmitted = 0')
        .andWhere('r.finalScore IS NOT NULL')
        .andWhere("r.ocrText <> ''")
        .orderBy('r.id', 'DESC')
        .take(300);
      if (excludeRecordId) qb.andWhere('r.id <> :excludeRecordId', { excludeRecordId });
      const rows = await qb.getMany();
      return pickGoldExamples(rows, this.cfg.gold.maxExamples);
    } catch (e) {
      // 示例只是锦上添花，查不到不影响正常评分
      this.log.warn(`读取评分示例失败：${(e as Error).message}`);
      return [];
    }
  }
}
