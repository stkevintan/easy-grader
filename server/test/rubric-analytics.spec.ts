import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppModule } from '../src/app.module';
import { loadConfig } from '../src/config';
import { canGivePartial, scoreFromPoints, validateRubric, type Rubric } from '../src/judge/rubric';

const makeTinyPng = (fillByte: number) =>
  'data:image/png;base64,' +
  Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082' +
      fillByte.toString(16).padStart(2, '0').repeat(64),
    'hex',
  ).toString('base64');

describe('Structured rubric pure helpers', () => {
  const basePoints: Rubric['points'] = [
    { id: 'p1', label: '①', text: '人物精神品质', examples: '', score: 2, allowPartial: true },
    { id: 'p2', label: '②', text: '结合原文分析', examples: '', score: 2, allowPartial: true },
    { id: 'p3', label: '③', text: '联系现实意义', examples: '', score: 2, allowPartial: false },
  ];

  it('scoreFromPoints handles sum, best-n, clamping and step snapping', () => {
    expect(scoreFromPoints({ points: basePoints, rule: { kind: 'sum' } }, { p1: 2, p2: 1, p3: 2 }, 6, 1)).toBe(5);
    expect(scoreFromPoints({ points: basePoints, rule: { kind: 'sum' } }, { p1: 2, p2: 2, p3: 2 }, 4, 1)).toBe(4);
    expect(scoreFromPoints({ points: basePoints, rule: { kind: 'best', n: 2 } }, { p1: 1, p2: 2, p3: 2 }, 4, 1)).toBe(4);
    expect(scoreFromPoints({ points: basePoints, rule: { kind: 'best', n: 2 } }, { p1: 0, p2: 1.5, p3: 1 }, 4, 0.5)).toBe(2.5);
  });

  it('validateRubric checks bounds, step multiples, sum and best-n feasibility', () => {
    expect(validateRubric({ points: basePoints, rule: { kind: 'sum' } }, 6, 1)).toBeNull();
    expect(validateRubric({ points: basePoints, rule: { kind: 'sum' } }, 8, 1)).toContain('小于满分');
    expect(validateRubric({ points: basePoints, rule: { kind: 'best', n: 2 } }, 4, 1)).toBeNull();
    expect(validateRubric({ points: basePoints, rule: { kind: 'best', n: 2 } }, 5, 1)).toContain('小于满分');
    expect(
      validateRubric(
        { points: [{ ...basePoints[0], score: 1.5 }], rule: { kind: 'sum' } },
        1.5,
        1,
      ),
    ).toContain('步长');
    expect(validateRubric({ points: [basePoints[0], { ...basePoints[1], id: 'p1' }], rule: { kind: 'sum' } }, 4, 1)).toContain('重复');
  });

  it('canGivePartial requires allowPartial and at least 2 steps', () => {
    expect(canGivePartial({ score: 2, allowPartial: true }, 1)).toBe(true);
    expect(canGivePartial({ score: 1, allowPartial: true }, 1)).toBe(false);
    expect(canGivePartial({ score: 2, allowPartial: false }, 1)).toBe(false);
  });
});

describe('Rubric A-phase & Exam Analytics e2e', () => {
  let app: INestApplication;
  let dir: string;
  let token: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'eg-rubric-analytics-'));
    const cfg = loadConfig({
      DB_PATH: join(dir, 'app.db'),
      JWT_SECRET: 'test-secret-0123456789abcdef0123456789',
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'password123',
      INITIAL_CREDITS: '50',
      MODEL_API_KEY: '',
    });
    const mod = await Test.createTestingModule({ imports: [AppModule.forRoot(cfg)] }).compile();
    app = mod.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();

    const login = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ username: 'admin', password: 'password123' })
      .expect(200);
    token = login.body.token;
    await request(app.getHttpServer())
      .post(`/api/admin/users/${login.body.user.id}/credits`)
      .set('authorization', `Bearer ${token}`)
      .send({ delta: 20, note: 'test' })
      .expect(200);
  });

  afterAll(async () => {
    await app?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('drafts, validates, saves rubric; preserves across upsert; downgrades on incompatible maxScore change; clears cleanly', async () => {
    const taskBody = {
      platformHost: 'exam.test.local',
      exam: { exam: '期中语文', subject: '语文', q_index: '12' },
      question: {
        type: '阅读理解',
        content: {
          score: 6,
          title: '结合全文，分析作者的情感变化。',
          reference: '1. 起初愧疚自责；2. 后来释怀感恩；3. 结尾升华对亲情的珍视。',
          command: '1. 答出起初愧疚得2分\n2. 答出后来感恩得2分\n3. 答出亲情珍视得2分',
        },
      },
      majorInput: {
        key: 'command',
        name: '评分标准',
        content: '1. 答出起初愧疚得2分\n2. 答出后来感恩得2分\n3. 答出亲情珍视得2分',
      },
      scoreStep: 1,
    };

    const created = await request(app.getHttpServer())
      .put('/api/tasks')
      .set('authorization', `Bearer ${token}`)
      .send(taskBody)
      .expect(200);
    const taskId = created.body.taskId as number;

    const drafted = await request(app.getHttpServer())
      .post(`/api/tasks/${taskId}/rubric/draft`)
      .set('authorization', `Bearer ${token}`)
      .expect(200);
    expect(drafted.body.draft.points.length).toBeGreaterThanOrEqual(2);
    expect(drafted.body.draft.confirmedAt).toBeNull();

    // 不满足满分的要点被拒绝
    await request(app.getHttpServer())
      .put(`/api/tasks/${taskId}/rubric`)
      .set('authorization', `Bearer ${token}`)
      .send({
        points: [{ id: 'p1', label: '①', text: '仅一点', examples: '', score: 2, allowPartial: true }],
        rule: { kind: 'sum' },
      })
      .expect(400);

    // 保存合法要点
    const saved = await request(app.getHttpServer())
      .put(`/api/tasks/${taskId}/rubric`)
      .set('authorization', `Bearer ${token}`)
      .send({
        points: drafted.body.draft.points,
        rule: drafted.body.draft.rule,
      })
      .expect(200);
    expect(saved.body.rubricPoints.version).toBe(1);
    expect(saved.body.rubricPoints.confirmedAt).toBeTruthy();
    expect(saved.body.rubricBasisChanged).toBe(false);

    // 扩展再次 upsert（同满分、同步长，只改评分标准文案）：不覆盖要点，但标记 basis 已变
    const upserted = await request(app.getHttpServer())
      .put('/api/tasks')
      .set('authorization', `Bearer ${token}`)
      .send({
        ...taskBody,
        majorInput: { ...taskBody.majorInput, content: taskBody.majorInput.content + '\n4. 语句通顺' },
      })
      .expect(200);
    expect(upserted.body.rubricPoints.version).toBe(1);
    expect(upserted.body.rubricPoints.confirmedAt).toBeTruthy();
    expect(upserted.body.rubricBasisChanged).toBe(true);

    // 修改满分使原要点之和不足满分：version + 1 且退回待确认
    const rescaled = await request(app.getHttpServer())
      .put('/api/tasks')
      .set('authorization', `Bearer ${token}`)
      .send({
        ...taskBody,
        question: { ...taskBody.question, content: { ...taskBody.question.content, score: 12 } },
      })
      .expect(200);
    expect(rescaled.body.rubricPoints.version).toBe(2);
    expect(rescaled.body.rubricPoints.confirmedAt).toBeNull();

    // 校验边界：best 缺 n、非法步长小数、空嵌套数组均返回 400；过期 basis 返回 409
    await request(app.getHttpServer())
      .put(`/api/tasks/${taskId}/rubric`)
      .set('authorization', `Bearer ${token}`)
      .send({ points: drafted.body.draft.points, rule: { kind: 'best' } })
      .expect(400);
    await request(app.getHttpServer())
      .put(`/api/tasks/${taskId}/rubric`)
      .set('authorization', `Bearer ${token}`)
      .send({
        points: [{ id: 'p1', label: '①', text: '非步长小数', examples: '', score: 6.001, allowPartial: true }],
        rule: { kind: 'sum' },
      })
      .expect(400);
    await request(app.getHttpServer())
      .put(`/api/tasks/${taskId}/rubric`)
      .set('authorization', `Bearer ${token}`)
      .send({ points: [[]], rule: [] })
      .expect(400);
    await request(app.getHttpServer())
      .put(`/api/tasks/${taskId}/rubric`)
      .set('authorization', `Bearer ${token}`)
      .send({ points: drafted.body.draft.points, rule: drafted.body.draft.rule, basis: '00000000deadbeef' })
      .expect(409);

    // 清除要点后再重建，版本号保持单调递增（v2 -> v3，不重置为 v1）
    const cleared = await request(app.getHttpServer())
      .delete(`/api/tasks/${taskId}/rubric`)
      .set('authorization', `Bearer ${token}`)
      .expect(200);
    expect(cleared.body.rubricPoints).toBeNull();

    const recreated = await request(app.getHttpServer())
      .put(`/api/tasks/${taskId}/rubric`)
      .set('authorization', `Bearer ${token}`)
      .send({
        points: [{ id: 'p1', label: '①', text: '新满分要点', examples: '', score: 12, allowPartial: true }],
        rule: { kind: 'sum' },
      })
      .expect(200);
    expect(recreated.body.rubricPoints.version).toBe(3);
  });

  it('computes exam analytics and generates AI report in mock mode', async () => {
    const created = await request(app.getHttpServer())
      .put('/api/tasks')
      .set('authorization', `Bearer ${token}`)
      .send({
        platformHost: 'exam.test.local',
        exam: { exam: '期末历史', subject: '历史', q_index: '5' },
        question: { type: '材料分析', content: { score: 10, title: '简述变法背景', command: '经济2分，政治4分，思想4分' } },
        majorInput: { key: 'command', name: '评分标准', content: '经济2分，政治4分，思想4分' },
        scoreStep: 1,
      })
      .expect(200);
    const taskId = created.body.taskId as number;

    const emptyStats = await request(app.getHttpServer())
      .get(`/api/tasks/${taskId}/analytics`)
      .set('authorization', `Bearer ${token}`)
      .expect(200);
    expect(emptyStats.body.total).toBe(0);

    await request(app.getHttpServer())
      .post(`/api/tasks/${taskId}/analytics/report`)
      .set('authorization', `Bearer ${token}`)
      .expect(400);

    const g1 = await request(app.getHttpServer())
      .post('/api/judge')
      .set('authorization', `Bearer ${token}`)
      .send({ taskId, image: makeTinyPng(1) })
      .expect(200);
    const g2 = await request(app.getHttpServer())
      .post('/api/judge')
      .set('authorization', `Bearer ${token}`)
      .send({ taskId, image: makeTinyPng(2) })
      .expect(200);
    // 同一答卷 force 重评不应重复计入总份数
    await request(app.getHttpServer())
      .post('/api/judge')
      .set('authorization', `Bearer ${token}`)
      .send({ taskId, image: makeTinyPng(2), force: true })
      .expect(200);

    await request(app.getHttpServer())
      .post(`/api/records/${g1.body.gradingId}/confirm`)
      .set('authorization', `Bearer ${token}`)
      .send({ modifiedScore: 8, isAuto: false })
      .expect(200);

    const stats = await request(app.getHttpServer())
      .get(`/api/tasks/${taskId}/analytics`)
      .set('authorization', `Bearer ${token}`)
      .expect(200);
    expect(stats.body.total).toBe(2);
    expect(stats.body.confirmed).toBe(1);
    expect(stats.body.distribution.reduce((a: number, b: { count: number }) => a + b.count, 0)).toBe(2);
    expect(typeof stats.body.avgScore).toBe('number');
    expect(stats.body.avgDrift).toBeCloseTo(Math.abs(8 - g1.body.score), 2);
    expect(g2.body.gradingId).toBeTruthy();

    const reportRes = await request(app.getHttpServer())
      .post(`/api/tasks/${taskId}/analytics/report`)
      .set('authorization', `Bearer ${token}`)
      .expect(200);
    expect(reportRes.body.report.summary).toContain('期末历史');
    expect(reportRes.body.report.weakPoints.length).toBeGreaterThan(0);
    expect(reportRes.body.report.teachingAdvice.length).toBeGreaterThan(0);
    expect(reportRes.body.report.practiceQuestions.length).toBeGreaterThan(0);
  });
});
