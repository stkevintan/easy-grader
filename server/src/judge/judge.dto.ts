import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDefined,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { CORRECTION_REASONS, type CorrectionReason } from './correction';

export const SUBJECTS = ['语文', '数学', '英语', '历史', '地理', '道德与法治', '政治', '物理', '化学', '生物', '其他'];

/** 考试与题号信息 */
export class ExamDto {
  @IsString() @MaxLength(200) exam!: string;
  @IsIn(SUBJECTS) subject!: string;
  @IsString() @MaxLength(100) q_index!: string;
}

/** 对齐 taskInfo.question.content；不同题型用不同字段 */
export class QuestionContentDto {
  @Type(() => Number) @IsNumber() @Min(0.5) @Max(200) score!: number;
  @IsOptional() @IsString() @MaxLength(8000) title?: string;
  @IsOptional() @IsString() @MaxLength(8000) reference?: string;
  @IsOptional() @IsString() @MaxLength(8000) command?: string;
  @IsOptional() @IsString() @MaxLength(8000) resource?: string;
  @IsOptional() @IsString() @MaxLength(8000) target?: string;
  @IsOptional() @IsString() @MaxLength(8000) target_command?: string;
  @IsOptional() @IsString() @MaxLength(2000) keywords?: string;
}

export class QuestionDto {
  @IsString() @MaxLength(50) type!: string;
  @IsDefined() @IsObject() @ValidateNested() @Type(() => QuestionContentDto) content!: QuestionContentDto;
  @IsOptional() @IsString() @MaxLength(8000) extra?: string;
}

/** 对齐 taskInfo.majorInput */
export class MajorInputDto {
  @IsOptional() @IsString() @MaxLength(50) key?: string;
  @IsOptional() @IsString() @MaxLength(50) name?: string;
  @IsOptional() @IsString() @MaxLength(8000) content?: string;
}

export class UpsertTaskDto {
  @IsString() @MaxLength(255) platformHost!: string;
  @IsDefined() @IsObject() @ValidateNested() @Type(() => ExamDto) exam!: ExamDto;
  @IsDefined() @IsObject() @ValidateNested() @Type(() => QuestionDto) question!: QuestionDto;
  @IsOptional() @ValidateNested() @Type(() => MajorInputDto) majorInput?: MajorInputDto;
  @IsOptional() @Type(() => Number) @IsIn([0.5, 1, 2, 5]) scoreStep?: number;
}

export class FindTaskQuery {
  @IsString() @MaxLength(255) platformHost!: string;
  @IsString() @MaxLength(200) exam!: string;
  @IsString() @MaxLength(100) q_index!: string;
}

export class JudgeDto {
  @Type(() => Number) @IsInt() taskId!: number;
  /** data:image/(png|jpeg|webp);base64,... */
  @IsString()
  @Matches(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/, { message: 'image 必须是 png/jpeg/webp 的 data URL' })
  image!: string;
  /** 同一张答卷重复请求时直接返回旧结果，不重复扣费 */
  @IsOptional() @IsBoolean() force?: boolean;
  /** 单次评分临时传入的 OCR 关键词，用于增强潦草字迹识别 */
  @IsOptional() @IsString() @MaxLength(500) keywords?: string;
}

export class TeacherPointAdjustmentDto {
  @IsString() @Length(1, 32) rubric!: string;
  @IsIn(['none', 'partial', 'full']) level!: 'none' | 'partial' | 'full';
  @Type(() => Number) @IsNumber() @Min(0) @Max(200) delta!: number;
}

export class ConfirmDto {
  @Type(() => Number) @IsNumber() @Min(0) @Max(200) modifiedScore!: number;
  @IsOptional() @IsBoolean() isAuto?: boolean;
  @IsOptional() @IsIn(CORRECTION_REASONS) correctionReason?: CorrectionReason;
  @IsOptional() @IsString() @MaxLength(200) correctionNote?: string;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(12)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => TeacherPointAdjustmentDto)
  finalPoints?: TeacherPointAdjustmentDto[];
}

export class ListQuery {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) pageSize?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) taskId?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) userId?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) orgId?: number;
  @IsOptional() @IsString() @Length(0, 100) q?: string;
  @IsOptional() @IsString() @MaxLength(200) examTitle?: string;
  @IsOptional() @IsString() @MaxLength(100) questionNo?: string;
  @IsOptional() @IsIn(['done', 'failed']) status?: 'done' | 'failed';
  @IsOptional() @IsIn(['true', 'false']) autoSubmitted?: 'true' | 'false';
  /** 多重排序，例如 `examTitle:asc,questionNo:asc,createdAt:desc` */
  @IsOptional() @IsString() @MaxLength(200) sort?: string;
}

export class RecordFiltersQuery {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) userId?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) orgId?: number;
  @IsOptional() @IsString() @MaxLength(200) examTitle?: string;
}

export class AssistOcrDto {
  /** data:image/(png|jpeg|webp);base64,... */
  @IsString()
  @Matches(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/, { message: 'image 必须是 png/jpeg/webp 的 data URL' })
  image!: string;
}

export class AssistOptimizeRubricDto {
  @IsIn(SUBJECTS) subject!: string;
  @IsOptional() @IsString() @MaxLength(50) questionType?: string;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0.5) @Max(200) maxScore?: number;
  @IsOptional() @IsString() @MaxLength(8000) title?: string;
  @IsOptional() @IsString() @MaxLength(8000) reference?: string;
  @IsString() @Length(1, 8000) rubric!: string;
}

export class AssistCheckContentDto {
  @IsIn(SUBJECTS) subject!: string;
  @IsOptional() @IsString() @MaxLength(50) questionType?: string;
  @IsString() @Length(1, 50) fieldName!: string;
  @IsString() @Length(1, 8000) content!: string;
}

export class LayoutRectDto {
  @Type(() => Number) @IsNumber() @Min(0) @Max(1) x!: number;
  @Type(() => Number) @IsNumber() @Min(0) @Max(1) y!: number;
  @Type(() => Number) @IsNumber() @Min(0) @Max(1) w!: number;
  @Type(() => Number) @IsNumber() @Min(0) @Max(1) h!: number;
}

export class LayoutCandidateDto {
  @Type(() => Number) @IsInt() @Min(1) @Max(50) id!: number;
  @IsIn(['canvas', 'img']) tag!: 'canvas' | 'img';
  @IsDefined() @IsObject() @ValidateNested() @Type(() => LayoutRectDto) rect!: LayoutRectDto;
  @IsDefined() @IsObject() @ValidateNested() @Type(() => LayoutRectDto) visibleRect!: LayoutRectDto;
  @IsBoolean() clipped!: boolean;
  @IsOptional() @IsArray() @ArrayMaxSize(24) @Type(() => Number) @IsInt({ each: true }) overlaps?: number[];
}

export class AssistDetectLayoutDto {
  /** 带编号框标注（Set-of-Mark）的整页可见截图 data URL */
  @IsString()
  @Length(30, 8 * 1024 * 1024)
  @Matches(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/, { message: 'image 必须是 png/jpeg/webp 的 data URL' })
  image!: string;
  @IsArray()
  @ArrayMaxSize(24)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => LayoutCandidateDto)
  candidates!: LayoutCandidateDto[];
}

export class RubricPointDto {
  @IsString() @Length(1, 32) id!: string;
  @IsString() @MaxLength(32) label!: string;
  @IsString() @Length(1, 500) text!: string;
  @IsString() @MaxLength(500) examples!: string;
  @Type(() => Number) @IsNumber() @Min(0.5) @Max(200) score!: number;
  @IsBoolean() allowPartial!: boolean;
}

export class RubricRuleDto {
  @IsIn(['sum', 'best']) kind!: 'sum' | 'best';
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(12) n?: number;
}

export class SaveRubricDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(12)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => RubricPointDto)
  points!: RubricPointDto[];

  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => RubricRuleDto)
  rule!: RubricRuleDto;

  @IsOptional() @IsBoolean() fromReference?: boolean;
  /** 可选：前端起草或加载时的依据哈希，若与任务当前依据不符返回 409 */
  @IsOptional() @IsString() @Length(8, 32) basis?: string;
  /** 可选：乐观锁版本号，若与当前任务 rubricVersion 不符返回 409 */
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) expectedVersion?: number;
}
