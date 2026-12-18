import { buildPrompt } from '../src/judge/model.service';

const dummyTask = {
  subject: '历史',
  maxScore: 6,
  scoreStep: 1,
  questionType: '材料题',
  questionText: '概括材料内容',
  referenceAnswer: '',
  rubric: '每点 2 分',
  question: { type: '材料题', content: { score: 6 } },
  majorInput: null,
  rubricPoints: null,
} as unknown as Parameters<typeof buildPrompt>[0];

describe('buildPrompt 关键词增强（融合模式）', () => {
  it('不传关键词时不包含参考关键词条目', () => {
    const prompt = buildPrompt(dummyTask, []);
    expect(prompt).not.toContain('参考关键词');
  });

  it('传入关键词时附带参考关键词并要求严禁凭空编造', () => {
    const prompt = buildPrompt(dummyTask, [], '辛亥革命, 资产阶级');
    expect(prompt).toContain('参考关键词');
    expect(prompt).toContain('辛亥革命, 资产阶级');
    expect(prompt).toContain('严禁凭空编造');
  });
});
