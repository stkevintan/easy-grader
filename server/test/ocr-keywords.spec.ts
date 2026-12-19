import { buildOcrPrompt, extractOcrContext } from '../src/judge/model.service';

describe('buildOcrPrompt 关键词与题目背景增强', () => {
  it('不传关键词和题目背景时不包含参考关键词与题目背景条目', () => {
    const prompt = buildOcrPrompt();
    expect(prompt).not.toContain('参考关键词');
    expect(prompt).not.toContain('【题目背景');
  });

  it('传入关键词时附带参考关键词并要求严禁凭空编造', () => {
    const prompt = buildOcrPrompt('辛亥革命, 资产阶级');
    expect(prompt).toContain('参考关键词');
    expect(prompt).toContain('辛亥革命, 资产阶级');
    expect(prompt).toContain('严禁凭空编造');
  });

  it('传入题目背景时注入学科、材料与题目，但严格隔离参考答案与评分标准', () => {
    const task = {
      subject: '语文',
      maxScore: 3,
      scoreStep: 1,
      questionType: '翻译',
      questionText: '翻译句子：力士素贵，耻之，摘其诗以激杨贵妃。',
      referenceAnswer: '高力士一向显贵，把替李白脱靴当作耻辱，便摘录他的诗句来激怒杨贵妃。',
      rubric: '素：一向（1分）；耻：以……为耻（1分）；激：激怒（1分）',
      question: {
        type: '翻译',
        extra: '注意关键字词准确翻译',
        content: {
          score: 3,
          resource: '帝坐沉香亭，意有所感，欲得白为乐章；召入，而白已醉，左右以水靧面，稍解，援笔成文，婉丽精切无留思。',
          title: '把文中画横线的句子翻译成现代汉语：力士素贵，耻之，摘其诗以激杨贵妃。',
          reference: 'SECRET_REFERENCE_ANSWER',
          command: 'SECRET_COMMAND_RUBRIC',
        },
      },
      majorInput: { content: 'SECRET_MAJOR_RUBRIC' },
    } as unknown as Parameters<typeof extractOcrContext>[0];

    const prompt = buildOcrPrompt(undefined, extractOcrContext(task));
    expect(prompt).toContain('【题目背景');
    expect(prompt).toContain('学科：语文');
    expect(prompt).toContain('沉香亭');
    expect(prompt).toContain('力士素贵，耻之，摘其诗以激杨贵妃');
    expect(prompt).not.toContain('SECRET_REFERENCE_ANSWER');
    expect(prompt).not.toContain('SECRET_COMMAND_RUBRIC');
    expect(prompt).not.toContain('SECRET_MAJOR_RUBRIC');
    expect(prompt).not.toContain('高力士一向显贵');
    expect(prompt).not.toContain('评分标准');
  });

  it('当 majorInput.key 指向 title / resource / target 时跳过该字段，防止评分细则泄漏到识图阶段', () => {
    for (const majorKey of ['title', 'resource', 'target'] as const) {
      const task = {
        subject: '语文',
        questionText: majorKey === 'title' ? 'SECRET_RUBRIC_VIA_MAJOR' : '正常题干',
        question: {
          content: {
            resource: majorKey === 'resource' ? 'SECRET_RUBRIC_VIA_MAJOR' : '正常材料',
            title: majorKey === 'title' ? 'SECRET_RUBRIC_VIA_MAJOR' : '正常题干',
            target: majorKey === 'target' ? 'SECRET_RUBRIC_VIA_MAJOR' : '正常目标',
          },
        },
        majorInput: { key: majorKey, content: 'SECRET_RUBRIC_VIA_MAJOR' },
      } as unknown as Parameters<typeof extractOcrContext>[0];

      const prompt = buildOcrPrompt(undefined, extractOcrContext(task));
      expect(prompt).not.toContain('SECRET_RUBRIC_VIA_MAJOR');
      if (majorKey !== 'resource') expect(prompt).toContain('正常材料');
      if (majorKey !== 'title') expect(prompt).toContain('正常题干');
      if (majorKey !== 'target') expect(prompt).toContain('正常目标');
    }
  });

  it('过长材料与题目会被截断以防识图提示词膨胀', () => {
    const longResource = '材'.repeat(2000);
    const longTitle = '题'.repeat(1000);
    const prompt = buildOcrPrompt(undefined, { resource: longResource, title: longTitle });
    expect(prompt).toContain('材料：' + '材'.repeat(1500));
    expect(prompt).not.toContain('材'.repeat(1501));
    expect(prompt).toContain('题目：' + '题'.repeat(600));
    expect(prompt).not.toContain('题'.repeat(601));
  });
});
