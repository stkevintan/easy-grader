/**
 * 读取答卷图片：img / canvas / CSS 背景图 / 区域截图 四种方式，
 * 多张时纵向拼接，最后缩放并编码成 JPEG，控制上传体积。
 */
import type { PicConfig, ViewportRect } from '../shared/adapter-config';
import { bg, type TaskImageOptions } from '../shared/protocol';
import { cropRectToPixels, normalizeCropRect } from './image-ops';
import { isVisible, LAYOUT_OVERLAY_ID, PANEL_HOST_ID, queryAll } from './dom';
import {
  computeElementVisibleCrop,
  computeElementVisibleRect,
  normalizePixelRect,
  unionViewportRects,
} from './layout-geometry';

export class CaptureError extends Error {}

const MAX_WIDTH = 1600;
const MAX_TOTAL_HEIGHT = 4000;
/** 单张图原样上传的上限，留一点余量给服务端的 MAX_IMAGE_BYTES */
const MAX_DIRECT_BYTES = 3.5 * 1024 * 1024;

/** 估算 data URL 解码后的字节数 */
function dataUrlBytes(url: string): number {
  const comma = url.indexOf(',');
  if (comma < 0) return Infinity;
  return Math.floor(((url.length - comma - 1) * 3) / 4);
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new CaptureError('答卷图片加载失败'));
    img.src = src;
  });
}

/** 画到新 canvas 上读像素；跨域且无 CORS 时抛 SecurityError */
function pixelsOf(source: CanvasImageSource, w: number, h: number): string {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  c.getContext('2d')!.drawImage(source, 0, 0);
  return c.toDataURL('image/png');
}

async function fromUrl(url: string): Promise<string> {
  if (url.startsWith('data:image/')) return url;
  if (url.startsWith('blob:')) {
    const img = await loadImage(url);
    return pixelsOf(img, img.naturalWidth, img.naturalHeight);
  }
  // 交给后台下载：不受页面 CORS 限制，也不会污染画布
  return bg<string>({ cmd: 'image.fetch', url: new URL(url, location.href).href });
}

export function backgroundUrl(el: Element): string | null {
  const m = getComputedStyle(el).backgroundImage.match(/url\(["']?(.*?)["']?\)/);
  return m ? m[1] : null;
}

let panelHideCount = 0;
let savedPanelVisibility = '';
let savedOverlayVisibility = '';

/** 是否正在执行隐藏浮窗后的整页截屏（供 showLayoutOverlay 避免在截屏期间插入可见覆盖层） */
export function isCapturingTab(): boolean {
  return panelHideCount > 0;
}

/** 截屏前临时隐藏扩展面板宿主与 AI 高亮覆盖层并在完成后恢复，避免浮窗/虚线框污染截图；支持并发引用计数与节点重建 */
export async function captureTabWithoutPanel(): Promise<HTMLImageElement> {
  const host = document.getElementById(PANEL_HOST_ID);
  const overlay = document.getElementById(LAYOUT_OVERLAY_ID);
  if (panelHideCount === 0) {
    savedPanelVisibility = host ? host.style.visibility : '';
    savedOverlayVisibility = overlay ? overlay.style.visibility : '';
  }
  panelHideCount++;
  if (host) host.style.visibility = 'hidden';
  if (overlay) overlay.style.visibility = 'hidden';
  if (host || overlay) {
    await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
  }
  // 兜底：若 rAF 期间有新 overlay 被插入，确保其在截屏前处于隐藏状态
  const curOverlay = document.getElementById(LAYOUT_OVERLAY_ID);
  if (curOverlay && curOverlay.style.visibility !== 'hidden') {
    curOverlay.style.visibility = 'hidden';
    await new Promise<void>((r) => requestAnimationFrame(() => r()));
  }
  try {
    return await loadImage(await bg<string>({ cmd: 'tab.capture' }));
  } finally {
    panelHideCount = Math.max(0, panelHideCount - 1);
    if (panelHideCount === 0) {
      const curHost = document.getElementById(PANEL_HOST_ID);
      if (curHost) curHost.style.visibility = savedPanelVisibility;
      const latestOverlay = document.getElementById(LAYOUT_OVERLAY_ID);
      if (latestOverlay) latestOverlay.style.visibility = savedOverlayVisibility;
    }
  }
}

/** 可见区截图后按元素位置裁剪 */
async function fromRegion(el: Element): Promise<string> {
  el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  await new Promise((r) => setTimeout(r, 150));
  const rect = el.getBoundingClientRect();
  const shot = await captureTabWithoutPanel();
  const scale = shot.naturalWidth / window.innerWidth;
  const sx = Math.max(0, rect.left * scale);
  const sy = Math.max(0, rect.top * scale);
  const sw = Math.min(shot.naturalWidth - sx, rect.width * scale);
  const sh = Math.min(shot.naturalHeight - sy, rect.height * scale);
  if (sw < 10 || sh < 10) throw new CaptureError('答卷区域不在可见范围内，请滚动到答卷位置后重试');
  const c = document.createElement('canvas');
  c.width = Math.round(sw);
  c.height = Math.round(sh);
  c.getContext('2d')!.drawImage(shot, sx, sy, sw, sh, 0, 0, c.width, c.height);
  return c.toDataURL('image/png');
}

/** 将图片按归一化子区域裁剪（用于仅保留元素在视口/容器内的真实可见部分） */
async function cropDataUrlByRect(dataUrl: string, rect: ViewportRect): Promise<string> {
  const img = await loadImage(dataUrl);
  const { sx, sy, sw, sh } = cropRectToPixels(rect, img.naturalWidth, img.naturalHeight);
  const c = document.createElement('canvas');
  c.width = sw;
  c.height = sh;
  const ctx = c.getContext('2d')!;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
  return c.toDataURL('image/png');
}

async function readOne(el: HTMLElement, type: PicConfig['type'], useVisibleCrop = false): Promise<string> {
  if (type === 'region') return fromRegion(el);
  let targetEl: Element = el;
  let rawDataUrl: string;
  if (type === 'background') {
    const url = backgroundUrl(el);
    if (!url) throw new CaptureError('该元素没有背景图片');
    rawDataUrl = await fromUrl(url);
  } else if (type === 'canvas') {
    const canvas = el instanceof HTMLCanvasElement ? el : el.querySelector('canvas');
    if (!canvas) throw new CaptureError('答卷区域里没有 canvas');
    targetEl = canvas;
    try {
      rawDataUrl = canvas.toDataURL('image/png');
    } catch {
      // 画布被跨域图片污染读不到像素时，直接退回可见区截图，不下载可能裁切/权限不一致的原图
      const { visiblePixelRect } = computeElementVisibleRect(canvas);
      if (useVisibleCrop && visiblePixelRect) {
        return fromViewportRect(normalizePixelRect(visiblePixelRect, window.innerWidth, window.innerHeight));
      }
      return fromRegion(canvas);
    }
  } else {
    const img = el instanceof HTMLImageElement ? el : el.querySelector('img');
    if (!img) throw new CaptureError('答卷区域里没有图片');
    targetEl = img;
    if (!img.complete || !img.naturalWidth) await new Promise((r) => img.addEventListener('load', r, { once: true }));
    const src = img.currentSrc || img.src;
    if (src.startsWith('data:image/')) {
      rawDataUrl = src;
    } else {
      try {
        rawDataUrl = pixelsOf(img, img.naturalWidth, img.naturalHeight);
      } catch {
        rawDataUrl = await fromUrl(src);
      }
    }
  }

  if (useVisibleCrop) {
    const { pixelRect, visiblePixelRect } = computeElementVisibleRect(targetEl);
    if (!visiblePixelRect) {
      throw new CaptureError('答卷元素当前不在可见区域内，请滚动至可见位置或重新识别答卷区域');
    }
    const crop = computeElementVisibleCrop(pixelRect, visiblePixelRect);
    if (crop) return cropDataUrlByRect(rawDataUrl, crop);
  }
  return rawDataUrl;
}

/** 拼接（支持纵向/横向）、先裁剪再限宽缩放、转 JPEG */
async function compose(dataUrls: string[], opts?: TaskImageOptions): Promise<string> {
  const imgs = await Promise.all(dataUrls.map(loadImage));
  const crop = normalizeCropRect(opts?.crop);
  const stitch = opts?.stitch === 'horizontal' ? 'horizontal' : 'vertical';

  // 单张原图且为服务端直接支持的格式（PNG/JPEG/WebP）、无需裁剪、尺寸和体积都在上限内时原样上传
  if (dataUrls.length === 1 && !crop && /^data:image\/(?:png|jpeg|webp);base64,/i.test(dataUrls[0])) {
    const img = imgs[0];
    if (
      img.naturalWidth <= MAX_WIDTH &&
      img.naturalHeight <= MAX_TOTAL_HEIGHT &&
      dataUrlBytes(dataUrls[0]) <= MAX_DIRECT_BYTES
    ) {
      return dataUrls[0];
    }
  }

  // 第一步：将多张图按指定方向拼成一张完整画布（不提前过度压缩，便于后续高分辨率裁剪）
  const stitchCanvas = document.createElement('canvas');
  const stitchCtx = stitchCanvas.getContext('2d')!;
  stitchCtx.imageSmoothingEnabled = true;
  stitchCtx.imageSmoothingQuality = 'high';

  if (stitch === 'horizontal' && imgs.length > 1) {
    const baseHeight = Math.min(MAX_WIDTH, Math.max(...imgs.map((i) => i.naturalHeight)));
    const widths = imgs.map((i) => (i.naturalWidth * baseHeight) / i.naturalHeight);
    const totalW = widths.reduce((a, b) => a + b, 0);
    const k = Math.min(1, MAX_TOTAL_HEIGHT / totalW);
    stitchCanvas.width = Math.max(1, Math.round(totalW * k));
    stitchCanvas.height = Math.max(1, Math.round(baseHeight * k));
    stitchCtx.fillStyle = '#fff';
    stitchCtx.fillRect(0, 0, stitchCanvas.width, stitchCanvas.height);
    let x = 0;
    imgs.forEach((img, i) => {
      const w = widths[i] * k;
      stitchCtx.drawImage(img, x, 0, w, stitchCanvas.height);
      x += w;
    });
  } else {
    const maxRawW = Math.max(...imgs.map((i) => i.naturalWidth));
    // 有裁剪框时尽量保留原始分辨率（上限 2x MAX_WIDTH），确保裁出子区域仍够清晰
    const capW = crop ? MAX_WIDTH * 2 : MAX_WIDTH;
    const baseWidth = Math.min(capW, maxRawW);
    const heights = imgs.map((i) => (i.naturalHeight * baseWidth) / i.naturalWidth);
    const totalH = heights.reduce((a, b) => a + b, 0);
    const capH = crop ? MAX_TOTAL_HEIGHT * 2 : MAX_TOTAL_HEIGHT;
    const k = Math.min(1, capH / totalH);
    stitchCanvas.width = Math.max(1, Math.round(baseWidth * k));
    stitchCanvas.height = Math.max(1, Math.round(totalH * k));
    stitchCtx.fillStyle = '#fff';
    stitchCtx.fillRect(0, 0, stitchCanvas.width, stitchCanvas.height);
    let y = 0;
    imgs.forEach((img, i) => {
      const h = heights[i] * k;
      stitchCtx.drawImage(img, 0, y, stitchCanvas.width, h);
      y += h;
    });
  }

  // 第二步：如有裁剪框，从拼接图裁出目标区域并限宽缩放至 MAX_WIDTH / MAX_TOTAL_HEIGHT
  let outCanvas = stitchCanvas;
  if (crop) {
    const { sx, sy, sw, sh } = cropRectToPixels(crop, stitchCanvas.width, stitchCanvas.height);
    const scale = Math.min(1, MAX_WIDTH / sw, MAX_TOTAL_HEIGHT / sh);
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(sw * scale));
    c.height = Math.max(1, Math.round(sh * scale));
    const ctx = c.getContext('2d')!;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(stitchCanvas, sx, sy, sw, sh, 0, 0, c.width, c.height);
    outCanvas = c;
  }

  return outCanvas.toDataURL('image/jpeg', 0.95);
}

function pickPics(cfg: PicConfig): HTMLElement[] {
  const els = queryAll(cfg.selectors).filter(isVisible);
  return cfg.multiple ? els : els.slice(0, 1);
}

/** 找不到答卷时把实际命中情况写进错误里，方便判断是选择器过期还是页面还没加载 */
function missingMessage(cfg: PicConfig): string {
  const matched = queryAll(cfg.selectors).length;
  const canvases = document.querySelectorAll('canvas').length;
  const images = document.querySelectorAll('img').length;
  return (
    `页面上找不到答卷图片（选择器 ${cfg.selectors.join(', ')} 命中 ${matched} 个元素，` +
    `页面共 ${canvases} 个 canvas、${images} 张 img），请确认答卷已加载，或重新点选适配`
  );
}

export function picElements(cfg: PicConfig): HTMLElement[] {
  const els = pickPics(cfg);
  if (!els.length) throw new CaptureError(missingMessage(cfg));
  return els;
}

/** 平台常在切卷/刷新后延迟渲染答卷，给图片一点出现的时间 */
async function waitForPics(cfg: PicConfig, timeoutMs: number): Promise<HTMLElement[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const els = pickPics(cfg);
    if (els.length) return els;
    if (Date.now() >= deadline) throw new CaptureError(missingMessage(cfg));
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** 按用户在网页上拖拽框选的视口归一化矩形直接截屏裁剪 */
async function fromViewportRect(rect: ViewportRect): Promise<string> {
  const shot = await captureTabWithoutPanel();
  const sx = Math.max(0, Math.round(rect.x * shot.naturalWidth));
  const sy = Math.max(0, Math.round(rect.y * shot.naturalHeight));
  const sw = Math.min(shot.naturalWidth - sx, Math.round(rect.w * shot.naturalWidth));
  const sh = Math.min(shot.naturalHeight - sy, Math.round(rect.h * shot.naturalHeight));
  if (sw < 10 || sh < 10) throw new CaptureError('框选范围过小，请重新在网页上画框');
  const c = document.createElement('canvas');
  c.width = sw;
  c.height = sh;
  c.getContext('2d')!.drawImage(shot, sx, sy, sw, sh, 0, 0, c.width, c.height);
  return c.toDataURL('image/png');
}

function resolveEffectiveStitch(cfg: PicConfig, opts?: Pick<TaskImageOptions, 'stitch'>): 'vertical' | 'horizontal' {
  if (opts?.stitch === 'horizontal') return 'horizontal';
  if (opts?.stitch === 'vertical') return 'vertical';
  return cfg.stitch === 'horizontal' ? 'horizontal' : 'vertical';
}

/** 计算多个同位叠加元素的真实可见区并集（用于 overlay 模式直接截所见合成图）；命中元素但均不在可见区时返回 null */
function overlayUnionRect(els: HTMLElement[], fallback?: ViewportRect): ViewportRect | null {
  if (!els.length) return fallback ?? null;
  const vw = Math.max(1, window.innerWidth);
  const vh = Math.max(1, window.innerHeight);
  const rects: ViewportRect[] = [];
  for (const el of els) {
    const { visiblePixelRect } = computeElementVisibleRect(el);
    if (visiblePixelRect) rects.push(normalizePixelRect(visiblePixelRect, vw, vh));
  }
  return unionViewportRects(rects);
}

export async function captureAnswer(cfg: PicConfig, opts?: TaskImageOptions): Promise<string> {
  if (cfg.type === 'region' && cfg.rect) {
    return compose([await fromViewportRect(cfg.rect)], opts);
  }
  const els = await waitForPics(cfg, 3000);
  if (cfg.stitch === 'overlay') {
    const union = overlayUnionRect(els, cfg.rect);
    if (!union) throw new CaptureError('答卷元素当前不在可见区域内，请滚动至可见位置或重新识别答卷区域');
    return compose([await fromViewportRect(union)], opts);
  }
  const parts: string[] = [];
  for (const el of els) parts.push(await readOne(el, cfg.type, cfg.useVisibleCrop));
  return compose(parts, { ...opts, stitch: resolveEffectiveStitch(cfg, opts) });
}

/** 抓取答卷原始未裁剪拼接图（用于预览与拖拽框选切题），支持切换纵/横拼接实时预览 */
export async function captureAnswerPreview(
  cfg: PicConfig,
  opts?: Pick<TaskImageOptions, 'stitch'>,
): Promise<{ dataUrl: string; count: number }> {
  const stitch = resolveEffectiveStitch(cfg, opts);
  if (cfg.type === 'region' && cfg.rect) {
    const dataUrl = await compose([await fromViewportRect(cfg.rect)], { stitch });
    return { dataUrl, count: 1 };
  }
  const els = await waitForPics(cfg, 3000);
  if (cfg.stitch === 'overlay') {
    const union = overlayUnionRect(els, cfg.rect);
    if (!union) throw new CaptureError('答卷元素当前不在可见区域内，请滚动至可见位置或重新识别答卷区域');
    const dataUrl = await compose([await fromViewportRect(union)], { stitch });
    return { dataUrl, count: els.length };
  }
  const parts: string[] = [];
  for (const el of els) parts.push(await readOne(el, cfg.type, cfg.useVisibleCrop));
  const dataUrl = await compose(parts, { stitch });
  return { dataUrl, count: parts.length };
}
