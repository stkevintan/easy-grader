/**
 * 纯几何与元素真实可见区计算（零循环依赖，供 capture.ts 与 layout-detect.ts 共用）。
 */
import type { ViewportRect } from '../shared/adapter-config';

export interface PixelRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export function intersectPixelRect(a: PixelRect, b: PixelRect): PixelRect | null {
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.right, b.right);
  const bottom = Math.min(a.bottom, b.bottom);
  if (right <= left || bottom <= top) return null;
  return { left, top, right, bottom };
}

export function normalizePixelRect(r: PixelRect, vw: number, vh: number): ViewportRect {
  const w = Math.max(1, vw);
  const h = Math.max(1, vh);
  const x = Math.min(1, Math.max(0, r.left / w));
  const y = Math.min(1, Math.max(0, r.top / h));
  const right = Math.min(1, Math.max(x, r.right / w));
  const bottom = Math.min(1, Math.max(y, r.bottom / h));
  return {
    x: Number(x.toFixed(4)),
    y: Number(y.toFixed(4)),
    w: Number((right - x).toFixed(4)),
    h: Number((bottom - y).toFixed(4)),
  };
}

export function unionViewportRects(rects: ViewportRect[]): ViewportRect | null {
  if (!rects.length) return null;
  let minX = 1;
  let minY = 1;
  let maxX = 0;
  let maxY = 0;
  for (const r of rects) {
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.w);
    maxY = Math.max(maxY, r.y + r.h);
  }
  const w = maxX - minX;
  const h = maxY - minY;
  if (w <= 0 || h <= 0) return null;
  return {
    x: Number(Math.max(0, minX).toFixed(4)),
    y: Number(Math.max(0, minY).toFixed(4)),
    w: Number(Math.min(1 - Math.max(0, minX), w).toFixed(4)),
    h: Number(Math.min(1 - Math.max(0, minY), h).toFixed(4)),
  };
}

/** 两个归一化矩形重叠面积占较小矩形面积的比例（0~1） */
export function rectOverlapRatio(a: ViewportRect, b: ViewportRect): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  if (x2 <= x1 || y2 <= y1) return 0;
  const inter = (x2 - x1) * (y2 - y1);
  const minArea = Math.min(a.w * a.h, b.w * b.h);
  return minArea > 0 ? inter / minArea : 0;
}

/** 将真实可见像素矩形映射为相对元素自身的归一化裁剪框；几乎未被裁切时返回 null */
export function computeElementVisibleCrop(elRect: PixelRect, visibleRect: PixelRect): ViewportRect | null {
  const ew = elRect.right - elRect.left;
  const eh = elRect.bottom - elRect.top;
  if (ew <= 0 || eh <= 0) return null;
  const vw = visibleRect.right - visibleRect.left;
  const vh = visibleRect.bottom - visibleRect.top;
  if (vw <= 0 || vh <= 0) return null;
  const areaRatio = (vw * vh) / (ew * eh);
  if (areaRatio >= 0.96) return null;
  const x = Math.min(1, Math.max(0, (visibleRect.left - elRect.left) / ew));
  const y = Math.min(1, Math.max(0, (visibleRect.top - elRect.top) / eh));
  const w = Math.min(1 - x, Math.max(0, vw / ew));
  const h = Math.min(1 - y, Math.max(0, vh / eh));
  if (w <= 0 || h <= 0) return null;
  return { x, y, w, h };
}

/** 窗口尺寸变化是否达到触发自动重扫的阈值 */
export function shouldTriggerResizeRedetect(
  prev: { w: number; h: number },
  next: { w: number; h: number },
  thresholdPx = 24,
): boolean {
  return Math.abs(next.w - prev.w) >= thresholdPx || Math.abs(next.h - prev.h) >= thresholdPx;
}

/** 计算元素沿父链 overflow 容器与视口求交后的真实可见矩形 */
export function computeElementVisibleRect(el: Element): {
  pixelRect: PixelRect;
  visiblePixelRect: PixelRect | null;
  clipped: boolean;
} {
  const br = el.getBoundingClientRect();
  const pixelRect: PixelRect = { left: br.left, top: br.top, right: br.right, bottom: br.bottom };
  const viewport: PixelRect = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  let cur = intersectPixelRect(pixelRect, viewport);
  if (!cur) return { pixelRect, visiblePixelRect: null, clipped: true };

  let parent = el.parentElement;
  while (parent && parent !== document.documentElement) {
    const cs = getComputedStyle(parent);
    const clipsX = cs.overflowX === 'hidden' || cs.overflowX === 'clip' || cs.overflowX === 'scroll' || cs.overflowX === 'auto';
    const clipsY = cs.overflowY === 'hidden' || cs.overflowY === 'clip' || cs.overflowY === 'scroll' || cs.overflowY === 'auto';
    if (clipsX || clipsY) {
      const pr = parent.getBoundingClientRect();
      const scaleX = parent.offsetWidth > 0 ? pr.width / parent.offsetWidth : 1;
      const scaleY = parent.offsetHeight > 0 ? pr.height / parent.offsetHeight : 1;
      const useInner = parent.clientWidth > 0 && parent.clientHeight > 0;
      const innerLeft = useInner ? Math.min(pr.right, pr.left + parent.clientLeft * scaleX) : pr.left;
      const innerTop = useInner ? Math.min(pr.bottom, pr.top + parent.clientTop * scaleY) : pr.top;
      const innerRight = useInner ? Math.min(pr.right, innerLeft + parent.clientWidth * scaleX) : pr.right;
      const innerBottom = useInner ? Math.min(pr.bottom, innerTop + parent.clientHeight * scaleY) : pr.bottom;
      const box: PixelRect = {
        left: clipsX ? innerLeft : -Infinity,
        right: clipsX ? innerRight : Infinity,
        top: clipsY ? innerTop : -Infinity,
        bottom: clipsY ? innerBottom : Infinity,
      };
      cur = intersectPixelRect(cur, box);
      if (!cur) return { pixelRect, visiblePixelRect: null, clipped: true };
    }
    parent = parent.parentElement;
  }

  const rawArea = Math.max(1, (pixelRect.right - pixelRect.left) * (pixelRect.bottom - pixelRect.top));
  const visArea = (cur.right - cur.left) * (cur.bottom - cur.top);
  return { pixelRect, visiblePixelRect: cur, clipped: visArea / rawArea < 0.95 };
}
