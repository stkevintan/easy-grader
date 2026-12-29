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
import type { AuthUser } from '../common/auth.guard';
import { rawSqlite, sqliteNow } from '../common/sqlite';
import { APP_CONFIG, AppConfig } from '../config';
import { GradingTask, JudgeRecord, User } from '../entities';
import type { ListQuery, RecordFiltersQuery, SaveRubricDto, UpsertTaskDto } from './judge.dto';
import { FlagService } from '../flags/flag.service';
import { TraceService } from '../trace/trace.service';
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

type SortDir = 'ASC' | 'DESC';

type RecordSortField =
  | 'id'
  | 'createdAt'
  | 'username'
  | 'examTitle'
  | 'questionNo'
  | 'status'
  | 'aiScore'
  | 'finalScore'
  | 'scoreDiff'
  | 'confidence'
  | 'autoSubmitted'
  | 'latencyMs';

const RECORD_SORT_COLUMNS: Record<RecordSortField, string> = {
  id: 'r.id',
  createdAt: 'r.createdAt',
  username: 'u.username',
  examTitle: 't.examTitle',
  questionNo: 't.questionNo',
  status: 'r.status',
  aiScore: 'r.aiScore',
  finalScore: 'r.finalScore',
  scoreDiff: 'scoreDiff',
  confidence: 'r.confidence',
  autoSubmitted: 'r.autoSubmitted',
  latencyMs: 'r.latencyMs',
};

export function parseRecordSorts(raw?: string): { field: RecordSortField; dir: SortDir }[] {
  if (!raw?.trim()) return [];
  const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length > 5) throw new BadRequestException('最多支持 5 级排序');
  const seen = new Set<RecordSortField>();
  const out: { field: RecordSortField; dir: SortDir }[] = [];
  for (const part of parts) {
    const [rawField, rawDir] = part.split(':').map((s) => s.trim());
    if (!rawField || !Object.hasOwn(RECORD_SORT_COLUMNS, rawField)) {
      throw new BadRequestException(`不支持的排序字段：${rawField || part}`);
    }
    const dirUpper = (rawDir || 'desc').toUpperCase();
    if (dirUpper !== 'ASC' && dirUpper !== 'DESC') {
      throw new BadRequestException(`不支持的排序方向：${rawDir}`);
    }
    const field = rawField as RecordSortField;
    if (seen.has(field)) continue;
    seen.add(field);
    out.push({ field, dir: dirUpper });
  }
  return out;
}

/** 题号自然排序（数字前缀按数值，非数字按文本） */
export function compareQuestionNo(a: string, b: string): number {
  const na = /^(\d+)/.exec(a);
  const nb = /^(\d+)/.exec(b);
  if (na && nb) {
    const diff = Number(na[1]) - Number(nb[1]);
    if (diff !== 0) return diff;
  } else if (na) {
    return -1;
  } else if (nb) {
    return 1;
  }
  return a.localeCompare(b, 'zh-CN', { numeric: true });
}

@Injectable()
export class JudgeService {
  private readonly log = new Logger('Judge');
  /** 同一用户同一张图并发请求时合并成一次 */
  private readonly inflight = new Map<string, Promise<GradingInfo>>();

  constructor(
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    @InjectRepository(GradingTask) private readonly tasks: Repository<GradingTask>,
    @InjectRepository(JudgeRecord) private readonly records: Repository<JudgeRecord>,
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly billing: BillingService,
    private readonly model: ModelService,
    private readonly gold: GoldService,
    private readonly flags: FlagService,
    private readonly trace: TraceService,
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
    // 默认把答卷原图按 sha256 去重持久化（与 SAVE_TRACES 解耦，写失败仅记日志，不影响评分）
    await this.trace.saveImage(sha256, image);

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

  /** 评分记录筛选项（普通用户强制限定本人，管理员可按用户/组织查全站） */
  async recordFilters(actor: Pick<AuthUser, 'id' | 'role'>, q: RecordFiltersQuery = {}) {
    const isAdmin = actor.role === 'admin';
    const effectiveUserId = isAdmin ? q.userId : actor.id;
    const effectiveOrgId = isAdmin ? q.orgId : undefined;

    const base = () => {
      const qb = this.records
        .createQueryBuilder('r')
        .leftJoin(User, 'u', 'u.id = r.userId')
        .leftJoin(GradingTask, 't', 't.id = r.taskId');
      if (effectiveUserId) qb.andWhere('r.userId = :uid', { uid: effectiveUserId });
      if (effectiveOrgId) qb.andWhere('u.orgId = :orgId', { orgId: effectiveOrgId });
      return qb;
    };

    const examRows = await base()
      .select('DISTINCT t.examTitle', 'examTitle')
      .andWhere("t.examTitle IS NOT NULL AND t.examTitle != ''")
      .orderBy('t.examTitle', 'ASC')
      .getRawMany<{ examTitle: string }>();

    const qQb = base()
      .select('DISTINCT t.questionNo', 'questionNo')
      .andWhere("t.questionNo IS NOT NULL AND t.questionNo != ''");
    if (q.examTitle) qQb.andWhere('t.examTitle = :examTitle', { examTitle: q.examTitle });
    const qRows = await qQb.getRawMany<{ questionNo: string }>();

    let users: { id: number; username: string }[] | undefined;
    if (isAdmin) {
      const uQb = this.records
        .createQueryBuilder('r')
        .innerJoin(User, 'u', 'u.id = r.userId')
        .distinct(true)
        .select('u.id', 'id')
        .addSelect('u.username', 'username')
        .orderBy('u.username', 'ASC');
      if (effectiveOrgId) uQb.andWhere('u.orgId = :orgId', { orgId: effectiveOrgId });
      const uRows = await uQb.getRawMany<{ id: number; username: string }>();
      users = uRows.map((u) => ({ id: Number(u.id), username: u.username }));
    }

    return {
      examTitles: examRows.map((r) => r.examTitle),
      questionNos: qRows.map((r) => r.questionNo).sort(compareQuestionNo),
      ...(users ? { users } : {}),
    };
  }

  /** 统一的评分记录分页列表（支持原图标记、联动筛选、多重排序；普通用户仅看本人，管理员可看全站） */
  async listRecords(actor: Pick<AuthUser, 'id' | 'role'>, q: ListQuery = {}) {
    const isAdmin = actor.role === 'admin';
    const page = Math.max(1, q.page ?? 1);
    const pageSize = Math.min(100, Math.max(1, q.pageSize ?? 20));
    const skip = (page - 1) * pageSize;
    const sorts = parseRecordSorts(q.sort);

    const effectiveUserId = isAdmin ? q.userId : actor.id;
    const effectiveOrgId = isAdmin ? q.orgId : undefined;

    const qb = this.records
      .createQueryBuilder('r')
      .leftJoin(User, 'u', 'u.id = r.userId')
      .leftJoin(GradingTask, 't', 't.id = r.taskId')
      .select([
        'r.id AS id',
        'r.gradingId AS gradingId',
        'r.userId AS userId',
        'u.username AS username',
        'u.credits AS userCredits',
        'r.taskId AS taskId',
        't.examTitle AS examTitle',
        't.questionNo AS questionNo',
        't.platformHost AS platformHost',
        't.maxScore AS maxScore',
        'r.status AS status',
        'r.aiScore AS aiScore',
        'r.finalScore AS finalScore',
        'r.confidence AS confidence',
        'r.autoSubmitted AS autoSubmitted',
        'r.charged AS charged',
        'r.model AS model',
        'r.modelProfile AS modelProfile',
        'r.latencyMs AS latencyMs',
        'r.error AS error',
        'r.createdAt AS createdAt',
        'r.confirmedAt AS confirmedAt',
        'r.imageSha256 AS imageSha256',
        'r.reasons AS reasons',
        'r.comment AS comment',
        'r.ocrText AS ocrText',
      ])
      .offset(skip)
      .limit(pageSize);

    if (sorts.some((s) => s.field === 'questionNo')) {
      qb.addSelect("CASE WHEN t.questionNo GLOB '[0-9]*' THEN CAST(t.questionNo AS INTEGER) ELSE 999999 END", 'questionNoNum');
      qb.addSelect(
        "CASE WHEN instr(t.questionNo, '.') > 0 AND substr(t.questionNo, instr(t.questionNo, '.') + 1) GLOB '[0-9]*' THEN CAST(substr(t.questionNo, instr(t.questionNo, '.') + 1) AS INTEGER) ELSE -1 END",
        'questionNoSubNum',
      );
    }
    if (sorts.some((s) => s.field === 'scoreDiff')) {
      qb.addSelect('CASE WHEN r.finalScore IS NULL OR r.aiScore IS NULL THEN NULL ELSE ABS(r.finalScore - r.aiScore) END', 'scoreDiff');
    }

    if (effectiveUserId) qb.andWhere('r.userId = :uid', { uid: effectiveUserId });
    if (effectiveOrgId) qb.andWhere('u.orgId = :orgId', { orgId: effectiveOrgId });
    if (q.taskId) qb.andWhere('r.taskId = :taskId', { taskId: q.taskId });
    if (q.examTitle) qb.andWhere('t.examTitle = :examTitle', { examTitle: q.examTitle });
    if (q.questionNo) qb.andWhere('t.questionNo = :questionNo', { questionNo: q.questionNo });
    if (q.status) qb.andWhere('r.status = :status', { status: q.status });
    if (q.autoSubmitted === 'true') qb.andWhere('r.autoSubmitted = 1');
    if (q.autoSubmitted === 'false') qb.andWhere('r.autoSubmitted = 0');
    if (q.q) {
      const like = { q: `%${q.q}%` };
      if (isAdmin) {
        qb.andWhere('(u.username LIKE :q OR t.examTitle LIKE :q OR t.questionNo LIKE :q OR t.platformHost LIKE :q)', like);
      } else {
        qb.andWhere('(t.examTitle LIKE :q OR t.questionNo LIKE :q OR t.platformHost LIKE :q)', like);
      }
    }

    if (sorts.length === 0) {
      qb.orderBy('r.id', 'DESC');
    } else {
      for (const s of sorts) {
        if (s.field === 'questionNo') {
          qb.addOrderBy('questionNoNum', s.dir);
          qb.addOrderBy('questionNoSubNum', s.dir);
          qb.addOrderBy('t.questionNo', s.dir);
        } else {
          qb.addOrderBy(RECORD_SORT_COLUMNS[s.field], s.dir);
        }
      }
      if (!sorts.some((s) => s.field === 'id')) {
        qb.addOrderBy('r.id', 'DESC');
      }
    }

    const toIsoUtc = (v: unknown): string | null => {
      if (v == null || v === '') return null;
      if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
      const s = String(v).trim();
      const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s) ? s.replace(' ', 'T') + 'Z' : s;
      const d = new Date(normalized);
      return Number.isNaN(d.getTime()) ? s : d.toISOString();
    };
    const parseReasons = (v: unknown): string[] => {
      if (Array.isArray(v)) return v.map(String);
      if (typeof v === 'string' && v.trim()) {
        try {
          const parsed = JSON.parse(v);
          return Array.isArray(parsed) ? parsed.map(String) : [];
        } catch {
          return [];
        }
      }
      return [];
    };

    const rawItems = await qb.getRawMany();
    const total = await qb.getCount();
    const items = await Promise.all(
      rawItems.map(async (row) => {
        const { imageSha256, ocrText, reasons: rawReasons, comment: rawComment, userCredits, questionNoNum: _qNum, questionNoSubNum: _qSubNum, scoreDiff: _sd, ...rest } = row;
        const img = typeof imageSha256 === 'string' ? await this.trace.findImage(Number(row.id), imageSha256) : null;
        const autoSubmitted = Boolean(row.autoSubmitted);
        const reasons = parseReasons(rawReasons);
        const comment = typeof rawComment === 'string' ? rawComment : '';
        return {
          ...rest,
          gradingId: row.gradingId ?? '',
          charged: Boolean(row.charged),
          autoSubmitted,
          createdAt: toIsoUtc(row.createdAt) ?? row.createdAt,
          confirmedAt: toIsoUtc(row.confirmedAt),
          // 保留原有 /api/records 响应契约字段（向后兼容旧前端与扩展消费方）
          score: row.aiScore ?? 0,
          modifiedScore: row.finalScore ?? null,
          isAuto: autoSubmitted,
          reason: reasons.join('\n') || comment,
          reasons,
          comment,
          ocr: typeof ocrText === 'string' ? ocrText : '',
          cached: false,
          balance: userCredits != null ? Number(userCredits) : 0,
          hasImage: img !== null,
        };
      }),
    );
    return { items, total, page, pageSize };
  }

  /** 查找评分记录对应的原图（普通用户仅能看自己的，管理员可看全站；支持数字 id 或 gradingId） */
  async findRecordImage(actor: Pick<AuthUser, 'id' | 'role'>, idOrGradingId: string) {
    const isNumeric = /^\d+$/.test(idOrGradingId);
    const where = isNumeric ? { id: Number(idOrGradingId) } : { gradingId: idOrGradingId };
    const rec = await this.records.findOne({ where, select: ['id', 'userId', 'imageSha256'] });
    if (!rec) throw new NotFoundException('评分记录不存在');
    if (actor.role !== 'admin' && rec.userId !== actor.id) {
      throw new NotFoundException('评分记录不存在');
    }
    const img = await this.trace.findImage(rec.id, rec.imageSha256);
    if (!img) throw new NotFoundException('该记录未保存原始图片');
    return { id: rec.id, ...img };
  }

  /** 单条评分记录详情；普通用户只能看自己的，管理员可看全站任意记录 */
  async recordDetail(actor: Pick<AuthUser, 'id' | 'role'>, gradingId: string) {
    const where = actor.role === 'admin' ? { gradingId } : { userId: actor.id, gradingId };
    const r = await this.records.findOneBy(where);
    if (!r) return null;
    const task = await this.tasks.findOneBy({ id: r.taskId });
    // 任务被删掉时详情字段不全，按不存在处理，避免前端读到缺字段的对象
    if (!task) return null;
    const owner = await this.users.findOne({ where: { id: r.userId }, select: ['id', 'username'] });
    const img = await this.trace.findImage(r.id, r.imageSha256);
    const view = toGradingInfo(r, task, false, this.billing.balance(r.userId));
    return {
      ...view,
      id: r.id,
      userId: r.userId,
      username: owner?.username ?? '',
      hasImage: img !== null,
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
