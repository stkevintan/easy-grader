import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BundleUpdater, parseAndValidateManifest } from '../dist/lib/bundle-updater.mjs';
import { normalizeNavigationUrl, resolveServerOrigin } from '../dist/lib/config.mjs';

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function makeMockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const key = String(url);
    calls.push({ url: key, redirect: init?.redirect });
    const handler = routes[key];
    if (!handler) {
      return new Response('Not Found', { status: 404 });
    }
    return handler();
  };
  return { fetchImpl, calls };
}

test('resolveServerOrigin pins PROD_SERVER_URL in production and allows custom/localhost only in dev', () => {
  assert.equal(resolveServerOrigin('https://grader.flyfly.top/some/path'), 'https://grader.flyfly.top');
  assert.throws(() => resolveServerOrigin('https://other.example.com'), /官方服务端/);
  assert.throws(() => resolveServerOrigin('http://grader.flyfly.top'), /官方服务端/);
  assert.throws(() => resolveServerOrigin('http://127.0.0.1:3000', false), /官方服务端/);
  assert.equal(resolveServerOrigin('http://127.0.0.1:3000', true), 'http://127.0.0.1:3000');
  assert.equal(resolveServerOrigin('http://localhost:3000', true), 'http://localhost:3000');
  assert.equal(resolveServerOrigin('https://staging.example.com', true), 'https://staging.example.com');
  assert.throws(() => resolveServerOrigin('http://evil.example.com', true), /HTTPS/);
});

test('normalizeNavigationUrl rejects non-http(s) schemes', () => {
  assert.equal(normalizeNavigationUrl('ls.xiaoxianai.cn'), 'https://ls.xiaoxianai.cn/');
  assert.equal(normalizeNavigationUrl('https://grader.flyfly.top/console/'), 'https://grader.flyfly.top/console/');
  assert.equal(normalizeNavigationUrl('file:///etc/passwd'), null);
  assert.equal(normalizeNavigationUrl('javascript:alert(1)'), null);
});

test('parseAndValidateManifest blocks cross-origin or non-/client/ script URLs', () => {
  const h = sha256('x');
  assert.throws(
    () =>
      parseAndValidateManifest(
        {
          version: '0.4.5',
          files: {
            'insert.js': { url: 'https://evil.example.com/client/insert.js', sha256: h },
            'content.js': { url: '/client/content.js', sha256: h },
          },
        },
        'https://grader.flyfly.top',
      ),
    /非同源/,
  );

  assert.throws(
    () =>
      parseAndValidateManifest(
        {
          version: '0.4.5',
          files: {
            'insert.js': { url: '/other/insert.js', sha256: h },
            'content.js': { url: '/client/content.js', sha256: h },
          },
        },
        'https://grader.flyfly.top',
      ),
    /\/client\//,
  );
});

test('BundleUpdater downloads, verifies sha256, caches, and falls back on tampering or offline', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'eg-desktop-updater-'));
  try {
    const insertV1 = 'window.__eg = "v1-insert";';
    const contentV1 = 'window.__egPanel = "v1-content";';
    const manifestV1 = {
      version: '0.4.5',
      files: {
        'insert.js': { url: '/client/insert.js', sha256: sha256(insertV1) },
        'content.js': { url: '/client/content.js', sha256: sha256(contentV1) },
      },
    };

    const mock1 = makeMockFetch({
      'https://grader.flyfly.top/client/manifest.json': () =>
        new Response(JSON.stringify(manifestV1), { status: 200 }),
      'https://grader.flyfly.top/client/insert.js': () => new Response(insertV1, { status: 200 }),
      'https://grader.flyfly.top/client/content.js': () => new Response(contentV1, { status: 200 }),
    });

    const updater1 = new BundleUpdater({ cacheDir, fetchImpl: mock1.fetchImpl });
    const res1 = await updater1.checkAndUpdate();
    assert.equal(res1.updated, true);
    assert.equal(res1.error, undefined);
    assert.equal(res1.bundle?.version, '0.4.5');
    assert.equal(res1.bundle?.insertCode, insertV1);
    assert.equal(res1.bundle?.contentCode, contentV1);
    assert.equal(mock1.calls.length, 3);
    assert.ok(mock1.calls.every((c) => c.redirect === 'error'));

    // Second check with same manifest should reuse local cache without re-downloading scripts
    const res2 = await updater1.checkAndUpdate();
    assert.equal(res2.updated, false);
    assert.equal(res2.bundle?.version, '0.4.5');
    assert.equal(mock1.calls.length, 4);

    // Tampered remote script for v0.4.6 must be rejected and fall back to cached v0.4.5
    const manifestV2 = {
      version: '0.4.6',
      files: {
        'insert.js': { url: '/client/insert.js', sha256: sha256('expected-v2') },
        'content.js': { url: '/client/content.js', sha256: sha256(contentV1) },
      },
    };
    const mockTampered = makeMockFetch({
      'https://grader.flyfly.top/client/manifest.json': () =>
        new Response(JSON.stringify(manifestV2), { status: 200 }),
      'https://grader.flyfly.top/client/insert.js': () => new Response('tampered-code', { status: 200 }),
      'https://grader.flyfly.top/client/content.js': () => new Response(contentV1, { status: 200 }),
    });
    const updaterTampered = new BundleUpdater({ cacheDir, fetchImpl: mockTampered.fetchImpl });
    const resTampered = await updaterTampered.checkAndUpdate();
    assert.equal(resTampered.updated, false);
    assert.match(resTampered.error || '', /sha256/);
    assert.equal(resTampered.bundle?.version, '0.4.5');
    assert.equal(resTampered.bundle?.insertCode, insertV1);

    // Offline failure also falls back to cached v0.4.5
    const updaterOffline = new BundleUpdater({
      cacheDir,
      fetchImpl: async () => {
        throw new Error('network down');
      },
    });
    const resOffline = await updaterOffline.checkAndUpdate();
    assert.equal(resOffline.updated, false);
    assert.match(resOffline.error || '', /network down/);
    assert.equal(resOffline.bundle?.version, '0.4.5');

    // Local cache corruption is detected and refused, then repaired on next checkAndUpdate of the same version
    writeFileSync(join(cacheDir, 'bundles', res1.bundle.bundleKey, 'insert.js'), 'corrupted');
    assert.equal(updaterOffline.loadCached(), null);
    const resRepaired = await updater1.checkAndUpdate();
    assert.equal(resRepaired.updated, true);
    assert.equal(resRepaired.bundle?.insertCode, insertV1);
    assert.equal(updater1.loadCached()?.insertCode, insertV1);
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});
