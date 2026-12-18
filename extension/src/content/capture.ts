/**
 * 读取答卷图片：img / canvas / CSS 背景图 / 区域截图 四种方式，
 * 多张时纵向拼接，最后缩放并编码成 JPEG，控制上传体积。
 */
import type { PicConfig, ViewportRect } from '../shared/adapter-config';
import { bg, type TaskImageOptions } from '../shared/protocol';
import { cropRectToPixels, enhanceHandwritingPixels, normalizeCropRect } from './image-ops';
import { isVisible, PANEL_HOST_ID, queryAll } from './dom';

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

/** 截屏前临时隐藏扩展面板宿主并在完成后恢复，避免浮窗遮挡答卷笔迹 */
async function captureTabWithoutPanel(): Promise<HTMLImageElement> {
  const host = document.getElementById(PANEL_HOST_ID);
  const prev = host?.style.visibility;
  if (host) {
    host.style.visibility = 'hidden';
    await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
  }
  try {
    return await loadImage(await bg<string>({ cmd: 'tab.capture' }));
  } finally {
    if (host) host.style.visibility = prev ?? '';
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

async function readOne(el: HTMLElement, type: PicConfig['type']): Promise<string> {
  if (type === 'region') return fromRegion(el);
  if (type === 'background') {
    const url = backgroundUrl(el);
    if (!url) throw new CaptureError('该元素没有背景图片');
    return fromUrl(url);
  }
  if (type === 'canvas') {
    const canvas = el instanceof HTMLCanvasElement ? el : el.querySelector('canvas');
    if (!canvas) throw new CaptureError('答卷区域里没有 canvas');
    // insert.ts 记录的原始图片地址通常比画到面板上的 canvas 分辨率高，优先用原图
    const src = canvas.getAttribute('data-eg-src');
    if (src) {
      try {
        return await fromUrl(src);
      } catch (e) {
        console.warn('[EasyGrader] 原图下载失败，回退到 canvas', e);
      }
    }
    try {
      return canvas.toDataURL('image/png');
    } catch {
      // 画布被跨域图片污染且原图下载已失败（或无原图地址）：直接退回可见区截图
      return fromRegion(canvas);
    }
  }
  const img = el instanceof HTMLImageElement ? el : el.querySelector('img');
  if (!img) throw new CaptureError('答卷区域里没有图片');
  if (!img.complete || !img.naturalWidth) await new Promise((r) => img.addEventListener('load', r, { once: true }));
  const src = img.currentSrc || img.src;
  if (src.startsWith('data:image/')) return src;
  try {
    return pixelsOf(img, img.naturalWidth, img.naturalHeight);
  } catch {
    return fromUrl(src);
  }
}

/** 拼接（支持纵向/横向）、先裁剪再限宽缩放、可选手写字迹去灰增强、转 JPEG */
async function compose(dataUrls: string[], opts?: TaskImageOptions): Promise<string> {
  const imgs = await Promise.all(dataUrls.map(loadImage));
  const crop = normalizeCropRect(opts?.crop);
  const stitch = opts?.stitch === 'horizontal' ? 'horizontal' : 'vertical';
  const enhance = Boolean(opts?.enhance);

  // 单张原图且为服务端直接支持的格式（PNG/JPEG/WebP）、无需裁剪/增强、尺寸和体积都在上限内时原样上传
  if (dataUrls.length === 1 && !crop && !enhance && /^data:image\/(?:png|jpeg|webp);base64,/i.test(dataUrls[0])) {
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

  // 第三步：可选手写字迹去灰与对比度增强
  if (enhance) {
    const outCtx = outCanvas.getContext('2d')!;
    const imgData = outCtx.getImageData(0, 0, outCanvas.width, outCanvas.height);
    enhanceHandwritingPixels(imgData.data);
    outCtx.putImageData(imgData, 0, 0);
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

export async function captureAnswer(cfg: PicConfig, opts?: TaskImageOptions): Promise<string> {
  if (cfg.type === 'region' && cfg.rect) {
    return compose([await fromViewportRect(cfg.rect)], opts);
  }
  const parts: string[] = [];
  for (const el of await waitForPics(cfg, 3000)) parts.push(await readOne(el, cfg.type));
  return compose(parts, opts);
}

/** 抓取答卷原始未裁剪拼接图（用于预览与拖拽框选切题），支持切换纵/横拼接和字迹增强实时预览 */
export async function captureAnswerPreview(
  cfg: PicConfig,
  opts?: Pick<TaskImageOptions, 'stitch' | 'enhance'>,
): Promise<{ dataUrl: string; count: number }> {
  if (cfg.type === 'region' && cfg.rect) {
    const dataUrl = await compose([await fromViewportRect(cfg.rect)], { stitch: opts?.stitch, enhance: opts?.enhance });
    return { dataUrl, count: 1 };
  }
  const parts: string[] = [];
  for (const el of await waitForPics(cfg, 3000)) parts.push(await readOne(el, cfg.type));
  const dataUrl = await compose(parts, { stitch: opts?.stitch, enhance: opts?.enhance });
  return { dataUrl, count: parts.length };
}
