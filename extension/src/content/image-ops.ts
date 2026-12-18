/**
 * 答卷图像纯算法模块：
 * - 归一化裁剪框校验与像素坐标换算
 */
import type { CropRect } from '../shared/protocol';

const MIN_CROP_RATIO = 0.02;

/** 规范化并校验裁剪框；面积过小或越界时返回 null */
export function normalizeCropRect(r: CropRect | undefined | null): CropRect | null {
  if (!r) return null;
  const x = Math.min(Math.max(Number(r.x), 0), 1);
  const y = Math.min(Math.max(Number(r.y), 0), 1);
  const x2 = Math.min(Math.max(Number(r.x) + Number(r.w), 0), 1);
  const y2 = Math.min(Math.max(Number(r.y) + Number(r.h), 0), 1);
  const w = x2 - x;
  const h = y2 - y;
  if (!Number.isFinite(w) || !Number.isFinite(h) || w < MIN_CROP_RATIO || h < MIN_CROP_RATIO) return null;
  // 近似全图时视为未裁剪
  if (x <= 0.005 && y <= 0.005 && w >= 0.99 && h >= 0.99) return null;
  return {
    x: Math.round(x * 10000) / 10000,
    y: Math.round(y * 10000) / 10000,
    w: Math.round(w * 10000) / 10000,
    h: Math.round(h * 10000) / 10000,
  };
}

/** 把归一化裁剪框映射到整数像素矩形 */
export function cropRectToPixels(
  rect: CropRect,
  width: number,
  height: number,
): { sx: number; sy: number; sw: number; sh: number } {
  const sx = Math.max(0, Math.min(width - 1, Math.round(rect.x * width)));
  const sy = Math.max(0, Math.min(height - 1, Math.round(rect.y * height)));
  const sw = Math.max(1, Math.min(width - sx, Math.round(rect.w * width)));
  const sh = Math.max(1, Math.min(height - sy, Math.round(rect.h * height)));
  return { sx, sy, sw, sh };
}
