import {
  BadGatewayException,
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash } from 'node:crypto';
import { In, Repository } from 'typeorm';
import { BillingService } from '../billing/billing.service';
import { APP_CONFIG, AppConfig } from '../config';
import { GradingTask, JudgeRecord } from '../entities';
import type { UpsertTaskDto } from './judge.dto';
import { FlagService } from '../flags/flag.service';
import { GoldService } from './gold.service';
import { ModelOutputError, ModelService } from './model.service';
import {
  GradingInfo,
  TaskInfo,
  newGradingId,
  newJudgeId,
  normalizeTaskInput,
  toGradingInfo,
  toTaskInfo,
} from './task-info';

@Injectable()
export class JudgeService {
  private readonly log = new Logger('Judge');
  /** 同一用户同一张图并发请求时合并成一次 */
  private readonly inflight = new Map<string, Promise<GradingInfo>>();

  constructor(
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    @InjectRepository(GradingTask) private readonly tasks: Repository<GradingTask>,
    @InjectRepository(JudgeRecord) private readonly records: Repository<JudgeRecord>,
    private readonly billing: BillingService,
    private readonly model: ModelService,
    private readonly gold: GoldService,
    private readonly flags: FlagService,
  ) {}

  // ---------- 任务 ----------

  async findTask(userId: number, platformHost: string, exam: string, qIndex: string): Promise<TaskInfo | null> {
    const t = await this.tasks.findOne({
      where: { userId, platformHost, examTitle: exam, questionNo: qIndex },
      order: { updatedAt: 'DESC' },
    });
    return t ? toTaskInfo(t) : null;
  }

  private async taskEntity(userId: number, id: number): Promise<GradingTask> {
    const t = await this.tasks.findOneBy({ id, userId });
    if (!t) throw new NotFoundException('阅卷任务不存在');
    return t;
  }

  /** 单题也带上和列表一样的统计（已评、已确认），控制台定位到最近 200 题以外的题时要用 */
  async getTask(userId: number, id: number): Promise<TaskInfo & { judged: number; confirmed: number }> {
    const t = await this.taskEntity(userId, id);
    const c = (await this.judgeCounts(userId, [t.id])).get(t.id);
    return { ...toTaskInfo(t), judged: c?.judged ?? 0, confirmed: c?.confirmed ?? 0 };
  }

  /** 每题成功评分数和已确认数；taskIds 不传则统计该用户全部任务 */
  private async judgeCounts(userId: number, taskIds?: number[]) {
    const qb = this.records
      .createQueryBuilder('r')
      .select('r.taskId', 'taskId')
      .addSelect('COUNT(*)', 'total')
      .addSelect('SUM(CASE WHEN r.confirmedAt IS NOT NULL THEN 1 ELSE 0 END)', 'confirmed')
      .where('r.userId = :userId AND r.status = :s', { userId, s: 'done' });
    if (taskIds) qb.andWhere('r.taskId IN (:...taskIds)', { taskIds });
    const rows = await qb.groupBy('r.taskId').getRawMany<{ taskId: number; total: number; confirmed: number }>();
    return new Map(rows.map((c) => [Number(c.taskId), { judged: Number(c.total), confirmed: Number(c.confirmed ?? 0) }]));
  }

  /** 平台 + 考试 + 题号相同则更新，否则新建 */
  async upsertTask(userId: number, dto: UpsertTaskDto): Promise<TaskInfo> {
    const { exam, question, majorInput, flat } = normalizeTaskInput(dto);
    const existing = await this.tasks.findOne({
      where: { userId, platformHost: dto.platformHost, examTitle: flat.examTitle, questionNo: flat.questionNo },
      order: { updatedAt: 'DESC' },
    });
    const structure = { exam, question, majorInput, ...flat, scoreStep: dto.scoreStep ?? 1 };
    if (existing) {
      return toTaskInfo(await this.tasks.save(Object.assign(existing, structure)));
    }
    return toTaskInfo(
      await this.tasks.save(
        this.tasks.create({
          userId,
          platformHost: dto.platformHost,
          judgeId: newJudgeId(),
          ...structure,
        }),
      ),
    );
  }

  async listTasks(userId: number) {
    const rows = await this.tasks.find({ where: { userId }, order: { updatedAt: 'DESC' }, take: 200 });
    const byId = await this.judgeCounts(userId);
    return rows.map((t) => ({
      ...toTaskInfo(t),
      judged: byId.get(t.id)?.judged ?? 0,
      confirmed: byId.get(t.id)?.confirmed ?? 0,
    }));
  }

  async deleteTask(userId: number, id: number) {
    const t = await this.taskEntity(userId, id);
    await this.records.delete({ userId, taskId: t.id });
    await this.tasks.delete({ id: t.id });
    return { ok: true };
  }

  // ---------- 评分 ----------

  private decodeImage(dataUrl: string): { bytes: number; sha256: string } {
    const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
    const buf = Buffer.from(b64, 'base64');
    if (buf.length < 100) throw new BadRequestException('答卷图片为空或太小');
    if (buf.length > this.cfg.maxImageBytes)
      throw new PayloadTooLargeException(`答卷图片超过 ${Math.round(this.cfg.maxImageBytes / 1024 / 1024)}MB`);
    return { bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex') };
  }

  async judge(userId: number, taskId: number, image: string, force = false, keywords?: string): Promise<GradingInfo> {
    const task = await this.taskEntity(userId, taskId);
    const { sha256 } = this.decodeImage(image);
    const customKeywords = keywords?.trim() || undefined;
    const rawTaskKw = task.question?.content?.keywords;
    const taskKeywords = (typeof rawTaskKw === 'string' ? rawTaskKw.trim() : '') || undefined;
    const effectiveKeywords = customKeywords ?? taskKeywords;

    if (!force) {
      const prev = await this.records.findOne({
        where: { userId, taskId, imageSha256: sha256, status: 'done' },
        order: { id: 'DESC' },
      });
      if (prev) return toGradingInfo(prev, task, true, this.billing.balance(userId));
    }

    const key = `${userId}:${taskId}:${sha256}:${effectiveKeywords ?? ''}`;
    const running = this.inflight.get(key);
    if (running) return running;
    const p = this.runJudge(userId, task, image, sha256, effectiveKeywords).finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  /** 先扣费再调模型；模型失败则退还并记一条失败记录 */
  private async runJudge(
    userId: number,
    task: GradingTask,
    image: string,
    sha256: string,
    ocrKeywords?: string,
  ): Promise<GradingInfo> {
    let rec = await this.records.save(
      this.records.create({
        userId,
        taskId: task.id,
        gradingId: newGradingId(),
        imageSha256: sha256,
        status: 'failed',
        charged: false,
      }),
    );
    try {
      this.billing.adjust(userId, -1, 'judge', rec.id, `任务 #${task.id}`);
    } catch (e) {
      // 余额不足等：这条记录还没开始评分，直接删掉，避免留下空的失败记录
      await this.records.delete({ id: rec.id });
      throw e;
    }
    rec.charged = true;

    const started = Date.now();
    try {
      // 自动学习：把本题老师确认过的成绩作为评分示例，帮模型校准尺度
      const examples = await this.gold.forTask(userId, task.id, rec.id);
      // 功能开关 model_profile 决定这个用户用哪套模型方案，记在评分记录上便于对比
      const profile = await this.flags.get<string>('model_profile', userId);
      rec.modelProfile = profile;
      const v = await this.model.grade(task, image, sha256, rec.id, examples, profile, ocrKeywords);
      Object.assign(rec, {
        status: 'done',
        aiScore: v.score,
        confidence: v.confidence,
        reasons: v.reasons,
        comment: v.comment,
        ocrText: v.ocrText,
        model: v.model,
        latencyMs: Date.now() - started,
      });
      rec = await this.records.save(rec);
      return toGradingInfo(rec, task, false, this.billing.balance(userId), {
        samples: v.samples,
        scoreSpread: v.spread,
      });
    } catch (e) {
      this.billing.adjust(userId, 1, 'refund', rec.id, '评分失败退还');
      rec.charged = false;
      rec.error = (e as Error).message.slice(0, 500);
      rec.latencyMs = Date.now() - started;
      await this.records.save(rec);
      if (e instanceof ModelOutputError) {
        this.log.warn(`任务 #${task.id} 模型输出无法解析：${(e as Error).message}`);
        throw new BadGatewayException(`模型输出无法解析：${(e as Error).message}，本次不扣次数`);
      }
      throw e;
    }
  }

  /** gradingId 是原版 submitScore 用的标识 */
  async confirm(userId: number, gradingId: string, modifiedScore: number, isAuto = false) {
    const r = await this.records.findOneBy({ gradingId, userId });
    if (!r || r.status !== 'done') throw new NotFoundException('评分记录不存在');
    const task = await this.taskEntity(userId, r.taskId);
    if (modifiedScore > task.maxScore) throw new BadRequestException('分数超过满分');
    // 全自动提交：不能只靠扩展自觉，服务端再按开关校验一次（关掉、或置信度低于下限都拒绝）
    if (isAuto) await this.flags.assertAutoAllowed(userId, r.confidence);
    r.finalScore = modifiedScore;
    r.autoSubmitted = isAuto;
    r.confirmedAt = new Date();
    await this.records.save(r);
    return { ok: true };
  }

  async listRecords(userId: number, taskId: number | undefined, page = 1, pageSize = 20) {
    const where = taskId ? { userId, taskId } : { userId };
    const [items, total] = await this.records.findAndCount({
      where,
      order: { id: 'DESC' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    });
    const tasks = items.length
      ? await this.tasks.findBy({ id: In([...new Set(items.map((r) => r.taskId))]) })
      : [];
    const byId = new Map(tasks.map((t) => [t.id, t]));
    return {
      items: items.map((r) => {
        const task = byId.get(r.taskId);
        if (!task) return { ...r, gradingId: r.gradingId ?? '' };
        const view = toGradingInfo(r, task, false, this.billing.balance(userId));
        return {
          ...view,
          status: r.status,
          charged: r.charged,
          error: r.error,
          createdAt: r.createdAt,
          confirmedAt: r.confirmedAt,
        };
      }),
      total,
      page,
      pageSize,
    };
  }

  /** 单条评分记录详情；只能看自己的 */
  async recordDetail(userId: number, gradingId: string) {
    const r = await this.records.findOneBy({ userId, gradingId });
    if (!r) return null;
    const task = await this.tasks.findOneBy({ id: r.taskId });
    // 任务被删掉时详情字段不全，按不存在处理，避免前端读到缺字段的对象
    if (!task) return null;
    const view = toGradingInfo(r, task, false, this.billing.balance(userId));
    return {
      ...view,
      status: r.status,
      charged: r.charged,
      error: r.error,
      modelProfile: r.modelProfile,
      latencyMs: r.latencyMs,
      createdAt: r.createdAt,
      confirmedAt: r.confirmedAt,
      task: {
        examTitle: task.examTitle,
        questionNo: task.questionNo,
        subject: task.subject,
        questionType: task.questionType,
        platformHost: task.platformHost,
        maxScore: task.maxScore,
      },
    };
  }

  /** 识图输入：提取题干/参考答案/评分细则图片文字（不扣阅卷次数） */
  async assistOcr(userId: number, image: string): Promise<{ text: string }> {
    this.decodeImage(image);
    const profile = await this.flags.get<string>('model_profile', userId);
    return this.model.ocrDocumentImage(image, profile);
  }

  /** AI 智能优化评分细则（不扣阅卷次数） */
  async assistOptimizeRubric(
    userId: number,
    input: {
      subject: string;
      questionType?: string;
      maxScore?: number;
      title?: string;
      reference?: string;
      rubric: string;
    },
  ): Promise<{ optimized: string }> {
    const profile = await this.flags.get<string>('model_profile', userId);
    return this.model.optimizeRubric(input, profile);
  }

  /** 提交前 AI 内容核查（不扣阅卷次数） */
  async assistCheckContent(
    userId: number,
    input: { subject: string; questionType?: string; fieldName: string; content: string },
  ): Promise<{ ok: boolean; reason: string; suggestion?: string }> {
    const profile = await this.flags.get<string>('model_profile', userId);
    return this.model.checkQuestionContent(input, profile);
  }

  /** 个人用量：近 days 天每天的评分量、失败数，以及总体的平均偏差和自动提交比例 */
  async myStats(userId: number, days = 30) {
    const span = Math.min(Math.max(Math.floor(days) || 30, 1), 180);
    const rows = await this.records
      .createQueryBuilder('r')
      .select("date(r.createdAt)", 'day')
      .addSelect("SUM(CASE WHEN r.status = 'done' THEN 1 ELSE 0 END)", 'done')
      .addSelect("SUM(CASE WHEN r.status = 'failed' THEN 1 ELSE 0 END)", 'failed')
      .where("r.userId = :userId AND r.createdAt >= date('now', :from)", { userId, from: `-${span - 1} days` })
      .groupBy("date(r.createdAt)")
      .orderBy('day', 'ASC')
      .getRawMany<{ day: string; done: number; failed: number }>();
    const summary = await this.records
      .createQueryBuilder('r')
      .select("SUM(CASE WHEN r.status = 'done' THEN 1 ELSE 0 END)", 'done')
      .addSelect("SUM(CASE WHEN r.status = 'failed' THEN 1 ELSE 0 END)", 'failed')
      .addSelect("SUM(CASE WHEN r.autoSubmitted THEN 1 ELSE 0 END)", 'autoSubmitted')
      .addSelect('AVG(CASE WHEN r.finalScore IS NOT NULL THEN ABS(r.finalScore - r.aiScore) END)', 'avgDrift')
      .addSelect('AVG(CASE WHEN r.status = :done THEN r.confidence END)', 'avgConfidence')
      .where('r.userId = :userId', { userId, done: 'done' })
      .getRawOne<{ done: number; failed: number; autoSubmitted: number; avgDrift: number | null; avgConfidence: number | null }>();
    return {
      days: span,
      daily: rows.map((d) => ({ day: d.day, done: Number(d.done), failed: Number(d.failed) })),
      totals: {
        done: Number(summary?.done ?? 0),
        failed: Number(summary?.failed ?? 0),
        autoSubmitted: Number(summary?.autoSubmitted ?? 0),
        avgDrift: summary?.avgDrift == null ? null : Number(summary.avgDrift),
        avgConfidence: summary?.avgConfidence == null ? null : Number(summary.avgConfidence),
      },
    };
  }
}
