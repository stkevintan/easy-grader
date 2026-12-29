/**
 * 配置驱动的平台适配器：读考试/题号/满分 → 写分 → 提交 → 等待下一份答卷。
 * 图片读取在 capture.ts。
 */
import type { AdapterConfig, TextSource } from '../shared/adapter-config';
import { backgroundUrl, picElements } from './capture';
import { clickElement, isVisible, queryAll, queryOne, readText, setInputValue } from './dom';
import { computeElementVisibleCrop, computeElementVisibleRect } from './layout-geometry';

export class AdapterError extends Error {}

export interface PaperInfo {
  examTitle: string;
  questionNo: string;
  maxScore: number | null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function readSource(src: TextSource | undefined): string {
  if (!src) return '';
  if (src.fixed) return src.fixed;
  const raw = readText(queryOne(src.selectors));
  if (!raw || !src.regex) return raw;
  try {
    const m = raw.match(new RegExp(src.regex));
    return (m?.[1] ?? m?.[0] ?? raw).trim();
  } catch {
    return raw;
  }
}

export function readPaperInfo(cfg: AdapterConfig): PaperInfo {
  const max = Number(readSource(cfg.maxScore));
  return {
    examTitle: readSource(cfg.examTitle),
    questionNo: readSource(cfg.questionNo),
    maxScore: Number.isFinite(max) && max > 0 ? max : null,
  };
}

/**
 * 把图像缩到最长边 256 像素后，对全部像素做 FNV-1a 哈希。
 *
 * 不能只抽样少量像素：真实答卷大多是大片白底 + 一小段手写，
 * 固定位置的采样点很容易全部落在空白处，导致不同答卷算出相同指纹。
 * 缩放后整图参与计算，任何一处笔迹变化都会反映到哈希里；1200x1600 的图约 0.3ms。
 * 读不到像素（跨域污染）时抛错，由调用方退回其他特征。
 */
function pixelHash(
  source: CanvasImageSource,
  width: number,
  height: number,
  crop?: { sx: number; sy: number; sw: number; sh: number },
): string {
  const sx = crop ? crop.sx : 0;
  const sy = crop ? crop.sy : 0;
  const sw = crop ? crop.sw : width;
  const sh = crop ? crop.sh : height;
  if (sw < 1 || sh < 1) return 'blank#loading';
  const k = Math.min(1, 256 / Math.max(sw, sh));
  const w = Math.max(1, Math.round(sw * k));
  const h = Math.max(1, Math.round(sh * k));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;
  let hash = 0x811c9dc5;
  let first = -1;
  let uniform = true;
  let allTransparent = true;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] !== 0) allTransparent = false;
    const v = (d[i] * 3 + d[i + 1] * 5 + d[i + 2] + d[i + 3] * 7) & 0xffff;
    if (first < 0) first = v;
    else if (v !== first) uniform = false;
    hash ^= v;
    hash = Math.imul(hash, 0x01000193);
  }
  // 全透明空画布（如未绘制的批注覆盖层）与不透明纯色（被清空、还没画上答卷）区分标记，均属于 #loading 过渡状态
  if (uniform) return allTransparent ? 'transparent#loading' : 'blank#loading';
  return (hash >>> 0).toString(36);
}

/**
 * 当前答卷的指纹，用来判断“已经换到下一份”。
 * img：地址 + 像素哈希（有的平台换卷时图片地址不变）；canvas：像素哈希（读不到就用 data-eg-src）；背景图：地址。
 */
export function fingerprint(cfg: AdapterConfig): string {
  return fingerprintParts(cfg).join('|');
}

/**
 * 写分前确认真的是同一份答卷。页面重绘、图片重新加载、画布短暂清空都会让指纹变化，
 * 所以先等一会儿多读几次：真的换卷了不会变回去，仍然会被判为不一致。
 * 返回 null 表示一致；否则返回最后读到的指纹。
 */
export async function confirmUnchanged(cfg: AdapterConfig, expected: string, settleMs = 1500): Promise<string | null> {
  const deadline = Date.now() + settleMs;
  for (;;) {
    const now = fingerprint(cfg);
    if (now === expected) return null;
    if (Date.now() >= deadline) return now;
    await sleep(300);
  }
}

/** 计算元素与视口选框相交部分在源图坐标中的裁剪区域 */
function intersectCrop(
  r: DOMRect,
  vx1: number,
  vy1: number,
  vx2: number,
  vy2: number,
  srcW: number,
  srcH: number,
): { sx: number; sy: number; sw: number; sh: number } | undefined {
  if (r.width <= 0 || r.height <= 0) return undefined;
  const ix1 = Math.max(r.left, vx1);
  const iy1 = Math.max(r.top, vy1);
  const ix2 = Math.min(r.right, vx2);
  const iy2 = Math.min(r.bottom, vy2);
  if (ix2 <= ix1 || iy2 <= iy1) return undefined;
  const sx = ((ix1 - r.left) / r.width) * srcW;
  const sy = ((iy1 - r.top) / r.height) * srcH;
  const sw = ((ix2 - ix1) / r.width) * srcW;
  const sh = ((iy2 - iy1) / r.height) * srcH;
  return { sx, sy, sw, sh };
}

/** 每张答卷图各自的指纹；找不到答卷时返回空数组 */
export function fingerprintParts(cfg: AdapterConfig): string[] {
  // 网页拖拽画框模式：优先对框内可见的 canvas / img（仅相交子区域）取指纹，
  // 过滤掉持久透明的批注覆盖层，无媒体元素时再检查框内 CSS 背景图。
  if (cfg.pics.type === 'region' && cfg.pics.rect) {
    const rect = cfg.pics.rect;
    const vx1 = rect.x * window.innerWidth;
    const vy1 = rect.y * window.innerHeight;
    const vx2 = (rect.x + rect.w) * window.innerWidth;
    const vy2 = (rect.y + rect.h) * window.innerHeight;
    const intersects = (el: Element) => {
      const r = el.getBoundingClientRect();
      return r.right > vx1 && r.left < vx2 && r.bottom > vy1 && r.top < vy2;
    };
    const inside = queryAll(['canvas, img']).filter(isVisible).filter(intersects);
    if (inside.length > 0) {
      const items = inside.map((el) => {
        const r = el.getBoundingClientRect();
        if (el instanceof HTMLImageElement) {
          const src = el.currentSrc || el.src;
          if (!el.complete || !el.naturalWidth) return { fp: `${src}#loading`, blankCanvas: false };
          try {
            const crop = intersectCrop(r, vx1, vy1, vx2, vy2, el.naturalWidth, el.naturalHeight);
            return { fp: `${src}#${pixelHash(el, el.naturalWidth, el.naturalHeight, crop)}`, blankCanvas: false };
          } catch {
            return { fp: src, blankCanvas: false };
          }
        }
        const canvas = el as HTMLCanvasElement;
        const tainted = canvas.getAttribute('data-eg-src');
        if (!canvas.width || !canvas.height) return { fp: tainted ?? '', blankCanvas: false };
        try {
          const crop = intersectCrop(r, vx1, vy1, vx2, vy2, canvas.width, canvas.height);
          const hash = pixelHash(canvas, canvas.width, canvas.height, crop);
          return { fp: `${canvas.width}x${canvas.height}:${hash}`, blankCanvas: hash === 'blank#loading' || hash === 'transparent#loading' };
        } catch {
          return { fp: tainted ?? `${canvas.width}x${canvas.height}`, blankCanvas: false };
        }
      });
      // 仅在存在非空白媒体图层时忽略持久空白的批注 canvas（不忽略正在加载的 img）；
      // 若框内全是空白画布，先尝试读框内 CSS 背景图（如背景图上叠了透明批注画布），再保留过渡态等待。
      const hasSettled = items.some((x) => !isTransientFingerprint(x.fp));
      if (hasSettled) return items.filter((x) => !x.blankCanvas).map((x) => x.fp);
      if (items.every((x) => x.blankCanvas)) {
        const bgUrls = Array.from(document.querySelectorAll<HTMLElement>('*'))
          .filter((el) => el !== document.body && el !== document.documentElement && isVisible(el) && intersects(el))
          .map((el) => backgroundUrl(el))
          .filter((u): u is string => Boolean(u));
        if (bgUrls.length > 0) return bgUrls;
      }
      return items.map((x) => x.fp);
    }
    const bgUrls = Array.from(document.querySelectorAll<HTMLElement>('*'))
      .filter((el) => el !== document.body && el !== document.documentElement && isVisible(el) && intersects(el))
      .map((el) => backgroundUrl(el))
      .filter((u): u is string => Boolean(u));
    if (bgUrls.length > 0) return bgUrls;
  }
  let els: HTMLElement[];
  try {
    els = picElements(cfg.pics);
  } catch {
    return [];
  }
  const visibleCropSuffix = (target: HTMLElement): string | null => {
    if (!cfg.pics.useVisibleCrop) return '';
    const { pixelRect, visiblePixelRect } = computeElementVisibleRect(target);
    if (!visiblePixelRect) return null;
    const crop = computeElementVisibleCrop(pixelRect, visiblePixelRect);
    if (!crop) return '';
    return `@${crop.x.toFixed(2)},${crop.y.toFixed(2)},${crop.w.toFixed(2)},${crop.h.toFixed(2)}`;
  };
  const parts = els
    .map((el) => {
      if (cfg.pics.type === 'background') return backgroundUrl(el) ?? '';
      const img = el instanceof HTMLImageElement ? el : el.querySelector('img');
      if (cfg.pics.type === 'img' && img) {
        const cropTag = visibleCropSuffix(img);
        if (cropTag === null) return 'hidden#loading';
        const src = img.currentSrc || img.src;
        // 图片还在加载时尺寸为 0，先只用地址，等加载完下一轮轮询会得到完整指纹
        if (!img.complete || !img.naturalWidth) return `${src}#loading`;
        try {
          return `${src}#${pixelHash(img, img.naturalWidth, img.naturalHeight)}${cropTag}`;
        } catch {
          return `${src}${cropTag}`; // 跨域图片读不到像素，只能比地址
        }
      }
      const canvas = el instanceof HTMLCanvasElement ? el : el.querySelector('canvas');
      if (canvas) {
        const cropTag = visibleCropSuffix(canvas);
        if (cropTag === null) return 'hidden#loading';
        const tainted = canvas.getAttribute('data-eg-src');
        if (!canvas.width || !canvas.height) return tainted ?? '';
        try {
          return `${canvas.width}x${canvas.height}:${pixelHash(canvas, canvas.width, canvas.height)}${cropTag}`;
        } catch {
          return `${tainted ?? `${canvas.width}x${canvas.height}`}${cropTag}`;
        }
      }
      // region：用元素内文本 + 尺寸凑一个（区域截图的平台通常也会换文本）
      const r = el.getBoundingClientRect();
      return `${Math.round(r.width)}x${Math.round(r.height)}:${readText(el).slice(0, 200)}`;
    });
  // overlay 叠加模式下，仅忽略全透明的空白批注覆盖层，保留不透明纯白底图的 blank#loading 状态
  if (cfg.pics.stitch === 'overlay' && parts.length > 1) {
    const nonTransparent = parts.filter((p) => !p.includes('transparent#loading'));
    if (nonTransparent.length > 0) return nonTransparent;
  }
  return parts;
}

const fmt = (n: number) => (Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100));

/** 在分数按钮里找文字等于该分数的那个（兼容“6分”“6.0”“满分”这类写法） */
function findScoreButton(cfg: AdapterConfig, score: number, maxScore: number): HTMLElement | null {
  const buttons = queryAll(cfg.scoreButtons.selectors).filter(isVisible);
  const want = Number(fmt(score));
  for (const b of buttons) {
    const t = readText(b).replace(/\s/g, '');
    if (t === '满分' && want === maxScore) return b;
    const n = Number(t.replace(/分$/, ''));
    if (Number.isFinite(n) && Math.abs(n - want) < 1e-6) return b;
  }
  return null;
}

/** 返回当前页面可见的分数输入框数量（>1 表示一页多题 / 多给分框场景） */
export function scoreInputCount(cfg: AdapterConfig): number {
  if (cfg.scoreMode === 'buttons') return 1;
  return queryAll(cfg.scoreInput.selectors).filter(isVisible).length;
}

/** 当前可写的分数输入框；平台可能临时重渲染，所以每次写分都重新查。boxIndex 仅在多给分框时指定（0-based） */
function inputTarget(cfg: AdapterConfig, boxIndex?: number): HTMLInputElement | HTMLTextAreaElement {
  const inputs = queryAll(cfg.scoreInput.selectors).filter(isVisible);
  let el: HTMLElement | undefined;
  if (typeof boxIndex === 'number' && Number.isInteger(boxIndex) && boxIndex >= 0) {
    if (boxIndex >= inputs.length) {
      throw new AdapterError(`找不到第 ${boxIndex + 1} 个分数输入框（当前页共 ${inputs.length} 个）`);
    }
    el = inputs[boxIndex];
  } else {
    if (inputs.length !== 1) {
      throw new AdapterError(
        inputs.length
          ? `找到多个分数输入框（共 ${inputs.length} 个），请在面板中选择「一页多题」目标给分框，或重新点选适配`
          : '找不到分数输入框',
      );
    }
    el = inputs[0];
  }
  if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) throw new AdapterError('点选的分数框不是输入框');
  if (el.disabled || el.readOnly) throw new AdapterError('分数输入框当前不可编辑');
  return el;
}

/**
 * 写分。默认写完不 blur、不按 Enter：有些平台把这两件事当成「保存并切换下一题」，
 * 写完立刻翻页，后面读回校验读到的是下一题的空白框，误判成平台拒绝了输入。
 */
export function setScore(
  cfg: AdapterConfig,
  score: number,
  maxScore: number,
  opts: { blur?: boolean; boxIndex?: number } = {},
) {
  if (cfg.scoreMode === 'buttons') {
    const btn = findScoreButton(cfg, score, maxScore);
    if (!btn) throw new AdapterError(`打分板上找不到「${fmt(score)}」分的按钮，请手动给分`);
    clickElement(btn, cfg.scoreButtons.clickType);
    return;
  }
  setInputValue(inputTarget(cfg, opts.boxIndex), fmt(score), { blur: opts.blur ?? false, enter: false });
}

/** 当前输入框里读到的分数文本；读不到返回 null */
export function readScore(cfg: AdapterConfig, boxIndex?: number): string | null {
  const inputs = queryAll(cfg.scoreInput.selectors).filter(isVisible);
  if (typeof boxIndex === 'number' && Number.isInteger(boxIndex) && boxIndex >= 0) {
    if (boxIndex >= inputs.length) return null;
    return String((inputs[boxIndex] as HTMLInputElement).value ?? '');
  }
  if (inputs.length !== 1) return null;
  return String((inputs[0] as HTMLInputElement).value ?? '');
}

/** 把平台输入框里的文本解析成分数：允许「3.5 分」「3.50」这种写法 */
function parseScore(text: string): number {
  const m = text.replace(/[，,]/g, '').match(/-?\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : Number.NaN;
}

/**
 * 写完分后读回来校验，避免平台把输入改掉/拒绝了我们却继续提交。
 * 平台可能在自己的一套状态更新后重写输入框（受控组件、格式化、异步校验），
 * 所以这里轮询一段时间，期间只要读到期望的分数就算成功，而不是只读一次。
 */
export async function verifyScore(
  cfg: AdapterConfig,
  score: number,
  timeoutMs = 1200,
  boxIndex?: number,
): Promise<boolean> {
  if (cfg.scoreMode === 'buttons') return true;
  const want = Number(fmt(score));
  const deadline = Date.now() + timeoutMs;
  // 读到一次不算数：平台可能稍后再改写输入框，值要稳定一小段时间才算写入成功
  let matchedAt = 0;
  for (;;) {
    const text = readScore(cfg, boxIndex);
    const ok = text !== null && parseScore(text) === want;
    if (ok && !matchedAt) matchedAt = Date.now();
    if (!ok) matchedAt = 0;
    if (matchedAt && Date.now() - matchedAt >= 150) return true;
    if (Date.now() >= deadline) return false;
    await sleep(60);
  }
}

/**
 * 用更接近真实键盘输入的方式写分。
 * 有的平台只认键盘/输入法事件，直接改 value 再派发 input 时，它内部的表单状态仍是空，
 * 提交时就会提示「分数不能为空」。
 */
export async function typeScore(cfg: AdapterConfig, score: number, boxIndex?: number) {
  const el = inputTarget(cfg, boxIndex);
  const value = fmt(score);
  el.focus();
  el.select?.();
  let typed = false;
  try {
    typed = document.execCommand('insertText', false, value);
  } catch {
    typed = false;
  }
  if (!typed) {
    // execCommand 被禁用时退化为逐字符事件
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    setter?.call(el, '');
    for (const ch of value) {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: ch, bubbles: true }));
      el.dispatchEvent(new KeyboardEvent('keypress', { key: ch, bubbles: true }));
      setter?.call(el, el.value + ch);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: ch, inputType: 'insertText' }));
      el.dispatchEvent(new KeyboardEvent('keyup', { key: ch, bubbles: true }));
    }
  }
  el.dispatchEvent(new Event('change', { bubbles: true }));
  el.blur();
}

/** 平台提交时的校验提示，例如「分数不能为空」 */
const REJECT_RE = /(分数|得分|分值)不能为空/;

export function rejectText(): string | null {
  // innerText 会跳过隐藏元素；jsdom 里没有 innerText，退回 textContent
  const text = document.body ? document.body.innerText || document.body.textContent || '' : '';
  return text.match(REJECT_RE)?.[0] ?? null;
}

/** 提交后等新的校验提示出现；超时或没有变化返回 null */
export async function waitRejectChange(before: string | null, timeoutMs = 800): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await sleep(200);
    const now = rejectText();
    if (now && now !== before) return now;
    if (Date.now() >= deadline) return null;
  }
}

export async function submit(cfg: AdapterConfig) {
  if (cfg.submitDelayMs) await sleep(cfg.submitDelayMs);
  if (cfg.submit.selectors.length) {
    const btn = queryAll(cfg.submit.selectors).find(isVisible);
    if (!btn) throw new AdapterError('找不到提交按钮');
    if ((btn as HTMLButtonElement).disabled) throw new AdapterError('提交按钮当前不可点击');
    clickElement(btn, cfg.submit.clickType);
  }
  // 平台弹出的二次确认框
  if (cfg.confirm?.selectors.length) {
    for (let i = 0; i < 10; i++) {
      await sleep(150);
      const c = queryAll(cfg.confirm.selectors).find(isVisible);
      if (c) {
        c.click();
        break;
      }
    }
  }
}

/** 图片加载中、画布被清空等过渡状态，不能当作“已换卷” */
export const isTransientFingerprint = (fp: string) => !fp || fp.includes('#loading');

export type ChangeState = 'none' | 'partial' | 'full';

/**
 * 判断换卷进度：
 * - none：还没变、或有图片在加载 / 被清空（过渡状态）
 * - full：图片数量与之前一致，且每一张都和之前对应位置的那张不同
 *   （参考第三方阅卷扩展：只换了第一张、后几张还是旧的，说明还在逐张加载中）；
 *   数量变了（这份学生页数不同）则全部加载完且整体不同即算 full
 * - partial：全部加载完，但只有一部分变了。可能还在逐张加载，
 *   也可能两位学生恰好有一页完全相同（例如都是空白的第二页）
 */
export function changeState(before: string[], now: string[]): ChangeState {
  if (!now.length || now.some(isTransientFingerprint)) return 'none';
  if (now.length !== before.length) {
    if (now.every((fp) => before.includes(fp))) return 'none';
    return now.join('|') !== before.join('|') ? 'full' : 'none';
  }
  const changed = now.filter((fp, i) => fp !== before[i]).length;
  if (changed === 0) return 'none';
  return changed === now.length ? 'full' : 'partial';
}

const POLL_MS = 100;
/** partial 状态需要保持不变这么久才接受，给逐张加载的平台留出时间 */
const PARTIAL_SETTLE_MS = 2000;

export type NextOrRejectResult =
  | { kind: 'next' }
  | { kind: 'rejected'; text: string }
  | { kind: 'timeout' };

/**
 * 提交后同时监听「换卷完成」与「平台拒提提示（如分数不能为空）」：
 * - 正常提交翻页时立刻返回 next，不再先干等 waitRejectChange 超时；
 * - 未翻页且出现新的拒提提示时立刻返回 rejected。
 */
export async function waitForNextOrReject(
  cfg: AdapterConfig,
  before: string[],
  rejectBefore: string | null,
  signal?: AbortSignal,
): Promise<NextOrRejectResult> {
  const deadline = Date.now() + cfg.nextTimeoutMs;
  let candidate = '';
  let since = 0;
  while (Date.now() < deadline) {
    if (signal?.aborted) return { kind: 'timeout' };
    await sleep(POLL_MS);
    if (signal?.aborted) return { kind: 'timeout' };
    const rej = rejectText();
    if (rej && rej !== rejectBefore) return { kind: 'rejected', text: rej };
    const now = fingerprintParts(cfg);
    const state = changeState(before, now);
    if (state === 'none') {
      candidate = '';
      continue;
    }
    const joined = now.join('|');
    if (joined !== candidate) {
      candidate = joined;
      since = Date.now();
      continue;
    }
    if (state === 'full' || Date.now() - since >= PARTIAL_SETTLE_MS) return { kind: 'next' };
  }
  return { kind: 'timeout' };
}

/**
 * 轮询等待换卷完成。full 状态连续两次一致（图片已画完）即成功；
 * partial 状态需保持不变 PARTIAL_SETTLE_MS 才接受。
 * 超时返回 false（可能已经阅完，或平台需要人工操作）。
 */
export async function waitForNext(cfg: AdapterConfig, before: string[], signal?: AbortSignal): Promise<boolean> {
  const deadline = Date.now() + cfg.nextTimeoutMs;
  let candidate = '';
  let since = 0;
  while (Date.now() < deadline) {
    if (signal?.aborted) return false;
    await sleep(POLL_MS);
    const now = fingerprintParts(cfg);
    const state = changeState(before, now);
    if (state === 'none') {
      candidate = '';
      continue;
    }
    const joined = now.join('|');
    if (joined !== candidate) {
      candidate = joined;
      since = Date.now();
      continue;
    }
    if (state === 'full' || Date.now() - since >= PARTIAL_SETTLE_MS) return true;
  }
  return false;
}
