/** 就绪视图：已有任务，等待评分（或全自动两份之间的间隔） */
import { h } from 'preact';
import { useSignal } from '@preact/signals';
import type { TaskInfo } from '../../../shared/protocol';
import { isAuto, judgeOnce, openConsole, openCropPreview, openTaskForm, pauseAuto, refreshBoxCount, resumeAuto, setMode, setTargetCount, triggerAiLayoutDetect, updateTaskImageOpts } from '../controller';
import { batchCount, committing, compactMode, detectedBoxCount, layoutDetecting, mode, ocrKeywords, preset, sessionCount, targetCount, targetCountError, targetCountInput, taskImageOpts, user } from '../store';

const fmt = (n: number) => Number.isInteger(n) ? String(n) : n.toFixed(1);

interface Props {
  task: TaskInfo;
}

export function ReadyView({ task }: Props) {
  const tipsDismissed = useSignal(false);
  const running = isAuto.value;
  const m = mode.value;
  const target = targetCount.value;
  const done = batchCount.value;
  const remaining = target !== null ? Math.max(0, target - done) : null;
  const credits = user.value?.credits;
  const insufficient = remaining !== null && credits !== undefined && remaining > credits;
  const platformTips = preset.value?.config.tips ?? [];

  return (
    <div>
      {platformTips.length > 0 && !tipsDismissed.value && (
        <div class="msg info">
          <div class="field-head">
            <b>阅卷前温馨提示</b>
            <button type="button" class="link" onClick={() => { tipsDismissed.value = true; }}>知道了</button>
          </div>
          <ul class="reasons" style="margin:4px 0 0">
            {platformTips.map((t, i) => <li key={i}>{t}</li>)}
          </ul>
        </div>
      )}
      <dl class="kv">
        <dt>考试</dt><dd title={task.exam.exam}>{task.exam.exam}</dd>
        <dt>题号</dt><dd>{task.exam.q_index}（{task.exam.subject}，满分 {fmt(Number(task.question.content.score ?? 0))}）</dd>
        <dt>进度</dt>
        <dd>
          已阅 {sessionCount.value} 份
          {remaining !== null && ` · 本批剩余 ${remaining} 份`}
          {credits !== undefined && ` · 剩余额度 ${credits} 次`}
        </dd>
      </dl>

      <div class="inline-field">
        <label for="eg-target-count">阅卷数量</label>
        <input
          id="eg-target-count"
          type="number"
          min={1}
          max={10000}
          step={1}
          disabled={running}
          placeholder="留空不限"
          value={targetCountInput.value}
          onInput={(e) => setTargetCount((e.target as HTMLInputElement).value)}
        />
        {targetCountError.value ? (
          <span class="quota-warn">{targetCountError.value}</span>
        ) : remaining !== null ? (
          <span class={insufficient ? 'quota-warn' : 'muted'}>
            共需 {remaining} 次{insufficient ? '（额度不足）' : ''}
          </span>
        ) : null}
      </div>

      <div class="inline-field">
        <label for="eg-ocr-keywords">关键词</label>
        <input
          id="eg-ocr-keywords"
          type="text"
          maxLength={500}
          disabled={running}
          placeholder="潦草字迹参考词（可选，逗号分隔）"
          value={ocrKeywords.value}
          onInput={(e) => { ocrKeywords.value = (e.target as HTMLInputElement).value; }}
        />
      </div>

      <div class="img-bar">
        <div class="img-bar-tags">
          <span class="img-bar-title">答卷图像</span>
          {taskImageOpts.value.crop && <span class="chip on">已切题</span>}
          {(taskImageOpts.value.stitch === 'horizontal' || preset.value?.config?.pics?.stitch === 'horizontal') && <span class="chip on">横向拼接</span>}
          {preset.value?.config?.pics?.stitch === 'overlay' && <span class="chip on">重叠合成</span>}
          {preset.value?.config?.pics?.autoDetectOnResize && <span class="chip on">AI 区域</span>}
        </div>
        <div class="img-bar-actions">
          <button
            type="button"
            class="link"
            disabled={running || layoutDetecting.value}
            onClick={() => void triggerAiLayoutDetect({ source: 'manual', target: 'preset' })}
          >
            {layoutDetecting.value ? 'AI 识别中…' : 'AI 识别区域'}
          </button>
          <button type="button" class="link" disabled={running} onClick={() => openCropPreview(task)}>
            预览 / 切题
          </button>
        </div>
      </div>

      {detectedBoxCount.value > 1 && (
        <div class="box-picker">
          <div class="box-picker-head">
            <span>一页多题：检测到 {detectedBoxCount.value} 个给分框</span>
            <button type="button" class="link" disabled={running} onClick={() => refreshBoxCount()}>重新检测</button>
          </div>
          <div class="preset-chips">
            {Array.from({ length: detectedBoxCount.value }, (_, idx) => {
              const active = (taskImageOpts.value.boxIndex ?? 0) === idx;
              return (
                <button
                  key={idx}
                  type="button"
                  disabled={running}
                  class={`chip ${active ? 'on' : ''}`}
                  onClick={() => void updateTaskImageOpts(task, { boxIndex: idx })}
                >
                  第 {idx + 1} 框
                </button>
              );
            })}
          </div>
        </div>
      )}

      <p class="muted">
        <button type="button" class="link" onClick={() => void openConsole(`/tasks?taskId=${task.taskId}`)}>在控制台查看此题</button>
      </p>
      {running ? (
        // 全自动两份之间的间隔：只给暂停/隐藏/停止，不给会再开一个循环的按钮
        <>
          <p class="muted">全自动阅卷中，稍后自动评下一份…</p>
          <div class="foot">
            <button class="btn" onClick={() => pauseAuto()}>暂停阅卷</button>
            <button class="btn" onClick={() => { compactMode.value = true; }}>隐藏并提速</button>
            <button class="btn danger grow" onClick={() => setMode('manual')}>停止自动阅卷</button>
          </div>
        </>
      ) : (
        <div class="foot stack">
          {m === 'auto' ? (
            <button class="btn primary grow" disabled={committing.value} onClick={() => resumeAuto()}>继续自动阅卷</button>
          ) : (
            <button class="btn primary grow" onClick={() => void judgeOnce()}>获取建议分</button>
          )}
          <button class="btn" onClick={() => openTaskForm(task)}>题目设置</button>
        </div>
      )}
    </div>
  );
}
