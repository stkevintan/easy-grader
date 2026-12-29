import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  NotFoundException,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  Req,
  StreamableFile,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { createReadStream } from 'node:fs';
import type { Request } from 'express';
import { CLIENT_VERSION_HEADER, FlagService } from '../flags/flag.service';
import { ThrottleBucket } from '../common/throttler.guard';
import { AuthUser, CurrentUser } from '../common/auth.guard';
import {
  AssistCheckContentDto,
  AssistDetectLayoutDto,
  AssistOcrDto,
  AssistOptimizeRubricDto,
  ConfirmDto,
  FindTaskQuery,
  JudgeDto,
  ListQuery,
  RecordFiltersQuery,
  SaveRubricDto,
  SUBJECTS,
  UpsertTaskDto,
} from './judge.dto';
import { JudgeService } from './judge.service';


@Controller('api')
export class JudgeController {
  constructor(
    private readonly judge: JudgeService,
    private readonly flags: FlagService,
  ) {}

  @Get('meta')
  meta() {
    return { subjects: SUBJECTS, scoreSteps: [0.5, 1, 2, 5] };
  }

  /** 扩展打开一道题时，用 平台+考试+题号 找上次的配置（断点续阅） */
  @Get('tasks/lookup')
  async lookup(@CurrentUser() u: AuthUser, @Query() q: FindTaskQuery) {
    return { task: await this.judge.findTask(u.id, q.platformHost, q.exam, q.q_index) };
  }

  @Get('tasks')
  list(@CurrentUser() u: AuthUser) {
    return this.judge.listTasks(u.id);
  }

  @Put('tasks')
  upsert(@CurrentUser() u: AuthUser, @Body() dto: UpsertTaskDto) {
    return this.judge.upsertTask(u.id, dto);
  }

  @Get('tasks/:id')
  get(@CurrentUser() u: AuthUser, @Param('id', ParseIntPipe) id: number) {
    return this.judge.getTask(u.id, id);
  }

  @Delete('tasks/:id')
  remove(@CurrentUser() u: AuthUser, @Param('id', ParseIntPipe) id: number) {
    return this.judge.deleteTask(u.id, id);
  }

  /** 按 docs/point-grading.md A 期：起草结构化得分要点 */
  @ThrottleBucket('judge')
  @HttpCode(200)
  @Post('tasks/:id/rubric/draft')
  draftRubric(@CurrentUser() u: AuthUser, @Param('id', ParseIntPipe) id: number) {
    return this.judge.draftRubric(u.id, id);
  }

  /** 保存并确认结构化得分要点 */
  @Put('tasks/:id/rubric')
  saveRubric(@CurrentUser() u: AuthUser, @Param('id', ParseIntPipe) id: number, @Body() dto: SaveRubricDto) {
    return this.judge.saveRubric(u.id, id, dto);
  }

  /** 清除结构化得分要点（恢复普通评分模式） */
  @Delete('tasks/:id/rubric')
  clearRubric(
    @CurrentUser() u: AuthUser,
    @Param('id', ParseIntPipe) id: number,
    @Query('expectedVersion') expectedVersion?: string,
  ) {
    let ver: number | undefined;
    if (expectedVersion !== undefined && expectedVersion !== '') {
      ver = Number(expectedVersion);
      if (!Number.isInteger(ver) || ver < 0) throw new BadRequestException('expectedVersion 必须是非负整数');
    }
    return this.judge.clearRubric(u.id, id, ver);
  }

  /** 控制台考情分析：单题得分分布与高频扣分原因 */
  @Get('tasks/:id/analytics')
  taskAnalytics(@CurrentUser() u: AuthUser, @Param('id', ParseIntPipe) id: number) {
    return this.judge.taskAnalytics(u.id, id);
  }

  /** 控制台考情分析：AI 生成教学讲评与变式训练报告 */
  @ThrottleBucket('judge')
  @HttpCode(200)
  @Post('tasks/:id/analytics/report')
  generateTaskAnalyticsReport(@CurrentUser() u: AuthUser, @Param('id', ParseIntPipe) id: number) {
    return this.judge.generateTaskAnalyticsReport(u.id, id);
  }

  @ThrottleBucket('judge')
  @HttpCode(200)
  @Post('judge')
  async run(@CurrentUser() u: AuthUser, @Body() dto: JudgeDto, @Req() req: Request) {
    await this.flags.assertClientVersion(u.id, req.headers[CLIENT_VERSION_HEADER]);
    return this.judge.judge(u.id, dto.taskId, dto.image, dto.force, dto.keywords);
  }

  @HttpCode(200)
  @Post('records/:id/confirm')
  async confirm(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() dto: ConfirmDto, @Req() req: Request) {
    await this.flags.assertClientVersion(u.id, req.headers[CLIENT_VERSION_HEADER]);
    return this.judge.confirm(u.id, id, dto.modifiedScore, dto.isAuto ?? false, {
      correctionReason: dto.correctionReason,
      correctionNote: dto.correctionNote,
      finalPoints: dto.finalPoints,
    });
  }

  @Get('records/filters')
  recordFilters(@CurrentUser() u: AuthUser, @Query() q: RecordFiltersQuery) {
    return this.judge.recordFilters(u, q);
  }

  @Get('records')
  records(@CurrentUser() u: AuthUser, @Query() q: ListQuery) {
    return this.judge.listRecords(u, q);
  }

  @SkipThrottle()
  @Get('records/:id/image')
  @Header('Cache-Control', 'no-store')
  async recordImage(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) throw new BadRequestException('评分记录不存在');
    const img = await this.judge.findRecordImage(u, id);
    return new StreamableFile(createReadStream(img.path), {
      type: img.mime,
      disposition: `inline; filename="record-${img.id}.${img.mime.split('/')[1] || 'jpg'}"`,
    });
  }

  /** 控制台用：单条评分记录详情（含 OCR 文本与原图标记），本人或管理员可看 */
  @Get('records/:gradingId')
  async recordDetail(@CurrentUser() u: AuthUser, @Param('gradingId') gradingId: string) {
    if (!/^[A-Za-z0-9_-]{6,40}$/.test(gradingId)) throw new BadRequestException('评分记录不存在');
    const detail = await this.judge.recordDetail(u, gradingId);
    if (!detail) throw new NotFoundException('评分记录不存在');
    return detail;
  }

  @ThrottleBucket('judge')
  @HttpCode(200)
  @Post('assist/ocr')
  assistOcr(@CurrentUser() u: AuthUser, @Body() dto: AssistOcrDto) {
    return this.judge.assistOcr(u.id, dto.image);
  }

  @ThrottleBucket('judge')
  @HttpCode(200)
  @Post('assist/detect-layout')
  assistDetectLayout(@CurrentUser() u: AuthUser, @Body() dto: AssistDetectLayoutDto) {
    return this.judge.assistDetectLayout(u.id, dto.image, dto.candidates);
  }

  @ThrottleBucket('judge')
  @HttpCode(200)
  @Post('assist/optimize-rubric')
  assistOptimizeRubric(@CurrentUser() u: AuthUser, @Body() dto: AssistOptimizeRubricDto) {
    return this.judge.assistOptimizeRubric(u.id, dto);
  }

  @ThrottleBucket('judge')
  @HttpCode(200)
  @Post('assist/check-content')
  assistCheckContent(@CurrentUser() u: AuthUser, @Body() dto: AssistCheckContentDto) {
    return this.judge.assistCheckContent(u.id, dto);
  }

  /** 控制台首页用：个人近 N 天的评分量和总体偏差 */
  @Get('me/stats')
  myStats(@CurrentUser() u: AuthUser, @Query('days') days?: string) {
    const n = days === undefined ? 30 : Number(days);
    if (!Number.isInteger(n) || n < 1 || n > 180) throw new BadRequestException('days 必须是 1 到 180 的整数');
    return this.judge.myStats(u.id, n);
  }
}
