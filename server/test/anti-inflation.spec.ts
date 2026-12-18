import { buildPrompt, parseVerdict, PROMPT_VERSION } from '../src/judge/model.service';
import { formatGoldExample, pickGoldExamples } from '../src/judge/gold.service';
import type { Rubric } from '../src/judge/rubric';

const makeConfirmedRubric = (rule: Rubric['rule'] = { kind: 'sum' }): Rubric => ({
  points: [
    { id: 'p1', label: '①', text: '结合原文指出思乡之情', examples: '如“举头望明月”', score: 2, allowPartial: true },
    { id: 'p2', label: '②', text: '点出羁旅孤寂的心境', examples: '', score: 2, allowPartial: false },
    { id: 'p3', label: '③', text: '分析对比手法的作用', examples: '', score: 2, allowPartial: true },
  ],
  rule,
  version: 1,
  basis: 'hash',
  confirmedBy: 1,
  confirmedAt: '2026-12-18T00:00:00.000Z',
});

describe('融合识图评分与防放水机制 (PROMPT_VERSION 6)', () => {
  it('buildPrompt 使用融合单次调用：ocr_text 排在 points 前、禁止纠正错别字，并仅在 confirmedAt 存在时注入结构化采分点', () => {
    expect(PROMPT_VERSION).toBe(6);
    const baseTask = {
      subject: '语文',
      maxScore: 4,
      scoreStep: 1,
      questionType: '简答',
      questionText: '赏析诗句情感',
      referenceAnswer: '',
      rubric: '①思乡 ②孤寂 ③对比，任答两点得满分',
      question: { type: '简答', content: { score: 4 } },
      majorInput: null,
      rubricPoints: { ...makeConfirmedRubric({ kind: 'best', n: 2 }), confirmedAt: null },
    } as unknown as Parameters<typeof buildPrompt>[0];

    const unconfirmedPrompt = buildPrompt(baseTask, []);
    expect(unconfirmedPrompt).not.toContain('【已确认的结构化采分点');
    expect(unconfirmedPrompt).toContain('错别字');
    expect(unconfirmedPrompt).toContain('零基默认 0 分');
    expect(unconfirmedPrompt).toContain('先挑刺，再定档');
    expect(unconfirmedPrompt).toContain('严打空泛套话');
    // 融合模式：JSON 示例中 ocr_text 必须先于 points，且 quote → missing → level → delta 严格按逆向锚定顺序排列
    const oIdx = unconfirmedPrompt.indexOf('"ocr_text"');
    const pIdx = unconfirmedPrompt.indexOf('"points"');
    const qIdx = unconfirmedPrompt.indexOf('"quote"');
    const mIdx = unconfirmedPrompt.indexOf('"missing"');
    const lIdx = unconfirmedPrompt.indexOf('"level"');
    const dIdx = unconfirmedPrompt.indexOf('"delta"');
    expect(oIdx).toBeGreaterThan(-1);
    expect(oIdx).toBeLessThan(pIdx);
    expect(pIdx).toBeLessThan(qIdx);
    expect(qIdx).toBeLessThan(mIdx);
    expect(mIdx).toBeLessThan(lIdx);
    expect(lIdx).toBeLessThan(dIdx);

    const confirmedTask = {
      ...baseTask,
      rubricPoints: makeConfirmedRubric({ kind: 'best', n: 2 }),
    } as unknown as Parameters<typeof buildPrompt>[0];
    const confirmedPrompt = buildPrompt(confirmedTask, []);
    expect(confirmedPrompt).toContain('【已确认的结构化采分点');
    expect(confirmedPrompt).toContain('p1（①，满分 2 分，可给 partial 部分分）');
    expect(confirmedPrompt).toContain('p2（②，满分 2 分，不可给部分分，仅能判 none 或 full）');
    expect(confirmedPrompt).toContain('取得分最高的 2 个要点计分');
  });

  it('融合模式下 requireOcr=true 时，模型缺失或返回非字符串 ocr_text 必须报错，防止绕过原文引用校验', () => {
    const task = { maxScore: 4, scoreStep: 1 };
    const noOcr = JSON.stringify({
      points: [{ rubric: '要点1', quote: '任意编造原文', missing: '无', level: 'full', delta: 4 }],
      confidence: 0.95,
      reasons: ['答对'],
      comment: '好',
    });
    expect(() => parseVerdict(noOcr, task, 'qwen4-max', '', true)).toThrow('ocr_text');

    const badOcrType = JSON.stringify({
      ocr_text: 12345,
      points: [{ rubric: '要点1', quote: '任意编造原文', missing: '无', level: 'full', delta: 4 }],
      confidence: 0.95,
      reasons: ['答对'],
      comment: '好',
    });
    expect(() => parseVerdict(badOcrType, task, 'qwen4-max', '', true)).toThrow('ocr_text');
  });

  it('parseVerdict 在已确认 rubricPoints 下按 level 硬算分，防超额加分、重复计分与非法部分分', () => {
    const task = {
      maxScore: 4,
      scoreStep: 1,
      rubricPoints: makeConfirmedRubric({ kind: 'best', n: 2 }),
    };
    const transcript = '诗句表达了思乡之情，也体现了羁旅孤寂，同时运用了对比手法。';
    const reply = JSON.stringify({
      points: [
        // 模型试图给 p1 超额 delta=5，代码强制压回 p1.score=2
        { rubric: 'p1', quote: '表达了思乡之情', missing: '无', level: 'full', delta: 5 },
        // 模型重复给 p1 计分，代码直接忽略置 0
        { rubric: '①', quote: '表达了思乡之情', missing: '无', level: 'full', delta: 2 },
        // p2 不允许部分分 (allowPartial: false)，模型给 partial 代码强制置 0
        { rubric: 'p2', quote: '羁旅孤寂', missing: '未结合原文展开', level: 'partial', delta: 1 },
        // p3 允许部分分 (score=2, step=1)，模型给 partial 且 delta=2（试图偷给满分），代码夹到 maxPartial=1
        { rubric: 'p3', quote: '运用了对比手法', missing: '未说明对比作用', level: 'partial', delta: 2 },
        // 编造不存在的采分点 p99，代码置 0
        { rubric: 'p99', quote: '对比手法', missing: '无', level: 'full', delta: 2 },
      ],
      confidence: 0.85,
      reasons: ['p1 命中，p2 未展开，p3 仅点出手法'],
      comment: '需结合原文分析。',
    });

    const v = parseVerdict(reply, task, 'deepseek-chat', transcript);
    expect(v.points).toHaveLength(5);
    expect(v.points![0]).toMatchObject({ rubric: 'p1', delta: 2, missing: '无', verified: true });
    expect(v.points![1]).toMatchObject({ rubric: '①', delta: 0 });
    expect(v.points![2]).toMatchObject({ rubric: 'p2', delta: 0, missing: '未结合原文展开' });
    expect(v.points![3]).toMatchObject({ rubric: 'p3', delta: 1, missing: '未说明对比作用' });
    expect(v.points![4]).toMatchObject({ rubric: 'p99', delta: 0 });
    // best 2 of [2, 0, 1] => 3
    expect(v.score).toBe(3);
    // p99 不在已确认采分点中：记录未采信警告并扣减 confidence
    expect(v.reasons.join('')).toContain('p99 不在已确认采分点列表中');
    expect(v.confidence).toBe(0.75);
  });

  it('parseVerdict 在 confirmedRubric 下处理全未匹配、精确 id 优先与空 points 拒绝', () => {
    const task = {
      maxScore: 4,
      scoreStep: 1,
      rubricPoints: makeConfirmedRubric({ kind: 'sum' }),
    };
    const transcript = '诗句表达了思乡之情，也体现了羁旅孤寂。';

    // 全部得分点因格式不匹配落空时：置信度封顶 0.3 且追加未采信警告，阻断自动提交
    const allUnmatched = JSON.stringify({
      points: [
        { rubric: 'p1（①）', quote: '表达了思乡之情', missing: '无', level: 'full', delta: 2 },
        { rubric: 'p2（②）', quote: '体现了羁旅孤寂', missing: '无', level: 'full', delta: 2 },
      ],
      confidence: 0.95,
      reasons: [],
      comment: '答得很好',
    });
    const vUnmatched = parseVerdict(allUnmatched, task, 'deepseek-chat', transcript);
    expect(vUnmatched.score).toBe(0);
    expect(vUnmatched.confidence).toBeLessThanOrEqual(0.3);
    expect(vUnmatched.reasons.join('')).toContain('不在已确认采分点列表中');

    // confirmedRubric 生效时不允许用 score-only 或空 points 绕过逐点举证
    expect(() =>
      parseVerdict(JSON.stringify({ points: [], score: 4, confidence: 1 }), task, 'deepseek-chat', transcript),
    ).toThrow('必须逐点输出 points');
    expect(() =>
      parseVerdict(JSON.stringify({ score: 4, confidence: 1 }), task, 'deepseek-chat', transcript),
    ).toThrow('必须逐点输出 points');

    // 精确 id 优先于大小写别名或后项 label 覆盖
    const collidingTask = {
      maxScore: 3,
      scoreStep: 1,
      rubricPoints: {
        ...makeConfirmedRubric({ kind: 'sum' }),
        points: [
          { id: 'p1', label: 'A', text: '要点一', examples: '', score: 1, allowPartial: false },
          { id: 'P1', label: 'p1', text: '要点二', examples: '', score: 2, allowPartial: false },
        ],
      },
    };
    const vExact = parseVerdict(
      JSON.stringify({
        points: [{ rubric: 'p1', quote: '表达了思乡之情', missing: '无', level: 'full', delta: 2 }],
        confidence: 0.9,
      }),
      collidingTask,
      'deepseek-chat',
      transcript,
    );
    expect(vExact.score).toBe(1);
    expect(vExact.points![0].delta).toBe(1);
  });

  it('pickGoldExamples 过滤识字错样本、优先抽取纠偏样本，并在格式化时带上老师改分原因与逐点改判', () => {
    const rows = [
      { id: 9, finalScore: 0, aiScore: 4, ocrText: '因识别错误导致改分的样本不能当评分示例', correctionReason: 'ocr_error' as const },
      { id: 10, finalScore: 0, aiScore: 0, ocrText: '短答' },
      { id: 11, finalScore: 0, aiScore: 0, ocrText: '写了很多空泛套话但完全没有踩到核心采分点的长答案' },
      {
        id: 12,
        finalScore: 0,
        aiScore: 4,
        ocrText: 'AI 误判给 4 分但老师压到 0 分的纠偏样本',
        correctionReason: 'too_lenient' as const,
        points: [{ rubric: 'p1', level: 'full' as const, delta: 2, quote: '原文', verified: true }],
        finalPoints: [{ rubric: 'p1', level: 'none' as const, delta: 0 }],
      },
      { id: 13, finalScore: 0, aiScore: 2, ocrText: 'AI 误判给 2 分但老师压到 0 分的样本' },
      { id: 14, finalScore: 4, aiScore: 4, ocrText: '满分参考样本' },
    ];
    // id 9 标了 ocr_error，被过滤掉
    const picked3 = pickGoldExamples(rows, 3);
    expect(picked3.map((x) => x.recordId)).toEqual([12, 13, 14]);
    const formatted = formatGoldExample(picked3[0], 0);
    expect(formatted).toContain('老师改判 0 分，原 AI 给 4 分');
    expect(formatted).toContain('给松了/套话');
    expect(formatted).toContain('p1: 满分→0分(0分)');
    // 取 4 条：0 分桶第 3 条优先选长文本陷阱样卷（id 11），而不是短答（id 10）
    expect(pickGoldExamples(rows, 4).map((x) => x.recordId)).toEqual([11, 12, 13, 14]);
  });

  it('parseVerdict 在融合模式下遇到空白 ocr_text 强制归零分且低置信度', () => {
    const task = { maxScore: 6, scoreStep: 1, rubricPoints: makeConfirmedRubric({ kind: 'sum' }) };
    const v = parseVerdict(
      JSON.stringify({ ocr_text: '（空白）', points: [], score: 6, confidence: 0.9, reasons: [] }),
      task,
      'qwen4-max',
    );
    expect(v.score).toBe(0);
    expect(v.confidence).toBeLessThanOrEqual(0.3);
    expect(v.ocrText).toBe('（空白）');
  });
});
