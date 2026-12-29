/** 适配向导视图 */
import { h } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { useSignal } from '@preact/signals';
import type { AdapterConfig } from '../../../shared/adapter-config';
import { captureAnswer } from '../../capture';
import { readPaperInfo } from '../../adapter';
import { COMMON_PLATFORM_TIPS, countMatchedPics, pickPics, pickScoreButtons, pickScoreInput, pickSubmit, pickText, testScoreAndJump } from '../../wizard';
import { notice, preset, settings, state, isPicking, layoutDetecting } from '../store';
import { lookupTask, saveDraft, triggerAiLayoutDetect } from '../controller';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

interface Props {
  draft: AdapterConfig;
}

export function AdaptView({ draft }: Props) {
  const tick = useSignal(0);
  const tipsOpen = useSignal(false);
  const liveTestOpen = useSignal(false);
  const liveScore = useSignal('1');
  const liveTesting = useSignal(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const rerender = () => { tick.value++; };
  void tick.value;
  const picking = isPicking; // shared with panel shell

  const d = draft;
  const hasScore = d.scoreMode === 'input' ? d.scoreInput.selectors.length > 0 : d.scoreButtons.selectors.length > 0;
  const recentExams = settings.value?.recentExamTitles ?? [];
  const recentQs = settings.value?.recentQuestionNos ?? [];
  const lastDraft = settings.value?.lastAdaptDraft;

  const run = (fn: () => Promise<string | null>, hint?: string) => async () => {
    if (hint) notice.value = { kind: 'info', text: hint };
    else notice.value = null;
    isPicking.value = true;
    try {
      const r = await fn();
      notice.value = r ? { kind: 'ok', text: r } : { kind: 'warn', text: '已取消' };
    } catch (e) {
      notice.value = { kind: 'error', text: errText(e) };
    } finally {
      isPicking.value = false;
    }
    rerender();
  };

  const applyLastDraft = () => {
    if (!lastDraft) return;
    const copy = JSON.parse(JSON.stringify(lastDraft)) as AdapterConfig;
    delete d.tips;
    delete d.maxScore;
    delete d.confirm;
    Object.assign(d, copy);
    notice.value = { kind: 'ok', text: '已沿用上次引导配置，建议先点「试读一次」确认本页元素命中' };
    rerender();
  };

  const toggleTip = (tip: string) => {
    const cur = d.tips ?? [];
    const next = cur.includes(tip) ? cur.filter((x) => x !== tip) : [...cur, tip].slice(0, 10);
    d.tips = next.length > 0 ? next : undefined;
    rerender();
  };

  const step = (name: string, done: boolean, statusText: string, ...btns: h.JSX.Element[]) => (
    <li>
      <span class="name">{name}</span>
      <span class={`state${done ? ' done' : ''}`} title={statusText}>{statusText}</span>
      {...btns}
    </li>
  );
  const small = (label: string, onClick: () => void) =>
    <button type="button" class="btn" onClick={onClick}>{label}</button>;

  const testDraft = async () => {
    try {
      const img = await captureAnswer(d.pics);
      const info = readPaperInfo(d);
      const kb = Math.round((img.length * 3) / 4 / 1024);
      notice.value = {
        kind: 'ok',
        text: `读取成功：答卷图片约 ${kb}KB\n考试：${info.examTitle || '（未读到）'}\n题号：${info.questionNo || '（未读到）'}${info.maxScore ? `\n满分：${info.maxScore}` : ''}`,
      };
    } catch (e) {
      notice.value = { kind: 'error', text: `试读失败：${errText(e)}` };
    }
    rerender();
  };

  const runLiveJumpTest = async () => {
    const val = Number(liveScore.value);
    if (liveScore.value.trim() === '' || !Number.isFinite(val) || val < 0) {
      notice.value = { kind: 'error', text: '请输入有效的非负测试分数' };
      return;
    }
    liveTesting.value = true;
    try {
      const res = await testScoreAndJump(d, val);
      if (!mountedRef.current) return;
      notice.value = {
        kind: res.ok ? 'ok' : 'warn',
        text: res.steps.join('\n'),
      };
    } catch (e) {
      if (!mountedRef.current) return;
      notice.value = { kind: 'error', text: `真实给分测试失败：${errText(e)}` };
    } finally {
      if (mountedRef.current) {
        liveTesting.value = false;
        liveTestOpen.value = false;
        rerender();
      }
    }
  };

  const existingConfig = preset.value?.config ?? null;
  const canReturn = !!existingConfig;
  const scoreStatus = !hasScore
    ? '未选择'
    : d.scoreMode === 'input'
      ? (d.scoreInput.selectors.length > 1 ? `输入框 ×${d.scoreInput.selectors.length}` : '输入框')
      : '打分板';

  const picStatus = !d.pics.selectors.length
    ? '未选择'
    : d.pics.type === 'region' && d.pics.rect
      ? `网页画框（${Math.round(d.pics.rect.w * 100)}%×${Math.round(d.pics.rect.h * 100)}%）`
      : `${d.pics.type}${d.pics.multiple ? ' · 多块拼接' : ''}（当前命中 ${countMatchedPics(d)} 块）`;

  return (
    <div class={picking.value ? 'picking' : ''}>
      <div class="field-head">
        <h4>{preset.value ? `重新适配（当前：${preset.value.name}）` : '第一次使用：适配这个阅卷页面'}</h4>
        {lastDraft && (
          <button type="button" class="link" onClick={applyLastDraft}>沿用上次引导配置</button>
        )}
      </div>
      <p class="muted">按顺序点出页面上的几个位置；「区域截图」支持直接在网页上拖拽画框。点选时不会真的给分或提交。</p>
      <ol class="steps">
        {step('1. 答卷图片',
          d.pics.selectors.length > 0,
          picStatus,
          <button
            type="button"
            class="btn"
            disabled={layoutDetecting.value}
            onClick={() => void triggerAiLayoutDetect({ source: 'manual', target: 'adapt', draft: d, onApplied: rerender })}
          >
            {layoutDetecting.value ? '识别中…' : 'AI 自动识别'}
          </button>,
          small('点选元素', run(() => pickPics(d, false))),
          small('区域截图（画框）', run(() => pickPics(d, true))),
        )}
        {step('2. 给分位置', hasScore,
          scoreStatus,
          small('输入框', run(() => pickScoreInput(d, false), '请在阅卷平台的分数框里用键盘输入任意一个分数（先别提交）')),
          ...(d.scoreMode === 'input' && d.scoreInput.selectors.length > 0
            ? [small('+追加框', run(() => pickScoreInput(d, true), '一页多题：请在下一个给分框里用键盘输入任意一个分数'))]
            : []),
          small('打分板', run(() => pickScoreButtons(d))),
        )}
        {step('3. 提交按钮',
          d.submit.selectors.length > 0,
          d.submit.selectors.length ? '已选择' : '未选择（给分后自动提交可跳过）',
          small('点选', run(() => pickSubmit(d))),
        )}
        {step('4. 考试名称',
          !!(d.examTitle.selectors.length || d.examTitle.fixed),
          d.examTitle.fixed || (d.examTitle.selectors.length ? '已选择' : '未选择'),
          small('点选', run(() => pickText(d, 'examTitle'))),
        )}
        {step('5. 题号',
          !!(d.questionNo.selectors.length || d.questionNo.fixed),
          d.questionNo.fixed || (d.questionNo.selectors.length ? '已选择' : '未选择'),
          small('点选', run(() => pickText(d, 'questionNo'))),
        )}
        {step('6. 满分（可选）',
          !!d.maxScore?.selectors.length,
          d.maxScore?.selectors.length ? '已选择' : '可跳过',
          small('点选', run(() => pickText(d, 'maxScore'))),
        )}
      </ol>

      <label for="eg-exam-fixed">页面上没有考试名称？直接填写：</label>
      <input id="eg-exam-fixed" placeholder="例如：高二期中语文"
        value={d.examTitle.fixed ?? ''}
        onInput={(e) => { d.examTitle.fixed = (e.target as HTMLInputElement).value || undefined; rerender(); }}
        onBlur={(e) => { d.examTitle.fixed = (e.target as HTMLInputElement).value.trim() || undefined; rerender(); }} />
      {recentExams.length > 0 && (
        <div class="preset-chips">
          {recentExams.slice(0, 5).map((t) => (
            <button key={t} type="button" class="chip" onClick={() => { d.examTitle.fixed = t; rerender(); }}>{t}</button>
          ))}
        </div>
      )}

      <label for="eg-q-fixed">页面上没有题号？直接填写：</label>
      <input id="eg-q-fixed" placeholder="例如：17"
        value={d.questionNo.fixed ?? ''}
        onInput={(e) => { d.questionNo.fixed = (e.target as HTMLInputElement).value || undefined; rerender(); }}
        onBlur={(e) => { d.questionNo.fixed = (e.target as HTMLInputElement).value.trim() || undefined; rerender(); }} />
      {recentQs.length > 0 && (
        <div class="preset-chips">
          {recentQs.slice(0, 6).map((q) => (
            <button key={q} type="button" class="chip" onClick={() => { d.questionNo.fixed = q; rerender(); }}>{q}</button>
          ))}
        </div>
      )}

      <div class="subcard">
        <div class="field-head">
          <span class="img-bar-title">平台前置提示（已选 {d.tips?.length ?? 0} 条）</span>
          <button type="button" class="link" onClick={() => { tipsOpen.value = !tipsOpen.value; }}>
            {tipsOpen.value ? '收起' : '配置提示'}
          </button>
        </div>
        {tipsOpen.value && (
          <div class="preset-chips">
            {COMMON_PLATFORM_TIPS.map((tip) => {
              const on = Boolean(d.tips?.includes(tip));
              return (
                <button key={tip} type="button" class={`chip ${on ? 'on' : ''}`} onClick={() => toggleTip(tip)}>
                  {on ? '✓ ' : '+ '}{tip}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {liveTestOpen.value && (
        <div class="msg warn">
          <b>真实给分与跳转测试</b>
          <p style="margin:4px 0">将向当前页真实写入测试分数并触发提交跳转，请仅在测试卷或确认可提交的答卷上使用。</p>
          <div class="inline-field">
            <label for="eg-live-test-score">测试分数</label>
            <input
              id="eg-live-test-score"
              type="number"
              min={0}
              step={0.5}
              value={liveScore.value}
              onInput={(e) => { liveScore.value = (e.target as HTMLInputElement).value; }}
            />
            <button type="button" class="btn primary" disabled={liveTesting.value} onClick={() => void runLiveJumpTest()}>
              {liveTesting.value ? '测试中…' : '确认测试'}
            </button>
            <button type="button" class="btn" disabled={liveTesting.value} onClick={() => { liveTestOpen.value = false; }}>取消</button>
          </div>
        </div>
      )}

      <div class="foot">
        <button type="button" class="btn" onClick={() => void testDraft()}>试读一次</button>
        <button
          type="button"
          class="btn"
          disabled={!(d.pics.selectors.length > 0 && hasScore) || liveTesting.value}
          onClick={() => { liveTestOpen.value = !liveTestOpen.value; }}
        >
          给分跳转测试
        </button>
        <button type="button" class="btn primary grow" disabled={!(d.pics.selectors.length > 0 && hasScore)}
          onClick={() => void saveDraft(d)}>保存适配</button>
        {canReturn && (
          <button type="button" class="btn" onClick={() => {
            void lookupTask(existingConfig!);
          }}>返回</button>
        )}
      </div>
    </div>
  );
}
