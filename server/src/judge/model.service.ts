import { BadGatewayException, Inject, Injectable, Logger, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { APP_CONFIG, AppConfig, ModelConfig, shouldDisableThinking } from '../config';
import { ModelProfilesService } from './model-profiles.service';
import type { GradingTask } from '../entities';
import { TraceInput, TraceResponse, TraceService } from '../trace/trace.service';
import { formatGoldExample, type GoldExample } from './gold.service';
import { canGivePartial, scoreFromPoints, snapScore as snapRubricScore } from './rubric';

export type PointLevel = 'full' | 'partial' | 'none';

/**
 * 评分提示词与解析规则的版本。改提示词、引用校验、分数汇总规则时加一。
 * 1：单阶段整体评分（旧格式）
 * 2：两阶段 + 逐点判定 + 引用校验
 * 3：引用忽略「（划掉：…）」标注；明确要点句是得分单位、标准里的典型事例也算依据
 * 4：majorInput 指向参考答案/题干时，额外带上 question.content.command 作为评分细则
 * 5：零基举证 + 先挑刺后定档（quote→missing→level→delta）、严打空泛套话与辛苦分、OCR 禁改错别字、已确认 rubricPoints 代码硬算分
 * 6：第一阶段识图附带题目/材料背景（严格隔离参考答案与评分标准），辅助辨认潦草专有名词与连笔字
 * 7：融合单阶段 + 老师改分原因/逐点改判回流校准示例（实测低分卷易受答案污染放水，8 起恢复两阶段隔离）
 * 8：恢复两阶段识图隔离（带题目背景）+ 保留老师改分原因回流 + 精简评分 JSON 输出提速 + Qwen/百炼 enable_thinking: false
 * 9：紧凑评分 JSON 协议（单字母键 + 单行输出 + 省略 reasons/comment 由服务端按 points 派生），保持 q→m→l→d 逆向锚定与全部校验
 */
export const PROMPT_VERSION = 9;

/** 模型对评分标准中某一个点的判定；quote 必须能在转录文字里找到原文 */
export interface VerdictPoint {
  rubric: string;
  level: PointLevel;
  /** 该点得分；引用校验失败时会被置 0 */
  delta: number;
  quote: string;
  /** 先挑刺阶段指出的缺陷与缺失（可选，兼容旧格式） */
  missing?: string;
  verified: boolean;
}

export interface ModelVerdict {
  score: number;
  confidence: number;
  ocrText: string;
  reasons: string[];
  comment: string;
  model: string;
  /** 逐点判定；没有输出 points 时为空（兼容旧格式） */
  points?: VerdictPoint[];
  /** 多次采样时各次的分数，用于面板提示不一致 */
  samples?: number[];
  /** 多次采样的最大分差 */
  spread?: number;
}

export class ModelOutputError extends Error {
  /** 已经拿到的模型原始输出，失败时也写进 trace，便于分析截断/格式问题 */
  constructor(message: string, readonly response?: TraceResponse) {
    super(message);
  }
}

/** 上游临时错误（5xx / 429 / 网络中断）：可以重试 */
class RetryableUpstreamError extends ServiceUnavailableException {}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 按步长取整并夹到 [0, maxScore] */
export function snapScore(raw: number, maxScore: number, step: number): number {
  if (!Number.isFinite(raw)) throw new ModelOutputError('模型没有给出有效分数');
  return snapRubricScore(raw, maxScore, step);
}

/** 从模型回复里抠出 JSON：兼容 ```json 代码块、前后有解释文字的情况 */
export function extractJson(text: string): Record<string, unknown> {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) throw new ModelOutputError('模型回复不是 JSON');
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    throw new ModelOutputError('模型回复的 JSON 无法解析');
  }
}

/** 比较引用和转录文字时忽略空白、标点和序号，保留 □ */
export function normalizeQuote(s: string): string {
  return (
    s
      // 转录时划掉的内容写成「（划掉：…）」；模型引用时通常会省略这层标注，
      // 不先去掉的话，中间插了一段标注的合法原文会被误判成不连续。
      .replace(/[（(]\s*划掉\s*[:：][^）)]*[）)]/g, '')
      .replace(/[\s，。、；：""''“”‘’（）()【】[\]「」…—\-·]/g, '')
  );
}

function parsePointLevel(raw: unknown, rawDelta: number): PointLevel {
  if (typeof raw === 'string') {
    const v = raw.trim().toLowerCase();
    if (v === 'f' || v === 'full') return 'full';
    if (v === 'p' || v === 'partial') return 'partial';
    if (v === 'n' || v === 'none') return 'none';
  }
  return Number.isFinite(rawDelta) && rawDelta > 0 ? 'partial' : 'none';
}

/**
 * 解析模型回复。
 * source 是学生作答的权威文字（两阶段评分里就是第一阶段的转录）。
 * 传了 source 时，每个得分点的 quote 必须是 source 里的连续原文，否则该点不得分。
 */
export function parseVerdict(
  text: string,
  task: Pick<GradingTask, 'maxScore' | 'scoreStep'> & { rubricPoints?: GradingTask['rubricPoints'] },
  model: string,
  source = '',
  requireOcr = false,
): ModelVerdict {
  const j = extractJson(text);
  const num = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN);
  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
  const reasons = Array.isArray(j.reasons)
    ? j.reasons.filter((r): r is string => typeof r === 'string').map((r) => r.slice(0, 300)).slice(0, 10)
    : [];
  const rawOcr = j.o ?? j.ocr_text ?? j.ocrText;
  const hasOcrField = typeof rawOcr === 'string';
  if (requireOcr && !source && !hasOcrField) {
    throw new ModelOutputError('模型未返回 ocr_text 识别文本');
  }
  const ocrText = str(rawOcr, 4000);
  // 单阶段（OCR_TWO_PASS=false）下，模型明确识别为空白卷时直接归零分、低置信度，不因缺少 points/score 抛 502
  if (!source && hasOcrField && isBlankOcr(ocrText)) {
    const rawConf = num(j.c ?? j.confidence);
    const confidence = Number.isFinite(rawConf) ? Math.min(Math.max(rawConf, 0), 0.3) : 0.2;
    return {
      score: 0,
      confidence,
      reasons: reasons.length ? reasons : ['答卷空白或无法辨认'],
      comment: str(j.comment, 300) || '答卷空白，建议人工复核',
      ocrText: ocrText || '（空白）',
      points: [],
      model,
    };
  }
  const quoteSource = normalizeQuote(source || ocrText);
  const confirmedRubric =
    task.rubricPoints?.confirmedAt && task.rubricPoints.points?.length ? task.rubricPoints : null;
  const step = task.scoreStep > 0 ? task.scoreStep : 1;

  // 若任务已有老师确认的结构化采分点，按「精确 id → 精确 label → 忽略大小写 id → 忽略大小写 label」分层匹配，
  // 服务端按 level 硬算分值，剥夺模型“酌情多加分”的权力，同时防止别名覆盖精确 id。
  type ConfirmedPoint = NonNullable<typeof confirmedRubric>['points'][number];
  const exactId = new Map<string, ConfirmedPoint>();
  const exactLabel = new Map<string, ConfirmedPoint>();
  const lowerId = new Map<string, ConfirmedPoint>();
  const lowerLabel = new Map<string, ConfirmedPoint>();
  if (confirmedRubric) {
    for (const rp of confirmedRubric.points) {
      const id = rp.id.trim();
      const label = rp.label.trim();
      if (id) {
        if (!exactId.has(id)) exactId.set(id, rp);
        const lid = id.toLowerCase();
        if (!lowerId.has(lid)) lowerId.set(lid, rp);
      }
      if (label) {
        if (!exactLabel.has(label)) exactLabel.set(label, rp);
        const ll = label.toLowerCase();
        if (!lowerLabel.has(ll)) lowerLabel.set(ll, rp);
      }
    }
  }
  const matchRubricPoint = (rawKey: string): ConfirmedPoint | undefined => {
    const k = rawKey.trim();
    if (!k) return undefined;
    const lk = k.toLowerCase();
    return exactId.get(k) ?? exactLabel.get(k) ?? lowerId.get(lk) ?? lowerLabel.get(lk);
  };
  const scoredRubricIds = new Set<string>();
  const rubricPointScores: Record<string, number> = {};
  const unmatchedRubrics: string[] = [];

  const points: VerdictPoint[] = [];
  const rawPoints = Array.isArray(j.p) ? j.p : Array.isArray(j.points) ? j.points : null;
  if (rawPoints) {
    for (const raw of rawPoints.slice(0, 12)) {
      if (!raw || typeof raw !== 'object') continue;
      const p = raw as Record<string, unknown>;
      const rawDelta = num(p.d ?? p.delta);
      const level = parsePointLevel(p.l ?? p.level, rawDelta);
      const quote = str(p.q ?? p.quote, 300);
      const missing = str(p.m ?? p.missing, 300);
      const nQuote = normalizeQuote(quote);
      // 没有可对照的文字时无法校验，按原样接受；有转录时必须有原文引用
      const verified = level === 'none' || !quoteSource || (nQuote.length >= 2 && quoteSource.includes(nQuote));
      const rubricKey = str(p.r ?? p.rubric, 32);

      let delta: number;
      if (confirmedRubric) {
        const matched = matchRubricPoint(rubricKey);
        if (!matched) {
          delta = 0;
          if (level !== 'none' && verified) unmatchedRubrics.push(rubricKey.trim() || '某点');
        } else if (scoredRubricIds.has(matched.id) || level === 'none' || !verified) {
          delta = 0;
        } else {
          scoredRubricIds.add(matched.id);
          if (level === 'full') {
            delta = matched.score;
          } else if (canGivePartial(matched, step)) {
            const maxPartial = Math.max(step, Math.round((matched.score - step) * 100) / 100);
            const fallback = Math.max(step, snapScore(matched.score / 2, maxPartial, step));
            delta =
              Number.isFinite(rawDelta) && rawDelta > 0
                ? Math.max(step, snapScore(rawDelta, maxPartial, step))
                : fallback;
          } else {
            delta = 0;
          }
          rubricPointScores[matched.id] = delta;
        }
      } else {
        delta =
          level === 'none' || !verified || !Number.isFinite(rawDelta)
            ? 0
            : Math.min(Math.max(rawDelta, 0), task.maxScore);
      }
      points.push({
        rubric: rubricKey,
        level,
        delta,
        quote,
        ...(missing ? { missing } : {}),
        verified,
      });
    }
  }

  let score: number;
  if (confirmedRubric) {
    if (!points.length) {
      throw new ModelOutputError('已确认结构化采分点的题目必须逐点输出 points，模型未返回有效逐点判定');
    }
    score = scoreFromPoints(confirmedRubric, rubricPointScores, task.maxScore, task.scoreStep);
  } else if (points.length) {
    // 总分由逐点得分相加，服务器统一取整和夹取，不让模型自己心算
    score = snapScore(
      points.reduce((s, p) => s + p.delta, 0),
      task.maxScore,
      task.scoreStep,
    );
  } else {
    score = snapScore(num(j.score), task.maxScore, task.scoreStep);
  }

  // 紧凑协议下模型不重复输出 reasons，由服务端在未满分时从未满分的逐点判定直接派生，保留学情分析与扣分展示
  if (!reasons.length && points.length && score < task.maxScore - 1e-6) {
    for (const p of points) {
      if (!p.verified || p.level === 'full') continue;
      const miss = p.missing && p.missing !== '无' ? p.missing.trim() : '';
      const prefix = p.rubric.trim();
      if (miss) {
        reasons.push(prefix ? `${prefix}：${miss}` : miss);
      } else if (p.level === 'none') {
        reasons.push(prefix ? `${prefix}：未得分` : '未得分');
      }
      if (reasons.length >= 10) break;
    }
  }

  const dropped = points.filter((p) => !p.verified && p.level !== 'none');
  if (dropped.length) {
    reasons.push(`未采信：${dropped.map((p) => p.rubric || '某点').join('、')} 的引用没有在答卷文字中找到，已不计分`);
  }
  if (unmatchedRubrics.length) {
    reasons.push(`未采信：${unmatchedRubrics.join('、')} 不在已确认采分点列表中，已不计分`);
  }

  const conf = num(j.c ?? j.confidence);
  let confidence = Number.isFinite(conf) ? Math.min(Math.max(conf > 1 ? conf / 100 : conf, 0), 1) : 0.5;
  const penaltyCount = dropped.length + unmatchedRubrics.length;
  if (penaltyCount) confidence = Math.round(Math.max(0.05, confidence - 0.1 * penaltyCount) * 100) / 100;
  // 若已确认采分点下所有有证据的得分点都未能匹配，压低置信度以阻断自动提交，交由人工复核
  if (confirmedRubric && unmatchedRubrics.length && Object.keys(rubricPointScores).length === 0) {
    confidence = Math.min(confidence, 0.3);
  }

  return {
    score,
    confidence,
    ocrText,
    reasons,
    comment: str(j.comment, 1000),
    model,
    ...(points.length ? { points } : {}),
  };
}

export interface OcrContext {
  subject?: string;
  resource?: string;
  title?: string;
  target?: string;
}

const OCR_RESOURCE_MAX_CHARS = 1500;
const OCR_TITLE_MAX_CHARS = 600;

/** 提取识图阶段可用的题目背景（严格排除参考答案、评分标准、细则等，防止按得分点脑补放水） */
export function extractOcrContext(task: GradingTask): OcrContext {
  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const content = task.question?.content ?? {};
  const majorKey = task.majorInput?.key;
  const resource = majorKey === 'resource' ? '' : text(content.resource);
  const title = majorKey === 'title' ? '' : text(content.title) || text(task.questionText);
  const target = majorKey === 'target' ? '' : text(content.target);
  return {
    subject: text(task.subject) || undefined,
    resource: resource || undefined,
    title: title || undefined,
    target: target && target !== title ? target : undefined,
  };
}

/** 第一阶段：识图转录。仅可带题目/材料背景（严格不带参考答案和评分标准），避免按得分点“补全”文字 */
export function buildOcrPrompt(keywords?: string, ctx?: OcrContext): string {
  const kw = keywords?.trim();
  const lines = [
    '请逐字转录图片中学生手写的答卷内容。',
    '要求：',
    '1. 只转录学生手写的内容，忽略印刷的题目、题号、分值、页眉页脚。',
    '2. 只转录纸面上实际写出的字；遇到笔画粘连的潦草连笔字，可结合字形笔画、基本汉语构词与下方题目背景辨认；完全无法辨认的字用 □ 代替，看不清几个字就写几个 □。',
    '3. 严禁凭空补写、续写学生未写出的词语或句子；只辨认已写出的潦草字迹，宁可写 □ 也不要编造。',
    '4. 忠实保留学生写出的错别字、漏字和病句，严禁自动纠正错别字或润色语句。',
    '5. 保留学生原有的序号和换行；划掉的内容用「（划掉：…）」标出。',
    '6. 如果图片中没有手写内容，只输出：（空白）',
  ];
  if (kw) {
    lines.push(
      `7. 以下为老师提供的可能出现的参考关键词，仅当手写字迹潦草且笔画字形与关键词高度吻合时可参考辨认，严禁凭空编造答卷中未写出的词：${kw}`,
    );
  }
  const bgLines: string[] = [];
  const subject = ctx?.subject?.trim();
  const resource = ctx?.resource?.trim();
  const title = ctx?.title?.trim();
  const target = ctx?.target?.trim();
  if (subject) bgLines.push(`学科：${subject}`);
  if (resource) bgLines.push(`材料：${resource.slice(0, OCR_RESOURCE_MAX_CHARS)}`);
  if (title) bgLines.push(`题目：${title.slice(0, OCR_TITLE_MAX_CHARS)}`);
  if (target && target !== title) bgLines.push(`题目目标：${target.slice(0, OCR_TITLE_MAX_CHARS)}`);
  if (bgLines.length) {
    lines.push(
      '【题目背景（仅用于辅助辨认潦草专有名词与连笔字形，严禁照抄题目或凭空补全学生未写出的内容）】',
      ...bgLines,
    );
  }
  lines.push('直接输出转录文字，不要解释，不要输出 JSON。');
  return lines.join('\n');
}

/** 转录结果是否表示空白答卷 */
export function isBlankOcr(text: string): boolean {
  const t = text.replace(/[\s（）()【】[\]「」]/g, '');
  return t === '' || t === '空白';
}

export function buildPrompt(
  task: GradingTask,
  examples: GoldExample[] = [],
  transcript?: string,
  ocrKeywords?: string,
): string {
  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const content = task.question?.content ?? {};
  const questionType = text(task.question?.type) || task.questionType;
  const title = text(content.title) || task.questionText;
  const reference = text(content.reference) || task.referenceAnswer;
  const command = text(content.command);
  const resource = text(content.resource);
  const target = text(content.target);
  const targetCommand = text(content.target_command);
  const keywords = text(content.keywords);
  const extra = text(task.question?.extra);
  const rubric = text(task.majorInput?.content) || task.rubric;
  const parts = [
    `你是一名经验丰富、严格公正的${task.subject}阅卷老师。请根据下面的题目、参考答案和评分标准，给这份学生手写答卷打分。`,
    `满分：${task.maxScore} 分；给分步长：${task.scoreStep} 分。`,
  ];
  if (questionType) parts.push(`题型：${questionType}`);
  if (resource) parts.push(`【材料】\n${resource}`);
  if (title) parts.push(`【题目】\n${title}`);
  if (target && target !== title) parts.push(`【题目/写作目标】\n${target}`);
  if (targetCommand) parts.push(`【题目要求】\n${targetCommand}`);
  if (reference && reference !== rubric) parts.push(`【参考答案】\n${reference}`);
  const confirmedRubric =
    task.rubricPoints?.confirmedAt && task.rubricPoints.points?.length ? task.rubricPoints : null;
  if (rubric) parts.push(`【评分标准】\n${rubric}`);
  if (confirmedRubric) {
    const ruleDesc =
      confirmedRubric.rule.kind === 'best'
        ? `汇总规则：取得分最高的 ${confirmedRubric.rule.n} 个要点计分，总分不超过 ${task.maxScore} 分。`
        : `汇总规则：各要点得分累加，总分不超过 ${task.maxScore} 分。`;
    parts.push(
      [
        '【已确认的结构化采分点（必须严格逐点对应）】',
        ...confirmedRubric.points.map((p) => {
          const partialNote = canGivePartial(p, task.scoreStep)
            ? '可给 partial 部分分'
            : '不可给部分分，仅能判 none 或 full';
          const ex = p.examples.trim() ? `（典型事例：${p.examples.trim()}）` : '';
          return `- ${p.id}（${p.label || p.id}，满分 ${p.score} 分，${partialNote}）：${p.text}${ex}`;
        }),
        ruleDesc,
        `p 数组中每条的 r 必须填写上面对应的要点编号（${confirmedRubric.points.map((p) => p.id).join('、')}），每个要点至多输出一条；最终总分由系统按你的 l（n/p/f）与采分点分值自动结算。`,
      ].join('\n'),
    );
  }
  if (rubric || confirmedRubric) {
    parts.push(
      [
        '【评分标准的读法】',
        '1. 零基默认 0 分：每个采分点初始默认为 n（0 分）。只有从答卷中找到确凿原文证据，且语义精准命中该要点句核心要求时才可给分；严禁替学生脑补潜在意图，严禁给辛苦分、同情分或“沾一点边就给满分”。',
        '2. 先挑刺，再定档（逆向锚定）：对每个采分点，先摘录原文 q；若未达满分，在 m 中简明写清缺失点（≤15字，缺了哪个核心概念或是否空泛套话），确无缺陷则省略 m，再判定 l（n=0分 / p=部分分 / f=满分）与 d（分值）。',
        '3. 严打空泛套话：仅写万能模板、空洞抒情或笼统表态（如“表达了深深的思念/赞美”“突出了人物形象”等）而未落到具体内容、核心关键词或材料依据的，判 n（0 分）或至多 p，绝不给 f。',
        '4. 公正底线与典型事例：每个标准点由“要点句”和解释组成，评分标准里用“如……”举的典型事例同样可作为命中依据；措辞不同但确凿命中要点句核心语义的应公正给分，不得因机械字面差异误杀，但绝不可把同一句话拆成多个点重复计分。',
      ].join('\n'),
    );
  }
  // majorInput 可能指向参考答案/题干；评分细则单独带上，避免被覆盖后丢失
  if (command && command !== rubric && command !== reference) parts.push(`【评分细则】\n${command}`);
  if (keywords) parts.push(`【关键词】\n${keywords}`);
  if (extra) parts.push(`【补充说明】\n${extra}`);
  if (examples.length) {
    parts.push(
      [
        '【老师已确认的评分示例】',
        '以下是本题其他学生的作答（识别文字）和老师最终确认的分数（含改判原因），用于校准本题的评分尺度：',
        ...examples.map((e, i) => formatGoldExample(e, i)),
        '请特别注意低分、0 分与老师压分改判示例的严格尺度：字数多、语句通顺但未踩到核心采分点的作答同样必须给 0 分或低分。这些示例只反映评分尺度，请仍然以【评分标准】为准，独立判断这份答卷。',
      ].join('\n'),
    );
  }
  if (transcript) {
    parts.push(
      [
        '【已转录的答卷文字】',
        transcript,
        '这段文字由独立的转录环节逐字生成，□ 表示无法辨认。评分时学生作答内容以这段文字为准，不要重新逐字识别图片，也不要根据评分标准补全其中没有的词；无需输出原文转录字段。',
      ].join('\n'),
    );
  } else if (ocrKeywords?.trim()) {
    parts.push(
      [
        '【识图辅助词（仅在笔迹确实近似时辅助辨认，严禁凭空补写学生未写出的词）】',
        ocrKeywords.trim().slice(0, 500),
      ].join('\n'),
    );
  }
  const exampleRubricId = confirmedRubric ? confirmedRubric.points[0].id : '①';
  parts.push(
    [
      '要求：',
      transcript
        ? '1. 学生作答内容以【已转录的答卷文字】为准，不要从图片重新识别或补全文字。'
        : '1. 先逐字识别答卷内容放入 o 字段；看不清的地方用 □ 代替，不要臆测，不要自动纠正学生的错别字。',
      '2. 逐条对照评分标准输出 p 数组，每条严格按 r → q → m → l → d 顺序思考并输出：先摘录原文短片段 q（无对应原文可省略 q）；未满分时在 m 简写缺失≤15字（满分项省略 m）；最后定档 l（"f"=满分/"p"=部分分/"n"=0分）与分值 d。',
      transcript
        ? '3. 每个 f / p 点的 q 必须从【已转录的答卷文字】中原文摘录一段连续短语（能定位即可，不必摘整句）；没有对应原文时省略 q、m 写明未提及、l 写 "n"、d 写 0。不得改写、拼接或从图片中另找。'
        : '3. 每个 f / p 点的 q 必须从你识别出的答卷文字中原文摘录一段连续短语；没有对应原文时不得给分。',
      '4. 坚持零基举证：不给辛苦分和同情分，不因字数多或套话通顺就放水，也不要因为措辞不同但确凿命中核心语义就误扣。',
      '5. 总分由各点按评分标准汇总（如“答任意三点得满分”），不要重复计算同一个点。',
      '6. 答卷空白、与题目无关或无法辨认时给 0 分，并把 c（置信度）设低。',
      '7. 只输出一行极简 JSON（无换行、无多余空格、不输出 reasons/comment 或任何其他文字）：',
      transcript
        ? `{"p":[{"r":"${exampleRubricId}","q":"连续原文短语","m":"未满分缺失≤15字，满分省略此键","l":"n","d":0}],"c":0.9}`
        : `{"o":"识别出的答卷文字","p":[{"r":"${exampleRubricId}","q":"连续原文短语","m":"未满分缺失≤15字，满分省略此键","l":"n","d":0}],"c":0.9}`,
    ].join('\n'),
  );
  return parts.join('\n\n');
}

/** OpenAI 兼容的 Chat Completions 视觉模型；未配置 API Key 时退化为 mock */
export interface LayoutRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PageLayoutCandidate {
  id: number;
  tag: 'canvas' | 'img';
  rect: LayoutRect;
  visibleRect: LayoutRect;
  clipped: boolean;
  overlaps?: number[];
}

export interface PageLayoutPlan {
  mode: 'elements' | 'region';
  ids: number[];
  stitch: 'vertical' | 'horizontal' | 'overlay';
  useVisibleCrop: boolean;
  rect?: LayoutRect;
  reason: string;
}

function normalizeLayoutRect(raw: unknown): LayoutRect | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const x = Number(r.x);
  const y = Number(r.y);
  const w = Number(r.w);
  const h = Number(r.h);
  if (![x, y, w, h].every(Number.isFinite)) return undefined;
  const cx = Math.min(0.98, Math.max(0, x));
  const cy = Math.min(0.98, Math.max(0, y));
  const cw = Math.min(1 - cx, Math.max(0, w));
  const ch = Math.min(1 - cy, Math.max(0, h));
  if (cw < 0.04 || ch < 0.04) return undefined;
  return {
    x: Number(cx.toFixed(4)),
    y: Number(cy.toFixed(4)),
    w: Number(cw.toFixed(4)),
    h: Number(ch.toFixed(4)),
  };
}

/** 解析并校验模型返回的整页布局识别 JSON */
export function parsePageLayoutResponse(rawText: string, candidates: PageLayoutCandidate[]): PageLayoutPlan {
  const j = extractJson(rawText);
  const validIds = new Set(candidates.map((c) => c.id));
  const rawIds = Array.isArray(j.ids) ? j.ids : [];
  const ids: number[] = [];
  for (const v of rawIds) {
    const n = Number(v);
    if (Number.isInteger(n) && validIds.has(n) && !ids.includes(n)) ids.push(n);
  }
  const rawStitch = typeof j.stitch === 'string' ? j.stitch.trim().toLowerCase() : 'vertical';
  const stitch: PageLayoutPlan['stitch'] =
    rawStitch === 'horizontal' || rawStitch === 'overlay' ? rawStitch : 'vertical';
  const useVisibleCrop = j.useVisibleCrop !== false;
  const rect = normalizeLayoutRect(j.rect);
  const reason = typeof j.reason === 'string' ? j.reason.trim().slice(0, 200) : '';
  const wantRegion = j.mode === 'region';

  if (!wantRegion && ids.length > 0) {
    return {
      mode: 'elements',
      ids,
      stitch: ids.length === 1 ? 'vertical' : stitch,
      useVisibleCrop,
      ...(rect ? { rect } : {}),
      reason: reason || `已识别 ${ids.map((id) => `#${id}`).join('、')} 为答卷区域`,
    };
  }
  if (rect) {
    return {
      mode: 'region',
      ids: [],
      stitch: 'vertical',
      useVisibleCrop: true,
      rect,
      reason: reason || '已按页面可见区域框选答卷范围',
    };
  }
  if (ids.length > 0) {
    return {
      mode: 'elements',
      ids,
      stitch: ids.length === 1 ? 'vertical' : stitch,
      useVisibleCrop,
      reason: reason || `已识别 ${ids.map((id) => `#${id}`).join('、')} 为答卷区域`,
    };
  }
  throw new ModelOutputError('模型未能识别出有效的答卷区域，请重试或手动框选');
}

@Injectable()
export class ModelService implements OnModuleInit {
  private readonly log = new Logger('Model');

  constructor(
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    private readonly trace: TraceService,
    private readonly profiles: ModelProfilesService,
  ) {}

  onModuleInit() {
    if (!this.isConfigured) this.log.warn('未配置 MODEL_API_KEY，评分使用 mock（随机分数，仅用于联调）');
  }

  get isConfigured(): boolean {
    return this.isUsable(this.profiles.config('default'));
  }

  private isUsable(m: ModelConfig): boolean {
    return Boolean(m.apiKey && m.baseUrl && m.name);
  }

  /** 模型方案：default 是 MODEL_* 环境变量，其余在 MODEL_PROFILES 里覆盖部分字段；未知方案退回 default */
  modelFor(profile = 'default'): ModelConfig {
    return this.profiles.config(profile);
  }

  async grade(
    task: GradingTask,
    imageDataUrl: string,
    sha256: string,
    recordId: number,
    examples: GoldExample[] = [],
    profiles: string | { ocrProfile?: string; scoringProfile?: string } = 'default',
    ocrKeywords?: string,
  ): Promise<ModelVerdict> {
    const ocrProfile = typeof profiles === 'string' ? profiles : (profiles.ocrProfile || 'default');
    const scoringProfile = typeof profiles === 'string' ? profiles : (profiles.scoringProfile || 'default');
    const profileLabel = ocrProfile === scoringProfile ? scoringProfile : `${ocrProfile} → ${scoringProfile}`;
    const m = this.modelFor(scoringProfile);
    if (!this.isUsable(m)) {
      // mock 只给没配置模型的开发环境用；生产上选中了不完整的模型要明确失败（退还次数），不能悄悄出假分
      if (scoringProfile !== 'default') throw new ServiceUnavailableException(`评分模型 ${scoringProfile} 缺少 baseUrl / apiKey / name，请联系管理员`);
      return this.mock(task, sha256);
    }

    const started = Date.now();
    const goldExamples = examples.map((e) => ({ recordId: e.recordId, score: e.score }));
    // 评分过程中管理员可能改配置；trace 记的是这次真正使用的配置
    const modelSnapshot = { name: m.name, temperature: m.temperature, maxTokens: m.maxTokens, reasoningEffort: m.reasoningEffort || '' };
    let prompt = '';
    let attempts = 0;
    let ocr: TraceInput['ocr'] | undefined;
    let stage: 'ocr' | 'score' = this.cfg.ocr.twoPass ? 'ocr' : 'score';

    try {
      // 第一阶段：纯识图。提示词里没有题目、参考答案和评分标准，避免模型按得分点补全文字
      let transcript = '';
      const rawTaskKw = task.question?.content?.keywords;
      const effectiveKw = ocrKeywords?.trim() || (typeof rawTaskKw === 'string' ? rawTaskKw.trim() : '') || undefined;
      if (this.cfg.ocr.twoPass) {
        const ocrM = this.modelFor(ocrProfile);
        if (!this.isUsable(ocrM)) {
          throw new ServiceUnavailableException(`识图模型 ${ocrProfile} 缺少 baseUrl / apiKey / name，请联系管理员`);
        }
        if (this.profiles.isKnownTextOnly(ocrProfile)) {
          throw new ServiceUnavailableException(`识图模型 ${ocrProfile} 仅支持文本，无法识图，请在管理后台配置支持视觉的识图模型`);
        }
        const ocrPrompt = buildOcrPrompt(effectiveKw, extractOcrContext(task));
        const ocrStarted = Date.now();
        try {
          const r = await this.withRetry('识别答卷', async () => {
            attempts += 1;
            const res = await this.requestCompletion(ocrM, imageDataUrl, ocrPrompt);
            if (res.response.finishReason === 'length') {
              throw new ModelOutputError('识图输出因达到 max_tokens 被截断', res.response);
            }
            return res;
          });
          transcript = r.text.trim().slice(0, 4000);
          ocr = {
            prompt: ocrPrompt,
            text: transcript,
            attempts,
            latencyMs: Date.now() - ocrStarted,
            response: r.response,
          };
        } catch (e) {
          ocr = {
            prompt: ocrPrompt,
            text: '',
            attempts,
            latencyMs: Date.now() - ocrStarted,
            response: e instanceof ModelOutputError ? e.response : undefined,
            error: `${(e as Error).name}: ${(e as Error).message}`,
          };
          throw e;
        }
        if (isBlankOcr(transcript)) {
          const verdict: ModelVerdict = {
            score: 0,
            confidence: 0.2,
            ocrText: transcript || '（空白）',
            reasons: ['图片中没有可辨认的手写答案'],
            comment: '未识别到作答',
            model: ocr.response?.model || ocrM.name,
          };
          await this.trace.save({
            recordId,
            task,
            imageDataUrl,
            sha256,
            prompt: '',
            promptVersion: PROMPT_VERSION,
            modelProfile: profileLabel,
            modelSnapshot,
            goldExamples,
            attempts,
            latencyMs: Date.now() - started,
            ocr,
            verdict: {
              score: verdict.score,
              confidence: verdict.confidence,
              ocrText: verdict.ocrText,
              reasons: verdict.reasons,
              comment: verdict.comment,
            },
          });
          return verdict;
        }
      }

      // 第二阶段：拿固定的识图文字 + 评分标准纯文本评分
      stage = 'score';
      prompt = buildPrompt(task, examples, transcript || undefined, transcript ? undefined : effectiveKw);
      // 两阶段模式下评分阶段固定不发图：学生作答只以识图文字为准，从机制上杜绝重新读图编造，并直接兼容纯文本模型
      const image = transcript ? undefined : imageDataUrl;
      if (image && this.profiles.isKnownTextOnly(scoringProfile)) {
        throw new ServiceUnavailableException(`单阶段模式（OCR_TWO_PASS=false）下评分模型 ${scoringProfile} 必须支持视觉，请在管理后台更换支持视觉的模型`);
      }
      const sampleCount = m.sampleCount;
      const results = await Promise.allSettled(
        Array.from({ length: sampleCount }, () =>
          this.withRetry('评分', () => {
            attempts += 1;
            return this.requestVerdict(m, task, image, prompt, transcript || undefined);
          }),
        ),
      );
      const ok = results
        .filter((r): r is PromiseFulfilledResult<{ verdict: ModelVerdict; response: TraceResponse }> => r.status === 'fulfilled')
        .map((r) => r.value);
      if (!ok.length) {
        const firstError = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
        throw firstError?.reason ?? new ServiceUnavailableException('评分失败');
      }

      // 多次采样取中位数；分差越大越可能落在评分标准的边界上
      const sampleScores = ok.map((x) => x.verdict.score).sort((a, b) => a - b);
      const median = sampleScores[Math.floor((sampleScores.length - 1) / 2)];
      const chosen = ok.find((x) => x.verdict.score === median) ?? ok[0];
      const spread = sampleScores[sampleScores.length - 1] - sampleScores[0];
      const verdict: ModelVerdict = { ...chosen.verdict };
      if (transcript) verdict.ocrText = transcript;
      if (sampleCount > 1) {
        verdict.samples = sampleScores;
        verdict.spread = spread;
        if (spread > 0) {
          verdict.confidence = Math.round(Math.max(0.05, verdict.confidence * (spread >= 2 ? 0.7 : 0.85)) * 100) / 100;
        }
      }

      await this.trace.save({
        recordId,
        task,
        imageDataUrl,
        sha256,
        prompt,
        promptVersion: PROMPT_VERSION,
        modelProfile: profileLabel,
        modelSnapshot,
        goldExamples,
        attempts,
        latencyMs: Date.now() - started,
        ocr,
        response: chosen.response,
        samples: results.map((r) =>
          r.status === 'fulfilled'
            ? {
                score: r.value.verdict.score,
                confidence: r.value.verdict.confidence,
                points: r.value.verdict.points,
                response: r.value.response,
              }
            : { error: `${(r.reason as Error)?.name ?? 'Error'}: ${(r.reason as Error)?.message ?? String(r.reason)}` },
        ),
        verdict: {
          score: verdict.score,
          confidence: verdict.confidence,
          ocrText: verdict.ocrText,
          reasons: verdict.reasons,
          comment: verdict.comment,
        },
      });
      return verdict;
    } catch (e) {
      await this.trace.save({
        recordId,
        task,
        imageDataUrl,
        sha256,
        prompt,
        promptVersion: PROMPT_VERSION,
        modelProfile: profileLabel,
        modelSnapshot,
        goldExamples,
        attempts,
        latencyMs: Date.now() - started,
        ocr,
        // 评分阶段失败时把原始回复也留下，便于分析截断/格式问题；识别阶段的回复已在 ocr 里
        response: stage === 'score' && e instanceof ModelOutputError ? e.response : undefined,
        error: `${(e as Error).name}: ${(e as Error).message}`,
      });
      throw e;
    }
  }

  /** 可重试上游错误时指数退避；OCR 和评分两个阶段各自重试 */
  private async withRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
    const { maxRetries, retryDelayMs } = this.cfg.model;
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (e) {
        if (!(e instanceof RetryableUpstreamError) || attempt >= maxRetries) throw e;
        const wait = retryDelayMs * 2 ** attempt;
        this.log.warn(`${label}：${(e as Error).message}，${wait}ms 后重试（${attempt + 1}/${maxRetries}）`);
        await sleep(wait);
      }
    }
  }

  private async requestVerdict(
    m: ModelConfig,
    task: GradingTask,
    imageDataUrl: string | undefined,
    prompt: string,
    source?: string,
  ): Promise<{ verdict: ModelVerdict; response: TraceResponse }> {
    const { text, response } = await this.requestCompletion(m, imageDataUrl, prompt);
    try {
      return { verdict: parseVerdict(text, task, response.model || m.name, source, !source), response };
    } catch (e) {
      if (e instanceof ModelOutputError) throw new ModelOutputError(e.message, response);
      throw e;
    }
  }

  private async requestCompletion(
    m: ModelConfig,
    imageDataUrl: string | undefined,
    prompt: string,
    /** 覆盖这一阶段的思考强度；不传用模型方案里的值（转录阶段用它单独降强度） */
    reasoningOverride?: ModelConfig['reasoningEffort'],
  ): Promise<{ text: string; response: TraceResponse }> {
    const { baseUrl, apiKey, name, timeoutMs, temperature, maxTokens } = m;
    const reasoningEffort = reasoningOverride ?? m.reasoningEffort;
    const disableThinking = shouldDisableThinking(baseUrl, name, reasoningEffort);
    let res: Response;
    try {
      res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: name,
          temperature,
          max_tokens: maxTokens,
          ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
          ...(disableThinking ? { enable_thinking: false } : {}),
          messages: [
            {
              role: 'user',
              content: imageDataUrl
                ? [
                    { type: 'text', text: prompt },
                    { type: 'image_url', image_url: { url: imageDataUrl } },
                  ]
                : prompt,
            },
          ],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const timeout = (e as Error).name === 'TimeoutError';
      const msg = timeout ? '模型响应超时' : '无法连接模型服务';
      this.log.error(`${msg}: ${(e as Error).message}`);
      // 超时和连接失败都可能是上游临时抖动，按可重试处理；总时长由扩展侧的超时上限兜底
      throw new RetryableUpstreamError(msg);
    }
    if (!res.ok) {
      const body = (await res.text().catch(() => '')).slice(0, 500);
      this.log.error(`模型服务返回 HTTP ${res.status}: ${body}`);
      const msg = `模型服务返回错误（HTTP ${res.status}）`;
      const transient = res.status === 408 || res.status === 429 || res.status >= 500;
      throw transient ? new RetryableUpstreamError(msg) : new ServiceUnavailableException(msg);
    }
    let data: {
      choices?: { message?: { content?: unknown; reasoning_content?: unknown }; finish_reason?: string }[];
      model?: string;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        completion_tokens_details?: { reasoning_tokens?: number };
      };
    };
    try {
      data = (await res.json()) as typeof data;
    } catch {
      throw new RetryableUpstreamError('模型服务返回了无法解析的响应');
    }
    const choice = data.choices?.[0];
    const content = choice?.message?.content;
    const text =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.map((c: { text?: string }) => c?.text ?? '').join('')
          : '';
    const reasoning = typeof choice?.message?.reasoning_content === 'string' ? choice.message.reasoning_content : '';
    const response: TraceResponse = {
      model: data.model || name,
      finishReason: choice?.finish_reason,
      content: text,
      reasoning,
      usage: {
        promptTokens: data.usage?.prompt_tokens,
        completionTokens: data.usage?.completion_tokens,
        reasoningTokens: data.usage?.completion_tokens_details?.reasoning_tokens,
      },
    };
    if (!text) {
      const reasoningTokens = data.usage?.completion_tokens_details?.reasoning_tokens;
      if (choice?.finish_reason === 'length') {
        throw new ModelOutputError(
          `模型把 ${maxTokens} 个输出 token 用完了（其中推理占 ${reasoningTokens ?? '未知'}），正文为空；请调大 MODEL_MAX_TOKENS`,
          response,
        );
      }
      throw new ModelOutputError(`模型没有返回内容（finish_reason=${choice?.finish_reason ?? '无'}）`, response);
    }
    if (choice?.finish_reason === 'length') {
      this.log.warn(`模型输出被截断（max_tokens=${maxTokens}），JSON 可能不完整`);
    }
    return { text, response };
  }

  /** 识图输入：把题干/参考答案/评分细则图片识别为纯文本 */
  async ocrDocumentImage(imageDataUrl: string, profile = 'default'): Promise<{ text: string }> {
    const ocrM = this.modelFor(profile);
    if (!this.isUsable(ocrM)) {
      if (profile !== 'default') {
        throw new ServiceUnavailableException(`识图模型 ${profile} 缺少 baseUrl / apiKey / name，请联系管理员`);
      }
      return { text: '（mock 模式：未配置模型 API Key，无法识别图片文字）' };
    }
    if (this.profiles.isKnownTextOnly(profile)) {
      throw new ServiceUnavailableException(`识图模型 ${profile} 仅支持文本，无法识图，请在管理后台配置支持视觉的识图模型`);
    }
    const prompt = [
      '请准确提取图片中的全部文字内容（可能是试卷题干、参考答案或评分细则）。',
      '要求：',
      '1. 忠实还原原文、序号、分值标注和换行结构；数学公式尽量用清晰可读的文本或常见符号表示。',
      '2. 忽略无关水印、页码和装饰边框。',
      '3. 直接输出提取后的纯文本，不要添加任何开场白、解释或 Markdown 代码块包裹。',
    ].join('\n');
    const r = await this.withRetry('识图输入', () => this.requestCompletion(ocrM, imageDataUrl, prompt));
    return { text: r.text.trim().slice(0, 8000) };
  }

  /** 整页布局识别（Set-of-Mark）：结合带编号框标注的整页截图与候选元素几何，判定答卷区域与拼接方式 */
  async detectPageLayout(
    imageDataUrl: string,
    candidates: PageLayoutCandidate[],
    profile = 'default',
  ): Promise<PageLayoutPlan> {
    const ocrM = this.modelFor(profile);
    if (!this.isUsable(ocrM)) {
      if (profile !== 'default') {
        throw new ServiceUnavailableException(`识图模型 ${profile} 缺少 baseUrl / apiKey / name，请联系管理员`);
      }
      if (candidates.length > 0) {
        const sorted = [...candidates].sort(
          (a, b) => b.visibleRect.w * b.visibleRect.h - a.visibleRect.w * a.visibleRect.h,
        );
        return {
          mode: 'elements',
          ids: [sorted[0].id],
          stitch: 'vertical',
          useVisibleCrop: sorted[0].clipped,
          reason: `mock 模式：默认选中面积最大的候选 #${sorted[0].id}`,
        };
      }
      return {
        mode: 'region',
        ids: [],
        stitch: 'vertical',
        useVisibleCrop: true,
        rect: { x: 0.1, y: 0.12, w: 0.72, h: 0.75 },
        reason: 'mock 模式：默认选中页面中央区域',
      };
    }
    if (this.profiles.isKnownTextOnly(profile)) {
      throw new ServiceUnavailableException(`识图模型 ${profile} 仅支持文本，无法识别页面布局，请在管理后台配置支持视觉的识图模型`);
    }

    const fmtRect = (r: LayoutRect) =>
      `x=${r.x.toFixed(3)},y=${r.y.toFixed(3)},w=${r.w.toFixed(3)},h=${r.h.toFixed(3)}`;
    const candLines = candidates.length
      ? candidates
          .map(
            (c) =>
              `- #${c.id} <${c.tag}> 可见区(${fmtRect(c.visibleRect)}) 原始区(${fmtRect(c.rect)})` +
              `${c.clipped ? ' [被容器或视口裁切]' : ''}` +
              `${c.overlaps?.length ? ` [与 ${c.overlaps.map((id) => `#${id}`).join(',')} 重叠]` : ''}`,
          )
          .join('\n')
      : '（页面未检测到明显的 canvas/img 候选，请直接返回 mode="region" 与答案区域的归一化矩形 rect）';

    const prompt = [
      '你是网页阅卷系统的页面布局分析助手。这张图是老师当前阅卷页面的整页可见截图，上面用彩色边框与编号（#1, #2, ...）标出了候选 <canvas>/<img> 元素的真实可见区域。',
      '请判断哪些区域真正构成「学生手写/作答的答卷内容」，以及它们之间的组合关系。',
      `【候选元素列表（归一化坐标 0~1）】\n${candLines}`,
      [
        '判断规则：',
        '1. 只选包含学生答卷的区域，排除：打分板、工具栏、缩略图、统计图表、头像/Logo、空白装饰画布、遮挡弹窗。',
        '2. 多个有效答卷元素时，按阅读顺序排列 ids，并准确判断 stitch：',
        '   - "vertical"：上下排列（最常见，如跨页/上下两段答卷）',
        '   - "horizontal"：左右并排（如双栏或左右两页答卷）',
        '   - "overlay"：同位置重叠图层（如底图 canvas + 批注层 canvas 叠在一起，需要按可见区合成）',
        '3. 如果元素被容器裁切（clipped=true），或元素内部只有当前可见部分才是老师肉眼看到的完整答卷，设 useVisibleCrop=true；若元素完整无裁切且希望保留原图全分辨率，设 useVisibleCrop=false。',
        '4. 若候选框都不准确（例如无候选、或答卷只是整页大画布的一小块区域），设 mode="region" 并给出精确包裹学生答案区域的归一化矩形 rect（四边可略留 1%-2% 安全边距防止切字）。',
        '5. 只输出一行合法 JSON，不要代码块或额外说明：',
        '{"mode":"elements","ids":[1,2],"stitch":"vertical","useVisibleCrop":true,"reason":"简短说明选区与拼接理由"}',
        '或 {"mode":"region","ids":[],"stitch":"vertical","useVisibleCrop":true,"rect":{"x":0.1,"y":0.15,"w":0.6,"h":0.7},"reason":"简短说明"}',
      ].join('\n'),
    ].join('\n\n');

    let r: { text: string; response: TraceResponse };
    try {
      r = await this.withRetry('页面布局识别', () =>
        this.requestCompletion(ocrM, imageDataUrl, prompt, ocrM.reasoningEffort || 'none'),
      );
    } catch (e) {
      if (e instanceof ModelOutputError) {
        throw new BadGatewayException('AI 页面布局识别失败，请重试或手动框选');
      }
      throw e;
    }
    try {
      return parsePageLayoutResponse(r.text, candidates);
    } catch (e) {
      if (e instanceof ModelOutputError) {
        throw new BadGatewayException(e.message);
      }
      throw new BadGatewayException('AI 返回的布局格式无法解析，请重试或手动框选');
    }
  }

  /** AI 智能优化评分细则：整理为结构清晰、得分点明确且与满分一致的标准 */
  async optimizeRubric(
    input: {
      subject: string;
      questionType?: string;
      maxScore?: number;
      title?: string;
      reference?: string;
      rubric: string;
    },
    profile = 'default',
  ): Promise<{ optimized: string }> {
    const m = this.modelFor(profile);
    if (!this.isUsable(m)) {
      if (profile !== 'default') {
        throw new ServiceUnavailableException(`评分模型 ${profile} 缺少 baseUrl / apiKey / name，请联系管理员`);
      }
      return {
        optimized: `【优化示例（mock 模式）】\n1. 要点完整准确：按参考答案核心要点逐条给分（共 ${input.maxScore ?? 10} 分）。\n2. 原始细则：\n${input.rubric.trim()}`,
      };
    }
    const parts = [
      `你是一名资深的${input.subject}命题与阅卷专家。请帮老师优化下面这道题的评分细则，使其更适合 AI 与人工阅卷精准执行。`,
      input.questionType ? `题型：${input.questionType}` : '',
      input.maxScore ? `满分：${input.maxScore} 分（各得分点分值之和必须等于满分）` : '',
      input.title?.trim() ? `【题干】\n${input.title.trim()}` : '',
      input.reference?.trim() ? `【参考答案】\n${input.reference.trim()}` : '',
      `【老师原版评分细则】\n${input.rubric.trim()}`,
      [
        '优化要求：',
        '1. 保留老师的原有评分意图和核心采分点，不擅自增删关键知识点。',
        '2. 拆分为编号清晰的得分点，每条写明「要点 + 分值 + 给分/扣分边界（如答出同义表述或典型事例如何给分）」。',
        '3. 语气简练、可直接作为最终评分细则使用，不要输出开场白、总结或 Markdown 代码块包裹。',
      ].join('\n'),
    ].filter(Boolean);
    const r = await this.withRetry('优化评分细则', () => this.requestCompletion(m, undefined, parts.join('\n\n')));
    return { optimized: r.text.trim().slice(0, 8000) };
  }

  /** 提交前 AI 内容核查：判断字段填写是否符合该学科与题型要求 */
  async checkQuestionContent(
    input: { subject: string; questionType?: string; fieldName: string; content: string },
    profile = 'default',
  ): Promise<{ ok: boolean; reason: string; suggestion?: string }> {
    const m = this.modelFor(profile);
    if (!this.isUsable(m)) {
      return { ok: true, reason: '' };
    }
    const prompt = [
      `你是一名阅卷配置审核助手。请检查老师在「${input.subject}${input.questionType ? ` · ${input.questionType}` : ''}」的【${input.fieldName}】中填写的内容是否合理可用。`,
      `【填写内容】\n${input.content.trim()}`,
      '判断标准：',
      '- 只有当内容明显答非所问、与字段用途严重不符（例如把题干/学生姓名填进评分细则、纯乱码、只有寥寥几个无意义字符、缺少任何可执行的评分依据）时才判 ok=false。',
      '- 正常的简明评分要点、分档标准、参考答案都应判 ok=true，避免过度挑剔。',
      '只输出 JSON：{"ok": true/false, "reason": "不合规时的简短原因，合规留空", "suggestion": "可选改进建议"}',
    ].join('\n\n');
    const r = await this.withRetry('内容核查', () => this.requestCompletion(m, undefined, prompt));
    try {
      const j = extractJson(r.text);
      const ok = j.ok !== false;
      const reason = typeof j.reason === 'string' ? j.reason.trim().slice(0, 300) : '';
      const suggestion = typeof j.suggestion === 'string' ? j.suggestion.trim().slice(0, 300) : undefined;
      return { ok, reason, ...(suggestion ? { suggestion } : {}) };
    } catch {
      return { ok: true, reason: '' };
    }
  }

  /** 按 docs/point-grading.md 第 3.1/3.4 节，将题目/参考答案/评分标准起草为结构化得分要点 */
  async draftRubricPoints(
    task: GradingTask,
    profile = 'default',
  ): Promise<{
    points: { id: string; label: string; text: string; examples: string; score: number; allowPartial: boolean }[];
    rule: { kind: 'sum' } | { kind: 'best'; n: number };
    fromReference: boolean;
  }> {
    const majorKey = task.majorInput?.key ?? 'command';
    const c = task.question?.content ?? {};
    const cmdText = typeof c.command === 'string' ? c.command.trim() : '';
    const targetCmdText = typeof c.target_command === 'string' ? c.target_command.trim() : '';
    const resourceText = typeof c.resource === 'string' ? c.resource.trim() : '';
    const targetText = typeof c.target === 'string' ? c.target.trim() : '';
    const extraText = typeof task.question?.extra === 'string' ? task.question.extra.trim() : '';
    const majorRubricText = majorKey !== 'reference' && majorKey !== 'title' ? (task.rubric?.trim() ?? '') : '';
    const rubricText = [
      majorRubricText,
      cmdText && cmdText !== majorRubricText ? cmdText : '',
      targetCmdText,
      extraText,
    ]
      .filter(Boolean)
      .join('\n');
    const refText = (task.referenceAnswer?.trim() || (majorKey === 'reference' ? task.rubric?.trim() : '') || '').trim();
    const hasRubric = Boolean(rubricText);
    const hasRef = Boolean(refText);
    const fromReference = !hasRubric && hasRef;
    const step = task.scoreStep > 0 ? task.scoreStep : 1;

    const buildMockDraft = () => {
      const source = (rubricText || refText || task.questionText || '').trim();
      const lines = source
        .split(/\n+/)
        .map((s) => s.replace(/^[\d①-⑫一二三四五六七八九十]+[.、)）\s]*/, '').trim())
        .filter(Boolean)
        .slice(0, 6);
      const texts = lines.length >= 2 ? lines : ['核心观点准确完整', '结合题干材料充分阐释'];
      const count = texts.length;
      const baseUnits = Math.max(1, Math.floor(task.maxScore / step / count));
      let remaining = Math.round(task.maxScore / step);
      const points = texts.map((text, idx) => {
        const isLast = idx === count - 1;
        const units = isLast ? Math.max(1, remaining) : Math.max(1, Math.min(baseUnits, remaining - (count - 1 - idx)));
        remaining -= units;
        const score = Math.round(units * step * 100) / 100;
        return {
          id: `p${idx + 1}`,
          label: `要点${idx + 1}`,
          text: text.slice(0, 300),
          examples: '',
          score,
          allowPartial: score >= 2 * step,
        };
      });
      return { points, rule: { kind: 'sum' as const }, fromReference };
    };

    const m = this.modelFor(profile);
    if (!this.isUsable(m)) {
      if (profile !== 'default') {
        throw new ServiceUnavailableException(`评分模型 ${profile} 缺少 baseUrl / apiKey / name，请联系管理员`);
      }
      return buildMockDraft();
    }

    const prompt = [
      `你是一名资深的${task.subject}阅卷组长。请将下面这道题的评分标准拆解为结构化的「得分要点列表」。`,
      `满分：${task.maxScore} 分；最小给分步长：${step} 分。`,
      task.questionText?.trim() ? `【题目】\n${task.questionText.trim()}` : '',
      resourceText ? `【材料】\n${resourceText}` : '',
      targetText ? `【作答要求】\n${targetText}` : '',
      hasRef ? `【参考答案】\n${refText}` : '',
      hasRubric ? `【评分标准 / 细则】\n${rubricText}` : '',
      [
        '拆解要求：',
        '1. 如果评分标准已有明确的分点编号或标注了每点分值，请严格按原编号与原分值逐条拆出，忠实保留原有措辞，不要随意改写要点内容或重新分配分值。',
        '2. 输出 1 到 12 条要点，每条必须包含 id（p1、p2…）、label（如「①」「要点一」）、text（要点内容）、examples（标准里列举的典型事例，没有则留空字符串）、score（分值，必须大于 0 且是步长的整数倍）、allowPartial（能否给部分分，布尔值）。',
        '3. 汇总规则 rule：普通相加用 {"kind":"sum"}；如果评分标准写了「任答 N 点得满分」用 {"kind":"best","n":N}。',
        '4. 必须保证全部答对能拿到满分（sum 模式下各点分值之和 ≥ 满分；best 模式下得分最高的 n 点之和 ≥ 满分）。',
        '5. 只输出合法 JSON，不要附带任何解释或代码块标记：',
        '{"points":[{"id":"p1","label":"①","text":"...","examples":"","score":2,"allowPartial":true}],"rule":{"kind":"sum"}}',
      ].join('\n'),
    ]
      .filter(Boolean)
      .join('\n\n');

    let r: { text: string; response: TraceResponse };
    try {
      r = await this.withRetry('生成得分要点草稿', () => this.requestCompletion(m, undefined, prompt));
    } catch (e) {
      if (e instanceof ModelOutputError) {
        throw new BadGatewayException('AI 生成得分要点草稿失败，请稍后重试');
      }
      throw e;
    }
    let j: Record<string, unknown>;
    try {
      j = extractJson(r.text);
    } catch {
      throw new BadGatewayException('AI 生成的得分要点格式无法解析，请稍后重试');
    }
    const rawPoints = Array.isArray(j.points) ? j.points : [];
    const points = rawPoints
      .slice(0, 12)
      .map((item, idx) => {
        const p = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
        const text = typeof p.text === 'string' ? p.text.trim().slice(0, 500) : '';
        if (!text) return null;
        const rawScore = Number(p.score);
        const snapped = Number.isFinite(rawScore) && rawScore > 0 ? Math.max(step, Math.round(rawScore / step) * step) : step;
        const score = Math.round(snapped * 100) / 100;
        return {
          id: `p${idx + 1}`,
          label: typeof p.label === 'string' && p.label.trim() ? p.label.trim().slice(0, 32) : `要点${idx + 1}`,
          text,
          examples: typeof p.examples === 'string' ? p.examples.trim().slice(0, 500) : '',
          score,
          allowPartial: typeof p.allowPartial === 'boolean' ? p.allowPartial : score >= 2 * step,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    if (points.length === 0) {
      throw new BadGatewayException('AI 未能提取出有效的得分要点，请完善评分标准后重试');
    }
    const rawRule = (j.rule && typeof j.rule === 'object' ? j.rule : {}) as Record<string, unknown>;
    const rawKind = rawRule.kind ?? 'sum';
    let rule: { kind: 'sum' } | { kind: 'best'; n: number };
    if (rawKind === 'sum') {
      rule = { kind: 'sum' };
    } else if (rawKind === 'best') {
      const n = Number(rawRule.n);
      if (!Number.isInteger(n) || n < 1 || n > points.length) {
        throw new BadGatewayException('AI 生成的汇总规则（任答 N 点）与有效要点数不匹配，请重试');
      }
      rule = { kind: 'best', n };
    } else {
      throw new BadGatewayException('AI 生成了无法识别的汇总规则，请重试');
    }
    return { points, rule, fromReference };
  }

  /** 考情分析报告：仅基于不含个人信息的纯数字聚合统计与得分分布生成教学诊断与变式训练 */
  async generateAnalyticsReport(
    input: {
      subject: string;
      examTitle: string;
      questionNo: string;
      questionType: string;
      maxScore: number;
      questionText: string;
      rubric: string;
      total: number;
      avgScore: number;
      fullRate: number;
      passRate: number;
      lowRate: number;
      distribution: { score: number; count: number; ratio: number }[];
    },
    profile = 'default',
  ): Promise<{
    summary: string;
    weakPoints: string[];
    teachingAdvice: string[];
    practiceQuestions: { title: string; focus: string }[];
  }> {
    const m = this.modelFor(profile);
    if (!this.isUsable(m)) {
      if (profile !== 'default' && m !== this.profiles.config('default')) {
        throw new ServiceUnavailableException(`模型方案 ${profile} 缺少 baseUrl / apiKey / name，请联系管理员`);
      }
      return {
        summary: `本次「${input.examTitle || '未命名考试'}」第 ${input.questionNo} 题（${input.subject}，满分 ${input.maxScore} 分）共统计 ${input.total} 份有效答卷，平均分 ${input.avgScore.toFixed(1)} 分，满分率 ${(input.fullRate * 100).toFixed(0)}%，及格率 ${(input.passRate * 100).toFixed(0)}%。（mock 模式示范报告）`,
        weakPoints: [
          '中等分数段聚集明显，关键得分要点覆盖不够完整',
          '部分作答只答出浅层结论，缺少结合题干材料的展开分析',
        ],
        teachingAdvice: [
          '课堂讲评时对照评分细则逐条拆解得分关键词，展示 1 份满分卷与 1 份典型失分卷做对比。',
          '引导学生按「观点 + 材料依据 + 结论」结构分点作答，减少漏点与表述模糊。',
        ],
        practiceQuestions: [
          {
            title: `【变式巩固 1】围绕「${input.questionType || '本题核心考点'}」，给出同类新材料并要求学生分条概括核心要点并写明依据。`,
            focus: '强化踩点作答与材料提炼能力',
          },
          {
            title: '【变式巩固 2】提供 1 份存在典型漏点与表述偏差的模拟答案，请学生对照评分标准自行批改并补全失分点。',
            focus: '强化审题规范与自我纠错意识',
          },
        ],
      };
    }

    const distLines = input.distribution.length
      ? input.distribution.map((b) => `- ${b.score} 分：${b.count} 份（${(b.ratio * 100).toFixed(1)}%）`).join('\n')
      : '无分布数据';

    const prompt = [
      `你是一名资深的${input.subject}教研员。请根据以下单题纯数字聚合统计数据，撰写一份简明、可直接用于课堂讲评的「考情分析报告」。`,
      `题目信息：${input.examTitle || '未命名考试'} 第 ${input.questionNo} 题（${input.questionType || '主观题'}，满分 ${input.maxScore} 分）`,
      input.questionText?.trim() ? `【题目】\n${input.questionText.trim().slice(0, 1200)}` : '',
      input.rubric?.trim() ? `【评分标准】\n${input.rubric.trim().slice(0, 1200)}` : '',
      `【统计概览】有效答卷 ${input.total} 份，平均分 ${input.avgScore.toFixed(2)} 分，满分率 ${(input.fullRate * 100).toFixed(1)}%，及格率（≥60%）${(input.passRate * 100).toFixed(1)}%，低分率（<30%）${(input.lowRate * 100).toFixed(1)}%。`,
      `【得分分布】\n${distLines}`,
      [
        '请只输出合法 JSON，不要附带任何解释或代码块标记（注意：仅依据题目、评分标准与总分分布推演讲评方向，不要将分布推测写成已观察到的学生具体错因）：',
        '{',
        '  "summary": "2-3 句话概括整体作答水平与分数段分化情况",',
        '  "weakPoints": ["待老师结合答卷核实的可能薄弱方向 1", "可能薄弱方向 2", "可能薄弱方向 3"],',
        '  "teachingAdvice": ["可直接落地的课堂讲评与提分建议 1", "建议 2", "建议 3"],',
        '  "practiceQuestions": [{"title": "针对薄弱方向设计的变式巩固题题干", "focus": "考查/补强目标"}, {"title": "第 2 道变式题", "focus": "补强目标"}]',
        '}',
      ].join('\n'),
    ]
      .filter(Boolean)
      .join('\n\n');

    let r: { text: string; response: TraceResponse };
    try {
      r = await this.withRetry('生成考情分析报告', () =>
        this.requestCompletion(m, undefined, prompt, m.reasoningEffort),
      );
    } catch (e) {
      if (e instanceof ModelOutputError) {
        throw new BadGatewayException('AI 考情分析报告生成失败，请稍后重试');
      }
      throw e;
    }
    let j: Record<string, unknown>;
    try {
      j = extractJson(r.text);
    } catch {
      throw new BadGatewayException('AI 考情分析报告格式无法解析，请稍后重试');
    }
    const summary = typeof j.summary === 'string' ? j.summary.trim().slice(0, 1000) : '';
    const weakPoints = Array.isArray(j.weakPoints)
      ? j.weakPoints.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).map((x) => x.trim().slice(0, 300)).slice(0, 5)
      : [];
    const teachingAdvice = Array.isArray(j.teachingAdvice)
      ? j.teachingAdvice.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).map((x) => x.trim().slice(0, 300)).slice(0, 5)
      : [];
    const practiceQuestions = Array.isArray(j.practiceQuestions)
      ? j.practiceQuestions
          .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
          .map((x) => ({
            title: typeof x.title === 'string' ? x.title.trim().slice(0, 600) : '',
            focus: typeof x.focus === 'string' ? x.focus.trim().slice(0, 200) : '',
          }))
          .filter((x) => x.title)
          .slice(0, 4)
      : [];
    if (!summary && weakPoints.length === 0 && teachingAdvice.length === 0 && practiceQuestions.length === 0) {
      throw new BadGatewayException('AI 返回的考情分析报告为空，请稍后重试');
    }
    return { summary: summary || '已生成考情分析建议。', weakPoints, teachingAdvice, practiceQuestions };
  }

  /** 由图片哈希决定的伪随机分数，同一张图结果稳定 */
  private async mock(task: GradingTask, sha256: string): Promise<ModelVerdict> {
    await new Promise((r) => setTimeout(r, 300));
    const ratio = parseInt(sha256.slice(0, 8), 16) / 0xffffffff;
    const score = snapScore(task.maxScore * (0.4 + ratio * 0.6), task.maxScore, task.scoreStep);
    return {
      score,
      confidence: 0.3,
      ocrText: '（mock 模式不识别文字）',
      reasons: ['当前为 mock 评分：服务端未配置 MODEL_API_KEY', '分数由图片哈希生成，仅用于联调流程'],
      comment: 'mock 评分，请勿用于真实阅卷',
      model: 'mock',
    };
  }
}
