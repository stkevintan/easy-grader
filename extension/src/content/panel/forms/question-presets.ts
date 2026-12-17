/**
 * 常见题型预设与字段填写示例（用于题目设置里的题型快捷选择与【问号】帮助气泡）
 */

export interface FieldGuide {
  title: string;
  reference: string;
  rubric: string;
}

export interface QuestionPreset {
  type: string;
  subjects?: string[];
  guide: FieldGuide;
}

export const DEFAULT_FIELD_GUIDE: FieldGuide = {
  title: '填写原题题干与设问要求（支持拍照/截图直接粘贴或拖拽识图），有助于模型结合语境理解学生作答。',
  reference: '填写标准参考答案或高分范文要点。若有多种等价表述，可一并列出。',
  rubric: '按采分点写明每点分值与给分边界，例如：\n1. 答出「思念外婆」或同义表述，得 2 分；\n2. 结合具体细节分析情感变化，得 2 分；\n3. 仅摘抄原文未分析，最多得 1 分。',
};

export const QUESTION_PRESETS: QuestionPreset[] = [
  {
    type: '阅读理解',
    subjects: ['语文', '英语', '政治', '历史', '地理'],
    guide: {
      title: '示例：结合全文，分析作者在第③段描写老屋窗台的作用。（4分）',
      reference: '示例：①内容上，借老屋窗台上的旧物烘托出岁月流逝与淡淡的怀念；②结构上，承接上文回乡见闻，引出下文对童年的回忆。',
      rubric: '示例：\n1. 内容作用（怀念/沧桑感等，意思相近即可）：2分；\n2. 结构作用（承上启下/引出下文回忆）：2分；\n3. 只答「过渡」未结合文本内容，得 1 分。',
    },
  },
  {
    type: '古诗文翻译',
    subjects: ['语文'],
    guide: {
      title: '示例：翻译句子「不以物喜，不以己悲。」（4分）',
      reference: '示例：不因外物好坏和自己得失而或喜或悲。',
      rubric: '示例：\n1. 关键词「以」（因为）：1分；\n2. 关键词「物」（外物环境/好坏）、「己」（个人得失）：各1分；\n3. 句意通顺完整：1分；关键词译错每处扣 1 分。',
    },
  },
  {
    type: '语文作文',
    subjects: ['语文'],
    guide: {
      title: '示例：阅读下面材料，以「微光」为题写一篇不少于 800 字的文章（文体不限，诗歌除外）。',
      reference: '示例：可填写高分立意方向（如平凡人的坚守、点滴善意汇聚成光）或范文提纲（可选）。',
      rubric: '示例：\n一类卷（50-60分）：立意深刻贴切，选材典型，结构严谨，语言富有表现力；\n二类卷（42-49分）：立意明确，内容充实，结构完整，语言流畅；\n三类卷（35-41分）：基本切题，内容较平淡，结构基本完整；\n四类卷（35分以下）：偏题或结构残缺。错别字每 3 个扣 1 分，最多扣 3 分。',
    },
  },
  {
    type: '英语作文',
    subjects: ['英语'],
    guide: {
      title: '示例：假定你是李华，请给英国笔友 Chris 写一封邮件，分享你参加校园读书节的经历与感受（词数 80 左右）。',
      reference: '示例：可粘贴官方范文或必备内容要点（活动时间地点、参加的具体环节、个人收获）。',
      rubric: '示例：\n第五档（13-15分）：覆盖全部 3 个要点，语法词汇丰富准确，衔接自然；\n第四档（10-12分）：覆盖主要要点，有少量语法错误但不影响理解；\n第三档（7-9分）：漏掉 1 个要点，错误较多但基本可读；\n第二档及以下（0-6分）：内容残缺或严重抄袭阅读文本。',
    },
  },
  {
    type: '简答题',
    guide: {
      title: '示例：简述影响该地区农业布局的主要自然区位因素。（6分）',
      reference: '示例：①气候雨热同期，水热充足；②地形平坦开阔，土壤肥沃；③临近河流，灌溉水源充足。',
      rubric: '示例：答出气候、地形/土壤、水源任意 1 点得 2 分，答满 3 点得 6 分；若只写关键词未展开说明，每点得 1 分。',
    },
  },
  {
    type: '计算/证明题',
    subjects: ['数学', '物理', '化学'],
    guide: {
      title: '示例：已知函数 f(x)=...，求 f(x) 的单调区间与极值。（12分）',
      reference: '示例：列出关键推导步骤与最终结论（含求导、临界点、符号表、结论）。',
      rubric: '示例：\n1. 正确求出导函数 f\'(x)：3分；\n2. 令 f\'(x)=0 求出临界点：3分；\n3. 正确写出增减区间：4分；\n4. 正确得出极值：2分。过程正确仅最后算错扣 2 分。',
    },
  },
  {
    type: '默写/填空',
    guide: {
      title: '示例：补写出下列句子中的空缺部分。（6分）',
      reference: '示例：（1）落霞与孤鹜齐飞，秋水共长天一色；（2）长风破浪会有时，直挂云帆济沧海。',
      rubric: '示例：每空 1 分；有错别字、漏字、添字该空即不得分。',
    },
  },
];

export function presetsForSubject(subject: string): QuestionPreset[] {
  return QUESTION_PRESETS.filter((p) => !p.subjects || p.subjects.includes(subject));
}

export function guideFor(subject: string, questionType: string): FieldGuide {
  const qt = questionType.trim();
  if (qt) {
    const exact = QUESTION_PRESETS.find((p) => p.type === qt || qt.includes(p.type));
    if (exact) return exact.guide;
  }
  const bySubject = QUESTION_PRESETS.find((p) => p.subjects?.includes(subject));
  return bySubject?.guide ?? DEFAULT_FIELD_GUIDE;
}
