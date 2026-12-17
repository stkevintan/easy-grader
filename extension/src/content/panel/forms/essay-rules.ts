/**
 * 作文专属字数 / 词数规则配置器：
 * - 语文作文：标准字数、扣分单元字数、残篇触发字数、空白卷/一两句话/多档字数区间分数
 * - 英语作文：封顶词数、减半词数、降档词数（三档递增，填 0 关闭该档）
 *
 * 规则以结构化文本写入 question.extra（服务端 buildPrompt 已自动注入【补充说明】），
 * 并支持重新打开题目设置时从 extra 反向解析回填。
 */

export interface ChineseEssayTier {
  min: number;
  max: number;
  score: string; // 如 "0" 或 "0-10" 或 "不超过20分"
}

export interface ChineseEssayRule {
  enabled: boolean;
  standardWords: number;
  deductUnit: number;
  incompleteThreshold: number;
  blankScore: string;
  fewSentencesScore: string;
  tiers: ChineseEssayTier[];
}

export interface EnglishEssayRule {
  enabled: boolean;
  capWords: number;
  capScore: string;
  halfWords: number;
  downgradeWords: number;
}

const CN_MARKER = '[语文作文字数规则]';
const EN_MARKER = '[英语作文词数规则]';

export function defaultChineseEssayRule(): ChineseEssayRule {
  return {
    enabled: false,
    standardWords: 800,
    deductUnit: 50,
    incompleteThreshold: 400,
    blankScore: '0',
    fewSentencesScore: '1-5',
    tiers: [
      { min: 0, max: 200, score: '不超过10分' },
      { min: 200, max: 400, score: '不超过20分' },
    ],
  };
}

export function defaultEnglishEssayRule(): EnglishEssayRule {
  return {
    enabled: false,
    capWords: 40,
    capScore: '5',
    halfWords: 60,
    downgradeWords: 80,
  };
}

export function isChineseEssay(subject: string, questionType: string): boolean {
  return subject === '语文' && /作文|写作/.test(questionType);
}

export function isEnglishEssay(subject: string, questionType: string): boolean {
  return subject === '英语' && /作文|书面表达|写作|读后续写/.test(questionType);
}

/** 校验语文作文规则；返回错误文案，无错返回 null */
export function validateChineseEssayRule(r: ChineseEssayRule): string | null {
  if (!r.enabled) return null;
  if (!Number.isFinite(r.standardWords) || r.standardWords < 0) return '完整作文字数必须大于等于0';
  if (!Number.isFinite(r.deductUnit) || r.deductUnit < 0) return '扣分单元字数必须大于等于0';
  if (!Number.isFinite(r.incompleteThreshold) || r.incompleteThreshold < 0) return '残篇触发字数必须大于等于0';
  if (r.tiers.length === 0) return '至少需要一个残篇分级设置';
  for (let i = 0; i < r.tiers.length; i++) {
    const t = r.tiers[i];
    const label = `第 ${i + 1} 档`;
    if (!Number.isFinite(t.min) || t.min < 0) return `${label}最小字数不能小于0`;
    if (!Number.isFinite(t.max) || t.max < 0) return `${label}最大字数不能小于0`;
    if (t.min >= t.max) return `${label}最小字数不能大于等于最大字数`;
    if (!t.score.trim()) return `请填写${label}给分规则`;
  }
  return null;
}

/** 校验英语作文规则；返回错误文案，无错返回 null */
export function validateEnglishEssayRule(r: EnglishEssayRule): string | null {
  if (!r.enabled) return null;
  if (!Number.isFinite(r.capWords) || r.capWords < 0) return '封顶词数不能小于0';
  if (!Number.isFinite(r.halfWords) || r.halfWords < 0) return '减半词数不能小于0';
  if (!Number.isFinite(r.downgradeWords) || r.downgradeWords < 0) return '降档词数不能小于0';
  if (r.capWords > 0 && r.halfWords > 0 && r.capWords >= r.halfWords) return '封顶词数必须小于减半词数';
  if (r.halfWords > 0 && r.downgradeWords > 0 && r.halfWords >= r.downgradeWords) return '减半词数必须小于降档词数';
  if (r.capWords > 0 && r.downgradeWords > 0 && r.capWords >= r.downgradeWords) return '封顶词数必须小于降档词数';
  return null;
}

/** 序列化语文作文规则为自然语言（供服务端 prompt 直接执行） */
export function formatChineseEssayRule(r: ChineseEssayRule): string {
  if (!r.enabled) return '';
  const lines = [
    CN_MARKER,
    `标准字数: ${r.standardWords} 字${r.deductUnit > 0 ? `（每少 ${r.deductUnit} 字扣 1 分）` : ''}`,
    `残篇评定规则: 字数小于 ${r.incompleteThreshold} 字认定为残篇，按如下规则给分:`,
    `- 空白卷: ${r.blankScore.trim() || '0'} 分`,
    `- 一两句话: ${r.fewSentencesScore.trim() || '1-5'} 分`,
    ...r.tiers.map((t) => `- 字数范围 ${t.min}-${t.max} 字: ${t.score.trim()}`),
  ];
  return lines.join('\n');
}

/** 序列化英语作文规则为自然语言 */
export function formatEnglishEssayRule(r: EnglishEssayRule): string {
  if (!r.enabled) return '';
  const lines = [EN_MARKER, '词数评定规则（词数指包含已有部分在内的总词数）:'];
  if (r.capWords > 0) lines.push(`- 词数少于 ${r.capWords} 词: 最高不超过 ${r.capScore.trim() || '5'} 分`);
  if (r.halfWords > 0) lines.push(`- 词数少于 ${r.halfWords} 词: 按原档位分数减半`);
  if (r.downgradeWords > 0) lines.push(`- 词数少于 ${r.downgradeWords} 词: 降一档评分`);
  return lines.length > 2 ? lines.join('\n') : '';
}

/** 从 extra 文本解析回语文作文规则（无法解析时返回默认关闭态） */
export function parseChineseEssayRule(extra: string): ChineseEssayRule {
  const def = defaultChineseEssayRule();
  if (!extra.includes(CN_MARKER)) return def;
  const stdM = extra.match(/标准字数:\s*(\d+)/);
  const unitM = extra.match(/每少\s*(\d+)\s*字扣/);
  const incM = extra.match(/字数小于\s*(\d+)\s*字认定为残篇/);
  const blankM = extra.match(/空白卷:\s*([^\n分]+)/);
  const fewM = extra.match(/一两句话:\s*([^\n分]+)/);
  const tiers: ChineseEssayTier[] = [];
  for (const m of extra.matchAll(/字数范围\s*(\d+)-(\d+)\s*字:\s*([^\n]+)/g)) {
    tiers.push({ min: Number(m[1]), max: Number(m[2]), score: m[3].trim() });
  }
  return {
    enabled: true,
    standardWords: stdM ? Number(stdM[1]) : def.standardWords,
    deductUnit: unitM ? Number(unitM[1]) : 0,
    incompleteThreshold: incM ? Number(incM[1]) : def.incompleteThreshold,
    blankScore: blankM ? blankM[1].trim() : def.blankScore,
    fewSentencesScore: fewM ? fewM[1].trim() : def.fewSentencesScore,
    tiers: tiers.length ? tiers : def.tiers,
  };
}

/** 从 extra 文本解析回英语作文规则 */
export function parseEnglishEssayRule(extra: string): EnglishEssayRule {
  const def = defaultEnglishEssayRule();
  if (!extra.includes(EN_MARKER)) return def;
  const capM = extra.match(/词数少于\s*(\d+)\s*词:\s*最高不超过\s*([^\n分]+)/);
  const halfM = extra.match(/词数少于\s*(\d+)\s*词:\s*按原档位分数减半/);
  const downM = extra.match(/词数少于\s*(\d+)\s*词:\s*降一档评分/);
  return {
    enabled: true,
    capWords: capM ? Number(capM[1]) : 0,
    capScore: capM ? capM[2].trim() : def.capScore,
    halfWords: halfM ? Number(halfM[1]) : 0,
    downgradeWords: downM ? Number(downM[1]) : 0,
  };
}

/** 剥离 extra 中原有的作文规则块，保留用户手写的其它补充说明 */
export function stripEssayRuleBlock(extra: string): string {
  return extra
    .replace(/(?:\n\n)?\[语文作文字数规则\][\s\S]*?(?=\n\n|$)/g, '')
    .replace(/(?:\n\n)?\[英语作文词数规则\][\s\S]*?(?=\n\n|$)/g, '')
    .trim();
}

/** 合并用户自定义 extra 与格式化后的作文规则块 */
export function mergeEssayRuleIntoExtra(extra: string, ruleBlock: string): string {
  const base = stripEssayRuleBlock(extra);
  if (!ruleBlock) return base;
  return base ? `${base}\n\n${ruleBlock}` : ruleBlock;
}
