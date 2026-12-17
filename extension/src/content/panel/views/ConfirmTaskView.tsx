/** 检测到上次的阅卷配置：一键跳过直接进入阅卷，或重新配置 */
import { h } from 'preact';
import { useSignal } from '@preact/signals';
import type { TaskInfo } from '../../../shared/protocol';
import { enterTaskDirectly, openTaskForm } from '../controller';

const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));

interface Props {
  task: TaskInfo;
}

export function ConfirmTaskView({ task }: Props) {
  const remember = useSignal(false);
  return (
    <div>
      <h4>检测到上次的阅卷配置</h4>
      <p class="muted">本题上次已完成配置，是否跳过配置直接进入阅卷？</p>
      <dl class="kv">
        <dt>考试</dt><dd title={task.exam.exam}>{task.exam.exam}</dd>
        <dt>题号</dt><dd>{task.exam.q_index}（{task.exam.subject}，满分 {fmt(Number(task.question.content.score ?? 0))}）</dd>
        {task.question.type && <><dt>题型</dt><dd>{task.question.type}</dd></>}
      </dl>
      <label class="check-row">
        <input
          type="checkbox"
          checked={remember.value}
          onChange={(e) => { remember.value = (e.target as HTMLInputElement).checked; }}
        />
        <span>本题以后自动进入阅卷，不再询问</span>
      </label>
      <div class="foot">
        <button class="btn primary grow" onClick={() => void enterTaskDirectly(task, remember.value)}>直接阅卷</button>
        <button class="btn" onClick={() => openTaskForm(task)}>重新配置</button>
      </div>
    </div>
  );
}
