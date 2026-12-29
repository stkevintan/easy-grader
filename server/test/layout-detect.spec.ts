import { validateAdapterConfig } from '../src/adapters/adapter-config';
import {
  ModelOutputError,
  PageLayoutCandidate,
  parsePageLayoutResponse,
} from '../src/judge/model.service';

const sampleCandidates: PageLayoutCandidate[] = [
  {
    id: 1,
    tag: 'canvas',
    rect: { x: 0.1, y: 0.1, w: 0.6, h: 0.35 },
    visibleRect: { x: 0.1, y: 0.1, w: 0.6, h: 0.35 },
    clipped: false,
  },
  {
    id: 2,
    tag: 'canvas',
    rect: { x: 0.1, y: 0.5, w: 0.6, h: 0.45 },
    visibleRect: { x: 0.1, y: 0.5, w: 0.6, h: 0.38 },
    clipped: true,
    overlaps: [3],
  },
  {
    id: 3,
    tag: 'canvas',
    rect: { x: 0.1, y: 0.5, w: 0.6, h: 0.38 },
    visibleRect: { x: 0.1, y: 0.5, w: 0.6, h: 0.38 },
    clipped: false,
    overlaps: [2],
  },
];

describe('parsePageLayoutResponse', () => {
  it('解析多 canvas 纵向拼接并过滤重复与不存在的 id', () => {
    const plan = parsePageLayoutResponse(
      '{"mode":"elements","ids":[1,2,2,99],"stitch":"vertical","useVisibleCrop":true,"reason":"两段上下答卷"}',
      sampleCandidates,
    );
    expect(plan).toEqual({
      mode: 'elements',
      ids: [1, 2],
      stitch: 'vertical',
      useVisibleCrop: true,
      reason: '两段上下答卷',
    });
  });

  it('支持横向拼接与同位叠加（overlay）模式', () => {
    const horiz = parsePageLayoutResponse(
      '{"mode":"elements","ids":[1,2],"stitch":"horizontal","useVisibleCrop":false,"reason":"左右分栏"}',
      sampleCandidates,
    );
    expect(horiz.stitch).toBe('horizontal');
    expect(horiz.useVisibleCrop).toBe(false);

    const overlay = parsePageLayoutResponse(
      '{"mode":"elements","ids":[2,3],"stitch":"overlay","useVisibleCrop":true,"reason":"底图与批注叠加"}',
      sampleCandidates,
    );
    expect(overlay.stitch).toBe('overlay');
  });

  it('支持纯区域模式并钳制越界坐标', () => {
    const plan = parsePageLayoutResponse(
      '{"mode":"region","ids":[],"stitch":"vertical","rect":{"x":-0.05,"y":0.1,"w":1.2,"h":0.7},"reason":"大画布局部区域"}',
      sampleCandidates,
    );
    expect(plan.mode).toBe('region');
    expect(plan.ids).toEqual([]);
    expect(plan.rect).toEqual({ x: 0, y: 0.1, w: 1, h: 0.7 });
  });

  it('既无合法元素也无有效矩形时抛出 ModelOutputError', () => {
    expect(() =>
      parsePageLayoutResponse('{"mode":"elements","ids":[88],"reason":"无效"}', sampleCandidates),
    ).toThrow(ModelOutputError);
  });
});

describe('validateAdapterConfig (pics layout extensions)', () => {
  const baseConfig = () => ({
    version: 1,
    pics: {
      selectors: ['canvas.paper'],
      type: 'canvas' as const,
      multiple: true,
      stitch: 'vertical' as const,
      useVisibleCrop: true,
      autoDetectOnResize: true,
    },
    scoreMode: 'input' as const,
    scoreInput: { selectors: ['input.score'] },
    scoreButtons: { selectors: [], clickType: 'click' as const },
    submit: { selectors: ['button.submit'], clickType: 'click' as const },
    examTitle: { selectors: [], fixed: '期中语文' },
    questionNo: { selectors: [], fixed: '12' },
    nextTimeoutMs: 8000,
    submitDelayMs: 300,
  });

  it('接受合法的 stitch / useVisibleCrop / autoDetectOnResize 字段', () => {
    expect(validateAdapterConfig(baseConfig())).toBeNull();
    const overlayCfg = baseConfig();
    overlayCfg.pics.stitch = 'overlay' as never;
    expect(validateAdapterConfig(overlayCfg)).toBeNull();
  });

  it('拒绝非法 stitch 值或非布尔扩展开关', () => {
    const badStitch = baseConfig();
    badStitch.pics.stitch = 'diagonal' as never;
    expect(validateAdapterConfig(badStitch)).toBe('pics.stitch 不合法');

    const badCrop = baseConfig();
    badCrop.pics.useVisibleCrop = 'yes' as never;
    expect(validateAdapterConfig(badCrop)).toBe('pics.useVisibleCrop 必须是布尔值');

    const badResize = baseConfig();
    badResize.pics.autoDetectOnResize = 1 as never;
    expect(validateAdapterConfig(badResize)).toBe('pics.autoDetectOnResize 必须是布尔值');
  });
});
