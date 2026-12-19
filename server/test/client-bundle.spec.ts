import { createHash } from 'node:crypto';
import express from 'express';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { buildClientManifest, mountClientBundleRoutes } from '../src/client-bundle';

describe('client-bundle', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eg-client-bundle-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('returns null when required bundle files are missing', () => {
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ version: '0.4.5' }));
    writeFileSync(join(dir, 'insert.js'), 'console.log("insert");');
    expect(buildClientManifest(dir)).toBeNull();
  });

  it('serves manifest with sha256 hashes and only allowlisted script files', async () => {
    const insertCode = 'window.__egInsert = true;';
    const contentCode = 'window.__egContent = true;';
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ version: '0.4.6' }));
    writeFileSync(join(dir, 'insert.js'), insertCode);
    writeFileSync(join(dir, 'content.js'), contentCode);
    writeFileSync(join(dir, 'secret.txt'), 'do-not-expose');

    const app = express();
    expect(mountClientBundleRoutes(app, dir)).toBe(true);

    const manifestRes = await request(app).get('/client/manifest.json').expect(200);
    expect(manifestRes.headers['cache-control']).toBe('no-cache');
    expect(manifestRes.body.version).toBe('0.4.6');
    const expectedInsertHash = createHash('sha256').update(insertCode).digest('hex');
    const expectedContentHash = createHash('sha256').update(contentCode).digest('hex');
    expect(manifestRes.body.files['insert.js']).toEqual({
      url: '/client/insert.js',
      sha256: expectedInsertHash,
      size: Buffer.byteLength(insertCode),
    });
    expect(manifestRes.body.files['content.js']).toEqual({
      url: '/client/content.js',
      sha256: expectedContentHash,
      size: Buffer.byteLength(contentCode),
    });

    // Conditional 304 via ETag
    await request(app)
      .get('/client/manifest.json')
      .set('if-none-match', manifestRes.headers.etag)
      .expect(304);

    const insertRes = await request(app).get('/client/insert.js').expect(200);
    expect(insertRes.text).toBe(insertCode);
    expect(insertRes.headers.etag).toBe(`"${expectedInsertHash}"`);

    const contentRes = await request(app).get('/client/content.js').expect(200);
    expect(contentRes.text).toBe(contentCode);

    // Non-allowlisted files are rejected
    await request(app).get('/client/secret.txt').expect(404);
    await request(app).get('/client/background.js').expect(404);
  });
});
