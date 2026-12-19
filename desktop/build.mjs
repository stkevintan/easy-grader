import { build } from 'esbuild';
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const root = import.meta.dirname;
const dist = resolve(root, 'dist');
const libOnly = process.argv.includes('--lib-only');

rmSync(dist, { recursive: true, force: true });
mkdirSync(resolve(dist, 'lib'), { recursive: true });

const define = {
  __SERVER_URL__: JSON.stringify('https://grader.flyfly.top'),
};

// 纯逻辑模块（零 Electron 依赖），供单元测试直接导入
await build({
  absWorkingDir: root,
  entryPoints: {
    config: 'src/config.ts',
    'bundle-updater': 'src/bundle-updater.ts',
    store: 'src/store.ts',
    'bg-handler': 'src/bg-handler.ts',
  },
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  outExtension: { '.js': '.mjs' },
  outdir: resolve(dist, 'lib'),
  define,
  logLevel: 'info',
});

if (!libOnly) {
  await build({
    absWorkingDir: root,
    entryPoints: {
      main: 'src/main.ts',
      'preload-content': 'src/preload-content.ts',
      'preload-toolbar': 'src/preload-toolbar.ts',
      'preload-login': 'src/preload-login.ts',
    },
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    outExtension: { '.js': '.cjs' },
    external: ['electron'],
    outdir: dist,
    define,
    logLevel: 'info',
  });

  copyFileSync(resolve(root, 'src/toolbar.html'), resolve(dist, 'toolbar.html'));
  copyFileSync(resolve(root, 'src/login.html'), resolve(dist, 'login.html'));
}
