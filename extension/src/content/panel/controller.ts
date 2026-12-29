/**
 * Panel controller: 评分、提交、自动连续阅卷的异步流程。
 *
 * 只操作 store 信号，不直接改 DOM；组件只需读信号和调这里的函数。
 */
import type { AdapterConfig, PicStitch } from '../../shared/adapter-config';
import type { CorrectionPayload, FlagsResult, GradingInfo, TaskImageOptions, TaskInfo } from '../../shared/protocol';
import { BgError, bg } from '../../shared/protocol';
import { signal } from '@preact/signals';
import { AdapterError, confirmUnchanged, fingerprint, fingerprintParts, isTransientFingerprint, readPaperInfo, readScore, rejectText, scoreInputCount, setScore, submit, typeScore, verifyScore, waitForNext, waitForNextOrReject } from '../adapter';
import { captureAnswer } from '../capture';
import { normalizeCropRect } from '../image-ops';
import { buildProposalPicConfig, clearLayoutOverlay, detectPageLayoutWithAI, scanLayoutCandidates } from '../layout-detect';
import {
  autoAttempted, autoConfirmPending, autoPaused, batchCount, clearNotice, committing, compactMode, detectedBoxCount, effectiveMinConfidence, extVersion, flags, judgeCandidate, layoutDetecting, layoutProposal, outdated, lastFingerprint, lastImage, mode, notice,
  ocrKeywords, preset, sessionCount, setNotice, settings, state, subjects, targetCount, targetCountError, targetCountInput, taskAutoEnterKey, taskImageOpts, user,
} from './store';
import { TaskForm } from './forms/task-form';
import type { Mode } from './store';
import { emptyConfig } from '../wizard';

// ---------- 初始化 ----------

export async function init() {
  const s = await bg<import('../../shared/protocol').Settings>({ cmd: 'settings.get' });
  settings.value = s;
  const r = await bg<{ user: import('../../shared/protocol').PublicUser | null }>({ cmd: 'auth.status' }).catch(() => ({ user: null }));
  user.value = r.user;
  if (!user.value) { state.value = { view: 'login' }; return; }
  await refreshFlags();
  await loadAdapter();
}

/**
 * 拉服务端功能开关（background 有 5 分钟缓存；force 时直接请求）。
 * 全自动被管理员关掉时，正在全自动的面板立即回到手动。
 */
export async function refreshFlags(force = false) {
  try {
    const r = await bg<FlagsResult>({ cmd: 'flags.get', refresh: force });
    if (!r?.flags) return;
    flags.value = r.flags;
    extVersion.value = r.version ?? '';
  } catch { return; }
  if (!flags.value.auto_mode && mode.value === 'auto') {
    autoPaused.value = false;
    autoConfirmPending.value = false;
    mode.value = 'manual';
    stopAuto();
    setNotice('warn', '管理员已暂停全自动阅卷，已切回手动');
  }
}

export async function refreshUser() {
  const r = await bg<{ user: import('../../shared/protocol').PublicUser | null }>({ cmd: 'auth.status' }).catch(() => ({ user: null }));
  user.value = r.user;
  if (!user.value) { state.value = { view: 'login' }; return; }
  await refreshFlags(true);
  await loadAdapter();
}

async function loadAdapter() {
  try {
    const r = await bg<{ preset: import('../../shared/protocol').Preset | null }>({ cmd: 'adapter.resolve', host: location.host, path: location.pathname });
    preset.value = r.preset;
  } catch (e) { setNotice('error', errText(e)); }
  try {
    subjects.value = (await bg<{ subjects: string[] }>({ cmd: 'meta.get' })).subjects;
  } catch { /* use defaults */ }
  const cfg = preset.value?.config ?? null;
  if (cfg) {
    await lookupTask(cfg);
  } else {
    state.value = { view: 'adapt', draft: emptyConfig() };
  }
}

export async function lookupTask(cfg: AdapterConfig) {
  const info = readPaperInfo(cfg);
  if (info.examTitle && info.questionNo) {
    try {
      const r = await bg<{ task: TaskInfo | null }>({
        cmd: 'task.lookup',
        platformHost: location.host,
        exam: info.examTitle,
        q_index: info.questionNo,
      });
      if (r.task) {
        const key = taskAutoEnterKey(location.host, r.task);
        const remembered = settings.value?.autoEnterTasks?.includes(key) ?? false;
        if (remembered) {
          applyTaskContext(r.task);
          state.value = { view: 'ready', task: r.task };
          setNotice('info', '已根据上次配置自动进入阅卷，如需修改请点「题目设置」');
        } else {
          state.value = { view: 'confirm-task', task: r.task };
        }
        return;
      }
    } catch { /* fall through to task form */ }
  }
  const info2 = readPaperInfo(cfg);
  state.value = { view: 'task', form: new TaskForm(null, { examTitle: info2.examTitle, questionNo: info2.questionNo, maxScore: info2.maxScore }), existingTask: null };
}

function applyTaskContext(task: TaskInfo) {
  ocrKeywords.value = typeof task.question?.content?.keywords === 'string' ? task.question.content.keywords : '';
  batchCount.value = 0;
  const key = taskAutoEnterKey(location.host, task);
  const saved = settings.value?.taskImageOpts?.[key];
  taskImageOpts.value = saved ? { ...saved } : {};
  refreshBoxCount();
}

export function refreshBoxCount(): number {
  const cfg = preset.value?.config;
  const n = cfg ? scoreInputCount(cfg) : 1;
  detectedBoxCount.value = Math.max(1, n);
  return detectedBoxCount.value;
}

/** 一页多题时返回当前目标给分框索引（0-based）；显式配置了越界索引时原样透传以便 inputTarget 明确报错，绝不静默回退错写到第 1 框 */
function activeBoxIndex(cfg: AdapterConfig): number | undefined {
  const count = scoreInputCount(cfg);
  detectedBoxCount.value = Math.max(1, count);
  const idx = taskImageOpts.value.boxIndex;
  if (typeof idx === 'number' && Number.isInteger(idx) && idx >= 0) {
    if (count > 1 || idx > 0) return idx;
  }
  return count > 1 ? 0 : undefined;
}

export async function updateTaskImageOpts(task: TaskInfo, patch: Partial<TaskImageOptions>) {
  const next: TaskImageOptions = { ...taskImageOpts.value, ...patch };
  if ('crop' in patch) {
    const clean = normalizeCropRect(patch.crop);
    if (clean) next.crop = clean;
    else delete next.crop;
  }
  const defaultStitch = preset.value?.config?.pics?.stitch === 'horizontal' ? 'horizontal' : 'vertical';
  if (!next.stitch || next.stitch === defaultStitch) delete next.stitch;
  if (typeof next.boxIndex !== 'number' || !Number.isInteger(next.boxIndex) || next.boxIndex < 0) delete next.boxIndex;

  taskImageOpts.value = next;
  lastFingerprint.value = '';
  const key = taskAutoEnterKey(location.host, task);
  const map = { ...(settings.value?.taskImageOpts ?? {}) };
  if (Object.keys(next).length > 0) map[key] = next;
  else delete map[key];
  try {
    settings.value = await bg<import('../../shared/protocol').Settings>({
      cmd: 'settings.set',
      settings: { taskImageOpts: map },
    });
  } catch { /* non-blocking */ }
}

export function openCropPreview(task: TaskInfo) {
  clearNotice();
  state.value = { view: 'crop-preview', task };
}

// ---------- AI 整页答卷布局识别 + 用户确认 ----------

let layoutDetectGen = 0;
let pendingResizeRedetect = false;

export async function triggerAiLayoutDetect(opts: {
  source: 'manual' | 'resize';
  target: 'adapt' | 'preset';
  draft?: AdapterConfig;
  onApplied?: () => void;
}) {
  if (layoutDetecting.value) {
    if (opts.source === 'resize') pendingResizeRedetect = true;
    return;
  }
  const gen = ++layoutDetectGen;
  pendingResizeRedetect = false;
  layoutDetecting.value = true;
  if (opts.source === 'manual') {
    setNotice('info', '正在扫描页面并请 AI 分析答卷区域与拼接方式…');
  }
  try {
    const proposal = await detectPageLayoutWithAI();
    // 若识别期间再次发生了窗口缩放或有更新一轮请求，丢弃过期提案，交由 finally 触发最新一轮补扫
    if (gen !== layoutDetectGen || pendingResizeRedetect) return;
    layoutProposal.value = {
      proposal,
      source: opts.source,
      target: opts.target,
      draft: opts.draft,
      onApplied: opts.onApplied,
    };
    if (opts.source === 'manual') clearNotice();
  } catch (e) {
    if (gen !== layoutDetectGen || pendingResizeRedetect) return;
    if (opts.source === 'manual') {
      setNotice('error', `AI 识别答卷区域失败：${errText(e)}`);
    } else {
      setNotice('warn', `窗口缩放后 AI 重识别失败：${errText(e)}（可随时手动点「AI 识别区域」重试）`);
    }
  } finally {
    layoutDetecting.value = false;
    if (pendingResizeRedetect) {
      pendingResizeRedetect = false;
      maybeRedetectOnResize();
    }
  }
}

export async function confirmLayoutProposal(stitchOverride?: PicStitch) {
  const pending = layoutProposal.value;
  if (!pending) return;

  // 若是适配向导发起的提案但用户已离开向导或切换了草稿，直接丢弃，不影响当前视图与进行中的判题
  if (pending.target === 'adapt') {
    const curState = state.value;
    if (curState.view !== 'adapt' || curState.draft !== pending.draft) {
      dismissLayoutProposal();
      setNotice('info', '已离开适配向导，旧的布局提案已自动取消');
      return;
    }
    const { picConfig } = buildProposalPicConfig(pending.proposal.plan, pending.proposal.candidates, stitchOverride);
    layoutProposal.value = null;
    clearLayoutOverlay();
    pending.draft.pics = picConfig;
    pending.onApplied?.();
    setNotice('ok', `已确认使用 AI 识别的答卷区域（${picConfig.type}${picConfig.multiple ? ` · ${picConfig.stitch === 'horizontal' ? '左右拼接' : picConfig.stitch === 'overlay' ? '重叠合成' : '上下拼接'}` : ''}）`);
    return;
  }

  if (committing.value) {
    setNotice('warn', '正在提交当前分数，请稍候再确认新的答卷区域');
    return;
  }
  if (isAuto.value) stopAuto();
  // 在任何 await 之前同步作废进行中的判题、旧结果页与旧切题预览，防止旧分数或旧裁剪框被提交
  judgeGeneration++;

  const { proposal } = pending;
  const { picConfig } = buildProposalPicConfig(proposal.plan, proposal.candidates, stitchOverride);

  layoutProposal.value = null;
  clearLayoutOverlay();
  lastFingerprint.value = '';
  lastImage.value = '';
  autoAttempted.value = '';

  const s = state.value;
  const activeTask = s.view === 'ready' || s.view === 'result' || s.view === 'judging' || s.view === 'crop-preview' ? s.task : null;
  if (s.view === 'result' || s.view === 'judging' || s.view === 'crop-preview') {
    state.value = { view: 'ready', task: s.task };
  }
  const hadStaleTaskOpts = Boolean(activeTask && (taskImageOpts.value.crop || taskImageOpts.value.stitch));
  let cleanedOptsSnapshot: TaskImageOptions | null = null;
  if (hadStaleTaskOpts) {
    cleanedOptsSnapshot = { ...taskImageOpts.value };
    delete cleanedOptsSnapshot.crop;
    delete cleanedOptsSnapshot.stitch;
    taskImageOpts.value = cleanedOptsSnapshot;
  }

  // 在等待 preset 保存前同步发起清理后的任务选项快照持久化，避免保存返回后覆盖用户新设置或清空新指纹
  const persistCleanedOpts = activeTask && cleanedOptsSnapshot
    ? (async () => {
        const key = taskAutoEnterKey(location.host, activeTask);
        const map = { ...(settings.value?.taskImageOpts ?? {}) };
        if (Object.keys(cleanedOptsSnapshot).length > 0) map[key] = cleanedOptsSnapshot;
        else delete map[key];
        try {
          settings.value = await bg<import('../../shared/protocol').Settings>({
            cmd: 'settings.set',
            settings: { taskImageOpts: map },
          });
        } catch { /* non-blocking */ }
      })()
    : null;

  const cur = preset.value;
  if (cur) {
    const nextConfig: AdapterConfig = { ...cur.config, pics: picConfig };
    preset.value = { ...cur, config: nextConfig };
    // 尝试将确认后的布局持久化到当前预设；若用户对公共预设无写权限，仍保留本次会话内存生效
    try {
      const saved = await bg<import('../../shared/protocol').Preset>({
        cmd: 'adapter.save',
        name: cur.name,
        hostPattern: cur.hostPattern,
        pathPattern: cur.pathPattern,
        config: nextConfig,
      });
      preset.value = saved;
    } catch { /* non-blocking: session config already updated */ }
  }

  if (persistCleanedOpts) await persistCleanedOpts;

  pending.onApplied?.();
  setNotice('ok', '已确认更新答卷区域，请按新区域重新判题');
}

export function dismissLayoutProposal() {
  layoutDetectGen++;
  pendingResizeRedetect = false;
  layoutProposal.value = null;
  clearLayoutOverlay();
}

/** 窗口大小变化（resize 防抖）后按需触发整页 AI 重扫并弹出确认卡片 */
export function maybeRedetectOnResize() {
  if (!user.value || isAuto.value || committing.value) return;
  const s = state.value;
  if (s.view !== 'ready' && s.view !== 'adapt' && s.view !== 'crop-preview' && s.view !== 'result') return;

  const pics = s.view === 'adapt' ? s.draft.pics : preset.value?.config?.pics;
  if (!pics || !pics.selectors.length) return;

  const shouldScan =
    Boolean(pics.autoDetectOnResize) ||
    pics.type === 'region' ||
    (pics.type === 'canvas' && scanLayoutCandidates().filter((c) => c.tag === 'canvas').length > 1);
  if (!shouldScan) return;

  if (layoutDetecting.value) {
    pendingResizeRedetect = true;
    return;
  }

  void triggerAiLayoutDetect({
    source: 'resize',
    target: s.view === 'adapt' ? 'adapt' : 'preset',
    draft: s.view === 'adapt' ? s.draft : undefined,
  });
}

export function closeCropPreview(task: TaskInfo) {
  clearNotice();
  state.value = { view: 'ready', task };
}

export async function enterTaskDirectly(task: TaskInfo, remember: boolean) {
  applyTaskContext(task);
  if (remember) {
    const key = taskAutoEnterKey(location.host, task);
    const prev = settings.value?.autoEnterTasks ?? [];
    if (!prev.includes(key)) {
      const next = [...prev, key].slice(-100);
      try {
        settings.value = await bg<import('../../shared/protocol').Settings>({ cmd: 'settings.set', settings: { autoEnterTasks: next } });
      } catch { /* non-blocking */ }
    }
  }
  clearNotice();
  state.value = { view: 'ready', task };
}

// ---------- 适配向导 ----------

export function startAdapt() {
  const existing = preset.value?.config ?? null;
  clearNotice();
  state.value = { view: 'adapt', draft: existing ? structuredClone(existing) : emptyConfig() };
}

async function recordRecentTitles(exam?: string, qNo?: string, lastDraft?: AdapterConfig) {
  const cur = settings.value;
  const patch: Partial<import('../../shared/protocol').Settings> = {};
  const e = exam?.trim();
  const q = qNo?.trim();
  if (e) {
    patch.recentExamTitles = [e, ...(cur?.recentExamTitles ?? []).filter((x) => x !== e)].slice(0, 10);
  }
  if (q) {
    patch.recentQuestionNos = [q, ...(cur?.recentQuestionNos ?? []).filter((x) => x !== q)].slice(0, 10);
  }
  if (lastDraft) {
    patch.lastAdaptDraft = structuredClone(lastDraft);
  }
  if (Object.keys(patch).length === 0) return;
  try {
    settings.value = await bg<import('../../shared/protocol').Settings>({ cmd: 'settings.set', settings: patch });
  } catch { /* non-blocking */ }
}

export async function saveDraft(draft: AdapterConfig) {
  if (draft.examTitle.fixed !== undefined) draft.examTitle.fixed = draft.examTitle.fixed.trim() || undefined;
  if (draft.questionNo.fixed !== undefined) draft.questionNo.fixed = draft.questionNo.fixed.trim() || undefined;
  try {
    const p = await bg<import('../../shared/protocol').Preset>({
      cmd: 'adapter.save',
      name: `${document.title.slice(0, 40) || location.host}`,
      hostPattern: location.hostname,
      pathPattern: '',
      config: draft,
    });
    preset.value = p;
    void recordRecentTitles(draft.examTitle.fixed, draft.questionNo.fixed, draft);
    setNotice('ok', '适配已保存，下次打开这个平台会自动使用');
    await lookupTask(p.config);
  } catch (e) { setNotice('error', errText(e)); }
}

// ---------- 题目设置 ----------

export function openTaskForm(existingTask: TaskInfo | null) {
  const cfg = preset.value?.config;
  const info = cfg ? readPaperInfo(cfg) : { examTitle: '', questionNo: '', maxScore: null };
  state.value = { view: 'task', form: new TaskForm(existingTask, info), existingTask };
  clearNotice();
}

export async function saveTask(form: TaskForm) {
  if (!form.validate()) return; // errors written into form
  form.submitError = null;
  try {
    const task = await bg<TaskInfo>({ cmd: 'task.upsert', task: form.toTaskInput(location.host) });
    form.commit(task);
    applyTaskContext(task);
    void recordRecentTitles(task.exam.exam, task.exam.q_index);
    lastFingerprint.value = '';
    autoAttempted.value = '';
    setNotice('ok', '题目设置已保存');
    state.value = { view: 'ready', task };
  } catch (e) {
    form.submitError = errText(e);
  }
}

// ---------- 评分 ----------

let abortController: AbortController | null = null;
/** Monotonic counter to distinguish concurrent judgeOnce() calls. */
let judgeGeneration = 0;
/** 连续检测到答卷意外变化的次数（防死循环） */
let unexpectedChangeCount = 0;

export async function regradeCurrent(hadManualEdit: boolean): Promise<GradingInfo | null> {
  const r = await judgeOnce(true);
  if (r && hadManualEdit) {
    setNotice('info', '已重阅本卷：刚才手动修改的分数不会提交到平台，也不会参与评分学习');
  }
  return r;
}

export async function judgeOnce(force = false, preCaptured?: string, _changeDepth = 0): Promise<GradingInfo | null> {
  const cur = state.value;
  const task = 'task' in cur ? (cur as { task: TaskInfo }).task : null;
  if (!task) return null;
  const cfg = preset.value?.config;
  if (!cfg) return null;
  // 版本过旧：面板顶部已有常驻的更新提示，这里只是不再发请求（服务端也会拒绝）
  if (outdated.value) return null;

  if (_changeDepth === 0) clearNotice();
  state.value = { view: 'judging', task, auto: isAuto.value };
  const gen = ++judgeGeneration;

  try {
    const info = readPaperInfo(cfg);
    if (info.questionNo && info.questionNo !== task.exam.q_index && !cfg.questionNo.fixed) {
      throw new AdapterError(`页面题号变成了「${info.questionNo}」，与当前任务「${task.exam.q_index}」不一致，请到「题目设置」确认`);
    }
    const image = preCaptured ?? (await captureAnswer(cfg.pics, taskImageOpts.value));
    if (gen !== judgeGeneration) return null; // superseded by a newer request
    lastImage.value = image;
    const fpBefore = fingerprint(cfg);
    lastFingerprint.value = fpBefore;
    const kw = ocrKeywords.value.trim();
    const r = await bg<GradingInfo>({
      cmd: 'judge.run',
      taskId: task.taskId,
      image,
      force,
      ...(kw ? { keywords: kw } : {}),
    });
    if (gen !== judgeGeneration) return null; // superseded while awaiting
    if (state.value.view !== 'judging') return null;
    if (user.value) user.value = { ...user.value, credits: r.balance };

    // 自动/半自动期间，如果等待模型返回的过程中页面答卷已变化，不提交旧结果，自动重阅当前答卷
    if ((mode.value === 'auto' || mode.value === 'semi') && !isTransientFingerprint(fpBefore)) {
      let fpAfter = '';
      try { fpAfter = fingerprint(cfg); } catch { /* ignore */ }
      if (fpAfter && !isTransientFingerprint(fpAfter) && fpAfter !== fpBefore) {
        let newImg: string;
        try { newImg = await captureAnswer(cfg.pics, taskImageOpts.value); } catch {
          if (gen !== judgeGeneration || state.value.view !== 'judging') return null;
          compactMode.value = false;
          setNotice('error', '阅卷页面答卷已变化，且获取当前答卷图片失败，请确认页面后重试');
          state.value = { view: 'ready', task };
          return null;
        }
        if (gen !== judgeGeneration || state.value.view !== 'judging') return null;
        if (newImg !== image) {
          unexpectedChangeCount += 1;
          if (_changeDepth >= 2 || unexpectedChangeCount >= 3) {
            unexpectedChangeCount = 0;
            compactMode.value = false;
            isAuto.value = false;
            autoPaused.value = mode.value === 'auto';
            setNotice('warn', '阅卷页面答卷多次发生变化，已暂停。自动阅卷过程中请勿手动回评或点击下一份');
            state.value = { view: 'ready', task };
            return null;
          }
          setNotice('warn', '检测到阅卷页面答卷已变化，上一份 AI 评分未提交，正在重新阅当前答卷');
          return judgeOnce(false, newImg, _changeDepth + 1);
        }
      }
    }
    unexpectedChangeCount = 0;
    state.value = { view: 'result', task, result: r };
    return r;
  } catch (e) {
    if (gen !== judgeGeneration) return null; // superseded
    compactMode.value = false;
    // 服务端说版本过旧：重新拉开关，面板会显示更新提示
    if (e instanceof BgError && e.status === 426) void refreshFlags(true);
    setNotice('error', errText(e), isOutOfCredits(e) ? { label: '去兑换', path: '/credits' } : undefined);
    state.value = { view: 'ready', task };
    return null;
  }
}

/**
 * cancel：全自动循环传入自己的 AbortSignal。老师切走模式/停止后，
 * 在每一步写分、确认、提交之前检查它，不再继续对平台产生副作用。
 */
export async function commitScore(
  score: number,
  andNext: boolean,
  autoSubmitted: boolean,
  cancel?: AbortSignal,
  correction?: CorrectionPayload,
): Promise<boolean> {
  if (committing.value) return false; // 同一时间只允许一次写分/提交，防止重复提交
  committing.value = true;
  try { return await commitScoreInner(score, andNext, autoSubmitted, cancel, correction); } finally { committing.value = false; }
}

async function commitScoreInner(
  score: number,
  andNext: boolean,
  autoSubmitted: boolean,
  cancel?: AbortSignal,
  correction?: CorrectionPayload,
): Promise<boolean> {
  const cur = state.value;
  if (cur.view !== 'result') return false;
  const { task, result: r } = cur;
  const cfg = preset.value?.config;
  if (!cfg) return false;

  try {
    if (isTransientFingerprint(lastFingerprint.value)) {
      console.warn('[EasyGrader] 答卷指纹处于过渡状态，跳过写分前校验', lastFingerprint.value);
    } else {
      const now = await confirmUnchanged(cfg, lastFingerprint.value);
      if (cancel?.aborted) return false;
      if (now !== null) {
        let image: string;
        try { image = await captureAnswer(cfg.pics, taskImageOpts.value); } catch {
          if (cancel?.aborted) return false;
          throw new AdapterError('页面上的答卷已经变了，本次评分作废，请重新获取建议分');
        }
        if (image === lastImage.value) {
          console.warn('[EasyGrader] 指纹变化但图片一致，按原评分写入', { expected: lastFingerprint.value, now });
        } else {
          console.warn('[EasyGrader] 答卷已变化，自动重新评分', { expected: lastFingerprint.value, now });
          // 已被停止：不要再发起一次扣费的重新评分
          if (cancel?.aborted) return false;
          const again = await judgeOnce(false, image);
          if (again) setNotice('warn', '页面上的答卷已变化，已自动重新评分，请核对分数后再写入');
          return false;
        }
      }
    }
    if (cancel?.aborted) return false;
    // 写之前记下当前这一份答卷的指纹：平台可能把写分当成「保存并切下一题」，
    // 那样页面已经翻页，读回校验会读到下一题的空白输入框
    const pageBefore = fingerprintParts(cfg);
    /**
     * 页面是不是真的换到下一份了：只认「稳定且不是过渡状态」的变化。
     * 图片还在加载（#loading）、图片被临时清空、画布重绘都可能是错觉，不能当成已提交。
     */
    const pageMoved = async (timeoutMs = 800) => {
      if (pageBefore.length === 0) return false;
      const before = pageBefore.join('|');
      const deadline = Date.now() + timeoutMs;
      let candidate = '';
      let since = 0;
      while (Date.now() < deadline) {
        const now = fingerprintParts(cfg);
        const joined = now.join('|');
        const transient = now.length === 0 || now.some((p) => !p || p.includes('#loading'));
        if (transient || joined === before) {
          candidate = '';
          since = 0;
        } else if (joined !== candidate) {
          candidate = joined;
          since = Date.now();
        } else if (Date.now() - since >= 250) {
          return true; // 连续 250ms 都是同一张新图，才算翻页
        }
        await new Promise<void>((res) => setTimeout(res, 100));
      }
      return false;
    };

    const boxIndex = activeBoxIndex(cfg);
    setScore(cfg, score, r.maxScore, { boxIndex });
    await new Promise<void>((res) => setTimeout(res, 120));
    if (cancel?.aborted) return false;
    if (!(await verifyScore(cfg, score, 1200, boxIndex))) {
      if (await pageMoved()) {
        console.warn('[EasyGrader] 写分后页面已翻页，按平台自动提交处理', { want: fmt(score) });
      } else {
        // 平台的受控输入框可能把我们写的值改掉/格式化，先换成更接近真实键盘的写法再试一次
        const read = readScore(cfg, boxIndex);
        console.warn('[EasyGrader] 写分后读回不一致，改用键盘输入重试', { want: fmt(score), read });
        await typeScore(cfg, score, boxIndex);
        if (!(await verifyScore(cfg, score, 1500, boxIndex)) && !(await pageMoved())) {
          throw new AdapterError(
            `分数写入后读回不一致：写入 ${fmt(score)}，平台的输入框里是「${readScore(cfg, boxIndex) ?? '空'}」。` +
              '可能是平台按自己的步长/上限改了分数，或者拒绝了这次输入，请手动确认',
          );
        }
      }
    }
    if (cancel?.aborted) return false;

    // confirm: await and surface recoverable failure (platform score already written)
    try {
      await bg({
        cmd: 'record.confirm',
        gradingId: r.gradingId,
        modifiedScore: score,
        isAuto: autoSubmitted,
        ...(correction?.correctionReason ? { correctionReason: correction.correctionReason } : {}),
        ...(correction?.correctionNote ? { correctionNote: correction.correctionNote } : {}),
        ...(correction?.finalPoints?.length ? { finalPoints: correction.finalPoints } : {}),
      });
    } catch (e) {
      console.warn('[EasyGrader] record.confirm failed:', e);
      // 全自动：服务端没确认（被开关拒绝、版本过旧、登录失效、超时、服务端错误），一律不提交。
      // 分数已写进输入框但还没提交，停在结果页交给老师
      if (autoSubmitted) {
        if (cancel?.aborted) return false;
        stopAuto();
        autoPaused.value = false;
        mode.value = 'manual';
        if (e instanceof BgError && (e.status === 403 || e.status === 426)) void refreshFlags(true);
        setNotice('error', `服务端没有确认这次全自动提交：${errText(e)}。分数已填入但未提交，请核对后手动提交`);
        state.value = { view: 'result', task, result: r };
        return false;
      }
      setNotice('warn', `分数已写入平台，但服务端记录确认失败：${errText(e)}。评分历史可能不一致，请联系管理员。`);
      state.value = { view: 'ready', task };
      return false;
    }

    if (cancel?.aborted) return false;
    if (!andNext) {
      setNotice('ok', `已写入 ${fmt(score)} 分，请在平台上检查后手动提交`);
      state.value = { view: 'ready', task };
      return true;
    }
    // 仅在写分+确认期间页面已经出现变化或过渡态时，才短暂等待确认是否已自动翻页；
    // 绝大多数普通平台写分不会自动翻页，避免每次无条件空等 400ms
    const currentParts = fingerprintParts(cfg);
    const maybeAutoTurned = pageBefore.length > 0 && currentParts.join('|') !== pageBefore.join('|');
    const moved = maybeAutoTurned ? await pageMoved(400) : false;
    if (cancel?.aborted) return false;
    const triggerSemiNext = () => {
      if (mode.value !== 'semi' || isAuto.value) return;
      try {
        const nextFp = fingerprint(cfg);
        if (!isTransientFingerprint(nextFp) && nextFp !== lastFingerprint.value) {
          judgeCandidate.value = null;
          autoAttempted.value = nextFp;
          void judgeOnce();
        }
      } catch { /* ignore */ }
    };
    if (moved) {
      // 写分时平台已经自己提交并翻页了，不要再点一次提交按钮（会提交到下一份答卷上）
      sessionCount.value += 1;
      setNotice('ok', `已写入 ${fmt(score)} 分，平台已自动跳到下一份`);
      state.value = { view: 'ready', task };
      triggerSemiNext();
      return true;
    }
    state.value = { view: 'waiting', task, auto: false };
    const before = pageBefore.length ? pageBefore : fingerprintParts(cfg);
    const rejectBefore = rejectText();
    await submit(cfg);
    const outcome = await waitForNextOrReject(cfg, before, rejectBefore, cancel ?? abortController?.signal);
    if (cancel?.aborted) return false;
    let changed = outcome.kind === 'next';
    if (outcome.kind === 'rejected') {
      console.warn(`[EasyGrader] 平台拒绝提交：${outcome.text}，改用键盘输入重写`);
      setNotice('warn', `平台提示「${outcome.text}」，正在重写分数…`);
      await typeScore(cfg, score, boxIndex);
      await new Promise<void>((res) => setTimeout(res, 150));
      if (!(await verifyScore(cfg, score, 1500, boxIndex))) {
        throw new AdapterError(
          `分数写入后读回不一致：写入 ${fmt(score)}，平台的输入框里是「${readScore(cfg, boxIndex) ?? '空'}」。` +
            '可能是平台按自己的步长/上限改了分数，或者拒绝了这次输入，请手动确认',
        );
      }
      if (cancel?.aborted) return false;
      await submit(cfg);
      changed = await waitForNext(cfg, before, cancel ?? abortController?.signal);
      if (cancel?.aborted) return false;
    }
    sessionCount.value += 1;
    if (!changed) {
      stopAuto();
      const stillRejected = rejectText();
      if (stillRejected) {
        setNotice('error', `平台提示「${stillRejected}」，这次没有写入成功，请手动给分后继续`);
        state.value = { view: 'result', task, result: r };
        return false;
      }
      setNotice('warn', '提交后答卷没有变化：可能已全部阅完，或平台需要人工操作。');
      state.value = { view: 'ready', task };
      return false;
    }
    setNotice('ok', `已提交 ${fmt(score)} 分，已切换到下一份`);
    state.value = { view: 'ready', task };
    triggerSemiNext();
    return true;
  } catch (e) {
    if (cancel?.aborted) return false; // 已被停止：不再改视图，免得覆盖新的结果
    stopAuto();
    setNotice('error', errText(e));
    state.value = { view: 'result', task, result: r };
    return false;
  }
}

/** 在控制台打开某一页（由 background 换交接码、复用已开的控制台标签页） */
export async function openConsole(path: string) {
  try {
    await bg({ cmd: 'console.open', path });
  } catch (e) {
    setNotice('error', `打开控制台失败：${errText(e)}`);
  }
}

/** 服务端「评分次数不足」的提示：带一个去控制台兑换的按钮 */
const isOutOfCredits = (e: unknown) => e instanceof BgError && e.status === 400 && /次数不足/.test(e.message);

export function outdatedText(): string {
  return `扩展版本过旧（当前 ${extVersion.value}，最低要求 ${flags.value.min_extension_version}），请到 chrome://extensions 更新 Easy Grader 后再阅卷`;
}

// ---------- 自动连续阅卷 ----------

export const isAuto = signal(false);

export function stopAuto(msg?: string) {
  autoStartGen++;
  const was = isAuto.value;
  isAuto.value = false;
  compactMode.value = false;
  abortController?.abort();
  abortController = null;
  // In manual/semi-auto mode, also transition out of judging/waiting
  const cur = state.value;
  const task = 'task' in cur ? (cur as { task: TaskInfo }).task : null;
  if (task && (cur.view === 'judging' || cur.view === 'waiting' || (msg && was))) {
    if (msg) setNotice('info', msg);
    state.value = { view: 'ready', task };
  }
}

/** 暂停全自动：保持 mode='auto' 与 autoPaused=true，方便老师改分后点「确认并继续自动」或「继续自动阅卷」 */
export function pauseAuto() {
  autoStartGen++;
  isAuto.value = false;
  autoPaused.value = true;
  compactMode.value = false;
  abortController?.abort();
  abortController = null;
  const cur = state.value;
  const task = 'task' in cur ? (cur as { task: TaskInfo }).task : null;
  if (task && (cur.view === 'judging' || cur.view === 'waiting')) {
    state.value = { view: 'ready', task };
  }
  setNotice('info', '已暂停自动阅卷，可修改分数或检查答卷后继续');
}

export function setTargetCount(raw: string) {
  targetCountInput.value = raw;
  const trimmed = raw.trim();
  if (!trimmed) {
    targetCount.value = null;
    targetCountError.value = null;
    return;
  }
  const n = Number(trimmed);
  if (Number.isInteger(n) && n > 0 && n <= 10000) {
    targetCount.value = n;
    targetCountError.value = null;
  } else {
    targetCount.value = null;
    targetCountError.value = '请输入 1-10000 的整数';
  }
}

/** 校验目标份数与剩余额度；不通过时展示提示并返回 false */
function checkBatchQuota(): boolean {
  if (targetCountError.value) {
    setNotice('error', targetCountError.value);
    return false;
  }
  const t = targetCount.value;
  if (t !== null && (!Number.isInteger(t) || t <= 0)) {
    setNotice('error', '请输入正确的阅卷数量');
    return false;
  }
  if (t !== null && batchCount.value >= t) {
    batchCount.value = 0; // 上一批次已完成，开启新一轮
  }
  const u = user.value;
  if (!u) return true;
  const remaining = t !== null ? Math.max(1, t - batchCount.value) : 1;
  if (u.credits <= 0) {
    setNotice('error', '阅卷次数已用完，请先兑换额度', { label: '去兑换', path: '/credits' });
    return false;
  }
  if (t !== null && u.credits < remaining) {
    setNotice('error', `本次计划阅卷还需 ${remaining} 次，当前剩余 ${u.credits} 次，额度不足`, { label: '去兑换', path: '/credits' });
    return false;
  }
  return true;
}

/** 本页面已经确认过一次全自动风险提示，之后再开启不再询问 */
let autoConfirmed = false;
/** 开启全自动要先等一次开关刷新；期间切模式/停止/关面板会让这个计数变化，刷新回来后就不再开启 */
let autoStartGen = 0;

/**
 * 切换阅卷模式。任何视图都能调用：
 *   - 离开全自动会停止循环
 *   - 进入全自动第一次需要在面板里确认，确认后才真正切换
 */
export function setMode(next: Mode) {
  autoStartGen++;
  autoConfirmPending.value = false;
  if (next === mode.value) return;
  if (next !== 'auto') {
    const wasAuto = mode.value === 'auto';
    autoPaused.value = false;
    mode.value = next;
    if (wasAuto) stopAuto(isAuto.value ? '已停止自动阅卷' : undefined);
    judgeCandidate.value = null;
    autoAttempted.value = '';
    if (next === 'semi') setNotice('info', '已切到半自动：换到新答卷会自动获取建议分，不会写入或提交');
    else if (!wasAuto) setNotice('info', '已切到手动');
    return;
  }
  if (!flags.value.auto_mode) { setNotice('warn', '全自动阅卷已被管理员暂停'); return; }
  if (!autoConfirmed) { autoConfirmPending.value = true; return; }
  void startAutoChecked();
}

/** 面板内确认开启全自动 */
export function confirmAuto() {
  autoConfirmed = true;
  autoConfirmPending.value = false;
  void startAutoChecked();
}

/** 开启前强制刷新一次开关：管理员刚关掉的话不要再开 */
async function startAutoChecked() {
  const gen = ++autoStartGen;
  await refreshFlags(true);
  if (gen !== autoStartGen) return; // 等待期间老师换了模式、停止了或关了面板
  if (!flags.value.auto_mode) { setNotice('warn', '全自动阅卷已被管理员暂停'); return; }
  startAuto();
}

export function cancelAutoConfirm() {
  autoConfirmPending.value = false;
}

/** 进入全自动：在就绪页直接开始循环；在结果页先让老师处理这一份 */
function startAuto() {
  if (!checkBatchQuota()) return;
  mode.value = 'auto';
  const view = state.value.view;
  if (view !== 'ready') {
    // 评分中/结果页/等待换卷：先把这一份处理完，再由老师点继续
    autoPaused.value = true;
    setNotice('info', '已切到全自动：处理完这一份后点「确认并继续自动」或「继续自动阅卷」');
    return;
  }
  autoPaused.value = false;
  void runAuto();
}

/** 低置信度暂停后：老师确认这一份的分数，提交后继续循环 */
export async function confirmAndContinue(score: number, correction?: CorrectionPayload) {
  // 这次提交有自己的 AbortController：停止/切模式时 stopAuto() 会取消它，
  // 取消后不改视图、不重启循环
  const ctrl = new AbortController();
  abortController = ctrl;
  const ok = await commitScore(score, true, false, ctrl.signal, correction);
  if (abortController === ctrl) abortController = null;
  // 老师停止/切模式/关面板都会把 mode 改掉：这时什么都不做，不覆盖新的选择。
  // ctrl 也可能被 commitScore 内部失败时的 stopAuto() 中止，那属于失败，要走下面的清理。
  if (mode.value !== 'auto') return;
  if (!ok) {
    // 提交失败（错误提示已由 commitScore 给出）：和循环里的失败一样回到手动
    autoPaused.value = false;
    compactMode.value = false;
    mode.value = 'manual';
    return;
  }
  batchCount.value += 1;
  if (targetCount.value !== null && batchCount.value >= targetCount.value) {
    autoPaused.value = false;
    compactMode.value = false;
    mode.value = 'manual';
    setNotice('ok', `本次阅卷任务已完成（共阅 ${batchCount.value} 份）`);
    return;
  }
  autoPaused.value = false;
  void runAuto();
}

/** 全自动已暂停/中断时，从就绪页继续 */
export function resumeAuto() {
  if (mode.value !== 'auto' || isAuto.value || committing.value) return;
  if (!flags.value.auto_mode) { setMode('manual'); return; }
  if (!checkBatchQuota()) return;
  autoPaused.value = false;
  void runAuto();
}

export async function runAuto() {
  if (isAuto.value) return; // 已经有一个循环在跑，不再启动第二个
  if (committing.value) {
    // 上一次（已取消的）提交还没结束：不要再发起评分，否则新结果的提交会被锁拒绝
    setNotice('warn', '上一份还在收尾，请稍后再开始自动阅卷');
    return;
  }
  const s = settings.value;
  if (!s) return;
  const cur = state.value;
  if (cur.view !== 'ready') return;
  if (!checkBatchQuota()) {
    mode.value = 'manual';
    return;
  }
  isAuto.value = true;
  const ctrl = new AbortController();
  abortController = ctrl;
  const signal = ctrl.signal;
  while (isAuto.value && !signal.aborted) {
    if (targetCount.value !== null && batchCount.value >= targetCount.value) {
      compactMode.value = false;
      setNotice('ok', `本次阅卷任务已完成（共阅 ${batchCount.value} 份）`);
      break;
    }
    const started = Date.now();
    // 每份之前看一眼开关（background 有缓存）：管理员暂停全自动后最晚几分钟内停下，
    // 服务端在确认接口上还会再拦一次
    await refreshFlags();
    if (!isAuto.value || signal.aborted || mode.value !== 'auto') break;
    const r = await judgeOnce();
    if (!r || !isAuto.value || signal.aborted) break;
    if (r.confidence < effectiveMinConfidence.value) {
      isAuto.value = false;
      autoPaused.value = true;
      compactMode.value = false;
      setNotice('warn', `置信度 ${Math.round(r.confidence * 100)}% 较低，已暂停。核对分数后点「确认并继续自动」，或切回手动`);
      break;
    }
    const ok = await commitScore(r.score, true, true, signal);
    if (!ok || !isAuto.value || signal.aborted) break;
    batchCount.value += 1;
    if (targetCount.value !== null && batchCount.value >= targetCount.value) {
      compactMode.value = false;
      setNotice('ok', `本次阅卷任务已完成（共阅 ${batchCount.value} 份）`);
      break;
    }
    const wait = s.autoIntervalMs - (Date.now() - started);
    if (wait > 0) await new Promise<void>((res) => setTimeout(res, wait));
  }
  // 只有当前这个循环还是"在跑的那个"时才收尾，避免停止后又开的新循环被误关
  if (abortController === ctrl || abortController === null) {
    isAuto.value = false;
    compactMode.value = false;
    if (abortController === ctrl) abortController = null;
    // 出错、额度不足、阅完等原因中断：回到手动；低置信度暂停则保持全自动等老师确认
    if (mode.value === 'auto' && !autoPaused.value) mode.value = 'manual';
  }
}

/** 轮询检测新答卷（每 200ms 调一次） */
export function maybeAutoJudge() {
  if (mode.value !== 'semi') return;
  const cur = state.value;
  if (cur.view !== 'ready' || isAuto.value) return;
  const cfg = preset.value?.config;
  if (!cfg) return;
  let fp: string;
  try { fp = fingerprint(cfg); } catch { return; }
  if (isTransientFingerprint(fp) || fp === lastFingerprint.value || fp === autoAttempted.value) {
    judgeCandidate.value = null;
    return;
  }
  const now = Date.now();
  if (!judgeCandidate.value || fp !== judgeCandidate.value.fp) {
    judgeCandidate.value = { fp, at: now };
    return;
  }
  if (now - judgeCandidate.value.at < 250) return;
  judgeCandidate.value = null;
  autoAttempted.value = fp;
  void judgeOnce();
}

const fmt = (n: number) => Number.isInteger(n) ? String(n) : n.toFixed(1);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
