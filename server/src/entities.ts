import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import type { AdapterConfig } from './adapters/adapter-config';
import type { CorrectionReason, TeacherPointAdjustment } from './judge/correction';
import type { VerdictPoint } from './judge/model.service';
import type { Rubric } from './judge/rubric';
import type { ExamInfo, MajorInput, QuestionInfo } from './judge/task-info';

export type Role = 'user' | 'admin';

@Entity('users')
export class User {
  @PrimaryGeneratedColumn() id!: number;
  @Index({ unique: true }) @Column({ type: 'varchar', length: 32 }) username!: string;
  @Column({ type: 'varchar' }) passwordHash!: string;
  @Column({ type: 'varchar', default: 'user' }) role!: Role;
  @Column({ type: 'integer', default: 0 }) credits!: number;
  @Column({ type: 'boolean', default: false }) disabled!: boolean;
  /** 改密码/禁用时 +1，使旧 JWT 失效 */
  @Column({ type: 'integer', default: 0 }) tokenVersion!: number;
  /** 所属组织；一个老师最多属于一个组织，null 表示没有组织 */
  @Column({ type: 'integer', nullable: true }) orgId!: number | null;
  @CreateDateColumn() createdAt!: Date;
  @Column({ type: 'datetime', nullable: true }) lastLoginAt!: Date | null;
}

/**
 * 组织：只是分组，由系统管理员维护。组里的人没有额外权限，数据也不按组织隔离。
 * 用途是按学校发邀请、设功能开关、筛选统计。
 */
@Entity('orgs')
@Index(['name'], { unique: true })
export class Org {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: 'varchar', length: 100 }) name!: string;
  @Column({ type: 'varchar', default: '' }) description!: string;
  @Column({ type: 'boolean', default: true }) enabled!: boolean;
  @CreateDateColumn() createdAt!: Date;
  @UpdateDateColumn() updatedAt!: Date;
}

export type LedgerReason = 'register' | 'redeem' | 'judge' | 'refund' | 'admin';

@Entity('credit_ledger')
@Index(['userId', 'createdAt'])
export class CreditLedger {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: 'integer' }) userId!: number;
  @Column({ type: 'integer' }) delta!: number;
  @Column({ type: 'integer' }) balanceAfter!: number;
  @Column({ type: 'varchar' }) reason!: LedgerReason;
  @Column({ type: 'integer', nullable: true }) refId!: number | null;
  @Column({ type: 'varchar', default: '' }) note!: string;
  @CreateDateColumn() createdAt!: Date;
}

@Entity('redeem_codes')
export class RedeemCode {
  @PrimaryGeneratedColumn() id!: number;
  @Index({ unique: true }) @Column({ type: 'varchar', length: 32 }) code!: string;
  @Column({ type: 'integer' }) credits!: number;
  @Column({ type: 'integer', default: 1 }) maxUses!: number;
  @Column({ type: 'integer', default: 0 }) usedCount!: number;
  @Column({ type: 'datetime', nullable: true }) expiresAt!: Date | null;
  @Column({ type: 'boolean', default: false }) disabled!: boolean;
  @Column({ type: 'varchar', default: '' }) note!: string;
  @Column({ type: 'integer', nullable: true }) createdBy!: number | null;
  @CreateDateColumn() createdAt!: Date;
}

@Entity('invite_tokens')
@Index(['tokenHash'], { unique: true })
export class InviteToken {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: 'varchar', length: 64 }) tokenHash!: string;
  /** 注册后自动加入的组织；null 表示不加入任何组织 */
  @Column({ type: 'integer', nullable: true }) orgId!: number | null;
  @Column({ type: 'integer', default: 0 }) credits!: number;
  @Column({ type: 'integer', default: 10 }) maxUses!: number;
  @Column({ type: 'integer', default: 0 }) usedCount!: number;
  @Column({ type: 'datetime', nullable: true }) expiresAt!: Date | null;
  @Column({ type: 'boolean', default: false }) disabled!: boolean;
  @Column({ type: 'varchar', default: '' }) note!: string;
  @Column({ type: 'integer', nullable: true }) createdBy!: number | null;
  @CreateDateColumn() createdAt!: Date;
}

@Entity('redeem_uses')
@Index(['codeId', 'userId'], { unique: true })
export class RedeemUse {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: 'integer' }) codeId!: number;
  @Column({ type: 'integer' }) userId!: number;
  @CreateDateColumn() createdAt!: Date;
}

/** 一道题的阅卷任务：题目、参考答案、评分标准 */
@Entity('tasks')
@Index(['userId', 'platformHost', 'examTitle', 'questionNo'])
export class GradingTask {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: 'integer' }) userId!: number;
  @Column({ type: 'varchar', default: '' }) platformHost!: string;
  /** 服务端签发的评分标识，对应原版 createTask 返回的 judge_id */
  @Index({ unique: true }) @Column({ type: 'varchar', length: 40, nullable: true }) judgeId!: string | null;
  /** 原版 taskInfo.exam；旧数据为 null，由 TaskInfoService 在启动时回填 */
  @Column({ type: 'simple-json', nullable: true }) exam!: ExamInfo | null;
  /** 原版 taskInfo.question */
  @Column({ type: 'simple-json', nullable: true }) question!: QuestionInfo | null;
  /** 原版 taskInfo.majorInput */
  @Column({ type: 'simple-json', nullable: true }) majorInput!: MajorInput | null;
  /** 以下扁平列是索引和模型提示词用的冗余，JSON 列是任务结构的来源 */
  @Column({ type: 'varchar', default: '' }) examTitle!: string;
  @Column({ type: 'varchar', default: '' }) questionNo!: string;
  @Column({ type: 'varchar', default: '语文' }) subject!: string;
  @Column({ type: 'varchar', default: '' }) questionType!: string;
  @Column({ type: 'real' }) maxScore!: number;
  @Column({ type: 'real', default: 1 }) scoreStep!: number;
  @Column({ type: 'text', default: '' }) questionText!: string;
  @Column({ type: 'text', default: '' }) referenceAnswer!: string;
  @Column({ type: 'text', default: '' }) rubric!: string;
  /** 结构化得分要点（docs/point-grading.md），null 表示沿用普通评分标准 */
  @Column({ type: 'simple-json', nullable: true }) rubricPoints!: Rubric | null;
  /** 要点版本号单调递增计数（docs/point-grading.md 3.1 节：清除要点后也不重置） */
  @Column({ type: 'integer', default: 0 }) rubricVersion!: number;
  @CreateDateColumn() createdAt!: Date;
  @UpdateDateColumn() updatedAt!: Date;
}

export type RecordStatus = 'done' | 'failed';

/** 一份答卷的评分记录；不保存答卷图片，只存 sha256 */
@Entity('judge_records')
@Index(['userId', 'taskId', 'imageSha256'])
@Index(['createdAt'])
export class JudgeRecord {
  @PrimaryGeneratedColumn() id!: number;
  /** 对外暴露的评分标识，对应原版 judge 返回的 grading_id */
  @Index({ unique: true }) @Column({ type: 'varchar', length: 40, nullable: true }) gradingId!: string | null;
  @Column({ type: 'integer' }) userId!: number;
  @Column({ type: 'integer' }) taskId!: number;
  @Column({ type: 'varchar', length: 64 }) imageSha256!: string;
  @Column({ type: 'varchar' }) status!: RecordStatus;
  @Column({ type: 'real', nullable: true }) aiScore!: number | null;
  @Column({ type: 'real', nullable: true }) confidence!: number | null;
  @Column({ type: 'simple-json', nullable: true }) reasons!: string[] | null;
  @Column({ type: 'text', default: '' }) comment!: string;
  @Column({ type: 'text', default: '' }) ocrText!: string;
  /** AI 给出的逐点判定（quote / missing / level / delta） */
  @Column({ type: 'simple-json', nullable: true }) points!: VerdictPoint[] | null;
  @Column({ type: 'real', nullable: true }) finalScore!: number | null;
  /** 老师在半自动复核时对各采分点的改判结果 */
  @Column({ type: 'simple-json', nullable: true }) finalPoints!: TeacherPointAdjustment[] | null;
  /** 老师改分的原因标签（ocr_error / too_lenient / too_strict / other） */
  @Column({ type: 'varchar', length: 32, nullable: true }) correctionReason!: CorrectionReason | null;
  /** 老师改分的一句话补充说明（可选） */
  @Column({ type: 'varchar', length: 200, default: '' }) correctionNote!: string;
  @Column({ type: 'boolean', default: false }) autoSubmitted!: boolean;
  @Column({ type: 'boolean', default: false }) charged!: boolean;
  @Column({ type: 'varchar', default: '' }) model!: string;
  /** 评分时用的模型标识（来自功能开关 model_profile），用于比较不同模型的效果 */
  @Column({ type: 'varchar', default: 'default' }) modelProfile!: string;
  @Column({ type: 'integer', default: 0 }) latencyMs!: number;
  @Column({ type: 'text', default: '' }) error!: string;
  @CreateDateColumn() createdAt!: Date;
  @Column({ type: 'datetime', nullable: true }) confirmedAt!: Date | null;
}

export type PresetScope = 'public' | 'private';

/** 平台适配预设：按 host（+可选路径片段）匹配，内容是选择器配置 */
@Entity('adapter_presets')
@Index(['hostPattern'])
export class AdapterPreset {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: 'varchar' }) name!: string;
  /** 精确 host 或主域，如 xiaoxianai.cn 会匹配 www.xiaoxianai.cn */
  @Column({ type: 'varchar' }) hostPattern!: string;
  /** 可选：路径包含的片段 */
  @Column({ type: 'varchar', default: '' }) pathPattern!: string;
  @Column({ type: 'simple-json' }) config!: AdapterConfig;
  @Column({ type: 'varchar', default: 'private' }) scope!: PresetScope;
  @Column({ type: 'integer', nullable: true }) ownerId!: number | null;
  @Column({ type: 'boolean', default: true }) enabled!: boolean;
  @Column({ type: 'varchar', default: '' }) note!: string;
  @CreateDateColumn() createdAt!: Date;
  @UpdateDateColumn() updatedAt!: Date;
}

/**
 * 功能开关的取值覆盖。开关本身在代码里定义（flags/flag-definitions.ts），这里只存改过的值。
 *   global  全局取值，替代代码里的默认值（targetId=0）
 *   rollout 百分比放量：按 key+userId 哈希落在 percent 以内的用户取 value（targetId=0）
 *   org     某个组织（targetId=orgId）
 *   user    某个用户（targetId=userId）
 * 取值优先级：user > org > rollout > global > 代码默认值
 */
export type FlagScope = 'global' | 'rollout' | 'org' | 'user';
export type FlagSnapshot = { value: boolean | number | string; percent: number | null };

@Entity('feature_flag_overrides')
@Index(['flagKey', 'scope', 'targetId'], { unique: true })
export class FeatureFlagOverride {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: 'varchar', length: 64 }) flagKey!: string;
  @Column({ type: 'varchar' }) scope!: FlagScope;
  /** org / user 时是对应 id；global / rollout 为 0（SQLite 唯一索引里 NULL 互不相等，所以不用 NULL） */
  @Column({ type: 'integer', default: 0 }) targetId!: number;
  @Column({ type: 'simple-json' }) value!: boolean | number | string;
  /** 仅 rollout：0-100 */
  @Column({ type: 'integer', nullable: true }) percent!: number | null;
  @Column({ type: 'integer', nullable: true }) updatedBy!: number | null;
  @UpdateDateColumn() updatedAt!: Date;
}

/** 功能开关修改记录：谁、什么时候、从什么值改成什么值 */
@Entity('feature_flag_audit')
@Index(['flagKey', 'createdAt'])
export class FeatureFlagAudit {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: 'varchar', length: 64 }) flagKey!: string;
  @Column({ type: 'varchar' }) scope!: FlagScope;
  @Column({ type: 'integer', default: 0 }) targetId!: number;
  /** 修改前后的取值；null 表示没有覆盖 */
  @Column({ type: 'simple-json', nullable: true }) before!: FlagSnapshot | null;
  @Column({ type: 'simple-json', nullable: true }) after!: FlagSnapshot | null;
  @Column({ type: 'integer' }) actorId!: number;
  @Column({ type: 'varchar', default: '' }) actorName!: string;
  @CreateDateColumn() createdAt!: Date;
}

/**
 * 模型池中的一条模型配置：default 是默认模型，其余名字供功能开关 model_profile 选择。
 * 模型名、地址、密钥和参数都可以在控制台改；没填的字段沿用 MODEL_* 环境变量。
 * 保存时会探测视觉能力（visionOk）：融合单阶段评分要求模型支持视觉（visionOk=true）。
 */
@Entity('model_profiles')
export class ModelProfile {
  @PrimaryGeneratedColumn() id!: number;
  @Index({ unique: true }) @Column({ type: 'varchar', length: 64 }) name!: string;
  @Column({ type: 'varchar', default: '' }) model!: string;
  @Column({ type: 'varchar', default: '' }) baseUrl!: string;
  /** null 表示沿用环境变量里的 MODEL_API_KEY */
  @Column({ type: 'varchar', nullable: true }) apiKey!: string | null;
  @Column({ type: 'real', nullable: true }) temperature!: number | null;
  @Column({ type: 'integer', nullable: true }) maxTokens!: number | null;
  /** '' 表示不传该参数 */
  @Column({ type: 'varchar', nullable: true }) reasoningEffort!: string | null;
  @Column({ type: 'integer', nullable: true }) sampleCount!: number | null;
  @Column({ type: 'integer', nullable: true }) timeoutMs!: number | null;
  /** 最近一次视觉探测的结果；仅 visionOk=true 的模型允许选作识图模型 */
  @Column({ type: 'boolean', default: false }) visionOk!: boolean;
  @Column({ type: 'datetime', nullable: true }) visionCheckedAt!: Date | null;
  @Column({ type: 'text', default: '' }) visionError!: string;
  @UpdateDateColumn() updatedAt!: Date;
  @Column({ type: 'integer', nullable: true }) updatedBy!: number | null;
  @Column({ type: 'varchar', default: '' }) updatedByName!: string;
}

export const ENTITIES = [
  User,
  CreditLedger,
  RedeemCode,
  RedeemUse,
  InviteToken,
  GradingTask,
  JudgeRecord,
  AdapterPreset,
  Org,
  FeatureFlagOverride,
  FeatureFlagAudit,
  ModelProfile,
];
