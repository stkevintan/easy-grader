/**
 * 答卷图像纯算法模块：
 * - 归一化裁剪框校验与像素坐标换算
 * - 手写字迹轻度去灰与自适应对比度增强（保笔画抗锯齿，不做硬二值化）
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

/**
 * 手写字迹轻度去灰与对比度增强（原地修改 RGBA 像素数组）：
 * 1. 抽样统计亮度直方图，取 92% 分位作为纸张底色白点、2% 分位作为深色笔迹黑点；
 * 2. 将纸底温和拉白（去扫描阴影/灰底），将浅灰/淡蓝笔迹通过柔和 gamma 稍微压深；
 * 3. 不做硬阈值二值化，完整保留细笔画与连笔的灰度抗锯齿细节。
 */
export function enhanceHandwritingPixels(data: Uint8ClampedArray): void {
  const totalPixels = Math.floor(data.length / 4);
  if (totalPixels < 16) return;

  const hist = new Uint32Array(256);
  const step = Math.max(1, Math.floor(totalPixels / 50000));
  let sampled = 0;
  for (let p = 0; p < totalPixels; p += step) {
    const i = p * 4;
    const lum = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
    hist[lum]++;
    sampled++;
  }

  let acc = 0;
  let blackPoint = 0;
  let whitePoint = 255;
  const lowTarget = Math.max(1, Math.floor(sampled * 0.02));
  const highTarget = Math.max(1, Math.floor(sampled * 0.92));
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (blackPoint === 0 && acc >= lowTarget) blackPoint = v;
    if (acc >= highTarget) {
      whitePoint = v;
      break;
    }
  }

  // 防止纯色或极低对比度图像（如全暗/纯灰）被强行拉伸放大噪声
  if (whitePoint - blackPoint < 40) return;
  const low = Math.min(blackPoint, 90);
  const high = Math.max(whitePoint, low + 40);
  const span = high - low;

  // 预计算 256 级查找表（线性拉伸 + 轻度 gamma 1.18 压深淡笔迹）
  const lut = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) {
    const norm = Math.min(1, Math.max(0, (v - low) / span));
    const curved = norm >= 0.92 ? 1 : Math.pow(norm, 1.18);
    lut[v] = Math.round(curved * 255);
  }

  for (let i = 0; i < data.length; i += 4) {
    data[i] = lut[data[i]];
    data[i + 1] = lut[data[i + 1]];
    data[i + 2] = lut[data[i + 2]];
  }
}
