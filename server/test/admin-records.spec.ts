import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { Repository } from 'typeorm';
import { AppModule } from '../src/app.module';
import { loadConfig } from '../src/config';
import { GradingTask, JudgeRecord, User } from '../src/entities';

describe('Admin records: original image, filters, and multi-column sort', () => {
  let app: INestApplication;
  let dir: string;
  let traceDir: string;
  let adminToken: string;
  let userToken: string;
  let recWithImageId: number;
  let recWithoutImageId: number;

  const PNG_BYTES = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
    'hex',
  );

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'eg-admin-records-'));
    traceDir = join(dir, 'traces');
    const cfg = loadConfig({
      DB_PATH: join(dir, 'app.db'),
      TRACE_DIR: traceDir,
      SAVE_TRACES: 'false',
      JWT_SECRET: 'test-secret-0123456789abcdef0123456789',
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'password123',
      MODEL_API_KEY: '',
    });
    const mod = await Test.createTestingModule({ imports: [AppModule.forRoot(cfg)] }).compile();
    app = mod.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();

    const adminLogin = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ username: 'admin', password: 'password123' })
      .expect(200);
    adminToken = adminLogin.body.token;

    await request(app.getHttpServer())
      .post('/api/admin/users')
      .set('authorization', `Bearer ${adminToken}`)
      .send({ username: 'teacher1', password: 'password123', role: 'user', credits: 10 })
      .expect(201);
    const userLogin = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ username: 'teacher1', password: 'password123' })
      .expect(200);
    userToken = userLogin.body.token;

    const users = mod.get<Repository<User>>(getRepositoryToken(User));
    const tasks = mod.get<Repository<GradingTask>>(getRepositoryToken(GradingTask));
    const records = mod.get<Repository<JudgeRecord>>(getRepositoryToken(JudgeRecord));
    const admin = (await users.findOneBy({ username: 'admin' }))!;
    const teacher = (await users.findOneBy({ username: 'teacher1' }))!;

    const t1 = await tasks.save(tasks.create({
      userId: teacher.id,
      platformHost: 'a.example',
      examTitle: '期中语文',
      questionNo: '2',
      subject: '语文',
      questionType: '简答',
      maxScore: 6,
      scoreStep: 1,
      questionText: 'q2',
      referenceAnswer: '',
      rubric: '',
    }));
    const t2 = await tasks.save(tasks.create({
      userId: teacher.id,
      platformHost: 'a.example',
      examTitle: '期中语文',
      questionNo: '10',
      subject: '语文',
      questionType: '简答',
      maxScore: 6,
      scoreStep: 1,
      questionText: 'q10',
      referenceAnswer: '',
      rubric: '',
    }));
    const t3 = await tasks.save(tasks.create({
      userId: admin.id,
      platformHost: 'b.example',
      examTitle: '期末数学',
      questionNo: '1',
      subject: '数学',
      questionType: '计算',
      maxScore: 10,
      scoreStep: 1,
      questionText: 'q1',
      referenceAnswer: '',
      rubric: '',
    }));

    const sha1 = 'a'.repeat(64);
    const sha2 = 'b'.repeat(64);
    const sha3 = 'c'.repeat(64);
    const sha4 = 'd'.repeat(64);

    const r1 = await records.save(records.create({
      gradingId: 'gid-001',
      userId: teacher.id,
      taskId: t1.id,
      imageSha256: sha1,
      status: 'done',
      aiScore: 4,
      finalScore: 6,
      confidence: 0.91,
      autoSubmitted: true,
      latencyMs: 1200,
    }));
    const r2 = await records.save(records.create({
      gradingId: 'gid-002',
      userId: teacher.id,
      taskId: t2.id,
      imageSha256: sha2,
      status: 'done',
      aiScore: 5,
      finalScore: 5,
      confidence: 0.85,
      autoSubmitted: false,
      latencyMs: 2500,
    }));
    await records.save(records.create({
      gradingId: 'gid-003',
      userId: admin.id,
      taskId: t3.id,
      imageSha256: sha3,
      status: 'failed',
      aiScore: null,
      finalScore: null,
      confidence: null,
      autoSubmitted: false,
      latencyMs: 800,
      error: 'timeout',
    }));
    await records.save(records.create({
      gradingId: 'gid-004',
      userId: teacher.id,
      taskId: t1.id,
      imageSha256: sha4,
      status: 'done',
      aiScore: 2,
      finalScore: 5,
      confidence: 0.72,
      autoSubmitted: true,
      latencyMs: 900,
    }));

    recWithImageId = r1.id;
    recWithoutImageId = r2.id;

    // 模拟历史已落盘的 trace 原图（即使当前 SAVE_TRACES=false 也能展示）
    const { mkdirSync } = await import('node:fs');
    mkdirSync(traceDir, { recursive: true });
    writeFileSync(join(traceDir, `${r1.id}-${sha1.slice(0, 12)}.png`), PNG_BYTES);
  });

  afterAll(async () => {
    await app?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('returns hasImage, autoSubmitted and streams original image only to admin', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/admin/records')
      .set('authorization', `Bearer ${adminToken}`)
      .expect(200);

    const byId = new Map<number, any>(res.body.items.map((r: any) => [r.id, r]));
    expect(byId.get(recWithImageId).hasImage).toBe(true);
    expect(byId.get(recWithImageId).autoSubmitted).toBe(true);
    expect(byId.get(recWithoutImageId).hasImage).toBe(false);
    expect(byId.get(recWithoutImageId).autoSubmitted).toBe(false);

    // 管理员可以下载原图，且字节完全一致、禁止浏览器跨会话缓存
    const imgRes = await request(app.getHttpServer())
      .get(`/api/admin/records/${recWithImageId}/image`)
      .set('authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(imgRes.headers['content-type']).toContain('image/png');
    expect(imgRes.headers['cache-control']).toBe('no-store');
    expect(Buffer.compare(imgRes.body, PNG_BYTES)).toBe(0);

    // 无原图记录返回 404
    await request(app.getHttpServer())
      .get(`/api/admin/records/${recWithoutImageId}/image`)
      .set('authorization', `Bearer ${adminToken}`)
      .expect(404);

    // 非管理员拒绝访问
    await request(app.getHttpServer())
      .get(`/api/admin/records/${recWithImageId}/image`)
      .set('authorization', `Bearer ${userToken}`)
      .expect(403);
  });

  it('provides filter options and filters by examTitle, questionNo, status, autoSubmitted', async () => {
    const allFilters = await request(app.getHttpServer())
      .get('/api/admin/records/filters')
      .set('authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(allFilters.body.examTitles).toEqual(['期中语文', '期末数学']);
    // 题号自然数序：1 < 2 < 10
    expect(allFilters.body.questionNos).toEqual(['1', '2', '10']);

    const examFilters = await request(app.getHttpServer())
      .get('/api/admin/records/filters')
      .query({ examTitle: '期中语文' })
      .set('authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(examFilters.body.questionNos).toEqual(['2', '10']);

    const filtered = await request(app.getHttpServer())
      .get('/api/admin/records')
      .query({ examTitle: '期中语文', questionNo: '2', status: 'done', autoSubmitted: 'true' })
      .set('authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(filtered.body.total).toBe(2);
    expect(filtered.body.items.every((r: any) => r.examTitle === '期中语文' && r.questionNo === '2' && r.autoSubmitted)).toBe(true);

    const failedOnly = await request(app.getHttpServer())
      .get('/api/admin/records')
      .query({ status: 'failed' })
      .set('authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(failedOnly.body.total).toBe(1);
    expect(failedOnly.body.items[0].examTitle).toBe('期末数学');
  });

  it('supports multi-column sort (including natural questionNo and scoreDiff) and rejects invalid sort', async () => {
    const byExamAndQ = await request(app.getHttpServer())
      .get('/api/admin/records')
      .query({ sort: 'examTitle:asc,questionNo:asc,aiScore:asc' })
      .set('authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(byExamAndQ.body.items.map((r: any) => `${r.examTitle}#${r.questionNo}:${r.aiScore}`)).toEqual([
      '期中语文#2:2',
      '期中语文#2:4',
      '期中语文#10:5',
      '期末数学#1:null',
    ]);

    const byAutoAndDiff = await request(app.getHttpServer())
      .get('/api/admin/records')
      .query({ sort: 'autoSubmitted:desc,scoreDiff:desc' })
      .set('authorization', `Bearer ${adminToken}`)
      .expect(200);
    // 自动提交的两条里，改分差 3 (2->5) 排在 2 (4->6) 前面
    expect(byAutoAndDiff.body.items.slice(0, 2).map((r: any) => r.aiScore)).toEqual([2, 4]);

    await request(app.getHttpServer())
      .get('/api/admin/records')
      .query({ sort: 'badField:asc' })
      .set('authorization', `Bearer ${adminToken}`)
      .expect(400);

    await request(app.getHttpServer())
      .get('/api/admin/records')
      .query({ sort: 'toString:asc' })
      .set('authorization', `Bearer ${adminToken}`)
      .expect(400);

    await request(app.getHttpServer())
      .get('/api/admin/records')
      .query({ sort: 'id:asc,createdAt:desc,username:asc,examTitle:asc,questionNo:asc,status:asc' })
      .set('authorization', `Bearer ${adminToken}`)
      .expect(400);
  });

  it('unifies /api/records with role-scoped visibility, filters, detail hasImage, and image streaming', async () => {
    // 管理员通过统一 /api/records 能看到全部记录与 users 筛选项
    const adminFilters = await request(app.getHttpServer())
      .get('/api/records/filters')
      .set('authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(adminFilters.body.users?.length).toBeGreaterThanOrEqual(1);

    const adminList = await request(app.getHttpServer())
      .get('/api/records')
      .query({ examTitle: '期中语文', sort: 'questionNo:asc,aiScore:asc' })
      .set('authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(adminList.body.total).toBe(3);
    const recWithImg = adminList.body.items.find((r: any) => r.id === recWithImageId);
    expect(recWithImg).toBeDefined();
    expect(recWithImg.hasImage).toBe(true);

    // 管理员能查看他人记录的详情与原图
    const adminDetail = await request(app.getHttpServer())
      .get(`/api/records/${recWithImg.gradingId}`)
      .set('authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(adminDetail.body.hasImage).toBe(true);
    expect(adminDetail.body.username).toBe('teacher1');

    const adminImg = await request(app.getHttpServer())
      .get(`/api/records/${recWithImageId}/image`)
      .set('authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(adminImg.headers['cache-control']).toBe('no-store');
    expect(Buffer.compare(adminImg.body, PNG_BYTES)).toBe(0);

    // 本人也能通过 /api/records/:id/image 查看自己记录的原图
    const ownerImg = await request(app.getHttpServer())
      .get(`/api/records/${recWithImageId}/image`)
      .set('authorization', `Bearer ${userToken}`)
      .expect(200);
    expect(Buffer.compare(ownerImg.body, PNG_BYTES)).toBe(0);

    // 另一名普通教师看不到 teacher1 的记录、详情和原图（即使显式传 userId）
    await request(app.getHttpServer())
      .post('/api/admin/users')
      .set('authorization', `Bearer ${adminToken}`)
      .send({ username: 'teacher2', password: 'password123', role: 'user', credits: 10 })
      .expect(201);
    const otherLogin = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ username: 'teacher2', password: 'password123' })
      .expect(200);
    const otherToken = otherLogin.body.token as string;

    const otherList = await request(app.getHttpServer())
      .get('/api/records')
      .query({ userId: 2 })
      .set('authorization', `Bearer ${otherToken}`)
      .expect(200);
    expect(otherList.body.total).toBe(0);

    await request(app.getHttpServer())
      .get(`/api/records/${recWithImageId}/image`)
      .set('authorization', `Bearer ${otherToken}`)
      .expect(404);

    await request(app.getHttpServer())
      .get(`/api/records/${recWithImg.gradingId}`)
      .set('authorization', `Bearer ${otherToken}`)
      .expect(404);
  });
});
