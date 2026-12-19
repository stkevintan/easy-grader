import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppModule } from '../src/app.module';
import { loadConfig } from '../src/config';
import { configureApp, isAllowedOrigin } from '../src/main';
import { AuthService } from '../src/auth/auth.service';
import { buildOcrPrompt, buildPrompt, extractJson, isBlankOcr, ModelOutputError, ModelService, parseVerdict, snapScore } from '../src/judge/model.service';
import { VisionService } from '../src/judge/vision.service';
import { pickGoldExamples } from '../src/judge/gold.service';
import { hostMatches, normalizeHostPattern } from '../src/adapters/adapter-config';
import { parseModelProfiles } from '../src/config';
import { compareVersions } from '../src/flags/flag-definitions';
import { rolloutBucket } from '../src/flags/flag.service';

/** 一张 1x1 透明 PNG 太小（<100 字节会被拒），这里拼一张足够大的合法 data URL */
function fakePng(seed: string): string {
  const header = Buffer.from('89504e470d0a1a0a', 'hex');
  const body = Buffer.alloc(400, seed);
  return 'data:image/png;base64,' + Buffer.concat([header, body]).toString('base64');
}

const ADMIN = { username: 'admin', password: 'admin-password-1' };
/** 视觉探测时实际拿到的模型配置（用于断言探测和评分配置一致） */
const visionProbes: { name: string; reasoningEffort?: string }[] = [];

describe('Easy Grader server (e2e)', () => {
  let app: INestApplication;
  let http: ReturnType<typeof request>;
  let adminToken: string;
  let userToken: string;
  let userId: number;

  beforeAll(async () => {
    const cfg = loadConfig({
      DB_PATH: ':memory:',
      ADMIN_USERNAME: ADMIN.username,
      ADMIN_PASSWORD: ADMIN.password,
      INITIAL_CREDITS: '3',
      RATE_LIMIT_DEFAULT: '10000',
      RATE_LIMIT_AUTH: '10000',
      RATE_LIMIT_JUDGE: '10000',
    } as NodeJS.ProcessEnv);
    process.env.RATE_LIMIT_AUTH = '10000';
    process.env.RATE_LIMIT_JUDGE = '10000';
    const mod = await Test.createTestingModule({ imports: [AppModule.forRoot(cfg)] })
      // 视觉探测在测试里不真的打网络：名字里带 no-vision 的模型当作不支持读图
      .overrideProvider(VisionService)
      .useValue({
        probe: async (m: { name: string; reasoningEffort?: string }) => {
          visionProbes.push({ name: m.name, reasoningEffort: m.reasoningEffort });
          return m.name === 'no-vision'
            ? { ok: false, error: 'image_url is not supported', latencyMs: 1 }
            : { ok: true, error: '', latencyMs: 1 };
        },
      })
      .compile();
    app = mod.createNestApplication({ logger: false });
    configureApp(app, cfg);
    await app.init();
    http = request(app.getHttpServer());
  });

  afterAll(async () => {
    await app?.close();
  });

  const auth = (t: string) => ({ authorization: `Bearer ${t}` });

  it('思考强度配置：支持 none~high，off 表示不传', () => {
    expect(loadConfig({}).model.reasoningEffort).toBe('low');
    expect(loadConfig({ MODEL_REASONING_EFFORT: 'none' }).model.reasoningEffort).toBe('none');
    // off 表示不传该参数
    expect(loadConfig({ MODEL_REASONING_EFFORT: 'off' }).model.reasoningEffort).toBe('');
  });

  it('health 不需要登录', async () => {
    const r = await http.get('/api/health').expect(200);
    expect(r.body).toMatchObject({ ok: true, model: 'mock', allowRegister: true });
    expect(r.body.version).toBe(require('../package.json').version);
  });

  it('旧后台地址 /admin、/admin/* 跳到控制台的系统管理', async () => {
    for (const p of ['/admin', '/admin/', '/admin/index.html']) {
      const r = await http.get(p).expect(302);
      expect(r.headers.location).toBe('/console/#/admin');
    }
    // /api/admin 不受影响
    await http.get('/api/admin/stats').expect(401);
  });

  it('未登录访问受保护接口返回 401', async () => {
    await http.get('/api/auth/me').expect(401);
    await http.get('/api/tasks').set(auth('garbage')).expect(401);
  });

  it('管理员自动创建并能登录', async () => {
    const r = await http.post('/api/auth/login').send(ADMIN).expect(200);
    adminToken = r.body.token;
    expect(r.body.user.role).toBe('admin');
  });

  it('注册赠送额度，用户名唯一，校验密码长度', async () => {
    await http.post('/api/auth/register').send({ username: 'teacher', password: 'short', inviteToken: 'invalid-token' }).expect(400);
    const unit = await http.post('/api/admin/orgs').set(auth(adminToken)).send({ name: '测试邀请单元' }).expect(201);
    const invite = await http.post('/api/admin/invites').set(auth(adminToken)).send({ orgId: unit.body.id, count: 1, maxUses: 1, credits: 3, expiresAt: new Date(Date.now() + 86400000).toISOString() }).expect(201);
    const r = await http.post('/api/auth/register').send({ username: 'teacher', password: 'password-123', inviteToken: invite.body.tokens[0].token }).expect(201);
    userToken = r.body.token;
    userId = r.body.user.id;
    expect(r.body.user.credits).toBe(3);
    await http.post('/api/auth/register').send({ username: 'teacher', password: 'password-123', inviteToken: invite.body.tokens[0].token }).expect(409);
    const invite2 = await http.post('/api/admin/invites').set(auth(adminToken)).send({ orgId: unit.body.id, count: 1, maxUses: 1, credits: 20, expiresAt: new Date(Date.now() + 86400000).toISOString() }).expect(201);
    await http.post('/api/auth/register').send({ username: '王老师', password: 'password-123', inviteToken: invite2.body.tokens[0].token }).expect(201);
  });

  it('错误密码 401；多余字段被拒', async () => {
    await http.post('/api/auth/login').send({ username: 'teacher', password: 'wrong-pass' }).expect(401);
    await http.post('/api/auth/login').send({ username: 'nobody', password: 'wrong-pass' }).expect(401);
    await http.post('/api/auth/login').send({ username: 'teacher', password: 'password-123', role: 'admin' }).expect(400);
  });

  it('普通用户不能访问管理接口', async () => {
    await http.get('/api/admin/users').set(auth(userToken)).expect(403);
  });

  it('管理端能看到模型池，但不返回密钥内容', async () => {
    const r = await http.get('/api/admin/model').set(auth(adminToken)).expect(200);
    const def = r.body.profiles.find((p: { name: string }) => p.name === 'default');
    // 测试环境没配 MODEL_API_KEY：应当明确报出来，而不是假装可用
    expect(def).toMatchObject({ apiKeyConfigured: false, ready: false });
    expect(def.params).toMatchObject({ sampleCount: 1 });
    expect(Array.isArray(r.body.usage)).toBe(true);
    expect(JSON.stringify(r.body)).not.toMatch(/apiKey"?\s*:\s*"/);
    await http.get('/api/admin/model').set(auth(userToken)).expect(403);
  });

  it('模型池保存时自动探测视觉能力：纯文本模型可保存但仅可用于评分，识图模型仅限支持视觉的模型', async () => {
    // 纯文本模型（no-vision）允许保存用于评分，但 vision.ok 记为 false
    const textOnly = await http
      .put('/api/admin/model/text-only')
      .set(auth(adminToken))
      .send({ model: 'no-vision', baseUrl: 'https://example.com/v1', apiKey: 'sk-test-key' })
      .expect(200);
    expect(textOnly.body.profiles.find((p: { name: string }) => p.name === 'text-only')).toMatchObject({
      model: 'no-vision',
      vision: { ok: false, error: 'image_url is not supported' },
    });

    // 支持视觉的模型可以保存，vision.ok 为 true
    await http
      .put('/api/admin/model/default')
      .set(auth(adminToken))
      .send({ model: 'ui-model', baseUrl: 'https://example.com/v1', apiKey: 'sk-test-key' })
      .expect(200);
    let h = await http.get('/api/health').expect(200);
    expect(h.body.model).toBe('ui-model');

    const saved = await http
      .put('/api/admin/model/fast')
      .set(auth(adminToken))
      .send({ model: 'ui-model-fast', baseUrl: 'https://example.com/v1', apiKey: 'sk-test-key', sampleCount: 3, reasoningEffort: 'none' })
      .expect(200);
    expect(saved.body.profiles.map((p: { name: string }) => p.name)).toEqual(expect.arrayContaining(['default', 'fast', 'text-only']));
    const fast = saved.body.profiles.find((p: { name: string }) => p.name === 'fast');
    expect(fast).toMatchObject({ model: 'ui-model-fast', vision: { ok: true } });
    expect(fast.params.sampleCount).toBe(3);
    expect(fast.params.reasoningEffort).toBe('none');

    // ocr_model 只能选支持视觉的模型（fast/default），选纯文本模型 text-only 会被拒；scoring_model 可选纯文本模型
    await http.put('/api/admin/flags/ocr_model').set(auth(adminToken)).send({ scope: 'global', value: 'text-only' }).expect(400);
    await http.put('/api/admin/flags/ocr_model').set(auth(adminToken)).send({ scope: 'global', value: 'fast' }).expect(200);
    await http.put('/api/admin/flags/scoring_model').set(auth(adminToken)).send({ scope: 'global', value: 'text-only' }).expect(200);
    const flagsRes = await http.get('/api/admin/flags').set(auth(adminToken)).expect(200);
    expect(flagsRes.body.visionModels).toEqual(expect.arrayContaining(['default', 'fast']));
    expect(flagsRes.body.visionModels).not.toContain('text-only');
    expect(flagsRes.body.models).toEqual(expect.arrayContaining(['default', 'fast', 'text-only']));

    // 只改一个字段，其余保留
    await http.put('/api/admin/model/default').set(auth(adminToken)).send({ model: 'ui-model-2' }).expect(200);
    h = await http.get('/api/health').expect(200);
    expect(h.body.model).toBe('ui-model-2');

    // 地址不合法直接拒绝
    await http.put('/api/admin/model/default').set(auth(adminToken)).send({ baseUrl: 'not a url' }).expect(400);
    // null 不是「不改」：显式传 null 要被拒，而不是 500
    for (const field of ['model', 'baseUrl', 'apiKey']) {
      await http.put('/api/admin/model/default').set(auth(adminToken)).send({ [field]: null }).expect(400);
    }

    // 尾部斜杠应被规范化（否则评分时拼出 //chat/completions）
    const slash = await http
      .put('/api/admin/model/fast')
      .set(auth(adminToken))
      .send({ model: 'ui-model-fast', baseUrl: 'https://example.com/v1/', apiKey: 'sk-test-key', reasoningEffort: 'none' })
      .expect(200);
    const slashFast = slash.body.profiles.find((p: { name: string }) => p.name === 'fast');
    expect(slashFast.baseUrl).toBe('https://example.com/v1');
    expect(slashFast.params.reasoningEffort).toBe('none');
    expect(visionProbes.at(-1)).toMatchObject({ name: 'ui-model-fast', reasoningEffort: 'none' });

    // 恢复一个非默认模型：model/baseUrl 是非空列，不能因为写 null 而 500
    const resetFast = await http.post('/api/admin/model/fast/reset').set(auth(adminToken)).expect(201);
    expect(resetFast.body.profiles.find((p: { name: string }) => p.name === 'fast')).toMatchObject({
      model: '',
      overrides: [],
      // 视觉结果属于旧模型，恢复后必须重新探测
      vision: { ok: false, checkedAt: null, error: '' },
    });

    await http.delete('/api/admin/model/fast').set(auth(adminToken)).expect(200);
    await http.delete('/api/admin/model/text-only').set(auth(adminToken)).expect(200);
    await http.delete('/api/admin/flags/ocr_model').query({ scope: 'global' }).set(auth(adminToken)).expect(200);
    await http.delete('/api/admin/flags/scoring_model').query({ scope: 'global' }).set(auth(adminToken)).expect(200);

    await http.post('/api/admin/model/default/reset').set(auth(adminToken)).expect(201);
    h = await http.get('/api/health').expect(200);
    expect(h.body.model).toBe('mock');
  });

  it('只在环境变量里的方案也能测试读图，结果会落库', async () => {
    // 复位之后 default 没有数据库行，测试不应该 404
    const r = await http.post('/api/admin/model/default/test').set(auth(adminToken)).expect(201);
    expect(r.body).toMatchObject({ name: 'default', vision: { ok: true, error: '' } });
    const list = await http.get('/api/admin/model').set(auth(adminToken)).expect(200);
    expect(list.body.profiles.find((p: { name: string }) => p.name === 'default').vision.ok).toBe(true);
    // 只落了视觉结果，模型配置仍沿用环境变量（测试环境没有 key，所以还是 mock）
    const health = await http.get('/api/health').expect(200);
    expect(health.body.model).toBe('mock');
    await http.post('/api/admin/model/default/reset').set(auth(adminToken)).expect(201);
  });

  it('演示页适配预设已写入并可按 host+path 解析', async () => {
    const r = await http.get('/api/adapters/resolve').query({ host: 'localhost:3000', path: '/demo/index.html' }).set(auth(userToken)).expect(200);
    expect(r.body.preset?.config.scoreMode).toBe('input');
    const b = await http.get('/api/adapters/resolve').query({ host: 'localhost', path: '/demo/buttons.html' }).set(auth(userToken)).expect(200);
    expect(b.body.preset?.config.scoreMode).toBe('buttons');
    const none = await http.get('/api/adapters/resolve').query({ host: 'example.com', path: '/' }).set(auth(userToken)).expect(200);
    expect(none.body.preset).toBeNull();
  });

  it('用户保存私有预设，优先于公共预设，配置非法会被拒', async () => {
    const config = {
      version: 1,
      pics: { selectors: ['#x'], type: 'img', multiple: false },
      scoreMode: 'input',
      scoreInput: { selectors: ['#s'] },
      scoreButtons: { selectors: [], clickType: 'click' },
      submit: { selectors: ['#go'], clickType: 'click' },
      examTitle: { selectors: [], fixed: '期中' },
      questionNo: { selectors: ['#q'] },
      nextTimeoutMs: 5000,
      submitDelayMs: 0,
    };
    await http.post('/api/adapters/mine').set(auth(userToken)).send({ name: 'bad', hostPattern: 'a.com', config: { ...config, scoreMode: 'x' } }).expect(400);
    await http.post('/api/adapters/mine').set(auth(userToken)).send({ name: 'mine', hostPattern: 'https://www.XiaoXianAI.cn/abc', config }).expect(201);
    const r = await http.get('/api/adapters/resolve').query({ host: 'mark.xiaoxianai.cn', path: '/' }).set(auth(userToken)).expect(200);
    expect(r.body.preset.name).toBe('mine');
    expect(r.body.preset.hostPattern).toBe('xiaoxianai.cn');
    // 别的用户看不到
    const other = await http.post('/api/auth/login').send({ username: '王老师', password: 'password-123' }).expect(200);
    const o = await http.get('/api/adapters/resolve').query({ host: 'mark.xiaoxianai.cn', path: '/' }).set(auth(other.body.token)).expect(200);
    expect(o.body.preset).toBeNull();
  });

  let taskId: number;

  it('任务按 平台+考试+题号 upsert，可 lookup', async () => {
    const body = {
      platformHost: 'localhost',
      exam: { exam: '期中考试', subject: '语文', q_index: '17' },
      question: {
        type: '阅读理解',
        content: { score: 6, title: '概括文章内容', command: '每点 2 分' },
      },
    };
    const a = await http.put('/api/tasks').set(auth(userToken)).send(body).expect(200);
    const b = await http
      .put('/api/tasks')
      .set(auth(userToken))
      .send({ ...body, question: { ...body.question, content: { ...body.question.content, score: 8 } } })
      .expect(200);
    expect(b.body.taskId).toBe(a.body.taskId);
    expect(b.body.judgeId).toMatch(/^j_/);
    expect(b.body.question.content.score).toBe(8);
    expect(b.body.majorInput).toMatchObject({ key: 'command', name: '评分细则', content: '每点 2 分' });
    taskId = a.body.taskId;
    const l = await http
      .get('/api/tasks/lookup')
      .query({ platformHost: 'localhost', exam: '期中考试', q_index: '17' })
      .set(auth(userToken))
      .expect(200);
    expect(l.body.task.taskId).toBe(taskId);
    // exam / question 是必填对象，缺了要 400 而不是 500
    await http.put('/api/tasks').set(auth(userToken)).send({ platformHost: 'localhost' }).expect(400);
    await http
      .put('/api/tasks')
      .set(auth(userToken))
      .send({ platformHost: 'localhost', exam: body.exam })
      .expect(400);
    // majorInput 指向 reference 时不能把 command 覆盖掉
    const m = await http
      .put('/api/tasks')
      .set(auth(userToken))
      .send({
        platformHost: 'localhost',
        exam: { exam: '月考', subject: '语文', q_index: 'major' },
        question: {
          type: '阅读理解',
          content: { score: 6, command: '原评分细则', reference: '参考答案文本' },
        },
        majorInput: { key: 'reference', name: '参考答案', content: '参考答案文本' },
      })
      .expect(200);
    expect(m.body.question.content.command).toBe('原评分细则');
    expect(m.body.majorInput.content).toBe('参考答案文本');
    await http.delete(`/api/tasks/${m.body.taskId}`).set(auth(userToken)).expect(200);
    // 旧版的扁平字段不再接受
    await http
      .put('/api/tasks')
      .set(auth(userToken))
      .send({ platformHost: 'localhost', examTitle: '月考', questionNo: '3', subject: '语文', maxScore: 5 })
      .expect(400);
    await http
      .put('/api/tasks')
      .set(auth(userToken))
      .send({ ...body, exam: { ...body.exam, subject: '火星语' } })
      .expect(400);
  });

  it('评分扣 1 次；同一张图重复请求走缓存不扣费；分数按步长取整且不超满分', async () => {
    const img = fakePng('a');
    const r1 = await http.post('/api/judge').set(auth(userToken)).send({ taskId, image: img }).expect(200);
    expect(r1.body.cached).toBe(false);
    expect(r1.body.balance).toBe(2);
    expect(r1.body.score).toBeGreaterThanOrEqual(0);
    expect(r1.body.score).toBeLessThanOrEqual(8);
    expect(Number.isInteger(r1.body.score)).toBe(true);
    const r2 = await http.post('/api/judge').set(auth(userToken)).send({ taskId, image: img }).expect(200);
    expect(r2.body.cached).toBe(true);
    expect(r2.body.gradingId).toBe(r1.body.gradingId);
    expect(r2.body.balance).toBe(2);
  });

  it('并发同一张图只扣一次', async () => {
    const img = fakePng('b');
    const rs = await Promise.all([1, 2, 3].map(() => http.post('/api/judge').set(auth(userToken)).send({ taskId, image: img })));
    rs.forEach((r) => expect(r.status).toBe(200));
    expect(new Set(rs.map((r) => r.body.gradingId)).size).toBe(1);
    const me = await http.get('/api/auth/me').set(auth(userToken)).expect(200);
    expect(me.body.credits).toBe(1);
  });

  it('额度用完返回 400，不产生负余额', async () => {
    await http.post('/api/judge').set(auth(userToken)).send({ taskId, image: fakePng('c') }).expect(200);
    const r = await http.post('/api/judge').set(auth(userToken)).send({ taskId, image: fakePng('d') }).expect(400);
    expect(r.body.message).toContain('次数不足');
    const me = await http.get('/api/auth/me').set(auth(userToken)).expect(200);
    expect(me.body.credits).toBe(0);
  });

  it('非法图片被拒；不能给别人的任务评分', async () => {
    await http.post('/api/judge').set(auth(userToken)).send({ taskId, image: 'data:image/gif;base64,AAAA' }).expect(400);
    const other = await http.post('/api/auth/login').send({ username: '王老师', password: 'password-123' }).expect(200);
    await http.post('/api/judge').set(auth(other.body.token)).send({ taskId, image: fakePng('e') }).expect(404);
  });

  it('确认分数；超过满分被拒', async () => {
    const recs = await http.get('/api/records').query({ taskId }).set(auth(userToken)).expect(200);
    const id = recs.body.items.find((r: any) => r.status === 'done').gradingId;
    await http.post(`/api/records/${id}/confirm`).set(auth(userToken)).send({ modifiedScore: 99 }).expect(400);
    await http.post(`/api/records/${id}/confirm`).set(auth(userToken)).send({ modifiedScore: null }).expect(400);
    await http.post(`/api/records/${id}/confirm`).set(auth(userToken)).send({}).expect(400);
    await http.post(`/api/records/${id}/confirm`).set(auth(userToken)).send({ modifiedScore: 5, isAuto: false }).expect(200);
    const tasks = await http.get('/api/tasks').set(auth(userToken)).expect(200);
    expect(tasks.body.find((t: any) => t.taskId === taskId)).toMatchObject({ judged: 3, confirmed: 1 });
    // 单题接口带同样的统计
    const one = await http.get(`/api/tasks/${taskId}`).set(auth(userToken)).expect(200);
    expect(one.body).toMatchObject({ taskId, judged: 3, confirmed: 1 });
  });

  it('评分记录详情只能看自己的；个人用量统计按天汇总', async () => {
    const recs = await http.get('/api/records').query({ taskId }).set(auth(userToken)).expect(200);
    const id = recs.body.items.find((r: any) => r.status === 'done').gradingId;
    const detail = await http.get(`/api/records/${id}`).set(auth(userToken)).expect(200);
    expect(detail.body).toMatchObject({ gradingId: id, taskId, status: 'done' });
    expect(detail.body.task).toMatchObject({ examTitle: '期中考试', questionNo: '17' });
    // 别人的记录看不到
    const other = await http.post('/api/auth/login').send({ username: '王老师', password: 'password-123' }).expect(200);
    await http.get(`/api/records/${id}`).set(auth(other.body.token)).expect(404);
    await http.get('/api/records/x').set(auth(userToken)).expect(400);
    await http.get('/api/records/missing-id').set(auth(userToken)).expect(404);
    const stats = await http.get('/api/me/stats').set(auth(userToken)).expect(200);
    expect(stats.body.days).toBe(30);
    expect(stats.body.totals.done).toBeGreaterThanOrEqual(1);
    expect(stats.body.daily.reduce((n: number, d: { done: number }) => n + d.done, 0)).toBe(stats.body.totals.done);
    await http.get('/api/me/stats').query({ days: 0 }).set(auth(userToken)).expect(400);
    await http.get('/api/me/stats').set(auth('')).expect(401);
  });

  let code: string;

  it('管理员生成兑换码，用户兑换一次，重复兑换被拒，用完被拒', async () => {
    const r = await http.post('/api/admin/codes').set(auth(adminToken)).send({ count: 2, credits: 10, maxUses: 1, note: '测试' }).expect(201);
    expect(r.body.codes).toHaveLength(2);
    code = r.body.codes[0];
    expect(code).toMatch(/^EG-[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
    // 小写、无连字符也能兑换
    const red = await http.post('/api/billing/redeem').set(auth(userToken)).send({ code: code.toLowerCase().replace(/-/g, '') }).expect(200);
    expect(red.body).toEqual({ credits: 10, balance: 10 });
    await http.post('/api/billing/redeem').set(auth(userToken)).send({ code }).expect(400);
    const other = await http.post('/api/auth/login').send({ username: '王老师', password: 'password-123' }).expect(200);
    const used = await http.post('/api/billing/redeem').set(auth(other.body.token)).send({ code }).expect(400);
    expect(used.body.message).toContain('用完');
    await http.post('/api/billing/redeem').set(auth(other.body.token)).send({ code: 'EG-XXXX-XXXX' }).expect(400);
  });

  it('停用的兑换码不能用', async () => {
    const list = await http.get('/api/admin/codes').set(auth(adminToken)).expect(200);
    const c2 = list.body.items.find((c: any) => c.code !== code);
    await http.patch(`/api/admin/codes/${c2.id}`).set(auth(adminToken)).send({ disabled: true }).expect(200);
    await http.post('/api/billing/redeem').set(auth(userToken)).send({ code: c2.code }).expect(400);
  });

  it('流水完整：注册+3、评分-1x3、兑换+10', async () => {
    const r = await http.get('/api/billing/ledger').set(auth(userToken)).expect(200);
    expect(r.body.balance).toBe(10);
    const reasons = r.body.items.map((i: any) => `${i.reason}:${i.delta}`).reverse();
    expect(reasons).toEqual(['register:3', 'judge:-1', 'judge:-1', 'judge:-1', 'redeem:10']);
    expect(r.body.items[0].balanceAfter).toBe(10);
  });

  it('管理员调额度：不能扣成负数', async () => {
    await http.post(`/api/admin/users/${userId}/credits`).set(auth(adminToken)).send({ delta: -1000 }).expect(400);
    const r = await http.post(`/api/admin/users/${userId}/credits`).set(auth(adminToken)).send({ delta: 5, note: '补偿' }).expect(200);
    expect(r.body.balance).toBe(15);
  });

  it('停用用户后旧 token 立即失效；重置密码后旧 token 失效', async () => {
    await http.patch(`/api/admin/users/${userId}`).set(auth(adminToken)).send({ disabled: true }).expect(200);
    await http.get('/api/auth/me').set(auth(userToken)).expect(401);
    await http.post('/api/auth/login').send({ username: 'teacher', password: 'password-123' }).expect(403);
    await http.patch(`/api/admin/users/${userId}`).set(auth(adminToken)).send({ disabled: false }).expect(200);
    const r = await http.post('/api/auth/login').send({ username: 'teacher', password: 'password-123' }).expect(200);
    const changed = await http.post('/api/auth/password').set(auth(r.body.token)).send({ oldPassword: 'password-123', newPassword: 'password-456' }).expect(200);
    await http.get('/api/auth/me').set(auth(r.body.token)).expect(401);
    await http.get('/api/auth/me').set(auth(changed.body.token)).expect(200);
  });

  it('管理员不能停用自己', async () => {
    const me = await http.get('/api/auth/me').set(auth(adminToken)).expect(200);
    await http.patch(`/api/admin/users/${me.body.id}`).set(auth(adminToken)).send({ disabled: true }).expect(400);
  });

  it('管理统计、记录、预设管理', async () => {
    const s = await http.get('/api/admin/stats').set(auth(adminToken)).expect(200);
    expect(s.body).toMatchObject({ users: 3, records: 3, confirmed: 1 });
    expect(s.body.daily.length).toBeGreaterThan(0);
    const recs = await http.get('/api/admin/records').query({ q: '期中' }).set(auth(adminToken)).expect(200);
    expect(recs.body.total).toBe(3);
    expect(recs.body.items[0]).toHaveProperty('username', 'teacher');
    const presets = await http.get('/api/admin/presets').set(auth(adminToken)).expect(200);
    const mine = presets.body.find((p: any) => p.name === 'mine');
    const pub = await http.patch(`/api/admin/presets/${mine.id}`).set(auth(adminToken)).send({ scope: 'public' }).expect(200);
    expect(pub.body).toMatchObject({ scope: 'public', ownerId: null });
    // 改名的字段名是 name：控制台每次编辑都会带上它，不能被当成多余字段拒掉
    await http.patch(`/api/admin/presets/${mine.id}`).set(auth(adminToken)).send({ name: 'mine2' }).expect(200);
    await http.patch(`/api/admin/presets/${mine.id}`).set(auth(adminToken)).send({ name: 'mine' }).expect(200);
    // 公开后其他用户也能解析到
    const other = await http.post('/api/auth/login').send({ username: '王老师', password: 'password-123' }).expect(200);
    const o = await http.get('/api/adapters/resolve').query({ host: 'xiaoxianai.cn', path: '/' }).set(auth(other.body.token)).expect(200);
    expect(o.body.preset?.name).toBe('mine');
  });

  it('组织：邀请注册后自动加入；成员与用量；按组织筛选；改用户组织；停用后邀请失效；不带组织的邀请', async () => {
    const ah = auth(adminToken);
    // 前面的用例改过 teacher 的密码，重新登录拿 token
    const teacherToken = (await http.post('/api/auth/login').send({ username: 'teacher', password: 'password-456' }).expect(200)).body.token;
    const orgs = await http.get('/api/admin/orgs').set(ah).expect(200);
    const school = orgs.body.find((o: { name: string }) => o.name === '测试邀请单元');
    expect(school).toMatchObject({ enabled: true, memberCount: 2 });
    // 普通用户不能管理组织
    await http.get('/api/admin/orgs').set(auth(teacherToken)).expect(403);
    // 名称唯一，可以改名
    await http.post('/api/admin/orgs').set(ah).send({ name: '测试邀请单元' }).expect(400);
    const other = await http.post('/api/admin/orgs').set(ah).send({ name: '二中', description: '备用' }).expect(201);
    await http.patch(`/api/admin/orgs/${other.body.id}`).set(ah).send({ name: '测试邀请单元' }).expect(400);
    await http.patch(`/api/admin/orgs/${other.body.id}`).set(ah).send({ name: '第二中学' }).expect(200);
    // 显式 null 按校验失败处理（400），不是 500
    for (const body of [{ name: null }, { description: null }, { enabled: null }]) {
      await http.patch(`/api/admin/orgs/${other.body.id}`).set(ah).send(body).expect(400);
    }
    await http.post('/api/admin/orgs').set(ah).send({ name: '三中', description: null }).expect(400);

    // 成员和用量；/api/auth/me 带上组织
    const members = await http.get(`/api/admin/orgs/${school.id}/members`).set(ah).expect(200);
    expect(members.body.map((m: { username: string }) => m.username).sort()).toEqual(['teacher', '王老师']);
    expect(members.body.find((m: { username: string }) => m.username === 'teacher').judged).toBe(3);
    const me = await http.get('/api/auth/me').set(auth(teacherToken)).expect(200);
    expect(me.body.org).toEqual({ id: school.id, name: '测试邀请单元' });

    // 按组织筛选用户、记录、统计
    const users = await http.get('/api/admin/users').query({ orgId: school.id }).set(ah).expect(200);
    expect(users.body.total).toBe(2);
    expect(users.body.items[0].org).toEqual({ id: school.id, name: '测试邀请单元' });
    const recs = await http.get('/api/admin/records').query({ orgId: school.id }).set(ah).expect(200);
    expect(recs.body.total).toBe(3);
    const s = await http.get('/api/admin/stats').query({ orgId: school.id }).set(ah).expect(200);
    expect(s.body).toMatchObject({ users: 2, records: 3 });
    const s2 = await http.get('/api/admin/stats').query({ orgId: other.body.id }).set(ah).expect(200);
    expect(s2.body).toMatchObject({ users: 0, records: 0, tasks: 0, creditsOutstanding: 0 });
    expect(s2.body.daily).toEqual([]);

    // 改用户的组织、移出组织
    const wang = members.body.find((m: { username: string }) => m.username === '王老师');
    await http.patch(`/api/admin/users/${wang.id}`).set(ah).send({ orgId: 99999 }).expect(400);
    await http.patch(`/api/admin/users/${wang.id}`).set(ah).send({ orgId: other.body.id }).expect(200);
    expect((await http.get(`/api/admin/orgs/${other.body.id}/members`).set(ah)).body).toHaveLength(1);
    const out = await http.patch(`/api/admin/users/${wang.id}`).set(ah).send({ orgId: null }).expect(200);
    expect(out.body.orgId).toBeNull();

    // 停用组织：它的邀请不能再用，已有成员的账号不受影响
    const inv = await http.post('/api/admin/invites').set(ah).send({ orgId: other.body.id, count: 1, credits: 1, expiresAt: new Date(Date.now() + 86400000).toISOString() }).expect(201);
    await http.patch(`/api/admin/orgs/${other.body.id}`).set(ah).send({ enabled: false }).expect(200);
    const denied = await http.post('/api/auth/register').send({ username: 'org_off', password: 'password-123', inviteToken: inv.body.tokens[0].token }).expect(400);
    expect(denied.body.message).toContain('组织已停用');
    await http.post('/api/admin/invites').set(ah).send({ orgId: other.body.id, count: 1, credits: 1, expiresAt: new Date(Date.now() + 86400000).toISOString() }).expect(400);

    // 不属于任何组织的邀请
    const free = await http.post('/api/admin/invites').set(ah).send({ count: 1, credits: 1, expiresAt: new Date(Date.now() + 86400000).toISOString() }).expect(201);
    const reg = await http.post('/api/auth/register').send({ username: 'no_org', password: 'password-123', inviteToken: free.body.tokens[0].token }).expect(201);
    expect((await http.get('/api/auth/me').set(auth(reg.body.token))).body.org).toBeNull();
    // 旧的单元接口已删除
    await http.get('/api/admin/units').set(ah).expect(404);
    // 邀请列表里能看到组织
    const invites = await http.get('/api/admin/invites').set(ah).expect(200);
    expect(invites.body.items.find((x: { id: number }) => x.id === free.body.tokens[0].id).orgId).toBeNull();
    expect(invites.body.items.find((x: { id: number }) => x.id === inv.body.tokens[0].id).orgId).toBe(other.body.id);
  });

  it('免登录交接：扩展换码，控制台用码换 JWT；码只能用一次；改密码后旧码作废', async () => {
    await http.post('/api/auth/handoff').expect(401);
    const login = await http.post('/api/auth/login').send({ username: '王老师', password: 'password-123' }).expect(200);
    const h = auth(login.body.token);
    const issued = await http.post('/api/auth/handoff').set(h).expect(200);
    expect(issued.body).toMatchObject({ code: expect.stringMatching(/^EGH-/), expiresIn: 60 });
    // 换到的是同一个用户、一个能用的新 token
    const r = await http.post('/api/auth/handoff/redeem').send({ code: issued.body.code }).expect(200);
    expect(r.body.user.username).toBe('王老师');
    await http.get('/api/auth/me').set(auth(r.body.token)).expect(200);
    // 只能用一次；乱填的码、格式不对的码都被拒
    await http.post('/api/auth/handoff/redeem').send({ code: issued.body.code }).expect(401);
    await http.post('/api/auth/handoff/redeem').send({ code: 'EGH-not-a-real-code' }).expect(401);
    await http.post('/api/auth/handoff/redeem').send({ code: 'x' }).expect(400);
    await http.post('/api/auth/handoff/redeem').send({}).expect(400);
    // 签发后改了密码：码作废
    const stale = await http.post('/api/auth/handoff').set(h).expect(200);
    const changed = await http.post('/api/auth/password').set(h).send({ oldPassword: 'password-123', newPassword: 'password-789' }).expect(200);
    await http.post('/api/auth/handoff/redeem').send({ code: stale.body.code }).expect(401);
    // 改回去，免得影响后面的用例
    await http.post('/api/auth/password').set(auth(changed.body.token)).send({ oldPassword: 'password-789', newPassword: 'password-123' }).expect(200);
    // 鉴权通过后、签发前别的请求改了密码：按请求里核对过的旧版本签发会被拒，不会换到新版本的码
    const svc = app.get(AuthService);
    await expect(svc.issueHandoff(login.body.user.id, -1)).rejects.toThrow('登录已失效');
  });

  it('删除任务连带删除记录', async () => {
    const r = await http.post('/api/auth/login').send({ username: 'teacher', password: 'password-456' }).expect(200);
    await http.delete(`/api/tasks/${taskId}`).set(auth(r.body.token)).expect(200);
    const recs = await http.get('/api/records').set(auth(r.body.token)).expect(200);
    expect(recs.body.total).toBe(0);
  });
});

describe('模型失败时退还次数', () => {
  let app: INestApplication;
  afterAll(() => app?.close());

  it('模型输出无法解析 -> 502，余额不变，记录为 failed', async () => {
    const cfg = loadConfig({ DB_PATH: ':memory:', ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'admin-password-1', INITIAL_CREDITS: '2' } as NodeJS.ProcessEnv);
    const mod = await Test.createTestingModule({ imports: [AppModule.forRoot(cfg)] })
      .overrideProvider(ModelService)
      .useValue({
        isConfigured: true,
        grade: async () => {
          throw new ModelOutputError('模型回复不是 JSON');
        },
      })
      .compile();
    app = mod.createNestApplication({ logger: false });
    configureApp(app, cfg);
    await app.init();
    const http = request(app.getHttpServer());
    const admin = await http.post('/api/auth/login').send(ADMIN).expect(200);
    const unit = await http.post('/api/admin/orgs').set({ authorization: `Bearer ${admin.body.token}` }).send({ name: `测试单元-${Date.now()}-${Math.random()}` }).expect(201);
    const invite = await http.post('/api/admin/invites').set({ authorization: `Bearer ${admin.body.token}` }).send({ orgId: unit.body.id, count: 1, credits: 20, expiresAt: new Date(Date.now() + 86400000).toISOString() }).expect(201);
    const reg = await http.post('/api/auth/register').send({ username: 'user1', password: 'password-123', inviteToken: invite.body.tokens[0].token }).expect(201);
    const h = { authorization: `Bearer ${reg.body.token}` };
    const t = await http.put('/api/tasks').set(h).send({ platformHost: 'x', exam: { exam: 'e', subject: '语文', q_index: '1' }, question: { type: '其他', content: { score: 5 } } }).expect(200);
    const r = await http.post('/api/judge').set(h).send({ taskId: t.body.taskId, image: fakePng('z') }).expect(502);
    expect(r.body.message).toContain('不扣次数');
    const me = await http.get('/api/auth/me').set(h).expect(200);
    expect(me.body.credits).toBe(20);
    const recs = await http.get('/api/records').set(h).expect(200);
    expect(recs.body.items[0]).toMatchObject({ status: 'failed', charged: false });
    const led = await http.get('/api/billing/ledger').set(h).expect(200);
    expect(led.body.items.map((i: any) => i.reason)).toEqual(['refund', 'judge', 'register']);
  });
});

describe('OpenAI 兼容模型接入', () => {
  let app: INestApplication;
  let fake: import('node:http').Server;
  const seen: any[] = [];
  let reply = '';
  /** 两阶段评分里第一阶段（纯转录）的回复 */
  let ocrReply = '作者思念外婆';
  let status = 200;
  let delayMs = 0;
  const traceDir = mkdtempSync(join(tmpdir(), 'easy-grader-traces-'));

  beforeAll(async () => {
    const http = await import('node:http');
    fake = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const parsed = JSON.parse(body);
        seen.push({ url: req.url, auth: req.headers.authorization, body: parsed });
        setTimeout(() => {
          if (res.destroyed) return;
          const rawContent = parsed.messages[0].content;
          const content = typeof rawContent === 'string' ? rawContent : String(rawContent[0].text);
          const isOcr = content.includes('逐字转录');
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(
            status === 200
              ? JSON.stringify({
                  model: 'qwen-vl-test',
                  choices: [
                    {
                      message: {
                        content: isOcr ? ocrReply : reply,
                        reasoning_content: isOcr ? '逐字看图像。' : '先识别答卷文字，再逐点对照评分标准。',
                      },
                    },
                  ],
                })
              : '{"error":"boom"}',
          );
        }, delayMs);
      });
    });
    await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
    const port = (fake.address() as import('node:net').AddressInfo).port;
    const cfg = loadConfig({
      DB_PATH: ':memory:',
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'admin-password-1',
      INITIAL_CREDITS: '5',
      MODEL_BASE_URL: `http://127.0.0.1:${port}/v1/`,
      MODEL_API_KEY: 'sk-test',
      MODEL_NAME: 'qwen-vl-max',
      MODEL_RETRY_DELAY_MS: '0',
      MODEL_TIMEOUT_MS: '200',
      SAVE_TRACES: 'true',
      TRACE_DIR: traceDir,
      GOLD_ENABLED: 'true',
      GOLD_MAX_EXAMPLES: '4',
      MODEL_SAMPLE_COUNT: '3',
      MODEL_PROFILES: JSON.stringify({ cheap: { name: 'qwen-vl-cheap', sampleCount: 1 } }),
    } as NodeJS.ProcessEnv);
    const mod = await Test.createTestingModule({ imports: [AppModule.forRoot(cfg)] })
      // 视觉探测在测试里不真的打网络：名字里带 no-vision 的模型当作不支持读图
      .overrideProvider(VisionService)
      .useValue({
        probe: async (m: { name: string; reasoningEffort?: string }) => {
          visionProbes.push({ name: m.name, reasoningEffort: m.reasoningEffort });
          return m.name === 'no-vision'
            ? { ok: false, error: 'image_url is not supported', latencyMs: 1 }
            : { ok: true, error: '', latencyMs: 1 };
        },
      })
      .compile();
    app = mod.createNestApplication({ logger: false });
    configureApp(app, cfg);
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    fake?.close();
  });

  it('请求格式正确；解析代码块里的 JSON；分数按步长取整；上游失败退还次数', async () => {
    const http = request(app.getHttpServer());
    const admin = await http.post('/api/auth/login').send(ADMIN).expect(200);
    const unit = await http.post('/api/admin/orgs').set({ authorization: `Bearer ${admin.body.token}` }).send({ name: `测试单元-${Date.now()}-${Math.random()}` }).expect(201);
    const invite = await http.post('/api/admin/invites').set({ authorization: `Bearer ${admin.body.token}` }).send({ orgId: unit.body.id, count: 1, credits: 20, expiresAt: new Date(Date.now() + 86400000).toISOString() }).expect(201);
    const reg = await http.post('/api/auth/register').send({ username: 'model_user', password: 'password-123', inviteToken: invite.body.tokens[0].token }).expect(201);
    const h = { authorization: `Bearer ${reg.body.token}` };
    const t = await http
      .put('/api/tasks')
      .set(h)
      .send({
        platformHost: 'x',
        exam: { exam: '期中', subject: '语文', q_index: '17' },
        question: { type: '阅读理解', content: { score: 6, reference: '思念外婆', command: '每点 3 分' } },
        scoreStep: 0.5,
      })
      .expect(200);

    reply = '好的，评分如下：\n```json\n{"score": 4.3, "confidence": 0.82, "ocr_text": "作者思念外婆", "points": [{"rubric": "①", "level": "full", "delta": 2, "quote": "思念外婆"}, {"rubric": "②", "level": "full", "delta": 2, "quote": "作者思念"}], "reasons": ["答出思念外婆 +3", "未答乡村生活 -2"], "comment": "要点不全"}\n```';
    const img = fakePng('m');
    const r = await http.post('/api/judge').set(h).send({ taskId: t.body.taskId, image: img }).expect(200);
    // 分数由逐点 delta 相加得到（2 + 2），不再采用模型自己写的 score
    expect(r.body).toMatchObject({ score: 4, confidence: 0.82, ocr: '作者思念外婆', model: 'qwen-vl-test', balance: 19 });
    expect(r.body.reasons).toHaveLength(2);
    // 三次采样结果一致，面板不需要提示不一致
    expect(r.body.samples).toEqual([4, 4, 4]);
    expect(r.body.scoreSpread).toBe(0);

    // trace：题目、两阶段提示词、图片、模型原始输出（含思考过程）和解析结果都落盘
    const traceFiles = readdirSync(traceDir);
    const traceJson = traceFiles.find((f) => f.endsWith('.json'));
    expect(traceJson).toBeTruthy();
    const trace = JSON.parse(readFileSync(join(traceDir, traceJson!), 'utf8'));
    expect(trace.task).toMatchObject({ questionNo: '17', maxScore: 6 });
    expect(trace.version).toBe(2); // trace 文件结构版本
    expect(trace.promptVersion).toBe(8); // 提示词/解析规则版本
    expect(trace.prompt).toContain('满分：6 分');
    expect(trace.prompt).toContain('【评分标准的读法】');
    expect(trace.prompt).toContain('【已转录的答卷文字】\n作者思念外婆');
    expect(trace.ocr).toMatchObject({ text: '作者思念外婆', attempts: 1 });
    expect(trace.ocr.prompt).toContain('逐字转录');
    expect(trace.ocr.prompt).not.toContain('评分标准');
    expect(trace.response.reasoning).toContain('先识别答卷');
    expect(trace.response.content).toContain('"points"');
    expect(trace.verdict).toMatchObject({ score: 4, confidence: 0.82, ocrText: '作者思念外婆' });
    expect(trace.attempts).toBe(4); // 1 次转录 + 3 次采样
    expect(trace.samples).toHaveLength(3);
    expect(trace.samples.map((s: any) => s.score)).toEqual([4, 4, 4]);
    expect(trace.samples[0].points[0]).toMatchObject({ rubric: '①', delta: 2, verified: true });
    expect(traceFiles.some((f) => f.endsWith('.png'))).toBe(true);

    // 第一次请求是纯转录：提示词里没有题目和评分标准，带图片
    const ocrCall = seen[0];
    expect(ocrCall.url).toBe('/v1/chat/completions');
    expect(ocrCall.auth).toBe('Bearer sk-test');
    expect(ocrCall.body.model).toBe('qwen-vl-max');
    expect(ocrCall.body.messages[0].content[0].text).toContain('逐字转录');
    expect(ocrCall.body.messages[0].content[0].text).not.toContain('【评分标准】');
    expect(ocrCall.body.messages[0].content[1]).toEqual({ type: 'image_url', image_url: { url: img } });

    // 第二次请求拿固定转录 + 评分标准打分；SCORE_WITH_IMAGE=false 时不带图片，content 为纯字符串以兼容纯文本模型
    const call = seen[1];
    expect(typeof call.body.messages[0].content).toBe('string');
    expect(call.body.messages[0].content).toContain('满分：6 分');
    expect(call.body.messages[0].content).toContain('作者思念外婆');
    expect(call.body.messages[0].content).not.toContain('先逐字识别答卷内容');

    // 上游 500：可重试，默认重试 2 次（共 3 次请求）后返回 503，退还次数
    status = 500;
    const before = seen.length;
    await http.post('/api/judge').set(h).send({ taskId: t.body.taskId, image: fakePng('n') }).expect(503);
    expect(seen.length - before).toBe(3);
    const me = await http.get('/api/auth/me').set(h).expect(200);
    expect(me.body.credits).toBe(19);
    status = 200;

    // 超时也可重试：上游一直不响应，尝试 3 次后返回 503，退还次数
    delayMs = 1000;
    const beforeTimeout = seen.length;
    await http.post('/api/judge').set(h).send({ taskId: t.body.taskId, image: fakePng('t') }).expect(503);
    expect(seen.length - beforeTimeout).toBe(3);
    delayMs = 0;
    expect((await http.get('/api/auth/me').set(h)).body.credits).toBe(19);

    // 模型乱回：502，退还次数
    reply = '我无法判断这份答卷';
    await http.post('/api/judge').set(h).send({ taskId: t.body.taskId, image: fakePng('o') }).expect(502);
    expect((await http.get('/api/auth/me').set(h)).body.credits).toBe(19);

    // health 显示真实模型名
    expect((await http.get('/api/health')).body.model).toBe('qwen-vl-max');
  });

  it('自动学习：老师确认的分数进入后续提示词，自动提交的不算示例', async () => {
    const http = request(app.getHttpServer());
    const admin = await http.post('/api/auth/login').send(ADMIN).expect(200);
    const unit = await http.post('/api/admin/orgs').set({ authorization: `Bearer ${admin.body.token}` }).send({ name: `测试单元-${Date.now()}-${Math.random()}` }).expect(201);
    const invite = await http.post('/api/admin/invites').set({ authorization: `Bearer ${admin.body.token}` }).send({ orgId: unit.body.id, count: 1, credits: 20, expiresAt: new Date(Date.now() + 86400000).toISOString() }).expect(201);
    const reg = await http.post('/api/auth/register').send({ username: 'gold_user', password: 'password-123', inviteToken: invite.body.tokens[0].token }).expect(201);
    const h = { authorization: `Bearer ${reg.body.token}` };
    const t = await http
      .put('/api/tasks')
      .set(h)
      .send({
        platformHost: 'gold.example',
        exam: { exam: '月考', subject: '语文', q_index: '9' },
        question: { type: '其他', content: { score: 6, command: '答出三点得满分' } },
      })
      .expect(200);

    ocrReply = '答案甲：强化关键核心技术攻关';
    reply = '```json\n{"score": 3, "confidence": 0.8, "ocr_text": "答案甲：强化关键核心技术攻关", "reasons": [], "comment": ""}\n```';
    const a = await http.post('/api/judge').set(h).send({ taskId: t.body.taskId, image: fakePng('ga') }).expect(200);
    await http.post(`/api/records/${a.body.gradingId}/confirm`).set(h).send({ modifiedScore: 5, isAuto: false }).expect(200);

    // 下一条评分的提示词里应该带上「答案甲 → 5 分」
    ocrReply = '答案乙：种业振兴行动';
    reply = '```json\n{"score": 2, "confidence": 0.8, "ocr_text": "答案乙", "reasons": [], "comment": ""}\n```';
    const b = await http.post('/api/judge').set(h).send({ taskId: t.body.taskId, image: fakePng('gb') }).expect(200);
    const promptB = seen[seen.length - 1].body.messages[0].content as string;
    expect(promptB).toContain('【老师已确认的评分示例】');
    expect(promptB).toContain('示例1（老师改判 5 分，原 AI 给 3 分）：答案甲');
    // 答案乙只作为当前答卷的转录出现一次，没有被当成示例
    expect((promptB.match(/答案乙/g) ?? []).length).toBe(1);

    // 自动提交的记录 finalScore 只是模型自己的分，不能当示例
    await http.post(`/api/records/${b.body.gradingId}/confirm`).set(h).send({ modifiedScore: 1, isAuto: true }).expect(200);
    ocrReply = '答案丙：数字农业建设';
    reply = '```json\n{"score": 1, "confidence": 0.8, "ocr_text": "答案丙", "reasons": [], "comment": ""}\n```';
    await http.post('/api/judge').set(h).send({ taskId: t.body.taskId, image: fakePng('gc') }).expect(200);
    const promptC = seen[seen.length - 1].body.messages[0].content as string;
    expect(promptC).toContain('示例1（老师改判 5 分，原 AI 给 3 分）：答案甲');
    expect(promptC).not.toContain('答案乙');

    // trace 里记下用了哪些示例，便于离线评测时排除泄漏样本
    const jsonFiles = readdirSync(traceDir).filter((f) => f.endsWith('.json'));
    const traces = jsonFiles.map((f) => JSON.parse(readFileSync(join(traceDir, f), 'utf8')));
    const traceA = traces.find((x) => x.verdict?.ocrText?.includes('答案甲'));
    const traceB = traces.find((x) => x.verdict?.ocrText?.includes('答案乙'));
    expect(traceB.goldExamples).toEqual([{ recordId: traceA.recordId, score: 5 }]);
  });

  it('空白答卷：只调用一次转录，直接 0 分', async () => {
    const http = request(app.getHttpServer());
    const admin = await http.post('/api/auth/login').send(ADMIN).expect(200);
    const unit = await http.post('/api/admin/orgs').set({ authorization: `Bearer ${admin.body.token}` }).send({ name: `测试单元-${Date.now()}-${Math.random()}` }).expect(201);
    const invite = await http.post('/api/admin/invites').set({ authorization: `Bearer ${admin.body.token}` }).send({ orgId: unit.body.id, count: 1, credits: 20, expiresAt: new Date(Date.now() + 86400000).toISOString() }).expect(201);
    const reg = await http.post('/api/auth/register').send({ username: 'blank_user', password: 'password-123', inviteToken: invite.body.tokens[0].token }).expect(201);
    const h = { authorization: `Bearer ${reg.body.token}` };
    const t = await http
      .put('/api/tasks')
      .set(h)
      .send({
        platformHost: 'blank.example',
        exam: { exam: '月考', subject: '语文', q_index: '2' },
        question: { type: '其他', content: { score: 6, command: '每点 2 分' } },
      })
      .expect(200);

    ocrReply = '（空白）';
    const before = seen.length;
    const r = await http.post('/api/judge').set(h).send({ taskId: t.body.taskId, image: fakePng('blank') }).expect(200);
    expect(seen.length - before).toBe(1); // 识别为空白，不再调用评分
    expect(r.body).toMatchObject({ score: 0, confidence: 0.2, ocr: '（空白）' });
    expect((await http.get('/api/auth/me').set(h)).body.credits).toBe(19);
    ocrReply = '作者思念外婆';
  });

  it('环境变量里的模型方案：测试读图能落库，但控制台删不掉', async () => {
    const http = request(app.getHttpServer());
    const admin = await http.post('/api/auth/login').send(ADMIN).expect(200);
    const ah = { authorization: `Bearer ${admin.body.token}` };

    const tested = await http.post('/api/admin/model/cheap/test').set(ah).expect(201);
    expect(tested.body).toMatchObject({ name: 'cheap', envBacked: true, vision: { ok: true } });

    // 只在 MODEL_PROFILES 里定义的方案删不掉，只能改服务器 env
    await http.delete('/api/admin/model/cheap').set(ah).expect(400);

    const list = await http.get('/api/admin/model').set(ah).expect(200);
    const cheap = list.body.profiles.find((p: { name: string }) => p.name === 'cheap');
    expect(cheap).toMatchObject({ envBacked: true, vision: { ok: true } });
  });

  it('功能开关 ocr_model 与 scoring_model：按用户分别指定识图和评分模型，评分阶段纯文本不发图', async () => {
    const http = request(app.getHttpServer());
    const admin = await http.post('/api/auth/login').send(ADMIN).expect(200);
    const ah = { authorization: `Bearer ${admin.body.token}` };
    const unit = await http.post('/api/admin/orgs').set(ah).send({ name: `测试单元-${Date.now()}-${Math.random()}` }).expect(201);
    const invite = await http.post('/api/admin/invites').set(ah).send({ orgId: unit.body.id, count: 1, credits: 20, expiresAt: new Date(Date.now() + 86400000).toISOString() }).expect(201);
    const reg = await http.post('/api/auth/register').send({ username: 'profile_user', password: 'password-123', inviteToken: invite.body.tokens[0].token }).expect(201);
    const h = { authorization: `Bearer ${reg.body.token}` };
    const t = await http
      .put('/api/tasks')
      .set(h)
      .send({ platformHost: 'profile.example', exam: { exam: '月考', subject: '语文', q_index: '3' }, question: { type: '其他', content: { score: 6 } } })
      .expect(200);

    // 不存在的模型被拒；cheap 已通过视觉探测可选作 ocr_model，也可选作 scoring_model
    await http.put('/api/admin/flags/ocr_model').set(ah).send({ scope: 'user', targetId: reg.body.user.id, value: 'nope' }).expect(400);
    await http.put('/api/admin/flags/scoring_model').set(ah).send({ scope: 'user', targetId: reg.body.user.id, value: 'nope' }).expect(400);
    await http.put('/api/admin/flags/ocr_model').set(ah).send({ scope: 'user', targetId: reg.body.user.id, value: 'cheap' }).expect(200);
    await http.put('/api/admin/flags/scoring_model').set(ah).send({ scope: 'user', targetId: reg.body.user.id, value: 'cheap' }).expect(200);

    ocrReply = '作者思念外婆';
    reply = '{"score": 3, "confidence": 0.8, "reasons": [], "comment": ""}';
    const before = seen.length;
    await http.post('/api/judge').set(h).send({ taskId: t.body.taskId, image: fakePng('profile') }).expect(200);
    const calls = seen.slice(before);
    // sampleCount=1：一次识图（带图）+ 一次评分（纯文本字符串，不发图）
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.body.model === 'qwen-vl-cheap')).toBe(true);
    expect(Array.isArray(calls[0].body.messages[0].content)).toBe(true);
    expect(typeof calls[1].body.messages[0].content).toBe('string');
    const recs = await http.get('/api/admin/records').set(ah).query({ q: 'profile_user' }).expect(200);
    expect(recs.body.items[0]).toMatchObject({ modelProfile: 'cheap', model: 'qwen-vl-test' });

    // 识图用支持视觉的 cheap，评分用纯文本模型 text-scorer：第一阶段打 qwen-vl-cheap（带图），第二阶段打 no-vision（纯字符串）
    const fakePort = (fake.address() as import('node:net').AddressInfo).port;
    await http
      .put('/api/admin/model/text-scorer')
      .set(ah)
      .send({ model: 'no-vision', baseUrl: `http://127.0.0.1:${fakePort}/v1`, apiKey: 'sk-text', sampleCount: 1 })
      .expect(200);
    await http.put('/api/admin/flags/ocr_model').set(ah).send({ scope: 'user', targetId: reg.body.user.id, value: 'text-scorer' }).expect(400);
    await http.put('/api/admin/flags/scoring_model').set(ah).send({ scope: 'user', targetId: reg.body.user.id, value: 'text-scorer' }).expect(200);
    const beforeSplit = seen.length;
    await http.post('/api/judge').set(h).send({ taskId: t.body.taskId, image: fakePng('profile-split') }).expect(200);
    const splitCalls = seen.slice(beforeSplit);
    expect(splitCalls).toHaveLength(2);
    expect(splitCalls[0].body.model).toBe('qwen-vl-cheap');
    expect(Array.isArray(splitCalls[0].body.messages[0].content)).toBe(true);
    expect(splitCalls[1].body.model).toBe('no-vision');
    expect(typeof splitCalls[1].body.messages[0].content).toBe('string');
    const splitRecs = await http.get('/api/admin/records').set(ah).query({ q: 'profile_user' }).expect(200);
    expect(splitRecs.body.items[0]).toMatchObject({ modelProfile: 'cheap → text-scorer' });

    const ev = await http.get(`/api/admin/flags/evaluate/${reg.body.user.id}`).set(ah).expect(200);
    expect(ev.body.ocr_model).toEqual({ value: 'cheap', source: 'user', targetId: reg.body.user.id });
    expect(ev.body.scoring_model).toEqual({ value: 'text-scorer', source: 'user', targetId: reg.body.user.id });
    // ocr_model / scoring_model 只在服务端用，不下发给扩展
    const mine = await http.get('/api/flags').set(h).expect(200);
    expect(mine.body.flags).not.toHaveProperty('ocr_model');
    expect(mine.body.flags).not.toHaveProperty('scoring_model');

    // default 改成纯文本模型并去掉 ocr_model 覆盖后，回退到 default 时直接拦截，不向纯文本模型发图
    await http
      .put('/api/admin/model/default')
      .set(ah)
      .send({ model: 'no-vision', baseUrl: 'http://model.test/v1' })
      .expect(200);
    await http.delete('/api/admin/flags/ocr_model').query({ scope: 'user', targetId: reg.body.user.id }).set(ah).expect(200);
    const beforeBlocked = seen.length;
    const blocked = await http.post('/api/judge').set(h).send({ taskId: t.body.taskId, image: fakePng('profile-blocked') }).expect(503);
    expect(blocked.body.message).toContain('仅支持文本');
    expect(seen.length).toBe(beforeBlocked);
  });

  it('单阶段模式（OCR_TWO_PASS=false）下 scoring_model 拒绝纯文本模型', async () => {
    const { checkFlagValue, FLAG_BY_KEY } = await import('../src/flags/flag-definitions');
    const scoringDef = FLAG_BY_KEY.get('scoring_model')!;
    expect(checkFlagValue(scoringDef, 'text-only', { models: ['default', 'text-only'], visionModels: ['default'], ocrTwoPass: true })).toBeNull();
    expect(checkFlagValue(scoringDef, 'text-only', { models: ['default', 'text-only'], visionModels: ['default'], ocrTwoPass: false })).toContain('OCR_TWO_PASS=false');
    expect(checkFlagValue(scoringDef, 'default', { models: ['default', 'text-only'], visionModels: ['default'], ocrTwoPass: false })).toBeNull();
  });

  it('Qwen/DashScope 模型 reasoningEffort=none 时附带 enable_thinking: false，非 Qwen 模型不附带', async () => {
    const http = request(app.getHttpServer());
    const admin = await http.post('/api/auth/login').send(ADMIN).expect(200);
    const ah = { authorization: `Bearer ${admin.body.token}` };
    const fakePort = (fake.address() as import('node:net').AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${fakePort}/v1`;
    const { VisionService } = await import('../src/judge/vision.service');
    const realVision = new VisionService(loadConfig({ DB_PATH: ':memory:' }));
    reply = '7';
    const beforeProbe = seen.length;
    const qwenProbe = await realVision.probe({
      baseUrl,
      apiKey: 'sk-q',
      name: 'qwen4-max',
      timeoutMs: 5000,
      temperature: 0.1,
      maxTokens: 1024,
      reasoningEffort: 'none',
      maxRetries: 0,
      retryDelayMs: 0,
      sampleCount: 1,
    });
    const gptProbe = await realVision.probe({
      baseUrl,
      apiKey: 'sk-g',
      name: 'gpt-5-mini',
      timeoutMs: 5000,
      temperature: 0.1,
      maxTokens: 1024,
      reasoningEffort: 'none',
      maxRetries: 0,
      retryDelayMs: 0,
      sampleCount: 1,
    });
    expect(qwenProbe.ok).toBe(true);
    expect(gptProbe.ok).toBe(true);
    const probeCalls = seen.slice(beforeProbe);
    expect(probeCalls).toHaveLength(2);
    expect(probeCalls[0].body.model).toBe('qwen4-max');
    expect(probeCalls[0].body.enable_thinking).toBe(false);
    expect(probeCalls[1].body.model).toBe('gpt-5-mini');
    expect(probeCalls[1].body).not.toHaveProperty('enable_thinking');

    await http
      .put('/api/admin/model/qwen-fast')
      .set(ah)
      .send({ model: 'qwen4-max', baseUrl, apiKey: 'sk-q', reasoningEffort: 'none', sampleCount: 1 })
      .expect(200);
    await http
      .put('/api/admin/model/gpt-fast')
      .set(ah)
      .send({ model: 'gpt-5-mini', baseUrl, apiKey: 'sk-g', reasoningEffort: 'none', sampleCount: 1 })
      .expect(200);
    const unit = await http.post('/api/admin/orgs').set(ah).send({ name: `思考开关-${Date.now()}` }).expect(201);
    const invite = await http.post('/api/admin/invites').set(ah).send({ orgId: unit.body.id, count: 1, credits: 10, expiresAt: new Date(Date.now() + 86400000).toISOString() }).expect(201);
    const reg = await http.post('/api/auth/register').send({ username: `think_${Date.now()}`, password: 'password-123', inviteToken: invite.body.tokens[0].token }).expect(201);
    const h = { authorization: `Bearer ${reg.body.token}` };
    const t = await http
      .put('/api/tasks')
      .set(h)
      .send({ platformHost: 'think.example', exam: { exam: '月考', subject: '语文', q_index: '9' }, question: { type: '其他', content: { score: 4 } } })
      .expect(200);

    await http.put('/api/admin/flags/ocr_model').set(ah).send({ scope: 'user', targetId: reg.body.user.id, value: 'qwen-fast' }).expect(200);
    await http.put('/api/admin/flags/scoring_model').set(ah).send({ scope: 'user', targetId: reg.body.user.id, value: 'gpt-fast' }).expect(200);
    ocrReply = '学生作答内容';
    reply = '{"score": 2, "confidence": 0.9, "reasons": [], "comment": ""}';
    const before = seen.length;
    await http.post('/api/judge').set(h).send({ taskId: t.body.taskId, image: fakePng('think-check') }).expect(200);
    const calls = seen.slice(before);
    expect(calls).toHaveLength(2);
    expect(calls[0].body.model).toBe('qwen4-max');
    expect(calls[0].body.reasoning_effort).toBe('none');
    expect(calls[0].body.enable_thinking).toBe(false);
    expect(calls[1].body.model).toBe('gpt-5-mini');
    expect(calls[1].body.reasoning_effort).toBe('none');
    expect(calls[1].body).not.toHaveProperty('enable_thinking');
  });
});

describe('功能开关', () => {
  let app: INestApplication;
  let http: ReturnType<typeof request>;
  let ah: { authorization: string };

  beforeAll(async () => {
    const cfg = loadConfig({
      DB_PATH: ':memory:', ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: ADMIN.password, INITIAL_CREDITS: '5',
      RATE_LIMIT_DEFAULT: '10000', RATE_LIMIT_AUTH: '10000', RATE_LIMIT_JUDGE: '10000',
    } as NodeJS.ProcessEnv);
    const mod = await Test.createTestingModule({ imports: [AppModule.forRoot(cfg)] })
      // 视觉探测在测试里不真的打网络：名字里带 no-vision 的模型当作不支持读图
      .overrideProvider(VisionService)
      .useValue({
        probe: async (m: { name: string; reasoningEffort?: string }) => {
          visionProbes.push({ name: m.name, reasoningEffort: m.reasoningEffort });
          return m.name === 'no-vision'
            ? { ok: false, error: 'image_url is not supported', latencyMs: 1 }
            : { ok: true, error: '', latencyMs: 1 };
        },
      })
      .compile();
    app = mod.createNestApplication({ logger: false });
    configureApp(app, cfg);
    await app.init();
    http = request(app.getHttpServer());
    const admin = await http.post('/api/auth/login').send(ADMIN).expect(200);
    ah = { authorization: `Bearer ${admin.body.token}` };
  });
  afterAll(() => app?.close());

  async function newUser(name: string, orgId?: number) {
    const uid = orgId ?? (await http.post('/api/admin/orgs').set(ah).send({ name: `u-${name}` }).expect(201)).body.id;
    const inv = await http.post('/api/admin/invites').set(ah).send({ orgId: uid, count: 1, credits: 5, expiresAt: new Date(Date.now() + 86400000).toISOString() }).expect(201);
    const r = await http.post('/api/auth/register').send({ username: name, password: 'password-123', inviteToken: inv.body.tokens[0].token }).expect(201);
    return { id: r.body.user.id as number, orgId: uid as number, h: { authorization: `Bearer ${r.body.token}` } };
  }

  it('默认值下发给扩展；普通用户不能改开关', async () => {
    const u = await newUser('flag_default');
    const r = await http.get('/api/flags').set(u.h).expect(200);
    expect(r.body.flags).toEqual({ auto_mode: true, auto_min_confidence: 0.7, min_extension_version: '' });
    await http.put('/api/admin/flags/auto_mode').set(u.h).send({ scope: 'global', value: false }).expect(403);
    await http.get('/api/flags').expect(401);
  });

  it('优先级 user > org > rollout > global > 默认；类型和取值都要校验；改动有审计', async () => {
    const a = await newUser('flag_a');
    const b = await newUser('flag_b', a.orgId);
    const c = await newUser('flag_c');
    const put = (body: object, code = 200) => http.put('/api/admin/flags/auto_min_confidence').set(ah).send(body).expect(code);
    await put({ scope: 'global', value: 'x' }, 400);
    await put({ scope: 'global', value: 1.5 }, 400);
    await put({ scope: 'org', value: 0.8 }, 400); // 缺 targetId
    await put({ scope: 'org', targetId: 99999, value: 0.8 }, 400);
    await http.put('/api/admin/flags/nope').set(ah).send({ scope: 'global', value: 1 }).expect(404);

    await put({ scope: 'global', value: 0.75 });
    await put({ scope: 'org', targetId: a.orgId, value: 0.8 });
    await put({ scope: 'user', username: 'no_such_user', value: 0.9 }, 400);
    await put({ scope: 'user', username: 'flag_a', value: 0.9 });
    const val = async (u: { h: { authorization: string } }) => (await http.get('/api/flags').set(u.h)).body.flags.auto_min_confidence;
    expect(await val(a)).toBe(0.9);
    expect(await val(b)).toBe(0.8);
    expect(await val(c)).toBe(0.75);

    // 百分比放量：100% 覆盖 global，0% 不生效；org 仍然优先
    await put({ scope: 'rollout', value: 0.85 }, 400); // 缺 percent
    await put({ scope: 'rollout', value: 0.85, percent: 100 });
    expect(await val(c)).toBe(0.85);
    expect(await val(b)).toBe(0.8);
    await put({ scope: 'rollout', value: 0.85, percent: 0 });
    expect(await val(c)).toBe(0.75);

    await http.delete('/api/admin/flags/auto_min_confidence').set(ah).query({ scope: 'user', targetId: a.id }).expect(200);
    expect(await val(a)).toBe(0.8);
    await http.delete('/api/admin/flags/auto_min_confidence').set(ah).query({ scope: 'user', targetId: a.id }).expect(404);

    const list = await http.get('/api/admin/flags').set(ah).expect(200);
    const def = list.body.flags.find((f: { key: string }) => f.key === 'auto_min_confidence');
    expect(def).toMatchObject({ type: 'number', default: 0.7, owner: expect.any(String), removeBy: expect.any(String) });
    expect(def.overrides.map((o: { scope: string }) => o.scope).sort()).toEqual(['global', 'org', 'rollout']);
    expect(def.overrides.find((o: { scope: string }) => o.scope === 'org').targetName).toBe('u-flag_a');

    const audit = await http.get('/api/admin/flags-audit').set(ah).query({ key: 'auto_min_confidence' }).expect(200);
    expect(audit.body.items[0]).toMatchObject({ scope: 'user', before: { value: 0.9, percent: null }, after: null, actorName: 'admin' });
    expect(audit.body.total).toBe(6); // global、org、user、rollout 两次、删除 user
  });

  it('auto_mode 关闭后服务端拒绝全自动提交；手动提交不受影响；置信度低于下限也拒绝', async () => {
    const u = await newUser('flag_auto');
    const t = await http.put('/api/tasks').set(u.h).send({ platformHost: 'f.example', exam: { exam: '期中', subject: '语文', q_index: '1' }, question: { type: '其他', content: { score: 6 } } }).expect(200);
    const judge = (seed: string) => http.post('/api/judge').set(u.h).send({ taskId: t.body.taskId, image: fakePng(seed) }).expect(200);
    // mock 置信度 0.3：先把这个用户的下限调到 0.2
    await http.put('/api/admin/flags/auto_min_confidence').set(ah).send({ scope: 'user', targetId: u.id, value: 0.2 }).expect(200);
    const a = await judge('fa');
    await http.post(`/api/records/${a.body.gradingId}/confirm`).set(u.h).send({ modifiedScore: 3, isAuto: true }).expect(200);

    await http.put('/api/admin/flags/auto_mode').set(ah).send({ scope: 'org', targetId: u.orgId, value: false }).expect(200);
    expect((await http.get('/api/flags').set(u.h)).body.flags.auto_mode).toBe(false);
    const b = await judge('fb');
    const denied = await http.post(`/api/records/${b.body.gradingId}/confirm`).set(u.h).send({ modifiedScore: 3, isAuto: true }).expect(403);
    expect(denied.body.message).toContain('全自动阅卷已被管理员暂停');
    await http.post(`/api/records/${b.body.gradingId}/confirm`).set(u.h).send({ modifiedScore: 3, isAuto: false }).expect(200);

    await http.delete('/api/admin/flags/auto_mode').set(ah).query({ scope: 'org', targetId: u.orgId }).expect(200);
    await http.delete('/api/admin/flags/auto_min_confidence').set(ah).query({ scope: 'user', targetId: u.id }).expect(200);
    const c = await judge('fc');
    const low = await http.post(`/api/records/${c.body.gradingId}/confirm`).set(u.h).send({ modifiedScore: 3, isAuto: true }).expect(403);
    expect(low.body.message).toContain('置信度低于 75%'); // 上一个用例设的 global 0.75
  });

  it('min_extension_version：旧版本或没带版本头的扩展不能评分和提交，返回 426', async () => {
    const u = await newUser('flag_ver');
    const t = await http.put('/api/tasks').set(u.h).send({ platformHost: 'v.example', exam: { exam: '期中', subject: '语文', q_index: '1' }, question: { type: '其他', content: { score: 6 } } }).expect(200);
    await http.put('/api/admin/flags/min_extension_version').set(ah).send({ scope: 'global', value: 'v1' }).expect(400);
    await http.put('/api/admin/flags/min_extension_version').set(ah).send({ scope: 'global', value: '0.2.0' }).expect(200);
    const body = { taskId: t.body.taskId, image: fakePng('v') };
    const old = await http.post('/api/judge').set(u.h).set('x-eg-version', '0.1.9').send(body).expect(426);
    expect(old.body).toMatchObject({ code: 'EXTENSION_OUTDATED', minVersion: '0.2.0' });
    await http.post('/api/judge').set(u.h).send(body).expect(426);
    const ok = await http.post('/api/judge').set(u.h).set('x-eg-version', '0.2.0').send(body).expect(200);
    await http.post(`/api/records/${ok.body.gradingId}/confirm`).set(u.h).set('x-eg-version', '0.1.1').send({ modifiedScore: 3 }).expect(426);
    await http.post(`/api/records/${ok.body.gradingId}/confirm`).set(u.h).set('x-eg-version', '0.10.0').send({ modifiedScore: 3 }).expect(200);
    // 其他接口（登录、拉开关）不受影响，扩展才能拿到最低版本并提示更新
    expect((await http.get('/api/flags').set(u.h).expect(200)).body.flags.min_extension_version).toBe('0.2.0');
    await http.delete('/api/admin/flags/min_extension_version').set(ah).query({ scope: 'global' }).expect(200);
    await http.post('/api/judge').set(u.h).send({ ...body, image: fakePng('v2') }).expect(200);
  });
});

describe('限流', () => {
  let app: INestApplication;
  afterAll(() => app?.close());

  it('登录接口超过 RATE_LIMIT_AUTH 返回 429，不影响 health', async () => {
    const cfg = loadConfig({ DB_PATH: ':memory:', ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'admin-password-1', RATE_LIMIT_AUTH: '3' } as NodeJS.ProcessEnv);
    const mod = await Test.createTestingModule({ imports: [AppModule.forRoot(cfg)] })
      // 视觉探测在测试里不真的打网络：名字里带 no-vision 的模型当作不支持读图
      .overrideProvider(VisionService)
      .useValue({
        probe: async (m: { name: string; reasoningEffort?: string }) => {
          visionProbes.push({ name: m.name, reasoningEffort: m.reasoningEffort });
          return m.name === 'no-vision'
            ? { ok: false, error: 'image_url is not supported', latencyMs: 1 }
            : { ok: true, error: '', latencyMs: 1 };
        },
      })
      .compile();
    app = mod.createNestApplication({ logger: false });
    configureApp(app, cfg);
    await app.init();
    const http = request(app.getHttpServer());
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await http.post('/api/auth/login').send({ username: 'x', password: 'y' })).status);
    expect(codes).toEqual([401, 401, 401, 429, 429]);
    await http.get('/api/health').expect(200);
  });
});

describe('纯函数', () => {
  it('snapScore', () => {
    expect(snapScore(5.4, 10, 1)).toBe(5);
    expect(snapScore(5.3, 10, 0.5)).toBe(5.5);
    expect(snapScore(12, 10, 1)).toBe(10);
    expect(snapScore(-1, 10, 1)).toBe(0);
    expect(() => snapScore(NaN, 10, 1)).toThrow();
  });

  it('extractJson / parseVerdict 兼容代码块与百分制置信度', () => {
    expect(extractJson('好的：\n```json\n{"score": 4}\n```')).toEqual({ score: 4 });
    const v = parseVerdict('结果 {"score":"3.6","confidence":85,"reasons":["a",1,"b"],"ocr_text":"x"}', { maxScore: 6, scoreStep: 1 }, 'm');
    expect(v).toMatchObject({ score: 4, confidence: 0.85, reasons: ['a', 'b'], ocrText: 'x', model: 'm' });
    expect(() => extractJson('没有 json')).toThrow();
  });

  it('pickGoldExamples：跳过空识别，按分数轮转覆盖不同分数段', () => {
    const rows = [
      { id: 1, finalScore: 6, ocrText: 'a' },
      { id: 2, finalScore: 6, ocrText: 'b' },
      { id: 3, finalScore: 2, ocrText: '' }, // 没有识别文字，跳过
      { id: 4, finalScore: 4, ocrText: 'c' },
      { id: 5, finalScore: null, ocrText: 'd' },
      { id: 6, finalScore: 6, ocrText: 'e' },
    ];
    expect(pickGoldExamples(rows, 3)).toEqual([
      { recordId: 4, score: 4, ocrText: 'c' },
      { recordId: 1, score: 6, ocrText: 'a' },
      { recordId: 2, score: 6, ocrText: 'b' },
    ]);
    expect(pickGoldExamples(rows, 0)).toEqual([]);
  });

  it('isBlankOcr 与转录提示词', () => {
    expect(isBlankOcr('（空白）')).toBe(true);
    expect(isBlankOcr('  \n ')).toBe(true);
    expect(isBlankOcr('①强化关键核心技术攻关')).toBe(false);
    // 转录阶段不能出现评分标准，否则模型又会按得分点补全
    expect(buildOcrPrompt()).not.toContain('评分标准');
  });

  it('评分提示词说明要点句和典型事例的计分方式', () => {
    const task = {
      subject: '语文',
      maxScore: 6,
      scoreStep: 1,
      questionType: '',
      questionText: '',
      referenceAnswer: '',
      rubric: '①强化关键核心技术自主攻关。如杂交水稻的研发实践。',
      question: {
        type: '阅读理解',
        extra: '结合材料作答。',
        content: {
          score: 6,
          title: '概括文章内容',
          reference: '参考答案文本',
          command: '①强化关键核心技术自主攻关。如杂交水稻的研发实践。',
          resource: '材料一：杂交水稻研发历程。',
          target: '写作目标文本',
          target_command: '不少于 800 字。',
          keywords: '杂交水稻；粮食安全',
        },
      },
      majorInput: { key: 'command', name: '评分细则', content: '①强化关键核心技术自主攻关。如杂交水稻的研发实践。' },
    } as unknown as Parameters<typeof buildPrompt>[0];
    const prompt = buildPrompt(task, [], '①杂交水稻育种');
    expect(prompt).toContain('【评分标准的读法】');
    expect(prompt).toContain('要点句');
    expect(prompt).toContain('典型事例');
    expect(prompt).toContain('【材料】\n材料一：杂交水稻研发历程。');
    expect(prompt).toContain('【题目/写作目标】\n写作目标文本');
    expect(prompt).toContain('【题目要求】\n不少于 800 字。');
    expect(prompt).toContain('【关键词】\n杂交水稻；粮食安全');
    expect(prompt).toContain('【补充说明】\n结合材料作答。');
  });

  it('majorInput 指向参考答案时仍把评分细则带进提示词', () => {
    const task = {
      subject: '语文',
      maxScore: 6,
      scoreStep: 1,
      questionType: '',
      questionText: '',
      referenceAnswer: '',
      rubric: '',
      question: {
        type: '阅读理解',
        content: { score: 6, reference: '参考答案文本', command: '每点 2 分，扣分不超过满分' },
      },
      majorInput: { key: 'reference', name: '参考答案', content: '参考答案文本' },
    } as unknown as Parameters<typeof buildPrompt>[0];
    const prompt = buildPrompt(task, [], '学生作答');
    expect(prompt).toContain('【评分标准】\n参考答案文本');
    expect(prompt).toContain('【评分细则】\n每点 2 分，扣分不超过满分');
    expect(prompt.match(/参考答案文本/g)).toHaveLength(1);
  });

  it('逐点判定：引用必须出现在答卷文字里，分数由 delta 汇总', () => {
    const reply = JSON.stringify({
      points: [
        { rubric: '①', level: 'full', delta: 2, quote: '强化关键核心技术攻关' },
        { rubric: '②', level: 'full', delta: 2, quote: '推动数字农业智慧农业建设' }, // 转录里没有
        { rubric: '③', level: 'partial', delta: 1, quote: '品种改良' }, // 转录里没有
      ],
      confidence: 0.9,
      reasons: [],
      comment: '',
    });
    const v = parseVerdict(reply, { maxScore: 6, scoreStep: 1 }, 'm', '①强化关键核心技术攻关，实现自主可控');
    expect(v.score).toBe(2);
    expect(v.points).toHaveLength(3);
    expect(v.points![0]).toMatchObject({ verified: true, delta: 2 });
    expect(v.points![1]).toMatchObject({ verified: false, delta: 0 });
    expect(v.points![2]).toMatchObject({ verified: false, delta: 0 });
    expect(v.confidence).toBe(0.7);
    expect(v.reasons.join('')).toContain('未采信');

    // 转录里夹着「（划掉：…）」标注时，模型引用时省略这层标注也算连续原文
    const struck = JSON.stringify({
      points: [{ rubric: '③', level: 'partial', delta: 1, quote: '采取形成改良与代用有机结合的技术路径' }],
      confidence: 0.8,
    });
    const v2 = parseVerdict(
      struck,
      { maxScore: 6, scoreStep: 1 },
      'm',
      '⑤采取形成改良与代（划掉：制）用有机结合的技术路径，选育出一批苗头',
    );
    expect(v2.points![0]).toMatchObject({ verified: true, delta: 1 });

    // 四个完整点相加超过满分时夹到 6（“答任意三点得满分”）
    const four = JSON.stringify({
      points: [
        { rubric: '①', level: 'full', delta: 2, quote: '强化关键核心技术攻关' },
        { rubric: '②', level: 'full', delta: 2, quote: '实现自主可控' },
        { rubric: '③', level: 'full', delta: 2, quote: '强化关键核心技术' },
        { rubric: '④', level: 'full', delta: 2, quote: '自主可控' },
      ],
      confidence: 0.9,
    });
    expect(parseVerdict(four, { maxScore: 6, scoreStep: 1 }, 'm', '①强化关键核心技术攻关，实现自主可控').score).toBe(6);
  });

  it('采样配置夹取', () => {
    const base = { DB_PATH: ':memory:' } as NodeJS.ProcessEnv;
    expect(loadConfig({ ...base, MODEL_SAMPLE_COUNT: '9' }).model.sampleCount).toBe(5);
    expect(loadConfig({ ...base, MODEL_SAMPLE_COUNT: '0' }).model.sampleCount).toBe(1);
  });

  it('host 匹配', () => {
    expect(normalizeHostPattern('https://*.Foo.com:8080/a')).toBe('foo.com');
    expect(hostMatches('a.b.foo.com', 'foo.com')).toBe(true);
    expect(hostMatches('evilfoo.com', 'foo.com')).toBe(false);
    expect(hostMatches('localhost:3000', 'localhost')).toBe(true);
  });

  it('MODEL_PROFILES 兼容忽略已退役字段，非法 reasoningEffort 报错', () => {
    const p = parseModelProfiles('{"fast":{"name":"qwen-vl-max","reasoningEffort":"none","ocrReasoningEffort":"none","scoreWithImage":false}}');
    expect(p.fast).toMatchObject({ name: 'qwen-vl-max', reasoningEffort: 'none' });
    expect(parseModelProfiles('{"fast":{"reasoningEffort":"off"}}').fast.reasoningEffort).toBe('');
    expect(() => parseModelProfiles('{"fast":{"reasoningEffort":"bogus"}}')).toThrow(/reasoningEffort/);
  });

  it('MODEL_PROFILES 解析与校验', () => {
    expect(parseModelProfiles('')).toEqual({});
    expect(parseModelProfiles('{"fast": {"name": "m", "baseUrl": "http://x/v1/", "reasoningEffort": "off", "sampleCount": 9}}')).toEqual({
      fast: { name: 'm', baseUrl: 'http://x/v1', reasoningEffort: '', sampleCount: 5 },
    });
    expect(() => parseModelProfiles('{')).toThrow('JSON');
    expect(() => parseModelProfiles('{"default": {}}')).toThrow('模型标识');
    expect(() => parseModelProfiles('{"a": {"maxRetries": 3}}')).toThrow('不支持字段');
    expect(() => parseModelProfiles('{"a": {"temperature": "0.1"}}')).toThrow('应为 number');
    expect(() => parseModelProfiles('{"a": {"apiKey": ""}}')).toThrow('不能为空');
    expect(() => parseModelProfiles('{"a": {"timeoutMs": -1}}')).toThrow('timeoutMs');
    expect(() => parseModelProfiles('{"a": {"timeoutMs": 0.5}}')).toThrow('timeoutMs');
    expect(() => parseModelProfiles('{"a": {"timeoutMs": 300000}}')).toThrow('timeoutMs');
    expect(() => parseModelProfiles('{"a": {"sampleCount": 2.5}}')).toThrow('正整数');
  });

  it('版本比较与放量分桶', () => {
    expect(compareVersions('0.10.0', '0.9.9')).toBeGreaterThan(0);
    expect(compareVersions('1.0', '1.0.0')).toBe(0);
    expect(compareVersions('0.1.9', '0.2.0')).toBeLessThan(0);
    expect(rolloutBucket('k', 1)).toBe(rolloutBucket('k', 1));
    const buckets = Array.from({ length: 1000 }, (_, i) => rolloutBucket('auto_mode', i));
    expect(Math.min(...buckets)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...buckets)).toBeLessThan(100);
    // 大致均匀：落在前 30% 的用户约占 30%
    const share = buckets.filter((b) => b < 30).length / buckets.length;
    expect(share).toBeGreaterThan(0.24);
    expect(share).toBeLessThan(0.36);
  });

  it('CORS 来源', () => {
    expect(isAllowedOrigin('chrome-extension://abcdefghijklmnop', [])).toBe(true);
    expect(isAllowedOrigin('https://evil.com', [])).toBe(false);
    expect(isAllowedOrigin('https://ok.com', ['https://ok.com'])).toBe(true);
    expect(isAllowedOrigin(undefined, [])).toBe(true);
  });
});
