/** 就绪视图：已有任务，等待评分（或全自动两份之间的间隔） */
import { h } from 'preact';
import type { TaskInfo } from '../../../shared/protocol';
import { isAuto, judgeOnce, openConsole, openTaskForm, pauseAuto, resumeAuto, setMode, setTargetCount } from '../controller';
import { batchCount, committing, compactMode, mode, ocrKeywords, sessionCount, targetCount, targetCountError, targetCountInput, user } from '../store';

const fmt = (n: number) => Number.isInteger(n) ? String(n) : n.toFixed(1);

interface Props {
  task: TaskInfo;
}

export function ReadyView({ task }: Props) {
  const running = isAuto.value;
  const m = mode.value;
  const target = targetCount.value;
  const done = batchCount.value;
  const remaining = target !== null ? Math.max(0, target - done) : null;
  const credits = user.value?.credits;
  const insufficient = remaining !== null && credits !== undefined && remaining > credits;

  return (
    <div>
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
