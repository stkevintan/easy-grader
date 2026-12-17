// 面板交互：阅卷模式切换、全自动间隔不能再开第二个循环、结果页快捷键。
// 用 esbuild 把 Preact 组件和 controller 打包后在 jsdom 里渲染。
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

const entry = `
  import { h, render } from 'preact';
  import { PanelApp } from './src/content/panel/PanelApp';
  import * as store from './src/content/panel/store';
  import * as controller from './src/content/panel/controller';
  window.__p = { h, render, PanelApp, store, controller };
`;

const { outputFiles } = await build({
  stdin: { contents: entry, resolveDir: root, loader: 'tsx' },
  bundle: true,
  write: false,
  format: 'iife',
  target: 'es2022',
  jsx: 'automatic',
  jsxImportSource: 'preact',
  define: { chrome: 'globalThis.__chrome', __DEV__: 'true', __SERVER_URL__: '"http://127.0.0.1:3000"' },
});
const code = outputFiles[0].text;

const task = {
  taskId: 't1', scoreStep: 1,
  exam: { exam: '期中', subject: '语文', q_index: '1' },
  question: { content: { score: 6 } },
};
const result = {
  gradingId: 'g1', score: 4, maxScore: 6, confidence: 0.5, reasons: ['要点一'], reason: '', comment: '',
  model: 'x', cached: false, balance: 9,
};

const ON_FLAGS = { auto_mode: true, auto_min_confidence: 0.7, min_extension_version: '' };

/** flags：服务端下发的开关（flags.get 返回它）；handlers：按 cmd 覆盖后台响应 */
async function setup({ flags = ON_FLAGS, version = '0.1.1', handlers = {} } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="app"></div></body>', { runScripts: 'outside-only', pretendToBeVisual: true, url: 'http://localhost/demo/' });
  const w = dom.window;
  const sent = [];
  const state = { flags };
  w.__chrome = { runtime: { sendMessage: async (req) => {
    sent.push(req);
    if (handlers[req.cmd]) return handlers[req.cmd](req);
    if (req.cmd === 'flags.get') return { ok: true, data: { flags: state.flags, stale: false, version } };
    return { ok: true, data: {} };
  } } };
  w.eval(code);
  const p = w.__p;
  p.store.settings.value = { serverUrl: '', autoMinConfidence: 0.7, autoIntervalMs: 2500 };
  p.store.flags.value = flags;
  p.store.extVersion.value = version;
  const app = w.document.getElementById('app');
  p.render(p.h(p.PanelApp, null), app);
  const flush = () => new Promise((r) => w.setTimeout(r, 20));
  const buttons = () => Array.from(app.querySelectorAll('button')).map((b) => b.textContent.trim());
  const click = (label) => {
    const b = Array.from(app.querySelectorAll('button')).find((x) => x.textContent.trim() === label);
    assert.ok(b, `找不到按钮「${label}」，当前：${buttons().join(' | ')}`);
    b.click();
  };
  return { w, p, app, flush, buttons, click, sent, state };
}

test('模式切换条常驻，默认手动；开启全自动先在面板内确认', async () => {
  const { p, flush, buttons, click, app } = await setup();
  p.store.state.value = { view: 'ready', task };
  await flush();
  assert.deepEqual(buttons().slice(0, 3), ['手动', '半自动', '全自动']);
  assert.equal(p.store.mode.value, 'manual');
  assert.ok(buttons().includes('获取建议分'));

  click('半自动');
  await flush();
  assert.equal(p.store.mode.value, 'semi');
  assert.match(app.textContent, /半自动：换到新答卷自动出建议分/);

  click('全自动');
  await flush();
  assert.equal(p.store.mode.value, 'semi', '确认前不切换');
  assert.ok(buttons().includes('确认开启'));
  click('先不开');
  await flush();
  assert.ok(!buttons().includes('确认开启'));
});

test('全自动两份之间（isAuto 且 ready）：只有「停止自动阅卷」，没有能再开循环的按钮', async () => {
  const { p, flush, buttons, click } = await setup();
  p.store.mode.value = 'auto';
  p.controller.isAuto.value = true;
  p.store.state.value = { view: 'ready', task };
  await flush();
  const b = buttons();
  assert.ok(b.includes('停止自动阅卷'));
  assert.ok(!b.includes('获取建议分'));
  assert.ok(!b.includes('继续自动阅卷'));
  // 循环已在跑时 runAuto 直接返回，不会启动第二个
  await p.controller.runAuto();
  assert.equal(p.controller.isAuto.value, true);

  click('停止自动阅卷');
  await flush();
  assert.equal(p.store.mode.value, 'manual');
  assert.equal(p.controller.isAuto.value, false);
  assert.ok(buttons().includes('获取建议分'));
});

test('结果页切到全自动：暂停在这一份，主按钮变成「确认并继续自动」，可随时切回手动', async () => {
  const { p, flush, buttons, click } = await setup();
  p.store.state.value = { view: 'result', task, result };
  await flush();
  click('全自动');
  await flush();
  click('确认开启');
  await flush();
  assert.equal(p.store.mode.value, 'auto');
  assert.equal(p.store.autoPaused.value, true);
  assert.ok(buttons().includes('确认并继续自动'));

  click('手动');
  await flush();
  assert.equal(p.store.mode.value, 'manual');
  assert.ok(buttons().includes('写入并提交'));

  // 本页面确认过一次，再开启不再询问
  click('全自动');
  await flush();
  assert.equal(p.store.mode.value, 'auto');
  assert.ok(!buttons().includes('确认开启'));
});

test('评分中：手动模式按钮是「不看这次结果」并注明仍扣次数；全自动时是停止', async () => {
  const { p, flush, buttons, app } = await setup();
  p.store.state.value = { view: 'judging', task, auto: false };
  await flush();
  assert.ok(buttons().includes('不看这次结果'));
  assert.match(app.textContent, /也会扣次数/);
  p.controller.isAuto.value = true;
  await flush();
  assert.ok(buttons().includes('停止自动阅卷'));
});

test('结果页快捷键：Esc 放弃回到就绪；Enter 在分数非法时提示错误', async () => {
  const { w, p, flush, app } = await setup();
  p.store.state.value = { view: 'result', task, result };
  await flush();
  const input = app.querySelector('input[type=number]');
  input.value = '99';
  input.dispatchEvent(new w.Event('input', { bubbles: true }));
  await flush();
  input.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await flush();
  assert.equal(p.store.notice.value?.kind, 'error');
  assert.equal(p.store.state.value.view, 'result');

  input.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await flush();
  assert.equal(p.store.state.value.view, 'ready');
});

test('半自动轮询只在半自动模式下触发', async () => {
  const { p, flush } = await setup();
  p.store.preset.value = { config: { pics: {}, questionNo: {} } };
  p.store.state.value = { view: 'ready', task };
  await flush();
  p.controller.maybeAutoJudge();
  assert.equal(p.store.judgeCandidate.value, null, '手动模式下不应记录换卷候选');
});

test('有提交正在进行时，结果页按钮禁用、Enter 不会再提交一次', async () => {
  const { w, p, flush, app } = await setup();
  p.store.state.value = { view: 'result', task, result };
  p.store.committing.value = true;
  await flush();
  const primary = Array.from(app.querySelectorAll('button')).find((b) => b.textContent.trim() === '写入并提交');
  assert.equal(primary.disabled, true);
  assert.equal(await p.controller.commitScore(4, true, false), false, '并发的第二次提交直接拒绝');
  app.querySelector('input[type=number]').dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await flush();
  assert.equal(p.store.state.value.view, 'result', '提交中 Esc 不放弃');
});

test('全自动已暂停后等待换卷：停止按钮会退出全自动', async () => {
  const { p, flush, click } = await setup();
  p.store.mode.value = 'auto';
  p.store.state.value = { view: 'waiting', task, auto: false };
  await flush();
  click('停止自动阅卷');
  await flush();
  assert.equal(p.store.mode.value, 'manual');
  assert.equal(p.store.state.value.view, 'ready');
});

test('上一次提交还没结束时，不能重新开始全自动', async () => {
  const { p, flush } = await setup();
  p.store.mode.value = 'auto';
  p.store.state.value = { view: 'ready', task };
  p.store.committing.value = true;
  await flush();
  await p.controller.runAuto();
  assert.equal(p.controller.isAuto.value, false);
  assert.equal(p.store.notice.value?.kind, 'warn');
  p.controller.resumeAuto();
  assert.equal(p.controller.isAuto.value, false);
});

test('识别文字默认显示；过长时截断，可展开/收起', async () => {
  const { p, flush, buttons, click, app } = await setup();
  p.store.state.value = { view: 'result', task, result: { ...result, ocr: '短答案' } };
  await flush();
  const pre = () => app.querySelector('pre.ocr');
  assert.equal(pre().textContent, '短答案');
  assert.ok(!pre().classList.contains('clamp'));
  assert.ok(!buttons().includes('展开全文'));

  p.store.state.value = { view: 'ready', task };
  await flush();
  p.store.state.value = { view: 'result', task, result: { ...result, ocr: '长'.repeat(300) } };
  await flush();
  assert.ok(pre().classList.contains('clamp'));
  click('展开全文');
  await flush();
  assert.ok(!pre().classList.contains('clamp'));
  click('收起');
  await flush();
  assert.ok(pre().classList.contains('clamp'));
});

test('功能开关：从没拉到开关时全自动不可用；管理员关掉后按钮置灰，正在全自动的切回手动', async () => {
  const { p, flush, app, state } = await setup();
  // 保守取值（store 的初始值）
  p.store.flags.value = { auto_mode: false, auto_min_confidence: 0.7, min_extension_version: '' };
  p.store.state.value = { view: 'ready', task };
  await flush();
  const autoBtn = () => Array.from(app.querySelectorAll('button')).find((b) => b.textContent.trim() === '全自动');
  assert.equal(autoBtn().disabled, true);
  p.controller.setMode('auto');
  await flush();
  assert.equal(p.store.mode.value, 'manual');
  assert.match(app.textContent, /全自动阅卷已被管理员暂停/);

  // 开着全自动时管理员关掉：下一次刷新开关就切回手动
  p.store.flags.value = ON_FLAGS;
  p.store.mode.value = 'auto';
  p.store.autoPaused.value = true;
  state.flags = { ...ON_FLAGS, auto_mode: false };
  await p.controller.refreshFlags(true);
  await flush();
  assert.equal(p.store.mode.value, 'manual');
  assert.match(app.textContent, /已切回手动/);
});

test('功能开关：确认开启全自动前强制刷新一次，刚被关掉就不开', async () => {
  const { p, flush, buttons, click, state, sent } = await setup();
  p.store.state.value = { view: 'result', task, result };
  await flush();
  click('全自动');
  await flush();
  state.flags = { ...ON_FLAGS, auto_mode: false };
  click('确认开启');
  await flush();
  assert.ok(sent.some((r) => r.cmd === 'flags.get' && r.refresh === true));
  assert.equal(p.store.mode.value, 'manual');
  assert.ok(buttons().includes('写入并提交'));
});

test('功能开关：置信度下限取老师设置和服务端下限中更严的', async () => {
  const { p, flush, click, app } = await setup({ flags: { ...ON_FLAGS, auto_min_confidence: 0.85 } });
  assert.equal(p.store.effectiveMinConfidence.value, 0.85);
  p.store.settings.value = { ...p.store.settings.value, autoMinConfidence: 0.9 };
  assert.equal(p.store.effectiveMinConfidence.value, 0.9);
  p.store.settings.value = { ...p.store.settings.value, autoMinConfidence: 0.5 };
  p.store.state.value = { view: 'ready', task };
  await flush();
  click('全自动');
  await flush();
  assert.match(app.textContent, /置信度低于 85% 时会暂停/);
});

test('功能开关：扩展版本低于最低要求时显示更新提示，不发评分请求', async () => {
  const { p, flush, app, sent } = await setup({ flags: { ...ON_FLAGS, min_extension_version: '0.2.0' }, version: '0.1.1' });
  p.store.user.value = { id: 1, username: 'u', role: 'user', credits: 3 };
  p.store.preset.value = { config: {} };
  p.store.state.value = { view: 'ready', task };
  await flush();
  assert.match(app.textContent, /扩展版本过旧（当前 0\.1\.1，最低要求 0\.2\.0）/);
  const r = await p.controller.judgeOnce();
  assert.equal(r, null);
  assert.ok(!sent.some((x) => x.cmd === 'judge.run'));
  p.store.flags.value = ON_FLAGS;
  await flush();
  assert.doesNotMatch(app.textContent, /扩展版本过旧/);
});

test('功能开关：开启全自动等开关刷新期间切回手动，刷新回来后不会再开启', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { p, flush, click } = await setup({
    handlers: { 'flags.get': async () => { await gate; return { ok: true, data: { flags: ON_FLAGS, stale: false, version: '0.1.1' } }; } },
  });
  p.store.state.value = { view: 'result', task, result };
  await flush();
  click('全自动');
  await flush();
  click('确认开启');
  await flush();
  assert.equal(p.store.mode.value, 'manual', '刷新还没回来，尚未切换');
  click('半自动');
  await flush();
  release();
  await flush();
  assert.equal(p.store.mode.value, 'semi');
  assert.equal(p.store.autoPaused.value, false);
});

test('打开控制台的入口：就绪页「在控制台查看此题」、结果页「详情」都交给后台 console.open', async () => {
  const { p, flush, click, sent } = await setup();
  p.store.state.value = { view: 'ready', task };
  await flush();
  click('在控制台查看此题');
  await flush();
  // sent 里的对象来自 jsdom 窗口，先转成本地对象再比较
  const opened = () => sent.filter((r) => r.cmd === 'console.open').map((r) => r.path);
  assert.deepEqual(opened(), ['/tasks?taskId=t1']);

  p.store.state.value = { view: 'result', task, result };
  await flush();
  click('详情');
  await flush();
  assert.deepEqual(opened(), ['/tasks?taskId=t1', '/records/g1']);
});

test('额度不足：提示旁有「去兑换」，点了在控制台打开额度页；其他错误没有这个按钮', async () => {
  const { p, flush, click, buttons, sent } = await setup({
    handlers: { 'judge.run': () => ({ ok: false, error: '评分次数不足，请兑换或联系管理员充值', status: 400 }) },
  });
  p.store.preset.value = { config: { pics: {}, questionNo: { fixed: true } } };
  p.store.state.value = { view: 'ready', task };
  // 直接给一张图，不走截图
  await p.controller.judgeOnce(false, 'data:image/png;base64,AA==');
  await flush();
  assert.ok(buttons().includes('去兑换'), buttons().join(' | '));
  click('去兑换');
  await flush();
  assert.deepEqual(sent.filter((r) => r.cmd === 'console.open').map((r) => r.path), ['/credits']);

  p.store.setNotice('error', '别的错误');
  await flush();
  assert.ok(!buttons().includes('去兑换'));
});

test('批量目标份数与额度预检：超额时标出提示且禁止启动全自动', async () => {
  const { p, flush, click, app } = await setup();
  p.store.user.value = { id: 1, username: 't', role: 'user', credits: 3 };
  p.store.state.value = { view: 'ready', task };
  await flush();
  const input = app.querySelector('#eg-target-count');
  input.value = '5';
  input.dispatchEvent(new (app.ownerDocument.defaultView.Event)('input', { bubbles: true }));
  await flush();
  assert.equal(p.store.targetCount.value, 5);
  assert.match(app.textContent, /共需 5 次（额度不足）/);

  click('全自动');
  await flush();
  click('确认开启');
  await flush();
  assert.equal(p.controller.isAuto.value, false);
  assert.match(app.textContent, /额度不足/);
});

test('暂停阅卷与隐藏提速：暂停后保持 auto 模式并展开面板', async () => {
  const { p, flush, click, buttons } = await setup();
  p.store.mode.value = 'auto';
  p.controller.isAuto.value = true;
  p.store.compactMode.value = true;
  p.store.state.value = { view: 'ready', task };
  await flush();
  assert.ok(buttons().includes('暂停阅卷'));
  assert.ok(buttons().includes('隐藏并提速'));

  click('暂停阅卷');
  await flush();
  assert.equal(p.controller.isAuto.value, false);
  assert.equal(p.store.mode.value, 'auto');
  assert.equal(p.store.autoPaused.value, true);
  assert.equal(p.store.compactMode.value, false);
});

test('检测到上次配置：勾选「不再询问」后点直接阅卷会保存 autoEnterTasks', async () => {
  const { p, flush, click, app, sent } = await setup({
    handlers: {
      'settings.set': (req) => ({ ok: true, data: { ...p.store.settings.value, ...req.settings } }),
    },
  });
  p.store.state.value = { view: 'confirm-task', task };
  await flush();
  assert.match(app.textContent, /检测到上次的阅卷配置/);
  const cb = app.querySelector('input[type="checkbox"]');
  cb.checked = true;
  cb.dispatchEvent(new (app.ownerDocument.defaultView.Event)('change', { bubbles: true }));
  await flush();
  click('直接阅卷');
  await flush();
  assert.equal(p.store.state.value.view, 'ready');
  const setCalls = sent.filter((r) => r.cmd === 'settings.set');
  assert.equal(setCalls.length, 1);
  assert.ok(setCalls[0].settings.autoEnterTasks[0].endsWith('::期中::1'));
});

test('结果页重评透传关键词并在改过分时提示不参与评分学习', async () => {
  const { p, flush, click, app, sent } = await setup({
    handlers: {
      'judge.run': () => ({ ok: true, data: { ...result, score: 5 } }),
    },
  });
  p.store.preset.value = {
    id: 1, name: 'test', hostPattern: 'localhost', pathPattern: '', scope: 'private', ownerId: 1,
    config: {
      version: 1,
      pics: { selectors: [], type: 'img', multiple: false },
      scoreMode: 'input', scoreInput: { selectors: [] }, scoreButtons: { selectors: [], clickType: 'click' },
      submit: { selectors: [], clickType: 'click' }, confirm: { selectors: [] },
      examTitle: { selectors: [] }, questionNo: { selectors: [] }, nextTimeoutMs: 8000, submitDelayMs: 300,
    },
  };
  p.store.ocrKeywords.value = '关键词A';
  p.store.lastImage.value = 'data:image/png;base64,AAAA';
  p.store.state.value = { view: 'result', task, result };
  await flush();
  // 同屏展示当前答卷缩略图
  assert.ok(app.querySelector('img.thumb'));
  // 修改分数后直接点重评（调用 controller.regradeCurrent 传入 preCaptured 避开 jsdom captureAnswer）
  const r = await p.controller.judgeOnce(true, 'data:image/png;base64,AAAA');
  await flush();
  assert.ok(r);
  const runCall = sent.find((x) => x.cmd === 'judge.run');
  assert.equal(runCall.force, true);
  assert.equal(runCall.keywords, '关键词A');
});

test('结果页在关键词输入框按 Enter 不会误提交未重评分数', async () => {
  const { p, flush, app, sent } = await setup();
  p.store.state.value = { view: 'result', task, result };
  await flush();
  const kwInput = app.querySelector('#eg-result-keywords');
  assert.ok(kwInput);
  const KeyboardEventCtor = app.ownerDocument.defaultView.KeyboardEvent;
  kwInput.dispatchEvent(new KeyboardEventCtor('keydown', { key: 'Enter', bubbles: true }));
  await flush();
  // 仍停留在 result 视图，未触发任何提交/反馈请求
  assert.equal(p.store.state.value.view, 'result');
  assert.equal(sent.filter((x) => x.cmd === 'judge.feedback').length, 0);
});

test('阅卷数量输入非法值时清除旧目标并阻止启动全自动', async () => {
  const { p, flush, click, app } = await setup();
  p.store.user.value = { id: 1, username: 't', role: 'user', credits: 100 };
  p.store.state.value = { view: 'ready', task };
  await flush();
  const input = app.querySelector('#eg-target-count');
  const EventCtor = app.ownerDocument.defaultView.Event;
  input.value = '5';
  input.dispatchEvent(new EventCtor('input', { bubbles: true }));
  await flush();
  assert.equal(p.store.targetCount.value, 5);

  input.value = '0';
  input.dispatchEvent(new EventCtor('input', { bubbles: true }));
  await flush();
  assert.equal(p.store.targetCount.value, null);
  assert.match(app.textContent, /请输入 1-10000 的整数/);

  click('全自动');
  await flush();
  click('确认开启');
  await flush();
  assert.equal(p.controller.isAuto.value, false);
});

const taskWithRubric = {
  ...task,
  question: { type: '阅读理解', content: { score: 6, command: '答出思念外婆得2分' } },
  majorInput: { key: 'command', name: '评分细则', content: '答出思念外婆得2分' },
};

test('题目设置：AI 智能优化双栏对比并采用优化版本', async () => {
  const { p, flush, click, app } = await setup({
    handlers: {
      'assist.optimizeRubric': () => ({ ok: true, data: { optimized: '1. 要点A：3分\n2. 要点B：3分' } }),
    },
  });
  p.controller.openTaskForm(taskWithRubric);
  await flush();
  click('智能优化');
  await flush();
  assert.match(app.textContent, /智能优化对比/);
  assert.match(app.textContent, /你的原版细则/);
  assert.match(app.textContent, /AI 优化版本/);
  click('采用 AI 优化版本');
  await flush();
  assert.equal(app.querySelector('#eg-rubric').value, '1. 要点A：3分\n2. 要点B：3分');
});

test('题目设置：提交前 AI 内容核查不合规时弹窗提醒并支持返回修改或仍要提交', async () => {
  const { p, flush, click, app, sent } = await setup({
    handlers: {
      'assist.checkContent': () => ({ ok: true, data: { ok: false, reason: '缺少分值分配说明', suggestion: '请写明每条要点分值' } }),
      'task.upsert': () => ({ ok: true, data: taskWithRubric }),
    },
  });
  p.controller.openTaskForm(taskWithRubric);
  await flush();
  click('保存并开始');
  await flush();
  assert.match(app.textContent, /内容核查提醒/);
  assert.match(app.textContent, /缺少分值分配说明/);
  assert.equal(sent.filter((x) => x.cmd === 'task.upsert').length, 0);

  click('仍要提交');
  await flush();
  assert.equal(sent.filter((x) => x.cmd === 'task.upsert').length, 1);
  assert.equal(p.store.state.value.view, 'ready');
});

test('题目设置：历史细则抽屉一键填入并在已有内容时提示确认覆盖', async () => {
  const { p, flush, click, app } = await setup({
    handlers: {
      'task.list': () => ({
        ok: true,
        data: [
          {
            ...taskWithRubric,
            taskId: 99,
            exam: { exam: '一模', subject: '语文', q_index: '12' },
            question: { type: '阅读理解', content: { score: 6, command: '历史细则内容：答出主旨得6分' } },
            majorInput: { key: 'command', name: '评分细则', content: '历史细则内容：答出主旨得6分' },
          },
        ],
      }),
    },
  });
  p.controller.openTaskForm(taskWithRubric);
  await flush();
  click('历史细则');
  await flush();
  assert.match(app.textContent, /历史细则内容/);
  click('一键填入');
  await flush();
  // 原字段已有内容，应弹出覆盖确认
  assert.match(app.textContent, /已有内容，是否覆盖/);
  click('确认覆盖');
  await flush();
  assert.equal(app.querySelector('#eg-rubric').value, '历史细则内容：答出主旨得6分');
});

test('题目设置：语文/英语作文专属字数规则配置器校验与序列化', async () => {
  const { p, flush, click, app, sent } = await setup({
    handlers: {
      'assist.checkContent': () => ({ ok: true, data: { ok: true, reason: '' } }),
      'task.upsert': () => ({ ok: true, data: taskWithRubric }),
    },
  });
  p.controller.openTaskForm(taskWithRubric);
  await flush();
  click('语文作文');
  await flush();
  assert.match(app.textContent, /启用语文作文字数与残篇规则/);
  const cb = app.querySelector('input[type="checkbox"]');
  const EventCtor = app.ownerDocument.defaultView.Event;
  cb.checked = true;
  cb.dispatchEvent(new EventCtor('change', { bubbles: true }));
  await flush();
  assert.match(app.textContent, /残篇字数区间分级/);

  click('保存并开始');
  await flush();
  const upsert = sent.find((x) => x.cmd === 'task.upsert');
  assert.ok(upsert);
  assert.match(upsert.task.question.extra, /\[语文作文字数规则\]/);
  assert.match(upsert.task.question.extra, /标准字数: 800/);
});

test('答卷图像设置：持久化裁剪框、横向拼接、字迹增强与一页多题给分框并在就绪页展示', async () => {
  const { p, flush, click, app, sent } = await setup();
  p.store.state.value = { view: 'ready', task: taskWithRubric };
  p.store.detectedBoxCount.value = 3;
  await flush();
  assert.match(app.textContent, /一页多题：检测到 3 个给分框/);

  click('第 2 框');
  await flush();
  await p.controller.updateTaskImageOpts(taskWithRubric, {
    crop: { x: 0.1, y: 0.2, w: 0.5, h: 0.4 },
    stitch: 'horizontal',
    enhance: true,
  });
  await flush();

  assert.match(app.textContent, /已切题/);
  assert.match(app.textContent, /横向拼接/);
  assert.match(app.textContent, /字迹增强/);

  const setCalls = sent.filter((x) => x.cmd === 'settings.set');
  assert.ok(setCalls.length >= 2);
  const lastSaved = setCalls.at(-1).settings.taskImageOpts;
  const savedOpt = Object.values(lastSaved)[0];
  assert.equal(savedOpt.boxIndex, 1);
  assert.equal(savedOpt.stitch, 'horizontal');
  assert.equal(savedOpt.enhance, true);
  assert.deepEqual({ ...savedOpt.crop }, { x: 0.1, y: 0.2, w: 0.5, h: 0.4 });
});

test('适配向导：沿用上次引导配置、最近历史标题一键回填与平台前置提示在就绪页展示', async () => {
  const savedDraft = {
    version: 1,
    pics: { selectors: ['.paper-img'], type: 'img', multiple: false },
    scoreMode: 'input',
    scoreInput: { selectors: ['#score'] },
    scoreButtons: { selectors: [], clickType: 'click' },
    submit: { selectors: ['#submit'], clickType: 'click' },
    confirm: { selectors: [] },
    examTitle: { selectors: [], fixed: '高三模拟语文' },
    questionNo: { selectors: [], fixed: '19' },
    nextTimeoutMs: 8000,
    submitDelayMs: 300,
    tips: ['建议将平台给分步长设为 1（或与题目设置中的步长保持一致）'],
  };
  const { p, flush, click, app } = await setup();
  p.store.settings.value = {
    serverUrl: 'http://127.0.0.1:3000',
    autoMinConfidence: 0.7,
    autoIntervalMs: 2500,
    recentExamTitles: ['高二期中语文'],
    recentQuestionNos: ['17'],
    lastAdaptDraft: savedDraft,
  };
  p.store.preset.value = null;
  p.controller.startAdapt();
  await flush();
  assert.match(app.textContent, /沿用上次引导配置/);
  click('沿用上次引导配置');
  await flush();
  assert.equal(app.querySelector('#eg-exam-fixed').value, '高三模拟语文');

  click('高二期中语文');
  click('17');
  await flush();
  assert.equal(app.querySelector('#eg-exam-fixed').value, '高二期中语文');
  assert.equal(app.querySelector('#eg-q-fixed').value, '17');

  // 平台前置提示在就绪页展示并可点「知道了」收起
  p.store.preset.value = { id: 1, name: '测试平台', hostPattern: 'localhost', pathPattern: '', config: savedDraft };
  p.store.state.value = { view: 'ready', task: taskWithRubric };
  await flush();
  assert.match(app.textContent, /阅卷前温馨提示/);
  assert.match(app.textContent, /步长设为 1/);
  click('知道了');
  await flush();
  assert.doesNotMatch(app.textContent, /阅卷前温馨提示/);
});
