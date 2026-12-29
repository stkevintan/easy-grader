import test from 'node:test';
import assert from 'node:assert/strict';
import esbuild from 'esbuild';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { JSDOM } from 'jsdom';

const dir = dirname(fileURLToPath(import.meta.url));
async function loadModule(relPath) {
  const { outputFiles } = await esbuild.build({
    entryPoints: [resolve(dir, relPath)],
    bundle: true,
    format: 'esm',
    define: { __SERVER_URL__: '"http://localhost:3000"' },
    write: false,
  });
  return import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`);
}

const geo = await loadModule('../src/content/layout-geometry.ts');
const detect = await loadModule('../src/content/layout-detect.ts');
const domMod = await loadModule('../src/content/dom.ts');

test('intersectPixelRect & unionViewportRects：矩形交集与并集计算准确', () => {
  const inter = geo.intersectPixelRect(
    { left: 100, top: 100, right: 500, bottom: 400 },
    { left: 200, top: 150, right: 700, bottom: 350 },
  );
  assert.deepEqual(inter, { left: 200, top: 150, right: 500, bottom: 350 });

  assert.equal(
    geo.intersectPixelRect({ left: 0, top: 0, right: 50, bottom: 50 }, { left: 60, top: 60, right: 110, bottom: 110 }),
    null,
  );

  const uni = geo.unionViewportRects([
    { x: 0.1, y: 0.2, w: 0.3, h: 0.3 },
    { x: 0.3, y: 0.4, w: 0.4, h: 0.4 },
  ]);
  assert.ok(uni);
  assert.ok(Math.abs(uni.x - 0.1) < 1e-6);
  assert.ok(Math.abs(uni.y - 0.2) < 1e-6);
  assert.ok(Math.abs(uni.w - 0.6) < 1e-6);
  assert.ok(Math.abs(uni.h - 0.6) < 1e-6);
});

test('computeElementVisibleCrop：被容器裁剪时计算相对裁剪框，全可见返回 null', () => {
  const full = geo.computeElementVisibleCrop(
    { left: 100, top: 100, right: 500, bottom: 400 },
    { left: 100, top: 100, right: 500, bottom: 400 },
  );
  assert.equal(full, null);

  const clipped = geo.computeElementVisibleCrop(
    { left: 100, top: 100, right: 500, bottom: 500 },
    { left: 100, top: 200, right: 500, bottom: 400 },
  );
  assert.deepEqual(clipped, { x: 0, y: 0.25, w: 1, h: 0.5 });

  // 超长 canvas 在较矮容器里露出小比例（如 2.5%）仍应保留真实裁切框，不能退回全图 null
  const narrow = geo.computeElementVisibleCrop(
    { left: 0, top: 0, right: 1000, bottom: 4000 },
    { left: 0, top: 200, right: 1000, bottom: 300 },
  );
  assert.deepEqual(narrow, { x: 0, y: 0.05, w: 1, h: 0.025 });
});

test('shouldTriggerResizeRedetect：低于阈值不触发，达到阈值触发', () => {
  assert.equal(geo.shouldTriggerResizeRedetect({ w: 1280, h: 800 }, { w: 1290, h: 805 }, 24), false);
  assert.equal(geo.shouldTriggerResizeRedetect({ w: 1280, h: 800 }, { w: 1320, h: 800 }, 24), true);
  assert.equal(geo.shouldTriggerResizeRedetect({ w: 1280, h: 800 }, { w: 1280, h: 760 }, 24), true);
});

test('buildProposalPicConfig：多 canvas 上下/左右/重叠与单图裁剪配置生成正确', () => {
  const candidates = [
    {
      id: 1,
      tag: 'canvas',
      selector: '#sheet-top',
      el: {},
      rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.35 },
      visibleRect: { x: 0.1, y: 0.1, w: 0.8, h: 0.35 },
      clipped: false,
      visibleRatio: 1,
      overlapsWith: [],
      width: 800,
      height: 350,
    },
    {
      id: 2,
      tag: 'canvas',
      selector: '#sheet-bottom',
      el: {},
      rect: { x: 0.1, y: 0.46, w: 0.8, h: 0.4 },
      visibleRect: { x: 0.1, y: 0.46, w: 0.8, h: 0.3 },
      clipped: true,
      visibleRatio: 0.75,
      overlapsWith: [],
      width: 800,
      height: 400,
    },
  ];

  const multiVertical = detect.buildProposalPicConfig(
    {
      mode: 'elements',
      ids: [1, 2],
      stitch: 'vertical',
      useVisibleCrop: true,
      reason: '两张上下拼接的答卷 canvas',
    },
    candidates,
  );
  assert.equal(multiVertical.picConfig.type, 'canvas');
  assert.equal(multiVertical.picConfig.multiple, true);
  assert.equal(multiVertical.picConfig.stitch, 'vertical');
  assert.equal(multiVertical.picConfig.useVisibleCrop, true);
  assert.equal(multiVertical.picConfig.autoDetectOnResize, true);
  assert.deepEqual(multiVertical.picConfig.selectors, ['#sheet-top, #sheet-bottom']);

  // 验证 queryAll 真正命中全部选中的多 canvas 元素（不会被回退语义截断为只剩第一个）
  const dom = new JSDOM('<div><canvas id="sheet-top"></canvas><canvas id="sheet-bottom"></canvas></div>');
  const matched = domMod.queryAll(multiVertical.picConfig.selectors, dom.window.document);
  assert.deepEqual(matched.map((e) => e.id), ['sheet-top', 'sheet-bottom']);

  // 用户在确认卡片切换为左右拼接
  const overrideHoriz = detect.buildProposalPicConfig(
    {
      mode: 'elements',
      ids: [1, 2],
      stitch: 'vertical',
      useVisibleCrop: false,
      reason: '两张 canvas',
    },
    candidates,
    'horizontal',
  );
  assert.equal(overrideHoriz.picConfig.stitch, 'horizontal');

  // 重叠合成走 overlay + union rect
  const overlayPlan = detect.buildProposalPicConfig(
    {
      mode: 'elements',
      ids: [1, 2],
      stitch: 'overlay',
      useVisibleCrop: true,
      reason: '底图与批注层重叠',
    },
    candidates,
  );
  assert.equal(overlayPlan.picConfig.stitch, 'overlay');
  assert.ok(overlayPlan.picConfig.rect);

  // 无有效候选或明确指定 region 时走截屏区域
  const regionFallback = detect.buildProposalPicConfig(
    {
      mode: 'region',
      ids: [],
      stitch: 'vertical',
      useVisibleCrop: true,
      rect: { x: 0.15, y: 0.2, w: 0.6, h: 0.5 },
      reason: '直接截取整页中的答卷区域',
    },
    candidates,
  );
  assert.equal(regionFallback.picConfig.type, 'region');
  assert.deepEqual(regionFallback.picConfig.rect, { x: 0.15, y: 0.2, w: 0.6, h: 0.5 });
  assert.equal(regionFallback.picConfig.autoDetectOnResize, true);
});
