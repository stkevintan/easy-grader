import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppModule } from '../src/app.module';
import { loadConfig } from '../src/config';

const TINY_PNG =
  'data:image/png;base64,' +
  Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082' +
      '00'.repeat(64),
    'hex',
  ).toString('base64');

describe('Question config AI assist endpoints', () => {
  let app: INestApplication;
  let dir: string;
  let token: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'eg-assist-'));
    const cfg = loadConfig({
      DB_PATH: join(dir, 'app.db'),
      JWT_SECRET: 'test-secret-0123456789abcdef0123456789',
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'password123',
      MODEL_API_KEY: '',
    });
    const mod = await Test.createTestingModule({ imports: [AppModule.forRoot(cfg)] }).compile();
    app = mod.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();

    const login = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ username: 'admin', password: 'password123' })
      .expect(200);
    token = login.body.token;
  });

  afterAll(async () => {
    await app?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('assist/ocr, assist/optimize-rubric, assist/check-content work in mock mode without deducting credits', async () => {
    const before = await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('authorization', `Bearer ${token}`)
      .expect(200);

    const ocr = await request(app.getHttpServer())
      .post('/api/assist/ocr')
      .set('authorization', `Bearer ${token}`)
      .send({ image: TINY_PNG })
      .expect(200);
    expect(typeof ocr.body.text).toBe('string');
    expect(ocr.body.text.length).toBeGreaterThan(0);

    const opt = await request(app.getHttpServer())
      .post('/api/assist/optimize-rubric')
      .set('authorization', `Bearer ${token}`)
      .send({ subject: '语文', questionType: '阅读理解', maxScore: 6, rubric: '答出思念外婆得2分' })
      .expect(200);
    expect(opt.body.optimized).toContain('答出思念外婆得2分');

    const chk = await request(app.getHttpServer())
      .post('/api/assist/check-content')
      .set('authorization', `Bearer ${token}`)
      .send({ subject: '语文', questionType: '阅读理解', fieldName: '评分细则', content: '答出思念外婆得2分' })
      .expect(200);
    expect(chk.body.ok).toBe(true);

    const after = await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('authorization', `Bearer ${token}`)
      .expect(200);
    expect(after.body.credits).toBe(before.body.credits);
  });

  it('assist/ocr rejects invalid image data URL', async () => {
    await request(app.getHttpServer())
      .post('/api/assist/ocr')
      .set('authorization', `Bearer ${token}`)
      .send({ image: 'https://example.com/a.png' })
      .expect(400);
  });
});
