import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const { outputFiles } = await build({
  stdin: { contents: "export { detectImageMime, resolveImageMime } from './src/shared/image-mime';", resolveDir: root, loader: 'ts' },
  bundle: true,
  write: false,
  format: 'esm',
});
const { detectImageMime, resolveImageMime } = await import(`data:text/javascript,${encodeURIComponent(outputFiles[0].text)}`);

test('detectImageMime 识别 PNG / JPEG / GIF / WebP / BMP 文件头', () => {
  assert.equal(detectImageMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])), 'image/png');
  assert.equal(detectImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(detectImageMime(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])), 'image/gif');
  assert.equal(
    detectImageMime(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50])),
    'image/webp',
  );
  assert.equal(detectImageMime(new Uint8Array([0x42, 0x4d, 0x00, 0x00])), 'image/bmp');
  assert.equal(detectImageMime(new TextEncoder().encode('<html>login</html>')), null);
});

test('resolveImageMime 在 OSS 返回 application/octet-stream 时按魔数放行并纠正 MIME', () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xdb]);
  assert.equal(resolveImageMime('application/octet-stream', png), 'image/png');
  assert.equal(resolveImageMime('', jpg), 'image/jpeg');
  assert.equal(resolveImageMime('image/svg+xml; charset=utf-8', new TextEncoder().encode('<svg/>')), 'image/svg+xml');
  assert.equal(resolveImageMime('text/html', new TextEncoder().encode('<html>error</html>')), null);
  assert.equal(resolveImageMime('image/png', new Uint8Array()), null);
});
