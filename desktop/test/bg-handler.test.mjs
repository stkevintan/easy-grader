import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DesktopBgHandler } from '../dist/lib/bg-handler.mjs';
import { JsonStore } from '../dist/lib/store.mjs';

test('DesktopBgHandler handles login, settings pinning, image.fetch, tab.capture, and rejects unknown cmds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eg-desktop-bg-'));
  try {
    const store = new JsonStore(join(dir, 'store.json'));
    const openedUrls = [];
    // Minimal 1x1 PNG bytes
    const pngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    );

    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u === 'https://grader.flyfly.top/api/auth/login') {
        assert.equal(init.headers['x-eg-version'], '0.4.5');
        return new Response(
          JSON.stringify({ token: 'tok-123', user: { id: 1, username: 'teacher', role: 'user', credits: 100 } }),
          { status: 200 },
        );
      }
      if (u === 'https://grader.flyfly.top/api/auth/handoff') {
        assert.equal(init.headers.authorization, 'Bearer tok-123');
        return new Response(JSON.stringify({ code: 'handoff-abc' }), { status: 200 });
      }
      if (u === 'https://img.example.com/paper.png') {
        assert.equal(init.headers.referer, 'https://ls.xiaoxianai.cn/');
        assert.equal(init.credentials, 'omit');
        return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      if (u === 'https://ls.xiaoxianai.cn/img/paper.png') {
        assert.equal(init.credentials, 'include');
        return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      if (u === 'https://img.example.com/huge.png') {
        return new Response(pngBytes, {
          status: 200,
          headers: { 'content-type': 'image/png', 'content-length': String(9 * 1024 * 1024) },
        });
      }
      return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
    };

    const handler = new DesktopBgHandler({
      serverOrigin: 'https://grader.flyfly.top',
      getClientVersion: () => '0.4.5',
      store,
      fetchImpl,
      capturePage: async () => 'data:image/png;base64,AAA=',
      getPageUrl: () => 'https://ls.xiaoxianai.cn/grade',
      openExternalUrl: (u) => {
        openedUrls.push(u);
      },
    });

    // Login stores token and returns user
    const loginRes = await handler.invoke({ cmd: 'auth.login', username: 'teacher', password: 'secret' });
    assert.equal(loginRes.ok, true);
    assert.equal(loginRes.data.user.username, 'teacher');

    // settings.set ignores attempts to override serverUrl
    const settingsRes = await handler.invoke({
      cmd: 'settings.set',
      settings: { serverUrl: 'https://evil.example.com', recentQuestionNos: ['1', ' 2 ', '1'] },
    });
    assert.equal(settingsRes.ok, true);
    assert.equal(settingsRes.data.serverUrl, 'https://grader.flyfly.top');
    assert.deepEqual(settingsRes.data.recentQuestionNos, ['1', '2']);

    // image.fetch returns data URL, uses include for same-origin and omit for cross-origin, rejects >8MB & non-http(s)
    const imgRes = await handler.invoke({ cmd: 'image.fetch', url: 'https://img.example.com/paper.png' });
    assert.equal(imgRes.ok, true);
    assert.ok(imgRes.data.startsWith('data:image/png;base64,'));

    const sameOriginImgRes = await handler.invoke({ cmd: 'image.fetch', url: 'https://ls.xiaoxianai.cn/img/paper.png' });
    assert.equal(sameOriginImgRes.ok, true);
    assert.ok(sameOriginImgRes.data.startsWith('data:image/png;base64,'));

    const hugeImgRes = await handler.invoke({ cmd: 'image.fetch', url: 'https://img.example.com/huge.png' });
    assert.equal(hugeImgRes.ok, false);
    assert.match(hugeImgRes.error, /8MB/);

    const badImgRes = await handler.invoke({ cmd: 'image.fetch', url: 'file:///etc/passwd' });
    assert.equal(badImgRes.ok, false);

    // tab.capture delegates to capturePage
    const capRes = await handler.invoke({ cmd: 'tab.capture' });
    assert.equal(capRes.ok, true);
    assert.equal(capRes.data, 'data:image/png;base64,AAA=');

    // console.open uses handoff code with `to=` query param matching console HandoffPage
    const openRes = await handler.invoke({ cmd: 'console.open', path: '/credits' });
    assert.equal(openRes.ok, true);
    assert.equal(
      openedUrls[0],
      'https://grader.flyfly.top/console/#/handoff?code=handoff-abc&to=%2Fcredits',
    );

    // Unknown command rejected
    const unknownRes = await handler.invoke({ cmd: 'shell.exec' });
    assert.equal(unknownRes.ok, false);
    assert.match(unknownRes.error, /未知命令/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
