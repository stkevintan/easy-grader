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
