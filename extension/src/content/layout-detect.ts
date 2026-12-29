/**
 * 整页布局识别（Set-of-Mark）：
 * 1. 扫描页面上所有可见 <canvas>/<img>，沿祖先 overflow 容器与视口逐级求交算出真实可见区 visibleRect；
 * 2. 隐藏扩展面板后截整页，在内存副本上绘制编号框（#1, #2...）发给服务端 AI 视觉分析；
 * 3. 返回待用户确认的布局提案（含最终合成预览图与网页高亮框），由老师确认后再应用。
 */
import type { PicConfig, PicStitch, ViewportRect } from '../shared/adapter-config';
import { bg, type LayoutCandidatePayload, type PageLayoutPlan } from '../shared/protocol';
import { captureAnswerPreview, captureTabWithoutPanel, isCapturingTab } from './capture';
import { isVisible, LAYOUT_OVERLAY_ID, PANEL_HOST_ID, uniqueSelector } from './dom';
import {
  computeElementVisibleRect,
  normalizePixelRect,
  type PixelRect,
  rectOverlapRatio,
  unionViewportRects,
} from './layout-geometry';

export {
  computeElementVisibleCrop,
  computeElementVisibleRect,
  intersectPixelRect,
  normalizePixelRect,
  rectOverlapRatio,
  shouldTriggerResizeRedetect,
  unionViewportRects,
} from './layout-geometry';
export type { PixelRect } from './layout-geometry';

export interface ScannedCandidate extends LayoutCandidatePayload {
  el: HTMLElement;
  selector: string;
  pixelRect: PixelRect;
  visiblePixelRect: PixelRect;
}

export interface AiLayoutProposal {
  plan: PageLayoutPlan;
  candidates: ScannedCandidate[];
  picConfig: PicConfig;
  highlightRects: ViewportRect[];
  previewDataUrl: string;
  previewCount: number;
}

const OVERLAY_ID = LAYOUT_OVERLAY_ID;
const MIN_CANDIDATE_PX = 60;
const MIN_VIEWPORT_AREA_RATIO = 0.012;
const MAX_CANDIDATES = 20;
const ANNOTATED_MAX_WIDTH = 1600;

/** 通过多点命中检测过滤被上层不透明弹窗/遮罩完全挡住的元素 */
function isExposedToUser(el: HTMLElement, vr: PixelRect): boolean {
  if (typeof document.elementsFromPoint !== 'function') return true;
  const w = vr.right - vr.left;
  const h = vr.bottom - vr.top;
  const pts: [number, number][] = [
    [vr.left + w * 0.5, vr.top + h * 0.5],
    [vr.left + w * 0.25, vr.top + h * 0.25],
    [vr.left + w * 0.75, vr.top + h * 0.25],
    [vr.left + w * 0.25, vr.top + h * 0.75],
    [vr.left + w * 0.75, vr.top + h * 0.75],
  ];
  for (const [x, y] of pts) {
    const stack = document.elementsFromPoint(x, y);
    for (const hit of stack) {
      if (hit.id === PANEL_HOST_ID || hit.id === OVERLAY_ID) continue;
      if (hit === el || el.contains(hit) || hit.contains(el)) return true;
      // 同位置透明/指针穿透叠层（如批注 canvas）不算完全遮挡
      const cs = getComputedStyle(hit);
      if (cs.pointerEvents === 'none' || Number(cs.opacity) < 0.1) continue;
      if (hit.tagName === 'CANVAS' || hit.tagName === 'SVG') continue;
      break;
    }
  }
  return false;
}

/** 扫描当前视口内所有有效候选 <canvas> 和 <img> */
export function scanLayoutCandidates(): ScannedCandidate[] {
  const vw = Math.max(1, window.innerWidth);
  const vh = Math.max(1, window.innerHeight);
  const minArea = vw * vh * MIN_VIEWPORT_AREA_RATIO;
  const host = document.getElementById(PANEL_HOST_ID);
  const raw: Omit<ScannedCandidate, 'id' | 'overlaps'>[] = [];

  for (const el of Array.from(document.querySelectorAll<HTMLElement>('canvas, img'))) {
    if (host?.contains(el)) continue;
    if (!isVisible(el)) continue;
    if (el instanceof HTMLImageElement && (!el.complete || el.naturalWidth < MIN_CANDIDATE_PX || el.naturalHeight < MIN_CANDIDATE_PX)) {
      continue;
    }
    if (el instanceof HTMLCanvasElement && (el.width < MIN_CANDIDATE_PX || el.height < MIN_CANDIDATE_PX)) {
      continue;
    }
    const { pixelRect, visiblePixelRect, clipped } = computeElementVisibleRect(el);
    if (!visiblePixelRect) continue;
    const visW = visiblePixelRect.right - visiblePixelRect.left;
    const visH = visiblePixelRect.bottom - visiblePixelRect.top;
    if (visW < MIN_CANDIDATE_PX || visH < MIN_CANDIDATE_PX || visW * visH < minArea) continue;
    if (!isExposedToUser(el, visiblePixelRect)) continue;

    raw.push({
      el,
      tag: el instanceof HTMLCanvasElement ? 'canvas' : 'img',
      selector: uniqueSelector(el),
      pixelRect,
      visiblePixelRect,
      rect: normalizePixelRect(pixelRect, vw, vh),
      visibleRect: normalizePixelRect(visiblePixelRect, vw, vh),
      clipped,
    });
  }

  // 按视觉阅读顺序排序（大致按行从上到下，同行从左到右）
  raw.sort((a, b) => {
    const dy = a.visibleRect.y - b.visibleRect.y;
    if (Math.abs(dy) > 0.04) return dy;
    return a.visibleRect.x - b.visibleRect.x;
  });

  const list: ScannedCandidate[] = raw.slice(0, MAX_CANDIDATES).map((item, idx) => ({
    ...item,
    id: idx + 1,
    overlaps: [],
  }));

  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      if (rectOverlapRatio(list[i].visibleRect, list[j].visibleRect) >= 0.5) {
        list[i].overlaps!.push(list[j].id);
        list[j].overlaps!.push(list[i].id);
      }
    }
  }
  return list;
}

const MARK_COLORS = ['#2563eb', '#dc2626', '#059669', '#d97706', '#7c3aed', '#0891b2'];

/** 在整页截屏副本上叠画候选编号框（Set-of-Mark），返回限宽 JPEG data URL */
function renderAnnotatedScreenshot(shot: HTMLImageElement, candidates: ScannedCandidate[]): string {
  const scale = Math.min(1, ANNOTATED_MAX_WIDTH / Math.max(1, shot.naturalWidth));
  const w = Math.max(1, Math.round(shot.naturalWidth * scale));
  const h = Math.max(1, Math.round(shot.naturalHeight * scale));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d')!;
  ctx.drawImage(shot, 0, 0, w, h);

  const lineW = Math.max(2, Math.round(w / 450));
  const fontSize = Math.max(16, Math.round(w / 60));
  ctx.font = `bold ${fontSize}px system-ui, -apple-system, sans-serif`;
  ctx.textBaseline = 'top';

  candidates.forEach((cand, idx) => {
    const color = MARK_COLORS[idx % MARK_COLORS.length];
    const x = Math.round(cand.visibleRect.x * w);
    const y = Math.round(cand.visibleRect.y * h);
    const bw = Math.max(4, Math.round(cand.visibleRect.w * w));
    const bh = Math.max(4, Math.round(cand.visibleRect.h * h));

    ctx.strokeStyle = color;
    ctx.lineWidth = lineW;
    ctx.strokeRect(x + lineW / 2, y + lineW / 2, Math.max(1, bw - lineW), Math.max(1, bh - lineW));

    const label = `#${cand.id} ${cand.tag}`;
    const padX = 6;
    const padY = 3;
    const tw = Math.ceil(ctx.measureText(label).width);
    const tagW = tw + padX * 2;
    const tagH = fontSize + padY * 2;
    const tagX = Math.min(w - tagW, Math.max(0, x));
    const tagY = Math.min(h - tagH, Math.max(0, y));

    ctx.fillStyle = color;
    ctx.fillRect(tagX, tagY, tagW, tagH);
    ctx.fillStyle = '#ffffff';
    ctx.fillText(label, tagX + padX, tagY + padY);
  });

  return c.toDataURL('image/jpeg', 0.85);
}

/** 根据 AI 返回的布局计划组装对应的 PicConfig 与网页高亮矩形 */
export function buildProposalPicConfig(
  plan: PageLayoutPlan,
  candidates: ScannedCandidate[],
  stitchOverride?: PicStitch,
): { picConfig: PicConfig; highlightRects: ViewportRect[] } {
  const stitch = stitchOverride ?? plan.stitch;
  if (plan.mode === 'elements' && plan.ids.length > 0) {
    const byId = new Map(candidates.map((c) => [c.id, c]));
    const picked = plan.ids.map((id) => byId.get(id)).filter((c): c is ScannedCandidate => Boolean(c));
    if (picked.length > 0) {
      const selectors = Array.from(new Set(picked.map((c) => c.selector)));
      // queryAll 把 selectors 数组视为回退优先级列表（命中第一个即返回），多元素须合并为单个 CSS 选择器列表
      const mergedSelectors = selectors.length > 1 ? [selectors.join(', ')] : selectors;
      const allCanvas = picked.every((c) => c.tag === 'canvas');
      const allImg = picked.every((c) => c.tag === 'img');
      if (stitch === 'overlay' || (!allCanvas && !allImg)) {
        const union = unionViewportRects(picked.map((c) => c.visibleRect));
        if (union) {
          return {
            picConfig: {
              selectors: allCanvas || allImg ? mergedSelectors : ['body'],
              type: allCanvas ? 'canvas' : allImg ? 'img' : 'region',
              multiple: picked.length > 1,
              stitch: 'overlay',
              rect: union,
              useVisibleCrop: true,
              autoDetectOnResize: true,
            },
            highlightRects: [union],
          };
        }
      }
      return {
        picConfig: {
          selectors: mergedSelectors,
          type: allCanvas ? 'canvas' : 'img',
          multiple: picked.length > 1,
          stitch: picked.length > 1 ? stitch : 'vertical',
          useVisibleCrop: plan.useVisibleCrop,
          autoDetectOnResize: true,
        },
        highlightRects: picked.map((c) => c.visibleRect),
      };
    }
  }

  const rect = plan.rect ?? { x: 0.1, y: 0.1, w: 0.8, h: 0.8 };
  return {
    picConfig: {
      selectors: ['body'],
      type: 'region',
      multiple: false,
      rect,
      stitch: 'vertical',
      useVisibleCrop: true,
      autoDetectOnResize: true,
    },
    highlightRects: [rect],
  };
}

/** 在网页上用不拦截点击的虚线框高亮展示 AI 识别出的答卷区域 */
export function showLayoutOverlay(rects: ViewportRect[]) {
  clearLayoutOverlay();
  if (!rects.length) return;
  const wrap = document.createElement('div');
  wrap.id = OVERLAY_ID;
  Object.assign(wrap.style, {
    position: 'fixed',
    inset: '0',
    zIndex: '2147483645',
    pointerEvents: 'none',
    visibility: isCapturingTab() ? 'hidden' : '',
  });
  rects.forEach((r, idx) => {
    const box = document.createElement('div');
    Object.assign(box.style, {
      position: 'fixed',
      left: `${(r.x * 100).toFixed(2)}vw`,
      top: `${(r.y * 100).toFixed(2)}vh`,
      width: `${(r.w * 100).toFixed(2)}vw`,
      height: `${(r.h * 100).toFixed(2)}vh`,
      border: '2px dashed #2563eb',
      background: 'rgba(37, 99, 235, 0.12)',
      boxSizing: 'border-box',
      borderRadius: '4px',
    });
    const badge = document.createElement('span');
    badge.textContent = rects.length > 1 ? `AI 答卷 #${idx + 1}` : 'AI 识别答卷区域';
    Object.assign(badge.style, {
      position: 'absolute',
      left: '4px',
      top: '4px',
      padding: '2px 6px',
      fontSize: '12px',
      fontWeight: '600',
      color: '#fff',
      background: '#2563eb',
      borderRadius: '4px',
    });
    box.append(badge);
    wrap.append(box);
  });
  document.documentElement.append(wrap);
}

export function clearLayoutOverlay() {
  document.getElementById(OVERLAY_ID)?.remove();
}

/** 扫描当前页并调用 AI 分析答案区域，生成带实际抓图预览的待确认提案 */
export async function detectPageLayoutWithAI(): Promise<AiLayoutProposal> {
  clearLayoutOverlay();
  const candidates = scanLayoutCandidates();
  const shot = await captureTabWithoutPanel();
  const annotatedImage = renderAnnotatedScreenshot(shot, candidates);
  const payload: LayoutCandidatePayload[] = candidates.map((c) => ({
    id: c.id,
    tag: c.tag,
    rect: c.rect,
    visibleRect: c.visibleRect,
    clipped: c.clipped,
    ...(c.overlaps?.length ? { overlaps: c.overlaps } : {}),
  }));

  const plan = await bg<PageLayoutPlan>({
    cmd: 'assist.detectLayout',
    image: annotatedImage,
    candidates: payload,
  });

  const { picConfig, highlightRects } = buildProposalPicConfig(plan, candidates);
  const preview = await captureAnswerPreview(picConfig, {
    stitch: picConfig.stitch === 'horizontal' ? 'horizontal' : 'vertical',
  });

  return {
    plan,
    candidates,
    picConfig,
    highlightRects,
    previewDataUrl: preview.dataUrl,
    previewCount: preview.count,
  };
}
