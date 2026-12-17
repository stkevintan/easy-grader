/** 题目设置视图（受控表单 + 识图输入 + AI 智能优化 + 提交前核查 + 历史细则 + 作文规则） */
import { h } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { useSignal } from '@preact/signals';
import { bg, type TaskInfo } from '../../../shared/protocol';
import { saveTask, startAdapt } from '../controller';
import type { TaskForm } from '../forms/task-form';
import { guideFor, presetsForSubject } from '../forms/question-presets';
import { state, subjects } from '../store';
import { EssayRuleEditor } from './EssayRuleEditor';

interface Props {
  form: TaskForm;
  existingTask: TaskInfo | null;
}

type TextFieldKey = 'title' | 'reference' | 'rubric';

const FIELD_LABELS: Record<TextFieldKey, string> = {
  title: '题干',
  reference: '参考答案',
  rubric: '评分细则',
};

function readFileAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('无法读取图片'));
    };
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
}

async function normalizeImageBlob(blob: Blob): Promise<string> {
  if (!blob.type.startsWith('image/')) throw new Error('请选择图片文件');
  if (blob.size > 10 * 1024 * 1024) throw new Error('图片不能超过 10MB');
  const dataUrl = await readFileAsDataUrl(blob);
  if (/^data:image\/(png|jpeg|webp);base64,/.test(dataUrl)) return dataUrl;
  // 非 png/jpeg/webp（如 bmp/gif）借助 canvas 转成 jpeg
  const img = new Image();
  await new Promise<void>((res, rej) => {
    img.onload = () => res();
    img.onerror = () => rej(new Error('图片解码失败'));
    img.src = dataUrl;
  });
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth || img.width;
  canvas.height = img.naturalHeight || img.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('浏览器不支持图片转换');
  ctx.drawImage(img, 0, 0);
  return canvas.toDataURL('image/jpeg', 0.9);
}

export function TaskFormView({ form, existingTask }: Props) {
  const tick = useSignal(0);
  void tick.value;
  const rerender = () => { tick.value++; };

  // 问号帮助气泡当前展开的字段
  const helpField = useSignal<TextFieldKey | null>(null);
  // 识图输入进行中的字段 & 拖拽高亮中的字段
  const ocrBusyField = useSignal<TextFieldKey | null>(null);
  const dragOverField = useSignal<TextFieldKey | null>(null);
  const assistMsg = useSignal<{ kind: 'info' | 'ok' | 'warn' | 'error'; text: string } | null>(null);
  // 已有内容时的覆盖确认（识图或历史细则填入共用）
  const pendingReplace = useSignal<{ field: TextFieldKey; text: string; source: string } | null>(null);
  // AI 智能优化状态与左右双栏对比
  const optimizing = useSignal(false);
  const diffModal = useSignal<{ original: string; optimized: string } | null>(null);
  // 提交前 AI 内容核查状态与警告弹窗
  const checking = useSignal(false);
  const checkWarning = useSignal<{ fieldName: string; reason: string; suggestion?: string } | null>(null);
  // 历史细则抽屉
  const historyOpen = useSignal(false);
  const historyLoading = useSignal(false);
  const historyList = useSignal<TaskInfo[]>([]);
  const historyFilter = useSignal('');

  const fileInputRef = useRef<HTMLInputElement>(null);
  const fileTargetRef = useRef<TextFieldKey>('rubric');
  const mountedRef = useRef(true);
  useEffect(() => () => { mountedRef.current = false; }, []);

  const f = form.values;
  const e = form.errors;
  const guide = guideFor(f.subject, f.questionType);
  const subjectPresets = presetsForSubject(f.subject);

  const applyTextToField = (field: TextFieldKey, text: string, source: string) => {
    const clean = text.trim();
    if (!clean) {
      assistMsg.value = { kind: 'warn', text: `${source}未提取到有效文字` };
      return;
    }
    if (form.values[field].trim()) {
      pendingReplace.value = { field, text: clean, source };
    } else {
      form.set(field, clean);
      assistMsg.value = { kind: 'ok', text: `已通过${source}填入「${FIELD_LABELS[field]}」` };
      rerender();
    }
  };

  const runOcrForField = async (field: TextFieldKey, blob: Blob) => {
    if (ocrBusyField.value) return;
    ocrBusyField.value = field;
    assistMsg.value = { kind: 'info', text: `正在识别图片文字填入「${FIELD_LABELS[field]}」…` };
    try {
      const image = await normalizeImageBlob(blob);
      const res = await bg<{ text: string }>({ cmd: 'assist.ocr', image });
      if (!mountedRef.current) return;
      applyTextToField(field, res.text ?? '', '识图输入');
    } catch (err) {
      if (!mountedRef.current) return;
      assistMsg.value = { kind: 'error', text: `识图失败：${err instanceof Error ? err.message : String(err)}` };
    } finally {
      if (mountedRef.current) ocrBusyField.value = null;
    }
  };

  const triggerFilePick = (field: TextFieldKey) => {
    fileTargetRef.current = field;
    const input = fileInputRef.current;
    if (input) {
      input.value = '';
      input.click();
    }
  };

  const onOptimizeRubric = async () => {
    if (optimizing.value) return;
    if (!f.rubric.trim()) {
      assistMsg.value = { kind: 'warn', text: '请先输入评分细则，再使用 AI 智能优化' };
      return;
    }
    optimizing.value = true;
    assistMsg.value = { kind: 'info', text: '正在思考优化方案…' };
    try {
      const maxScore = Number(f.score);
      const res = await bg<{ optimized: string }>({
        cmd: 'assist.optimizeRubric',
        subject: f.subject,
        ...(f.questionType.trim() ? { questionType: f.questionType.trim() } : {}),
        ...(Number.isFinite(maxScore) && maxScore > 0 ? { maxScore } : {}),
        ...(f.title.trim() ? { title: f.title.trim() } : {}),
        ...(f.reference.trim() ? { reference: f.reference.trim() } : {}),
        rubric: f.rubric.trim(),
      });
      if (!mountedRef.current) return;
      assistMsg.value = null;
      diffModal.value = { original: f.rubric, optimized: res.optimized ?? f.rubric };
    } catch (err) {
      if (!mountedRef.current) return;
      assistMsg.value = { kind: 'error', text: `AI 优化失败：${err instanceof Error ? err.message : String(err)}` };
    } finally {
      if (mountedRef.current) optimizing.value = false;
    }
  };

  const toggleHistory = async () => {
    if (historyOpen.value) {
      historyOpen.value = false;
      return;
    }
    historyOpen.value = true;
    historyLoading.value = true;
    try {
      const list = await bg<TaskInfo[]>({ cmd: 'task.list' });
      historyList.value = Array.isArray(list) ? list : [];
    } catch (err) {
      assistMsg.value = { kind: 'error', text: `加载历史细则失败：${err instanceof Error ? err.message : String(err)}` };
    } finally {
      historyLoading.value = false;
    }
  };

  const doSaveNow = async () => {
    checkWarning.value = null;
    await saveTask(form);
    rerender();
  };

  const onSave = async () => {
    if (checking.value) return;
    if (!form.validate()) { rerender(); return; }
    // 提交前 AI 核查：只核查非空评分细则；接口不可用或异常时静默放行，不阻塞老师保存
    const rubric = f.rubric.trim();
    if (rubric) {
      checking.value = true;
      assistMsg.value = { kind: 'info', text: '正在核查【评分细则】…' };
      try {
        const res = await bg<{ ok: boolean; reason: string; suggestion?: string }>({
          cmd: 'assist.checkContent',
          subject: f.subject,
          ...(f.questionType.trim() ? { questionType: f.questionType.trim() } : {}),
          fieldName: '评分细则',
          content: rubric,
        });
        if (!mountedRef.current) return;
        assistMsg.value = null;
        if (res && res.ok === false) {
          checkWarning.value = {
            fieldName: '评分细则',
            reason: res.reason || '填写内容可能不符合当前题型要求',
            suggestion: res.suggestion,
          };
          return;
        }
      } catch {
        if (!mountedRef.current) return;
        assistMsg.value = null;
      } finally {
        if (mountedRef.current) checking.value = false;
      }
    }
    if (!mountedRef.current) return;
    await doSaveNow();
  };

  const field = (id: string, label: string, el: h.JSX.Element, error?: string) => (
    <div class={error ? 'field error' : 'field'}>
      <label for={id}>{label}</label>
      {el}
      {error && <span class="field-error">{error}</span>}
    </div>
  );

  const renderSmartTextarea = (
    key: TextFieldKey,
    id: string,
    labelText: string,
    placeholder: string,
    error?: string,
    extraActions?: h.JSX.Element,
  ) => {
    const busy = ocrBusyField.value === key;
    const dragging = dragOverField.value === key;
    return (
      <div class={error ? 'field error' : 'field'}>
        <div class="field-head">
          <div class="field-label-wrap">
            <label for={id}>{labelText}</label>
            <button
              type="button"
              class="help-q"
              title={`查看「${FIELD_LABELS[key]}」填写方法与示例`}
              aria-label={`查看${FIELD_LABELS[key]}填写示例`}
              onClick={() => { helpField.value = helpField.value === key ? null : key; }}
            >
              ?
            </button>
          </div>
          <div class="field-actions">
            {extraActions}
            <button
              type="button"
              class="link"
              disabled={busy}
              title="上传图片、拖拽图片到输入框或按 Ctrl+V 粘贴图片自动识图"
              onClick={() => triggerFilePick(key)}
            >
              {busy ? '识图中…' : '识图输入'}
            </button>
          </div>
        </div>
        {helpField.value === key && (
          <div class="help-tip">
            <div class="ocr-head">
              <b>{FIELD_LABELS[key]}填写示例</b>
              <button type="button" class="link" onClick={() => { helpField.value = null; }}>收起</button>
            </div>
            <pre class="help-pre">{guide[key]}</pre>
          </div>
        )}
        <textarea
          id={id}
          class={dragging ? 'drag-over' : ''}
          maxLength={8000}
          value={f[key]}
          placeholder={dragging ? '释放图片以识别文字' : placeholder}
          onInput={(ev) => { form.set(key, (ev.target as HTMLTextAreaElement).value); rerender(); }}
          onPaste={(ev) => {
            const items = ev.clipboardData?.items;
            if (!items) return;
            for (let i = 0; i < items.length; i++) {
              if (items[i].type.startsWith('image/')) {
                const file = items[i].getAsFile();
                if (file) {
                  ev.preventDefault();
                  void runOcrForField(key, file);
                  break;
                }
              }
            }
          }}
          onDragOver={(ev) => {
            ev.preventDefault();
            dragOverField.value = key;
          }}
          onDragLeave={() => {
            if (dragOverField.value === key) dragOverField.value = null;
          }}
          onDrop={(ev) => {
            ev.preventDefault();
            dragOverField.value = null;
            const file = ev.dataTransfer?.files?.[0];
            if (file && file.type.startsWith('image/')) void runOcrForField(key, file);
          }}
        />
        {error && <span class="field-error">{error}</span>}
      </div>
    );
  };

  const majorKey = form.majorKey;
  const filteredHistory = historyList.value.filter((t) => {
    const rubric = String(t.majorInput?.content || t.question?.content?.command || '').trim();
    if (!rubric) return false;
    const kw = historyFilter.value.trim().toLowerCase();
    if (!kw) return true;
    const hay = `${t.exam.subject} ${t.question.type} ${t.exam.exam} ${t.exam.q_index} ${rubric}`.toLowerCase();
    return hay.includes(kw);
  });

  return (
    <div>
      <h4>题目设置</h4>
      <p class="muted">评分质量主要取决于参考答案和评分细则，写得越具体越准（支持粘贴或拖拽图片识图）。</p>

      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/*"
        style="display:none"
        onChange={(ev) => {
          const file = (ev.target as HTMLInputElement).files?.[0];
          if (file) void runOcrForField(fileTargetRef.current, file);
        }}
      />

      {assistMsg.value && <div class={`msg ${assistMsg.value.kind}`}>{assistMsg.value.text}</div>}

      {pendingReplace.value && (
        <div class="msg warn confirm">
          <b>当前「{FIELD_LABELS[pendingReplace.value.field]}」已有内容，是否覆盖？</b>
          <pre class="help-pre">{pendingReplace.value.text.slice(0, 240)}{pendingReplace.value.text.length > 240 ? '…' : ''}</pre>
          <div class="foot confirm-actions">
            <button
              type="button"
              class="btn primary grow"
              onClick={() => {
                const p = pendingReplace.value!;
                form.set(p.field, p.text);
                pendingReplace.value = null;
                assistMsg.value = { kind: 'ok', text: `已覆盖填入「${FIELD_LABELS[p.field]}」` };
                rerender();
              }}
            >
              确认覆盖
            </button>
            <button
              type="button"
              class="btn"
              onClick={() => {
                const p = pendingReplace.value!;
                form.set(p.field, `${form.values[p.field].trimEnd()}\n${p.text}`);
                pendingReplace.value = null;
                assistMsg.value = { kind: 'ok', text: `已追加到「${FIELD_LABELS[p.field]}」` };
                rerender();
              }}
            >
              追加末尾
            </button>
            <button type="button" class="btn" onClick={() => { pendingReplace.value = null; }}>取消</button>
          </div>
        </div>
      )}

      {diffModal.value && (
        <div class="subcard diff-card">
          <div class="ocr-head">
            <b>智能优化对比（双栏均可直接编辑）</b>
            <button type="button" class="link" onClick={() => { diffModal.value = null; }}>关闭</button>
          </div>
          <div class="diff-cols">
            <div class="field">
              <label>你的原版细则</label>
              <textarea
                value={diffModal.value.original}
                onInput={(ev) => {
                  diffModal.value = { ...diffModal.value!, original: (ev.target as HTMLTextAreaElement).value };
                }}
              />
            </div>
            <div class="field">
              <label>AI 优化版本</label>
              <textarea
                value={diffModal.value.optimized}
                onInput={(ev) => {
                  diffModal.value = { ...diffModal.value!, optimized: (ev.target as HTMLTextAreaElement).value };
                }}
              />
            </div>
          </div>
          <div class="foot">
            <button
              type="button"
              class="btn primary grow"
              onClick={() => {
                form.set('rubric', diffModal.value!.optimized);
                diffModal.value = null;
                assistMsg.value = { kind: 'ok', text: '已应用 AI 优化版本' };
                rerender();
              }}
            >
              采用 AI 优化版本
            </button>
            <button
              type="button"
              class="btn"
              onClick={() => {
                form.set('rubric', diffModal.value!.original);
                diffModal.value = null;
                rerender();
              }}
            >
              保留原版
            </button>
          </div>
        </div>
      )}

      {checkWarning.value && (
        <div class="msg warn confirm">
          <b>内容核查提醒</b>
          <p>
            您输入的【{checkWarning.value.fieldName}】可能不符合「{f.questionType || f.subject}」的填写要求：
            {checkWarning.value.reason}
          </p>
          {checkWarning.value.suggestion && <p class="muted">建议：{checkWarning.value.suggestion}</p>}
          <div class="foot confirm-actions">
            <button type="button" class="btn primary grow" onClick={() => { checkWarning.value = null; }}>返回修改</button>
            <button type="button" class="btn" onClick={() => void doSaveNow()}>仍要提交</button>
          </div>
        </div>
      )}

      <div class="row">
        <div>{field('eg-exam', '考试名称',
          <input id="eg-exam" value={f.exam} required maxLength={200}
            onInput={(ev) => { form.set('exam', (ev.target as HTMLInputElement).value); rerender(); }} />,
          e.exam,
        )}</div>
        <div>{field('eg-qno', '题号',
          <input id="eg-qno" value={f.q_index} required maxLength={100}
            onInput={(ev) => { form.set('q_index', (ev.target as HTMLInputElement).value); rerender(); }} />,
          e.q_index,
        )}</div>
      </div>

      <div class="row">
        <div>{field('eg-subject', '学科',
          <select id="eg-subject" value={f.subject}
            onChange={(ev) => { form.set('subject', (ev.target as HTMLSelectElement).value); rerender(); }}>
            {subjects.value.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>,
        )}</div>
        <div>{field('eg-max', '满分',
          <input id="eg-max" type="number" min={0.5} max={200} step={0.5} value={f.score} required
            onInput={(ev) => { form.set('score', (ev.target as HTMLInputElement).value); rerender(); }} />,
          e.score,
        )}</div>
        <div>{field('eg-step', '步长',
          <select id="eg-step" value={f.scoreStep}
            onChange={(ev) => { form.set('scoreStep', (ev.target as HTMLSelectElement).value); rerender(); }}>
            {[1, 0.5, 2, 5].map((x) => <option key={x} value={x}>{x} 分</option>)}
          </select>,
        )}</div>
      </div>

      {field('eg-qtype', '题型（可选）',
        <div>
          <input id="eg-qtype" value={f.questionType} maxLength={50}
            placeholder="如：阅读理解 / 语文作文 / 英语作文 / 古诗文翻译"
            onInput={(ev) => { form.set('questionType', (ev.target as HTMLInputElement).value); rerender(); }} />
          <div class="preset-chips">
            {subjectPresets.map((p) => (
              <button
                key={p.type}
                type="button"
                class={`chip${f.questionType === p.type ? ' on' : ''}`}
                onClick={() => { form.set('questionType', p.type); rerender(); }}
              >
                {p.type}
              </button>
            ))}
          </div>
        </div>,
      )}

      <EssayRuleEditor form={form} rerender={rerender} />

      {renderSmartTextarea('title', 'eg-qtext', '题干', '题干（可选，支持直接 Ctrl+V 粘贴或拖拽题目截图）')}

      {renderSmartTextarea('reference', 'eg-ref', '参考答案', '参考答案（支持粘贴/拖拽答案图片识图）')}

      {renderSmartTextarea(
        'rubric',
        'eg-rubric',
        majorKey === 'title' ? '评分细则（同步题干）' : majorKey === 'reference' ? '评分细则（同步参考答案）' : '评分细则',
        '评分细则，例如：答出"思念外婆"得 2 分……（支持识图、AI 优化或选用历史细则）',
        e.rubric,
        <>
          <button
            type="button"
            class="link"
            disabled={optimizing.value}
            onClick={() => void onOptimizeRubric()}
          >
            {optimizing.value ? '优化中…' : '智能优化'}
          </button>
          <button
            type="button"
            class="link"
            onClick={() => void toggleHistory()}
          >
            {historyOpen.value ? '收起历史' : '历史细则'}
          </button>
        </>,
      )}

      {historyOpen.value && (
        <div class="subcard history-drawer">
          <div class="ocr-head">
            <b>历史细则</b>
            <button type="button" class="link" onClick={() => { historyOpen.value = false; }}>关闭</button>
          </div>
          <input
            type="text"
            placeholder="按学科、题型或关键词筛选…"
            value={historyFilter.value}
            onInput={(ev) => { historyFilter.value = (ev.target as HTMLInputElement).value; }}
          />
          {historyLoading.value ? (
            <p class="muted">加载中…</p>
          ) : filteredHistory.length === 0 ? (
            <p class="muted">暂无可复用的历史评分细则</p>
          ) : (
            <ul class="history-list">
              {filteredHistory.slice(0, 12).map((t) => {
                const text = String(t.majorInput?.content || t.question?.content?.command || '').trim();
                return (
                  <li key={t.taskId} class="history-item">
                    <div class="history-meta">
                      <b>{t.exam.subject}{t.question.type ? ` · ${t.question.type}` : ''}</b>
                      <span class="muted">{t.exam.exam} #{t.exam.q_index}</span>
                    </div>
                    <p class="muted history-preview">{text.slice(0, 80)}{text.length > 80 ? '…' : ''}</p>
                    <button
                      type="button"
                      class="link"
                      onClick={() => {
                        historyOpen.value = false;
                        applyTextToField('rubric', text, '历史细则');
                      }}
                    >
                      一键填入
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {form.submitError && <div class="msg error">{form.submitError}</div>}

      <div class="foot">
        <button class="btn primary grow" disabled={checking.value} onClick={() => void onSave()}>
          {checking.value ? '核查中…' : '保存并开始'}
        </button>
        <button class="btn" disabled={checking.value} onClick={() => startAdapt()}>重新适配</button>
        {existingTask && (
          <button class="btn" disabled={checking.value} onClick={() => { state.value = { view: 'ready', task: existingTask }; }}>返回</button>
        )}
      </div>
    </div>
  );
}

