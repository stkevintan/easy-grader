import type { PointLevel } from './model.service';

export const CORRECTION_REASONS = ['ocr_error', 'too_lenient', 'too_strict', 'other'] as const;

export type CorrectionReason = (typeof CORRECTION_REASONS)[number];

export const CORRECTION_REASON_LABELS: Record<CorrectionReason, string> = {
  ocr_error: '识字错',
  too_lenient: '给松了/套话',
  too_strict: '扣严了',
  other: '其他',
};

/** 老师在半自动复核时对单个采分点的改判结果 */
export interface TeacherPointAdjustment {
  rubric: string;
  level: PointLevel;
  delta: number;
}
