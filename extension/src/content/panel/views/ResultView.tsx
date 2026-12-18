/** 评分结果视图 */
import { h } from 'preact';
import { useSignal } from '@preact/signals';
import {
  CORRECTION_REASON_OPTIONS,
  type CorrectionPayload,
  type CorrectionReason,
  type GradingInfo,
  type PointLevel,
  type RubricPoint,
  type TaskInfo,
  type TeacherPointAdjustment,
  type VerdictPoint,
} from '../../../shared/protocol';
import { commitScore, confirmAndContinue, isAuto, openConsole, pauseAuto, regradeCurrent } from '../controller';
import { autoPaused, committing, detectedBoxCount, lastImage, mode, notice, ocrKeywords, state, taskImageOpts } from '../store';

const fmt = (n: number) => Number.isInteger(n) ? String(n) : n.toFixed(1);

function snapToStep(raw: number, maxScore: number, step: number): number {
  const s = step > 0 ? step : 1;
  const snapped = Math.round(Math.round(raw / s) * s * 100) / 100;
  return Math.max(0, Math.min(maxScore, snapped));
}

function matchRubric(rubricPoints: RubricPoint[] | undefined, key: string): RubricPoint | undefined {
  if (!rubricPoints?.length) return undefined;
  const k = key.trim();
  const lk = k.toLowerCase();
  return (
    rubricPoints.find((rp) => rp.id.trim() === k) ??
    rubricPoints.find((rp) => rp.label.trim() === k) ??
    rubricPoints.find((rp) => rp.id.trim().toLowerCase() === lk) ??
    rubricPoints.find((rp) => rp.label.trim().toLowerCase() === lk)
  );
}

function canGivePartial(rp: RubricPoint, step: number): boolean {
  const s = step > 0 ? step : 1;
  return Boolean(rp.allowPartial) && rp.score >= 2 * s - 1e-6;
}

function deltaForLevel(level: PointLevel, fullScore: number, step: number): number {
  if (level === 'none') return 0;
  if (level === 'full') return fullScore;
  const s = step > 0 ? step : 1;
  const maxPartial = Math.max(s, Math.round((fullScore - s) * 100) / 100);
  return Math.max(s, snapToStep(fullScore / 2, maxPartial, s));
}

function computeTotalFromPoints(
  points: TeacherPointAdjustment[],
  task: TaskInfo,
  maxScore: number,
): number {
  const confirmed = task.rubricPoints?.confirmedAt && task.rubricPoints.points?.length ? task.rubricPoints : null;
  const deltas = points.map((p) => Math.max(0, p.delta));
  let raw: number;
  if (confirmed && confirmed.rule.kind === 'best') {
    raw = [...deltas]
      .sort((a, b) => b - a)
      .slice(0, confirmed.rule.n)
      .reduce((s, d) => s + d, 0);
  } else {
    raw = deltas.reduce((s, d) => s + d, 0);
  }
  return snapToStep(raw, maxScore, task.scoreStep);
}

interface CanonicalPointRow {
  rp: RubricPoint;
  aiLevel: PointLevel;
  aiDelta: number;
  quote: string;
  missing?: string;
  initialEdited: TeacherPointAdjustment;
}

function buildCanonicalRows(
  rubricList: RubricPoint[],
  aiPoints: VerdictPoint[],
  aiScore: number,
  savedFinalPoints: TeacherPointAdjustment[] | null | undefined,
): CanonicalPointRow[] {
  // 升级前的缓存记录没有持久化 points：非零分数时不能从全零基线重算总分，降级为只读
  if (!aiPoints.length && aiScore > 0) return [];
  const aiById = new Map<string, VerdictPoint>();
  for (const p of aiPoints) {
    const rp = matchRubric(rubricList, p.rubric);
    if (!rp) {
      if (p.delta > 0) return [];
      continue;
    }
    // 若缓存结果是在修改 rubric 分值前评出的（满档分值或得分与当前 rubric 冲突），降级为只读避免混用版本重算
    if (p.delta > rp.score + 1e-6 || (p.level === 'full' && p.delta > 0 && Math.abs(p.delta - rp.score) > 1e-6)) {
      return [];
    }
    // 服务端对同一规范 id 至多有一条 delta > 0 的有效计分项；若首条被清零（none/未验过），优先保留实际计分项
    const prev = aiById.get(rp.id);
    if (!prev || (prev.delta <= 0 && p.delta > 0)) aiById.set(rp.id, p);
  }
  const savedById = new Map<string, TeacherPointAdjustment>();
  for (const sp of savedFinalPoints ?? []) {
    const rp = matchRubric(rubricList, sp.rubric);
    if (!rp) {
      if (sp.delta > 0) return [];
      continue;
    }
    if (sp.delta > rp.score + 1e-6 || (sp.level === 'full' && sp.delta > 0 && Math.abs(sp.delta - rp.score) > 1e-6)) {
      return [];
    }
    if (!savedById.has(rp.id)) savedById.set(rp.id, sp);
  }
  return rubricList.map((rp) => {
    const ai = aiById.get(rp.id);
    const aiDelta = ai ? Math.max(0, Math.min(rp.score, ai.delta)) : 0;
    const aiLevel: PointLevel = aiDelta <= 0 ? 'none' : (ai?.level ?? 'none');
    const saved = savedById.get(rp.id);
    const savedDelta = saved ? Math.max(0, Math.min(rp.score, saved.delta)) : aiDelta;
    const savedLevel: PointLevel = saved ? (savedDelta <= 0 ? 'none' : saved.level) : aiLevel;
    const initialEdited: TeacherPointAdjustment = { rubric: rp.id, level: savedLevel, delta: savedDelta };
    return {
      rp,
      aiLevel,
      aiDelta,
      quote: ai?.quote ?? '',
      missing: ai?.missing,
      initialEdited,
    };
  });
}

interface Props {
  task: TaskInfo;
  result: GradingInfo;
}

export function ResultView({ task, result: r }: Props) {
  const initialScore = r.modifiedScore !== null && r.modifiedScore !== undefined ? r.modifiedScore : r.score;
  const score = useSignal(String(initialScore));
  const localBusy = useSignal(false);
  const imgExpanded = useSignal(false);
  const aiPoints = r.points ?? [];
  const confirmedRubric = task.rubricPoints?.confirmedAt && task.rubricPoints.points?.length ? task.rubricPoints : null;
  const canonicalRows = confirmedRubric ? buildCanonicalRows(confirmedRubric.points, aiPoints, r.score, r.finalPoints) : [];
  const editedPoints = useSignal<TeacherPointAdjustment[]>(canonicalRows.map((row) => row.initialEdited));
  const pointsTouched = useSignal(
    canonicalRows.some(
      (row) => row.initialEdited.level !== row.aiLevel || row.initialEdited.delta !== row.aiDelta,
    ),
  );
  const correctionReason = useSignal<CorrectionReason | null>(r.correctionReason ?? null);
  const correctionNote = useSignal(r.correctionNote ?? '');
  // 全自动循环自己发起的提交也算忙：按钮和 Enter 都不能再提交一次
  const busy = { get value() { return localBusy.value || committing.value; } };
  const autoRunning = isAuto.value;
  const confClass = r.confidence >= 0.8 ? 'high' : r.confidence >= 0.6 ? 'mid' : 'low';
  // 全自动因置信度低等原因暂停在这一份：主按钮换成「确认并继续自动」
  const paused = mode.value === 'auto' && autoPaused.value;
  // 识别文字默认显示，过长时只露前几行，可展开
  const ocrOpen = useSignal(false);
  const ocrLong = !!r.ocr && (r.ocr.length > 120 || r.ocr.split('\n').length > 4);
  const manuallyEdited = Number(score.value) !== r.score || pointsTouched.value;

  const setPointLevel = (idx: number, level: PointLevel) => {
    if (autoRunning || busy.value) return;
    const row = canonicalRows[idx];
    if (!row) return;
    const delta = deltaForLevel(level, row.rp.score, task.scoreStep);
    const next = editedPoints.value.map((item, i) => (i === idx ? { ...item, level, delta } : item));
    editedPoints.value = next;
    pointsTouched.value = next.some((item, i) => item.level !== canonicalRows[i].aiLevel || item.delta !== canonicalRows[i].aiDelta);
    score.value = String(computeTotalFromPoints(next, task, r.maxScore));
  };

  const buildCorrection = (finalScore: number): CorrectionPayload | undefined => {
    const scoreChanged = finalScore !== r.score;
    const pointsConsistent =
      pointsTouched.value &&
      canonicalRows.length > 0 &&
      finalScore === computeTotalFromPoints(editedPoints.value, task, r.maxScore);
    if (!scoreChanged && !pointsConsistent) return undefined;
    const hasReason = correctionReason.value !== null;
    const note = correctionReason.value === 'other' ? correctionNote.value.trim() : '';
    return {
      ...(hasReason ? { correctionReason: correctionReason.value! } : {}),
      ...(note ? { correctionNote: note } : {}),
      ...(pointsConsistent ? { finalPoints: editedPoints.value } : {}),
    };
  };

  const parsed = (): number | null => {
    const v = Number(score.value);
    if (score.value.trim() === '' || !Number.isFinite(v) || v < 0 || v > r.maxScore) {
      notice.value = { kind: 'error', text: `分数需在 0-${fmt(r.maxScore)} 之间` };
      return null;
    }
    return v;
  };

  const run = async (fn: (v: number, corr?: CorrectionPayload) => Promise<unknown>) => {
    if (busy.value) return;
    const v = parsed();
    if (v === null) return;
    localBusy.value = true;
    try { await fn(v, buildCorrection(v)); } finally { localBusy.value = false; }
  };

  const primary = () => run((v, corr) => paused ? confirmAndContinue(v, corr) : commitScore(v, true, false, undefined, corr));
  const discard = () => {
    notice.value = null;
    state.value = { view: 'ready', task };
  };

  return (
    <div
      onKeyDown={(e) => {
        // Esc 放弃；在分数输入框或改分备注框按 Enter 且非输入法合成时等同主按钮
        // 提交进行中忽略 Esc：否则看起来放弃了，实际分数仍可能被写入提交
        if (e.key === 'Escape') { e.preventDefault(); if (!busy.value) discard(); return; }
        const tid = (e.target as HTMLElement).id;
        if (e.key === 'Enter' && !e.isComposing && (tid === 'eg-score-input' || tid === 'eg-corr-note')) {
          e.preventDefault();
          void primary();
        }
      }}
    >
      <div class="score">
        <input
          id="eg-score-input"
          type="number" min={0} max={r.maxScore} step={task.scoreStep}
          value={score.value}
          disabled={autoRunning}
          aria-label="最终分数"
          onInput={(e) => { score.value = (e.target as HTMLInputElement).value; }}
          // eslint-disable-next-line jsx-a11y/no-autofocus
          autofocus
        />
        <span class="max">/ {fmt(r.maxScore)}</span>
        <span class={`conf ${confClass}`} title="模型对本次评分的把握程度">
          置信度 {Math.round(r.confidence * 100)}%
        </span>
        <button type="button" class="link" title="在控制台查看这次评分的详情" onClick={() => void openConsole(`/records/${encodeURIComponent(r.gradingId)}`)}>详情</button>
      </div>
      {manuallyEdited && !autoRunning && (
        <div class="corr-box">
          <div class="corr-head">改分原因（可选，点一下即记录，不阻断提交）</div>
          <div class="preset-chips">
            {CORRECTION_REASON_OPTIONS.map((opt) => {
              const on = correctionReason.value === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  class={`chip${on ? ' on' : ''}`}
                  disabled={busy.value}
                  onClick={() => { correctionReason.value = on ? null : opt.value; }}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
          {correctionReason.value === 'other' && (
            <input
              id="eg-corr-note"
              class="corr-note"
              type="text"
              maxLength={200}
              disabled={busy.value}
              placeholder="一句话补充原因（可选，Enter 直接提交）"
              value={correctionNote.value}
              onInput={(e) => { correctionNote.value = (e.target as HTMLInputElement).value; }}
            />
          )}
        </div>
      )}
      {canonicalRows.length > 0 ? (
        <div class="points-box">
          {canonicalRows.map((row, idx) => {
            const cur = editedPoints.value[idx] ?? row.initialEdited;
            const allowPartial = canGivePartial(row.rp, task.scoreStep);
            const changed = cur.level !== row.aiLevel || cur.delta !== row.aiDelta;
            const title = row.rp.label ? `${row.rp.label}（${row.rp.id}）` : row.rp.id;
            return (
              <div key={row.rp.id} class={`point-item${changed ? ' edited' : ''}`}>
                <div class="point-top">
                  <span class="point-title" title={row.rp.text || title}>
                    {title}
                    <span class="point-delta">{fmt(cur.delta)}/{fmt(row.rp.score)}分</span>
                  </span>
                  <div class="lvl-group" role="group" aria-label={`${title}档位`}>
                    <button
                      type="button"
                      class={`lvl-btn${cur.level === 'none' ? ' on none' : ''}`}
                      disabled={autoRunning || busy.value}
                      onClick={() => setPointLevel(idx, 'none')}
                    >0</button>
                    {allowPartial && (
                      <button
                        type="button"
                        class={`lvl-btn${cur.level === 'partial' ? ' on partial' : ''}`}
                        disabled={autoRunning || busy.value}
                        onClick={() => setPointLevel(idx, 'partial')}
                      >半</button>
                    )}
                    <button
                      type="button"
                      class={`lvl-btn${cur.level === 'full' ? ' on full' : ''}`}
                      disabled={autoRunning || busy.value}
                      onClick={() => setPointLevel(idx, 'full')}
                    >满</button>
                  </div>
                </div>
                {(row.quote || (row.missing && row.missing !== '无')) && (
                  <div class="point-meta">
                    {row.quote && <div class="point-quote">引：「{row.quote}」</div>}
                    {row.missing && row.missing !== '无' && <div class="point-missing">缺：{row.missing}</div>}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : aiPoints.length > 0 && (
        <div class="points-box">
          {aiPoints.map((p, idx) => {
            const title = p.rubric.trim() || `要点${idx + 1}`;
            return (
              <div key={`${title}-${idx}`} class="point-item">
                <div class="point-top">
                  <span class="point-title" title={title}>
                    {title}
                    <span class="point-delta">{fmt(p.delta)}分</span>
                  </span>
                </div>
                {(p.quote || (p.missing && p.missing !== '无')) && (
                  <div class="point-meta">
                    {p.quote && <div class="point-quote">引：「{p.quote}」</div>}
                    {p.missing && p.missing !== '无' && <div class="point-missing">缺：{p.missing}</div>}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {detectedBoxCount.value > 1 && (
        <div class="msg info">
          一页多题：当前写入目标为 <b>第 {(taskImageOpts.value.boxIndex ?? 0) + 1} / {detectedBoxCount.value} 个给分框</b>
          （可先点「仅写入分数」，各框填完后再提交）
        </div>
      )}
      {autoRunning && (
        <div class="msg warn">
          自动阅卷中不能改分，请先点{' '}
          <button type="button" class="link" onClick={() => pauseAuto()}>暂停阅卷</button>
          ，改分后点「确认并继续自动」即按新分数提交
        </div>
      )}
      {lastImage.value && (
        <div class="thumb-box">
          <div class="ocr-head">
            <span>当前答卷</span>
            <button type="button" class="link" onClick={() => { imgExpanded.value = !imgExpanded.value; }}>
              {imgExpanded.value ? '收起预览' : '放大预览'}
            </button>
          </div>
          <img
            class={`thumb${imgExpanded.value ? ' expanded' : ''}`}
            src={lastImage.value}
            alt="当前学生答卷"
            onClick={() => { imgExpanded.value = !imgExpanded.value; }}
          />
        </div>
      )}
      {r.model === 'mock' && <div class="msg warn">服务端未配置模型，当前是 mock 分数，请勿用于真实阅卷</div>}
      {r.samples && r.samples.length > 1 && (
        <p class="muted">多次评分：{r.samples.join(' / ')}{r.scoreSpread ? '（不一致，请重点核对）' : ''}</p>
      )}
      {r.cached && <p class="muted">这份答卷之前评过，直接使用上次结果（未扣次数）</p>}
      {r.reasons.length > 0 ? (
        <ul class="reasons">{r.reasons.map((x, i) => <li key={i}>{x}</li>)}</ul>
      ) : r.reason ? (
        <p>{r.reason}</p>
      ) : null}
      {r.comment && <p>{r.comment}</p>}
      {r.ocr && (
        <div class="ocr-box">
          <div class="ocr-head">
            <span>识别出的答卷文字</span>
            {ocrLong && (
              <button type="button" class="link" onClick={() => { ocrOpen.value = !ocrOpen.value; }}>
                {ocrOpen.value ? '收起' : '展开全文'}
              </button>
            )}
          </div>
          <pre class={`ocr${ocrLong && !ocrOpen.value ? ' clamp' : ''}`}>{r.ocr}</pre>
        </div>
      )}
      <div class="inline-field">
        <label for="eg-result-keywords">关键词</label>
        <input
          id="eg-result-keywords"
          type="text"
          maxLength={500}
          disabled={autoRunning || busy.value}
          placeholder="识别不准可填关键词后点「重评」"
          value={ocrKeywords.value}
          onInput={(e) => { ocrKeywords.value = (e.target as HTMLInputElement).value; }}
        />
      </div>
      <div class="foot">
        <button class="btn primary grow" disabled={busy.value || autoRunning} onClick={() => void primary()}>
          {paused ? '确认并继续自动' : '写入并提交'}
        </button>
        <button class="btn" disabled={busy.value || autoRunning} onClick={() => void run((v, corr) => commitScore(v, false, false, undefined, corr))}>只写入</button>
        <button class="btn" disabled={busy.value || autoRunning} onClick={() => void regradeCurrent(manuallyEdited)}>重评</button>
        <button class="btn" disabled={busy.value} onClick={discard}>放弃</button>
      </div>
      <p class="muted keys">Enter {paused ? '确认并继续' : '写入并提交'} · Esc 放弃</p>
    </div>
  );
}
