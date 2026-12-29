import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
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
import { rawSqlite, sqliteNow } from '../common/sqlite';
import { APP_CONFIG, AppConfig } from '../config';
import { GradingTask, JudgeRecord } from '../entities';
import type { SaveRubricDto, UpsertTaskDto } from './judge.dto';
import { FlagService } from '../flags/flag.service';
import { type CorrectionReason, type TeacherPointAdjustment } from './correction';
import { GoldService } from './gold.service';
import { ModelOutputError, ModelService } from './model.service';
import { rubricBasisHash, scoreFromPoints, validateRubric, type Rubric, type RubricRule } from './rubric';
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
      // 按 docs/point-grading.md 3.4 节：用 better-sqlite3 同步事务原子读取最新分制与要点，
      // 既防止并发覆盖刚确认/清除的 rubricPoints，也保证分制变更时不会跳过复检。
      const db = rawSqlite(this.tasks.manager.connection);
      db.transaction(() => {
        const row = db
          .prepare('SELECT maxScore, scoreStep, rubricPoints, rubricVersion FROM tasks WHERE id = ? AND userId = ?')
          .get(existing.id, userId) as
          | { maxScore: number; scoreStep: number; rubricPoints: string | null; rubricVersion: number | null }
          | undefined;
        if (!row) throw new NotFoundException('阅卷任务不存在');
        const currentRubric = row.rubricPoints ? (JSON.parse(row.rubricPoints) as Rubric) : null;
        const scaleChanged = row.maxScore !== structure.maxScore || row.scoreStep !== structure.scoreStep;
        let nextRubric = currentRubric;
        let nextVer = Math.max(row.rubricVersion ?? 0, currentRubric?.version ?? 0);
        if (scaleChanged && currentRubric) {
          nextVer += 1;
          const err = validateRubric(currentRubric, structure.maxScore, structure.scoreStep);
          nextRubric = {
            ...currentRubric,
            version: nextVer,
            ...(err ? { confirmedBy: null, confirmedAt: null } : {}),
          };
        }
        db.prepare(
          `UPDATE tasks
             SET exam = ?, question = ?, majorInput = ?,
                 examTitle = ?, questionNo = ?, subject = ?, questionType = ?,
                 maxScore = ?, scoreStep = ?, questionText = ?, referenceAnswer = ?, rubric = ?,
                 rubricPoints = ?, rubricVersion = ?, updatedAt = ?
           WHERE id = ? AND userId = ?`,
        ).run(
          JSON.stringify(exam),
          JSON.stringify(question),
          JSON.stringify(majorInput),
          flat.examTitle,
          flat.questionNo,
          flat.subject,
          flat.questionType,
          structure.maxScore,
          structure.scoreStep,
          flat.questionText,
          flat.referenceAnswer,
          flat.rubric,
          nextRubric ? JSON.stringify(nextRubric) : null,
          nextVer,
          sqliteNow(),
          existing.id,
          userId,
        );
      })();
      return toTaskInfo(await this.taskEntity(userId, existing.id));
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
      // 功能开关 ocr_model / scoring_model 分别决定识图与评分所用的模型，记在评分记录上便于对比
      const [ocrProfile, scoringProfile] = await Promise.all([
        this.flags.get<string>('ocr_model', userId),
        this.flags.get<string>('scoring_model', userId),
      ]);
      rec.modelProfile = ocrProfile === scoringProfile ? scoringProfile : `${ocrProfile} → ${scoringProfile}`;
      const v = await this.model.grade(task, image, sha256, rec.id, examples, { ocrProfile, scoringProfile }, ocrKeywords);
      Object.assign(rec, {
        status: 'done',
        aiScore: v.score,
        confidence: v.confidence,
        reasons: v.reasons,
        comment: v.comment,
        ocrText: v.ocrText,
        points: v.points ?? null,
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
  async confirm(
    userId: number,
    gradingId: string,
    modifiedScore: number,
    isAuto = false,
    correction?: {
      correctionReason?: CorrectionReason;
      correctionNote?: string;
      finalPoints?: TeacherPointAdjustment[];
    },
  ) {
    const r = await this.records.findOneBy({ gradingId, userId });
    if (!r || r.status !== 'done') throw new NotFoundException('评分记录不存在');
    const task = await this.taskEntity(userId, r.taskId);
    if (modifiedScore > task.maxScore) throw new BadRequestException('分数超过满分');
    // 全自动提交：不能只靠扩展自觉，服务端再按开关校验一次（关掉、或置信度低于下限都拒绝）
    if (isAuto) await this.flags.assertAutoAllowed(userId, r.confidence);
    r.finalScore = modifiedScore;
    r.autoSubmitted = isAuto;
    if (isAuto) {
      r.correctionReason = null;
      r.correctionNote = '';
      r.finalPoints = null;
    } else {
      const note = correction?.correctionNote?.trim().slice(0, 200) ?? '';
      let pts: TeacherPointAdjustment[] | null = null;
      if (correction?.finalPoints?.length) {
        const confirmed = task.rubricPoints?.confirmedAt && task.rubricPoints.points?.length ? task.rubricPoints : null;
        if (confirmed) {
          const byId = new Map(confirmed.points.map((rp) => [rp.id, rp]));
          const pointScores: Record<string, number> = {};
          const normalized: TeacherPointAdjustment[] = [];
          for (const p of correction.finalPoints) {
            const key = p.rubric.trim().slice(0, 32);
            const rp = byId.get(key);
            if (!rp) throw new BadRequestException(`未知采分点：${key}`);
            const d = Number(p.delta);
            if (!Number.isFinite(d) || d < 0 || d > rp.score + 1e-6) {
              throw new BadRequestException(`采分点 ${key} 分值超出范围`);
            }
            pointScores[rp.id] = d;
            normalized.push({ rubric: rp.id, level: p.level, delta: d });
          }
          const expected = scoreFromPoints(confirmed, pointScores, task.maxScore, task.scoreStep);
          if (Math.abs(expected - modifiedScore) > 1e-6) {
            throw new BadRequestException('逐点得分汇总与最终分数不一致');
          }
          pts = normalized;
        } else {
          pts = correction.finalPoints.map((p) => ({
            rubric: p.rubric.trim().slice(0, 32),
            level: p.level,
            delta: Math.max(Number(p.delta), 0),
          }));
        }
      }
      r.correctionReason = correction?.correctionReason ?? null;
      r.correctionNote = note;
      r.finalPoints = pts;
    }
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
    const ocrProfile = await this.flags.get<string>('ocr_model', userId);
    return this.model.ocrDocumentImage(image, ocrProfile);
  }

  /** AI 整页布局识别：分析候选 canvas/img 组合关系与真实可见区（不扣阅卷次数） */
  async assistDetectLayout(
    userId: number,
    image: string,
    candidates: {
      id: number;
      tag: 'canvas' | 'img';
      rect: { x: number; y: number; w: number; h: number };
      visibleRect: { x: number; y: number; w: number; h: number };
      clipped: boolean;
      overlaps?: number[];
    }[],
  ) {
    this.decodeImage(image);
    const ocrProfile = await this.flags.get<string>('ocr_model', userId);
    return this.model.detectPageLayout(image, candidates, ocrProfile);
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
    const scoringProfile = await this.flags.get<string>('scoring_model', userId);
    return this.model.optimizeRubric(input, scoringProfile);
  }

  /** 提交前 AI 内容核查（不扣阅卷次数） */
  async assistCheckContent(
    userId: number,
    input: { subject: string; questionType?: string; fieldName: string; content: string },
  ): Promise<{ ok: boolean; reason: string; suggestion?: string }> {
    const scoringProfile = await this.flags.get<string>('scoring_model', userId);
    return this.model.checkQuestionContent(input, scoringProfile);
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

  // ---------- 结构化得分要点（docs/point-grading.md A 期） ----------

  async draftRubric(userId: number, taskId: number): Promise<{ draft: Rubric }> {
    const task = await this.taskEntity(userId, taskId);
    const c = task.question?.content ?? {};
    const hasAnyBasis = Boolean(
      task.rubric?.trim() ||
        task.referenceAnswer?.trim() ||
        task.questionText?.trim() ||
        (typeof c.command === 'string' && c.command.trim()) ||
        (typeof c.target_command === 'string' && c.target_command.trim()) ||
        (typeof task.question?.extra === 'string' && task.question.extra.trim()),
    );
    if (!hasAnyBasis) {
      throw new BadRequestException('请先填写题目、参考答案或评分标准后再生成得分要点');
    }
    const scoringProfile = await this.flags.get<string>('scoring_model', userId);
    const generated = await this.model.draftRubricPoints(task, scoringProfile);
    const nextVer = Math.max(task.rubricVersion ?? 0, task.rubricPoints?.version ?? 0) + 1;
    const draft: Rubric = {
      points: generated.points,
      rule: generated.rule,
      version: nextVer,
      basis: rubricBasisHash(task),
      fromReference: generated.fromReference,
      confirmedBy: null,
      confirmedAt: null,
    };
    return { draft };
  }

  async saveRubric(userId: number, taskId: number, dto: SaveRubricDto): Promise<TaskInfo> {
    if (dto.rule.kind === 'best' && (!Number.isInteger(dto.rule.n) || (dto.rule.n ?? 0) < 1)) {
      throw new BadRequestException('汇总规则为「任答 N 点」时，必须指定有效的正整数 n');
    }
    const rule: RubricRule =
      dto.rule.kind === 'best'
        ? { kind: 'best', n: dto.rule.n! }
        : { kind: 'sum' };
    // 直接使用 DTO 传入的原始数值做步长与范围校验，避免预舍入放过非法小数（如 1.001）
    const points = dto.points.map((p, idx) => ({
      id: p.id.trim() || `p${idx + 1}`,
      label: p.label.trim() || `要点${idx + 1}`,
      text: p.text.trim(),
      examples: p.examples.trim(),
      score: Number(p.score),
      allowPartial: Boolean(p.allowPartial),
    }));

    const db = rawSqlite(this.tasks.manager.connection);
    db.transaction(() => {
      const row = db
        .prepare(
          'SELECT maxScore, scoreStep, questionText, referenceAnswer, rubric, question, rubricPoints, rubricVersion FROM tasks WHERE id = ? AND userId = ?',
        )
        .get(taskId, userId) as
        | {
            maxScore: number;
            scoreStep: number;
            questionText: string;
            referenceAnswer: string;
            rubric: string;
            question: string | null;
            rubricPoints: string | null;
            rubricVersion: number | null;
          }
        | undefined;
      if (!row) throw new NotFoundException('阅卷任务不存在');
      const currentRubric = row.rubricPoints ? (JSON.parse(row.rubricPoints) as Rubric) : null;
      const currentQuestion = row.question ? (JSON.parse(row.question) as GradingTask['question']) : null;
      const currentBasis = rubricBasisHash({
        questionText: row.questionText,
        referenceAnswer: row.referenceAnswer,
        rubric: row.rubric,
        question: currentQuestion,
      });
      if (dto.basis && dto.basis !== currentBasis) {
        throw new ConflictException('题目或评分标准已在其他地方更新，请刷新后重新核对要点再确认');
      }
      const currentVer = Math.max(row.rubricVersion ?? 0, currentRubric?.version ?? 0);
      if (dto.expectedVersion !== undefined && dto.expectedVersion !== currentVer) {
        throw new ConflictException('得分要点已被其他窗口修改，请刷新后重新确认');
      }
      const err = validateRubric({ points, rule }, row.maxScore, row.scoreStep);
      if (err) throw new BadRequestException(err);

      const nextVer = currentVer + 1;
      const rubricPoints: Rubric = {
        points,
        rule,
        version: nextVer,
        basis: currentBasis,
        ...(dto.fromReference ? { fromReference: true } : {}),
        confirmedBy: userId,
        confirmedAt: new Date().toISOString(),
      };
      db.prepare('UPDATE tasks SET rubricPoints = ?, rubricVersion = ?, updatedAt = ? WHERE id = ? AND userId = ?').run(
        JSON.stringify(rubricPoints),
        nextVer,
        sqliteNow(),
        taskId,
        userId,
      );
    })();
    return toTaskInfo(await this.taskEntity(userId, taskId));
  }

  async clearRubric(userId: number, taskId: number, expectedVersion?: number): Promise<TaskInfo> {
    const db = rawSqlite(this.tasks.manager.connection);
    db.transaction(() => {
      const row = db
        .prepare('SELECT rubricPoints, rubricVersion FROM tasks WHERE id = ? AND userId = ?')
        .get(taskId, userId) as { rubricPoints: string | null; rubricVersion: number | null } | undefined;
      if (!row) throw new NotFoundException('阅卷任务不存在');
      const currentRubric = row.rubricPoints ? (JSON.parse(row.rubricPoints) as Rubric) : null;
      const currentVer = Math.max(row.rubricVersion ?? 0, currentRubric?.version ?? 0);
      if (expectedVersion !== undefined && expectedVersion !== currentVer) {
        throw new ConflictException('得分要点已被其他窗口修改，请刷新后再操作');
      }
      // 删除现有要点同样消耗一个修订号，防止清除前打开的旧表单误把已删除的要点写回
      const nextVer = currentRubric ? currentVer + 1 : currentVer;
      db.prepare('UPDATE tasks SET rubricPoints = NULL, rubricVersion = ?, updatedAt = ? WHERE id = ? AND userId = ?').run(
        nextVer,
        sqliteNow(),
        taskId,
        userId,
      );
    })();
    return toTaskInfo(await this.taskEntity(userId, taskId));
  }

  // ---------- 考情分析报告 ----------

  async taskAnalytics(userId: number, taskId: number) {
    const task = await this.taskEntity(userId, taskId);
    return this.computeTaskAnalytics(userId, task);
  }

  private async computeTaskAnalytics(userId: number, task: GradingTask) {
    const rows = await this.records.find({
      where: { userId, taskId: task.id, status: 'done' },
      select: ['id', 'imageSha256', 'aiScore', 'finalScore', 'confirmedAt', 'reasons', 'createdAt'],
      order: { id: 'DESC' },
    });

    // 按答卷 imageSha256 去重：同一份答卷重评（force: true）只取一条代表记录
    // 优先最新确认（按 confirmedAt 降序，相同则按 id 降序），均未确认则取最新完成的记录
    const byPaper = new Map<string, (typeof rows)[number]>();
    for (const r of rows) {
      const prev = byPaper.get(r.imageSha256);
      if (!prev) {
        byPaper.set(r.imageSha256, r);
        continue;
      }
      if (r.confirmedAt && !prev.confirmedAt) {
        byPaper.set(r.imageSha256, r);
      } else if (r.confirmedAt && prev.confirmedAt) {
        const tNew = new Date(r.confirmedAt).getTime();
        const tPrev = new Date(prev.confirmedAt).getTime();
        if (tNew > tPrev || (tNew === tPrev && r.id > prev.id)) {
          byPaper.set(r.imageSha256, r);
        }
      }
    }

    const maxScore = task.maxScore;
    let total = 0;
    let skippedOutOfScale = 0;
    let confirmed = 0;
    let sumScore = 0;
    let fullCount = 0;
    let passCount = 0;
    let lowCount = 0;
    let driftSum = 0;
    const bucketMap = new Map<number, number>();
    const reasonMap = new Map<string, number>();

    for (const r of byPaper.values()) {
      const aiScore = r.aiScore ?? 0;
      const effectiveScore = r.finalScore ?? aiScore;
      // 任务改小满分后，超出当前满分的旧尺度记录不混入当前分布与满分率
      if (effectiveScore > maxScore + 1e-6) {
        skippedOutOfScale += 1;
        continue;
      }
      total += 1;
      sumScore += effectiveScore;
      if (r.confirmedAt) {
        confirmed += 1;
        driftSum += Math.abs(effectiveScore - aiScore);
      }
      if (effectiveScore >= maxScore - 1e-6) fullCount += 1;
      if (maxScore > 0 && effectiveScore / maxScore >= 0.6 - 1e-6) passCount += 1;
      if (maxScore > 0 && effectiveScore / maxScore < 0.3) lowCount += 1;
      const key = Math.round(effectiveScore * 100) / 100;
      bucketMap.set(key, (bucketMap.get(key) ?? 0) + 1);

      if (effectiveScore < maxScore - 1e-6 && Array.isArray(r.reasons)) {
        for (const raw of r.reasons) {
          const text = typeof raw === 'string' ? raw.trim() : '';
          if (!text) continue;
          reasonMap.set(text, (reasonMap.get(text) ?? 0) + 1);
        }
      }
    }

    const distribution = [...bucketMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([score, count]) => ({
        score,
        count,
        ratio: total > 0 ? Math.round((count / total) * 1000) / 1000 : 0,
      }));

    const topReasons = [...reasonMap.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([reason, count]) => ({ reason, count }));

    return {
      taskId: task.id,
      examTitle: task.examTitle,
      questionNo: task.questionNo,
      subject: task.subject,
      maxScore,
      total,
      skippedOutOfScale,
      confirmed,
      avgScore: total > 0 ? Math.round((sumScore / total) * 100) / 100 : 0,
      fullRate: total > 0 ? Math.round((fullCount / total) * 1000) / 1000 : 0,
      passRate: total > 0 ? Math.round((passCount / total) * 1000) / 1000 : 0,
      lowRate: total > 0 ? Math.round((lowCount / total) * 1000) / 1000 : 0,
      avgDrift: confirmed > 0 ? Math.round((driftSum / confirmed) * 100) / 100 : null,
      distribution,
      topReasons,
    };
  }

  async generateTaskAnalyticsReport(userId: number, taskId: number) {
    // 统计与报告共用同一次读取的 task 对象，保证满分与题目口径一致
    const task = await this.taskEntity(userId, taskId);
    const stats = await this.computeTaskAnalytics(userId, task);
    if (stats.total === 0) {
      throw new BadRequestException('该题还没有符合当前满分的已完成评分记录，请先批改后再生成考情分析报告');
    }
    const profile = await this.flags.get<string>('scoring_model', userId);
    const report = await this.model.generateAnalyticsReport(
      {
        subject: task.subject,
        examTitle: task.examTitle,
        questionNo: task.questionNo,
        questionType: task.questionType,
        maxScore: task.maxScore,
        questionText: task.questionText,
        rubric: task.rubric,
        total: stats.total,
        avgScore: stats.avgScore,
        fullRate: stats.fullRate,
        passRate: stats.passRate,
        lowRate: stats.lowRate,
        distribution: stats.distribution,
      },
      profile,
    );
    return { stats, report };
  }
}
