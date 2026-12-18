import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { createServer, type Server } from 'node:http';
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
    expect(scoreFromPoints({ points: basePoints, rule: { kind: 'sum' } }, { p1: 2, p2: 2, p3: 2 }, 5.555, 1)).toBe(5.555);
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

    // 清除要点会同步消耗一个版本号（v2 -> v3），清除前打开的旧表单带着 expectedVersion=2 提交会被 409 拒绝
    const cleared = await request(app.getHttpServer())
      .delete(`/api/tasks/${taskId}/rubric?expectedVersion=2`)
      .set('authorization', `Bearer ${token}`)
      .expect(200);
    expect(cleared.body.rubricPoints).toBeNull();
    expect(cleared.body.rubricVersion).toBe(3);

    await request(app.getHttpServer())
      .put(`/api/tasks/${taskId}/rubric`)
      .set('authorization', `Bearer ${token}`)
      .send({
        points: [{ id: 'p1', label: '①', text: '旧表单回写', examples: '', score: 12, allowPartial: true }],
        rule: { kind: 'sum' },
        expectedVersion: 2,
      })
      .expect(409);

    // 两个并发 PUT 携带相同的 expectedVersion=3，同步事务保证恰好一个 200（v4）、一个 409
    const [r1, r2] = await Promise.all([
      request(app.getHttpServer())
        .put(`/api/tasks/${taskId}/rubric`)
        .set('authorization', `Bearer ${token}`)
        .send({
          points: [{ id: 'p1', label: '①', text: '并发写入A', examples: '', score: 12, allowPartial: true }],
          rule: { kind: 'sum' },
          expectedVersion: 3,
        }),
      request(app.getHttpServer())
        .put(`/api/tasks/${taskId}/rubric`)
        .set('authorization', `Bearer ${token}`)
        .send({
          points: [{ id: 'p1', label: '①', text: '并发写入B', examples: '', score: 12, allowPartial: true }],
          rule: { kind: 'sum' },
          expectedVersion: 3,
        }),
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);
    const winner = r1.status === 200 ? r1 : r2;
    expect(winner.body.rubricPoints.version).toBe(4);
    expect(winner.body.rubricVersion).toBe(4);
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

  it('analytics report prompt includes score distribution and excludes student OCR or per-answer reasons', async () => {
    const capturedPrompts: string[] = [];
    let callCount = 0;
    const fakeServer: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages?: Array<{ role: string; content: unknown }>;
        };
        const text = (body.messages ?? [])
          .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
          .join('\n');
        capturedPrompts.push(text);
        callCount += 1;
        let reply: string;
        if (callCount === 1) {
          // 阶段1 OCR
          reply = JSON.stringify({ studentAnswer: 'STUDENT_OCR_SECRET_XYZ', confidence: 'high' });
        } else if (callCount === 2) {
          // 阶段2 评分（使用 parseVerdict 真实读取的 reasons 数组）
          reply = JSON.stringify({ score: 6, reasons: ['PER_ANSWER_REASON_SECRET_ABC'], confidence: 'high' });
        } else {
          // 考情报告
          reply = JSON.stringify({
            summary: '整体偏中等。',
            weakPoints: ['可结合答卷核实第二问失分情况'],
            teachingAdvice: ['课堂复盘核心评分维度'],
            practiceQuestions: [{ title: '变式练习题', focus: '概念辨析' }],
          });
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `chatcmpl-${callCount}`,
            choices: [{ message: { role: 'assistant', content: reply } }],
            usage: { prompt_tokens: 10, completion_tokens: 10 },
          }),
        );
      });
    });

    await new Promise<void>((resolve) => fakeServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = fakeServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const tmpDir = mkdtempSync(join(tmpdir(), 'easy-grader-report-prompt-'));
    const cfg = loadConfig({
      DB_PATH: join(tmpDir, 'test.db'),
      JWT_SECRET: 'test-secret-0123456789abcdef0123456789',
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'password123',
      INITIAL_CREDITS: '50',
      MODEL_API_KEY: 'sk-fake-test',
      MODEL_BASE_URL: `http://127.0.0.1:${port}/v1`,
      MODEL_NAME: 'fake-model',
    });

    let testApp: INestApplication | undefined;
    try {
      const mod = await Test.createTestingModule({ imports: [AppModule.forRoot(cfg)] }).compile();
      testApp = mod.createNestApplication();
      testApp.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
      await testApp.init();

      const loginRes = await request(testApp.getHttpServer())
        .post('/api/auth/login')
        .send({ username: 'admin', password: 'password123' })
        .expect(200);
      const t = loginRes.body.token as string;
      await request(testApp.getHttpServer())
        .post(`/api/admin/users/${loginRes.body.user.id}/credits`)
        .set('authorization', `Bearer ${t}`)
        .send({ delta: 20, note: 'test' })
        .expect(200);

      const task = await request(testApp.getHttpServer())
        .put('/api/tasks')
        .set('authorization', `Bearer ${t}`)
        .send({
          platformHost: 'exam.test.local',
          exam: { exam: '期中政治', subject: '政治', q_index: '9' },
          question: { type: '论述题', content: { score: 10, title: '论述制度优势', command: '要点1 5分；要点2 5分' } },
          majorInput: { key: 'command', name: '评分标准', content: '要点1 5分；要点2 5分' },
          scoreStep: 1,
        })
        .expect(200);

      await request(testApp.getHttpServer())
        .post('/api/judge')
        .set('authorization', `Bearer ${t}`)
        .send({ taskId: task.body.taskId, image: makeTinyPng(7) })
        .expect(200);

      // 确认评语已真实写入数据库并出现在 analytics.topReasons 中，确保下方隐私断言不是空测
      const analyticsRes = await request(testApp.getHttpServer())
        .get(`/api/tasks/${task.body.taskId}/analytics`)
        .set('authorization', `Bearer ${t}`)
        .expect(200);
      expect(analyticsRes.body.topReasons.some((r: { reason: string }) => r.reason.includes('PER_ANSWER_REASON_SECRET_ABC'))).toBe(true);

      const reportRes = await request(testApp.getHttpServer())
        .post(`/api/tasks/${task.body.taskId}/analytics/report`)
        .set('authorization', `Bearer ${t}`)
        .expect(200);
      expect(reportRes.body.report.summary).toBe('整体偏中等。');

      expect(capturedPrompts.length).toBe(3);
      const reportPrompt = capturedPrompts[2];
      expect(reportPrompt).toContain('得分分布');
      expect(reportPrompt).toContain('6 分：1 份');
      expect(reportPrompt).not.toContain('STUDENT_OCR_SECRET_XYZ');
      expect(reportPrompt).not.toContain('PER_ANSWER_REASON_SECRET_ABC');
    } finally {
      if (testApp) await testApp.close();
      await new Promise<void>((resolve) => fakeServer.close(() => resolve()));
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
