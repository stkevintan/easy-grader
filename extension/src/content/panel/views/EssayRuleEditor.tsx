/** 语文作文 / 英语作文专属字数与残篇规则配置器 */
import { h } from 'preact';
import type { TaskForm } from '../forms/task-form';
import { isChineseEssay, isEnglishEssay } from '../forms/essay-rules';

interface Props {
  form: TaskForm;
  rerender: () => void;
}

export function EssayRuleEditor({ form, rerender }: Props) {
  const { subject, questionType } = form.values;
  const err = form.errors.essay;

  if (isChineseEssay(subject, questionType)) {
    const r = form.cnEssay;
    const num = (v: string) => (v.trim() === '' ? 0 : Number(v));
    return (
      <div class="subcard">
        <div class="ocr-head">
          <label class="check-row">
            <input
              type="checkbox"
              checked={r.enabled}
              onChange={(e) => {
                r.enabled = (e.target as HTMLInputElement).checked;
                form.errors.essay = undefined;
                rerender();
              }}
            />
            <span>启用语文作文字数与残篇规则</span>
          </label>
        </div>
        {r.enabled && (
          <div class="essay-body">
            <div class="row">
              <div class="field">
                <label>标准字数</label>
                <input
                  type="number" min={0} value={r.standardWords}
                  onInput={(e) => { r.standardWords = num((e.target as HTMLInputElement).value); rerender(); }}
                />
              </div>
              <div class="field">
                <label>每少N字扣1分</label>
                <input
                  type="number" min={0} value={r.deductUnit}
                  onInput={(e) => { r.deductUnit = num((e.target as HTMLInputElement).value); rerender(); }}
                />
              </div>
              <div class="field">
                <label>残篇触发字数</label>
                <input
                  type="number" min={0} value={r.incompleteThreshold}
                  onInput={(e) => { r.incompleteThreshold = num((e.target as HTMLInputElement).value); rerender(); }}
                />
              </div>
            </div>
            <div class="row">
              <div class="field">
                <label>空白卷给分</label>
                <input
                  type="text" value={r.blankScore} placeholder="0"
                  onInput={(e) => { r.blankScore = (e.target as HTMLInputElement).value; rerender(); }}
                />
              </div>
              <div class="field">
                <label>一两句话给分</label>
                <input
                  type="text" value={r.fewSentencesScore} placeholder="1-5"
                  onInput={(e) => { r.fewSentencesScore = (e.target as HTMLInputElement).value; rerender(); }}
                />
              </div>
            </div>
            <div class="ocr-head">
              <span class="muted">残篇字数区间分级</span>
              <button
                type="button"
                class="link"
                onClick={() => {
                  const lastMax = r.tiers[r.tiers.length - 1]?.max ?? 0;
                  r.tiers.push({ min: lastMax, max: lastMax + 200, score: '不超过20分' });
                  rerender();
                }}
              >
                + 添加分级
              </button>
            </div>
            {r.tiers.map((t, idx) => (
              <div class="tier-row" key={idx}>
                <input
                  type="number" min={0} value={t.min} aria-label="最小字数"
                  onInput={(e) => { t.min = num((e.target as HTMLInputElement).value); rerender(); }}
                />
                <span class="muted">-</span>
                <input
                  type="number" min={0} value={t.max} aria-label="最大字数"
                  onInput={(e) => { t.max = num((e.target as HTMLInputElement).value); rerender(); }}
                />
                <input
                  type="text" value={t.score} placeholder="如：不超过10分" aria-label="给分规则"
                  onInput={(e) => { t.score = (e.target as HTMLInputElement).value; rerender(); }}
                />
                {r.tiers.length > 1 && (
                  <button
                    type="button"
                    class="link"
                    onClick={() => { r.tiers.splice(idx, 1); rerender(); }}
                  >
                    删
                  </button>
                )}
              </div>
            ))}
            {err && <span class="field-error">{err}</span>}
          </div>
        )}
      </div>
    );
  }

  if (isEnglishEssay(subject, questionType)) {
    const r = form.enEssay;
    const num = (v: string) => (v.trim() === '' ? 0 : Number(v));
    return (
      <div class="subcard">
        <div class="ocr-head">
          <label class="check-row">
            <input
              type="checkbox"
              checked={r.enabled}
              onChange={(e) => {
                r.enabled = (e.target as HTMLInputElement).checked;
                form.errors.essay = undefined;
                rerender();
              }}
            />
            <span>启用英语作文词数评定规则</span>
          </label>
        </div>
        {r.enabled && (
          <div class="essay-body">
            <p class="muted">词数指包含已有部分在内的总词数；三档词数须递增；填 0 关闭该档。</p>
            <div class="row">
              <div class="field">
                <label>封顶词数(&lt;)</label>
                <input
                  type="number" min={0} value={r.capWords}
                  onInput={(e) => { r.capWords = num((e.target as HTMLInputElement).value); rerender(); }}
                />
              </div>
              <div class="field">
                <label>封顶分数</label>
                <input
                  type="text" value={r.capScore} placeholder="5"
                  onInput={(e) => { r.capScore = (e.target as HTMLInputElement).value; rerender(); }}
                />
              </div>
            </div>
            <div class="row">
              <div class="field">
                <label>减半词数(&lt;)</label>
                <input
                  type="number" min={0} value={r.halfWords}
                  onInput={(e) => { r.halfWords = num((e.target as HTMLInputElement).value); rerender(); }}
                />
              </div>
              <div class="field">
                <label>降档词数(&lt;)</label>
                <input
                  type="number" min={0} value={r.downgradeWords}
                  onInput={(e) => { r.downgradeWords = num((e.target as HTMLInputElement).value); rerender(); }}
                />
              </div>
            </div>
            {err && <span class="field-error">{err}</span>}
          </div>
        )}
      </div>
    );
  }

  return null;
}
