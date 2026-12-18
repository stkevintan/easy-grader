/**
 * 点选适配向导：一步步让用户点出答卷图片、给分方式、提交按钮、考试名与题号，
 * 生成 AdapterConfig。每一步都可以跳过（考试名/题号可手填）。
 */
import type { AdapterConfig, PicType } from '../shared/adapter-config';
import { fingerprintParts, readScore, setScore, submit, typeScore, verifyScore, waitForNext } from './adapter';
import { backgroundUrl } from './capture';
import { groupSelector, isVisible, queryAll, readText, uniqueSelector } from './dom';
import { closestWhere, observeInput, pickElement, pickViewportRect } from './picker';

export const COMMON_PLATFORM_TIPS: readonly string[] = [
  '建议开启全屏或放大答卷视图，避免字迹过小影响识别',
  '如平台有「给分后自动提交」开关，建议先关闭以便人工核对',
  '若平台对 0 分有二次确认弹窗，请先检查或提前适配确认按钮',
  '建议将平台给分步长设为 1（或与题目设置中的步长保持一致）',
  '打分板/键盘双模式平台建议优先切到键盘输入框模式，更稳定',
];

export type WizardStep =
  | { kind: 'info'; text: string }
  | { kind: 'error'; text: string };

/** 判断点到的元素能当哪种答卷来源 */
export function detectPicType(el: HTMLElement): { el: HTMLElement; type: PicType } | null {
  const img = closestWhere(el, (e) => e instanceof HTMLImageElement, 2);
  if (img) return { el: img, type: 'img' };
  const canvas = closestWhere(el, (e) => e instanceof HTMLCanvasElement, 2);
  if (canvas) return { el: canvas, type: 'canvas' };
  const bgEl = closestWhere(el, (e) => !!backgroundUrl(e), 3);
  if (bgEl) return { el: bgEl, type: 'background' };
  // 再看看它里面是否只有一张大图/一块画布
  const inner = el.querySelector<HTMLElement>('img, canvas');
  if (inner) return { el: inner, type: inner instanceof HTMLImageElement ? 'img' : 'canvas' };
  return null;
}

export function emptyConfig(): AdapterConfig {
  return {
    version: 1,
    pics: { selectors: [], type: 'img', multiple: false },
    scoreMode: 'input',
    scoreInput: { selectors: [] },
    scoreButtons: { selectors: [], clickType: 'click' },
    submit: { selectors: [], clickType: 'click' },
    confirm: { selectors: [] },
    examTitle: { selectors: [] },
    questionNo: { selectors: [] },
    nextTimeoutMs: 8000,
    submitDelayMs: 300,
  };
}

/** 统计当前答卷选择器在页面上命中的可见元素数（网页画框模式固定返回 1） */
export function countMatchedPics(cfg: AdapterConfig): number {
  if (!cfg.pics.selectors.length) return 0;
  if (cfg.pics.type === 'region' && cfg.pics.rect) return 1;
  const els = queryAll(cfg.pics.selectors).filter(isVisible);
  return cfg.pics.multiple ? els.length : Math.min(1, els.length);
}

/** 第 1 步（网页画框区域截图）：让用户直接在页面上拖拽框选答卷识别范围。返回 null 表示取消 */
export async function pickPicRect(cfg: AdapterConfig): Promise<string | null> {
  const rect = await pickViewportRect('在网页上按住左键拖拽，框选要识别的答卷区域');
  if (!rect) return null;
  cfg.pics = { selectors: ['body'], type: 'region', multiple: false, rect };
  return `已框选网页识别区域（宽 ${Math.round(rect.w * 100)}% × 高 ${Math.round(rect.h * 100)}%）`;
}

/** 第 1 步：答卷图片。asRegion=true 时走网页拖拽画框区域截图；false 时点选图片/画布元素（默认合并同类多图）。返回 null 表示取消 */
export async function pickPics(cfg: AdapterConfig, asRegion: boolean): Promise<string | null> {
  if (asRegion) return pickPicRect(cfg);
  const el = await pickElement({
    hint: '点击学生答卷图片',
    resolve: (e) => detectPicType(e)?.el ?? e,
    accept: (e) => {
      const r = e.getBoundingClientRect();
      if (r.width < 80 || r.height < 40) return '这个元素太小，不像答卷';
      if (!detectPicType(e)) return '这里没有图片/画布，可改用「区域截图」直接画框';
      return true;
    },
  });
  if (!el) return null;
  const type: PicType = detectPicType(el)!.type;
  const sel = uniqueSelector(el);
  // 同一选择器去掉序号/重复 id 后如果命中多个同类元素（多页/多块答卷），用组选择器；
  // 默认开启 multiple: true，这样在单页题适配后翻到多块题（如多个 <div id="canvas">）也能全部拼齐。
  const group = groupSelector(el);
  const many = (() => {
    try {
      return document.querySelectorAll(group).length;
    } catch {
      return 1;
    }
  })();
  cfg.pics = { selectors: many > 1 ? [group] : [sel], type, multiple: true };
  return many > 1 ? `已选择答卷（${type}，检测到 ${many} 块，会自动拼接）` : `已选择答卷（${type}，已开启多块自动拼接）`;
}

/** 第 2 步（输入框模式）：让用户在平台分数框里真实输入一次；append=true 时用于一页多题分步追加给分框 */
export async function pickScoreInput(cfg: AdapterConfig, append = false): Promise<string | null> {
  const el = await observeInput();
  if (!el) return null;
  const sel = uniqueSelector(el);
  cfg.scoreMode = 'input';
  cfg.scoreButtons.selectors = [];
  if (append && cfg.scoreInput.selectors.length > 0) {
    if (cfg.scoreInput.selectors.includes(sel)) {
      return `该给分框已记录过（当前共 ${cfg.scoreInput.selectors.length} 个给分框）`;
    }
    cfg.scoreInput.selectors = [...cfg.scoreInput.selectors, sel];
    return `已追加第 ${cfg.scoreInput.selectors.length} 个给分框：${sel}`;
  }
  cfg.scoreInput.selectors = [sel];
  return `已记录分数输入框：${sel}`;
}

/** 校验打分板按钮组：提取可见分值并检测重复或数量不足 */
export function inspectScoreButtons(selector: string): { count: number; labels: string[]; duplicates: string[] } {
  const els = queryAll([selector]).filter(isVisible);
  const labels: string[] = [];
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const b of els) {
    const t = readText(b).replace(/\s/g, '');
    if (!t) continue;
    if (seen.has(t)) duplicates.add(t);
    else seen.add(t);
    labels.push(t);
  }
  return { count: els.length, labels, duplicates: [...duplicates] };
}

/** 第 2 步（打分板模式）：点任意一个分数按钮，生成能命中整组按钮的选择器并校验重复/数量 */
export async function pickScoreButtons(cfg: AdapterConfig): Promise<string | null> {
  const el = await pickElement({
    hint: '点击打分板上的任意一个分数按钮（不会真的给分）',
    resolve: (e) => closestWhere(e, (n) => n.tagName === 'BUTTON' || n.getAttribute('role') === 'button' || /\d/.test(readText(n)), 3) ?? e,
    accept: (e) => (/^\s*(\d+(\.\d+)?\s*分?|满分)\s*$/.test(readText(e)) ? true : '请点击写着分数的按钮'),
  });
  if (!el) return null;
  const sel = groupSelector(el);
  const info = inspectScoreButtons(sel);
  cfg.scoreMode = 'buttons';
  cfg.scoreButtons.selectors = [sel];
  cfg.scoreInput.selectors = [];
  const preview = info.labels.slice(0, 12).join(', ') + (info.labels.length > 12 ? '…' : '');
  const warns: string[] = [];
  if (info.count < 2) warns.push('仅命中 1 个按钮，可能未识别整组');
  if (info.duplicates.length > 0) warns.push(`存在重复分值：${info.duplicates.join(', ')}`);
  return `已记录打分板（${info.count} 个按钮${preview ? `：${preview}` : ''}）${warns.length ? `；注意：${warns.join('；')}` : ''}`;
}

/**
 * 最终真实给分与跳转测试：在当前页面执行一次真实写分、校验、提交并观察答卷是否切换到下一份。
 * 返回每一步结果明细，方便适配向导确认整条链路打通。
 */
export async function testScoreAndJump(
  cfg: AdapterConfig,
  score: number,
  maxScore = Math.max(10, score),
  waitMs = 4000,
): Promise<{ ok: boolean; steps: string[] }> {
  const steps: string[] = [];
  const before = fingerprintParts(cfg);
  const boxIndex = cfg.scoreMode === 'input' && queryAll(cfg.scoreInput.selectors).filter(isVisible).length > 1 ? 0 : undefined;

  setScore(cfg, score, maxScore, { boxIndex });
  steps.push(`1. 已尝试写入测试分 ${score}`);

  if (cfg.scoreMode === 'input') {
    const ok1 = await verifyScore(cfg, score, 800, boxIndex);
    if (ok1) {
      steps.push('2. 分数框读回一致');
    } else {
      await typeScore(cfg, score, boxIndex);
      const ok2 = await verifyScore(cfg, score, 1200, boxIndex);
      if (!ok2) {
        steps.push(`2. 分数框读回不一致（当前显示「${readScore(cfg, boxIndex) ?? '空'}」）`);
        return { ok: false, steps };
      }
      steps.push('2. 键盘输入重试后分数框读回一致');
    }
  } else {
    steps.push('2. 打分板按钮已点击');
  }

  if (cfg.submit.selectors.length > 0) {
    await submit(cfg);
    steps.push('3. 已点击提交按钮');
  } else {
    steps.push('3. 未配置提交按钮（按平台给分后自动提交等待翻页）');
  }

  const moved = await waitForNext({ ...cfg, nextTimeoutMs: waitMs }, before);
  if (moved) {
    steps.push('4. 检测到答卷已切换到下一份，适配链路全部通畅！');
    return { ok: true, steps };
  }
  steps.push('4. 等待答卷切换超时（若本页是最后一份或需手动确认弹窗，请结合页面实际情况核对）');
  return { ok: false, steps };
}

/** 第 3 步：提交按钮（可跳过：平台给分后自动提交） */
export async function pickSubmit(cfg: AdapterConfig): Promise<string | null> {
  const el = await pickElement({
    hint: '点击平台的「提交 / 下一份」按钮（不会真的提交）',
    resolve: (e) => closestWhere(e, (n) => n.tagName === 'BUTTON' || n.tagName === 'A' || n.getAttribute('role') === 'button', 4) ?? e,
  });
  if (!el) return null;
  cfg.submit.selectors = [uniqueSelector(el)];
  return `已记录提交按钮：「${readText(el).slice(0, 20)}」`;
}

/** 第 4 步：考试名 / 题号 / 满分（点选页面文字，或手填） */
export async function pickText(cfg: AdapterConfig, field: 'examTitle' | 'questionNo' | 'maxScore'): Promise<string | null> {
  const labels = { examTitle: '考试名称', questionNo: '题号', maxScore: '满分' };
  const el = await pickElement({
    hint: `点击页面上显示「${labels[field]}」的文字`,
    accept: (e) => (readText(e) ? (readText(e).length > 120 ? '这段文字太长，请点更具体的位置' : true) : '这里没有文字'),
  });
  if (!el) return null;
  const text = readText(el);
  const regex = field === 'maxScore' || (field === 'questionNo' && /\d/.test(text) && text.length > 6) ? '(\\d+(?:\\.\\d+)?)' : undefined;
  cfg[field] = { selectors: [uniqueSelector(el)], ...(regex ? { regex } : {}) };
  return `已记录${labels[field]}：${text.slice(0, 40)}`;
}
