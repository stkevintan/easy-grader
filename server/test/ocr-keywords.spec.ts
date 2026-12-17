import { buildOcrPrompt } from '../src/judge/model.service';

describe('buildOcrPrompt 关键词增强', () => {
  it('不传关键词时不包含参考关键词条目', () => {
    const prompt = buildOcrPrompt();
    expect(prompt).not.toContain('参考关键词');
  });

  it('传入关键词时附带参考关键词并要求严禁凭空编造', () => {
    const prompt = buildOcrPrompt('辛亥革命, 资产阶级');
    expect(prompt).toContain('参考关键词');
    expect(prompt).toContain('辛亥革命, 资产阶级');
    expect(prompt).toContain('严禁凭空编造');
  });
});
