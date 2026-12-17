import test from 'node:test';
import assert from 'node:assert/strict';
import esbuild from 'esbuild';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const { outputFiles } = await esbuild.build({
  entryPoints: [resolve(dir, '../src/content/image-ops.ts')],
  bundle: true,
  format: 'esm',
  write: false,
});
const ops = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`);

test('normalizeCropRect：裁剪框边界夹紧、过滤过小选区与近似全图', () => {
  assert.equal(ops.normalizeCropRect(null), null);
  assert.equal(ops.normalizeCropRect({ x: 0.1, y: 0.1, w: 0.005, h: 0.5 }), null);
  assert.equal(ops.normalizeCropRect({ x: 0.001, y: 0.001, w: 0.998, h: 0.998 }), null);

  const clamped = ops.normalizeCropRect({ x: -0.2, y: 0.25, w: 0.8, h: 0.9 });
  assert.deepEqual(clamped, { x: 0, y: 0.25, w: 0.6, h: 0.75 });
});

test('cropRectToPixels：将归一化选区映射到合法整数像素区域', () => {
  const px = ops.cropRectToPixels({ x: 0.1, y: 0.2, w: 0.5, h: 0.4 }, 1000, 800);
  assert.deepEqual(px, { sx: 100, sy: 160, sw: 500, sh: 320 });

  const edge = ops.cropRectToPixels({ x: 0.999, y: 0.999, w: 0.5, h: 0.5 }, 100, 100);
  assert.equal(edge.sx + edge.sw <= 100, true);
  assert.equal(edge.sy + edge.sh <= 100, true);
  assert.equal(edge.sw >= 1 && edge.sh >= 1, true);
});

test('enhanceHandwritingPixels：灰底扫描纸拉白且浅灰手写笔迹对比度明显增强', () => {
  // 构造 100 个像素：80% 灰底扫描纸 (195,195,195)，20% 浅灰铅笔字 (115,115,115)
  const data = new Uint8ClampedArray(100 * 4);
  for (let p = 0; p < 100; p++) {
    const v = p < 20 ? 115 : 195;
    data[p * 4] = v;
    data[p * 4 + 1] = v;
    data[p * 4 + 2] = v;
    data[p * 4 + 3] = 255;
  }
  const origDiff = 195 - 115; // 80
  ops.enhanceHandwritingPixels(data);
  const ink = data[0];
  const paper = data[25 * 4];
  assert.ok(paper >= 245, `纸底应被拉白，实际=${paper}`);
  assert.ok(paper - ink > origDiff + 40, `笔迹与纸底对比度应显著提高：原=${origDiff}，现=${paper - ink}`);
});

test('enhanceHandwritingPixels：纯白或纯黑单色图不发生异常或溢出', () => {
  const white = new Uint8ClampedArray(64 * 4).fill(255);
  ops.enhanceHandwritingPixels(white);
  assert.equal(white[0], 255);

  const black = new Uint8ClampedArray(64 * 4);
  for (let i = 3; i < black.length; i += 4) black[i] = 255;
  ops.enhanceHandwritingPixels(black);
  assert.equal(black[0], 0);

  // 极低对比度暗图（亮度 45-55）应保持原样，不拉伸放大噪声
  const lowContrast = new Uint8ClampedArray(64 * 4);
  for (let p = 0; p < 64; p++) {
    const v = p % 2 === 0 ? 45 : 55;
    lowContrast[p * 4] = v;
    lowContrast[p * 4 + 1] = v;
    lowContrast[p * 4 + 2] = v;
    lowContrast[p * 4 + 3] = 255;
  }
  ops.enhanceHandwritingPixels(lowContrast);
  assert.equal(lowContrast[0], 45);
  assert.equal(lowContrast[4], 55);
});
