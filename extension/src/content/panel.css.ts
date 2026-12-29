/** 面板样式（注入到 Shadow DOM，不影响也不受阅卷页面样式影响） */
export const PANEL_CSS = `
:host { all: initial; }
* { box-sizing: border-box; }
.panel { position: fixed; right: 16px; bottom: 16px; z-index: 2147483645; width: 360px;
  max-height: calc(100vh - 32px); display: flex; flex-direction: column; background: #fff;
  color: #0f172a; border-radius: 12px;
  box-shadow: 0 10px 40px rgba(15,23,42,.22), 0 0 0 1px rgba(15,23,42,.06);
  font: 13px/1.5 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif; }
.panel.min .body, .panel.min .foot { display: none; }
/* 点选/等待输入期间：只保留标题栏和提示，挪到左上角，不挡页面 */
.panel.picking { right: auto !important; bottom: auto !important; left: 16px; top: 64px; width: 300px; opacity: .92; }
.panel.picking .foot, .panel.picking .body > :not(.msg) { display: none; }
.head { display: flex; align-items: center; gap: 8px; padding: 10px 12px;
  border-bottom: 1px solid #e2e8f0; cursor: move; user-select: none; }
.head b { flex: 1; font-size: 14px; }
.credits { color: #475569; font-size: 12px; }
.icon { border: 0; background: transparent; cursor: pointer; font-size: 16px; line-height: 1;
  padding: 2px 6px; color: #64748b; border-radius: 4px; }
.icon:hover { background: #f1f5f9; }
.icon:focus-visible, .btn:focus-visible { outline: 2px solid #2563eb; outline-offset: 1px; }
.body { padding: 12px; overflow: auto; }
.foot { padding: 8px 12px; border-top: 1px solid #e2e8f0; display: flex; gap: 8px; flex-wrap: wrap; }
h4 { margin: 12px 0 6px; font-size: 13px; color: #334155; }
h4:first-child { margin-top: 0; }
label { display: block; margin: 8px 0 3px; color: #475569; font-size: 12px; }
input, select, textarea { width: 100%; font: inherit; padding: 6px 8px; border: 1px solid #cbd5e1;
  border-radius: 6px; background: #fff; color: inherit; }
textarea { resize: vertical; min-height: 56px; }
input:focus, select:focus, textarea:focus { outline: 2px solid #93c5fd; border-color: #60a5fa; }
input[type=checkbox] { width: auto; margin: 0 6px 0 0; vertical-align: -2px; }
.row { display: flex; gap: 8px; }
.row > * { flex: 1; min-width: 0; }
.btn { font: inherit; padding: 7px 12px; border-radius: 6px; border: 1px solid #cbd5e1;
  background: #fff; color: #0f172a; cursor: pointer; white-space: nowrap; }
.btn:hover:not(:disabled) { background: #f8fafc; }
.btn:disabled { opacity: .5; cursor: not-allowed; }
.btn.primary { background: #2563eb; border-color: #2563eb; color: #fff; }
.btn.primary:hover:not(:disabled) { background: #1d4ed8; }
.btn.danger { color: #b91c1c; border-color: #fecaca; }
.btn.grow { flex: 1; }
/* ready 视图的按钮文字长，让主按钮独占一行，避免被挤成一字一行 */
.foot.stack .btn.grow { flex: 1 1 100%; }
.foot.stack > .btn:not(.grow) { flex: 1 1 0; }
.muted { color: #64748b; font-size: 12px; }
.msg { margin: 8px 0; padding: 8px 10px; border-radius: 6px; font-size: 12px; white-space: pre-line; }
.msg.info { background: #eff6ff; color: #1e40af; }
.msg.ok { background: #f0fdf4; color: #166534; }
.msg.warn { background: #fffbeb; color: #92400e; }
.msg.error { background: #fef2f2; color: #991b1b; }
.score { display: flex; align-items: baseline; gap: 6px; margin: 4px 0 8px; }
.score input { width: 90px; font-size: 26px; font-weight: 600; padding: 2px 8px; }
.score .max { font-size: 16px; color: #64748b; }
.conf { font-size: 12px; padding: 2px 8px; border-radius: 999px; }
.conf.high { background: #dcfce7; color: #166534; }
.conf.mid { background: #fef9c3; color: #854d0e; }
.conf.low { background: #fee2e2; color: #991b1b; }
ul.reasons { margin: 4px 0 8px; padding-left: 18px; }
ul.reasons li { margin: 2px 0; }
details { margin-top: 6px; }
summary { cursor: pointer; color: #475569; font-size: 12px; }
pre.ocr { white-space: pre-wrap; background: #f8fafc; padding: 8px; border-radius: 6px;
  font: 12px/1.5 inherit; max-height: 160px; overflow: auto; margin: 4px 0 0; }
pre.ocr.clamp { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 4;
  overflow: hidden; max-height: none; }
.ocr-box { margin-top: 6px; }
.ocr-head { display: flex; justify-content: space-between; align-items: center; color: #475569; font-size: 12px; }
button.link { border: 0; background: none; padding: 0; color: #2563eb; font: inherit; cursor: pointer; }
.steps { margin: 0; padding: 0; list-style: none; }
.steps li { display: flex; gap: 8px; align-items: center; padding: 6px 0; border-bottom: 1px dashed #e2e8f0; }
.steps li:last-child { border-bottom: 0; }
.steps .name { flex: 1; }
.steps .state { font-size: 12px; color: #64748b; max-width: 150px; overflow: hidden;
  text-overflow: ellipsis; white-space: nowrap; }
.steps .state.done { color: #15803d; }
.kv { display: grid; grid-template-columns: 64px 1fr; gap: 2px 8px; font-size: 12px; }
.kv dt { color: #64748b; }
.kv dd { margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.stat { font-size: 12px; color: #475569; }
.mode { margin: 0 0 8px; }
.seg { display: flex; border: 1px solid #cbd5e1; border-radius: 8px; overflow: hidden; }
.seg-btn { flex: 1; font: inherit; padding: 5px 0; border: 0; border-right: 1px solid #cbd5e1;
  background: #fff; color: #334155; cursor: pointer; }
.seg-btn:last-child { border-right: 0; }
.seg-btn:hover:not(.on) { background: #f8fafc; }
.seg-btn.on { background: #2563eb; color: #fff; font-weight: 600; }
.seg-btn.risky.on { background: #b45309; }
.seg-btn:focus-visible { outline: 2px solid #2563eb; outline-offset: -2px; }
.mode-desc { margin: 4px 0 0; font-size: 12px; color: #64748b; }
.mode-desc.semi { color: #1e40af; }
.mode-desc.auto { color: #92400e; font-weight: 600; }
.msg.confirm b { font-size: 13px; }
.confirm-actions { margin-top: 8px; }
.keys { margin: 6px 0 0; text-align: right; }
.inline-field { display: flex; align-items: center; gap: 6px; margin: 6px 0; }
.inline-field label { margin: 0; white-space: nowrap; flex-shrink: 0; min-width: 52px; }
.inline-field input { flex: 1; min-width: 0; padding: 4px 7px; font-size: 12px; }
.quota-warn { color: #b91c1c; font-size: 12px; white-space: nowrap; font-weight: 600; }
.check-row { display: flex; align-items: center; gap: 4px; margin: 10px 0 6px; cursor: pointer; }
.thumb-box { margin: 6px 0; }
.thumb { width: 100%; max-height: 96px; object-fit: contain; background: #f8fafc;
  border: 1px solid #e2e8f0; border-radius: 6px; margin-top: 4px; cursor: zoom-in; display: block; }
.thumb.expanded { max-height: 360px; cursor: zoom-out; }
.compact-pill { position: fixed; right: 16px; bottom: 16px; z-index: 2147483645;
  display: flex; align-items: center; gap: 6px; padding: 8px 14px; border: 0; border-radius: 999px;
  background: #1e293b; color: #fff; font: 12px/1.4 -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
  box-shadow: 0 6px 20px rgba(15,23,42,.28); cursor: pointer; }
.compact-pill:hover { background: #0f172a; }
.field-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 3px; }
.field-head label { margin: 0; }
.field-label-wrap { display: flex; align-items: center; gap: 4px; }
.field-actions { display: flex; align-items: center; gap: 8px; }
.help-q { width: 16px; height: 16px; border-radius: 999px; border: 1px solid #93c5fd; background: #eff6ff;
  color: #2563eb; font-size: 11px; line-height: 14px; padding: 0; cursor: pointer; font-weight: 700; }
.help-q:hover { background: #dbeafe; }
.help-tip { background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 6px; padding: 6px 8px; margin-bottom: 6px; }
.help-pre { margin: 4px 0 0; white-space: pre-wrap; word-break: break-word; font: 12px/1.45 inherit; color: #334155; }
textarea.drag-over { border-color: #2563eb; background: #eff6ff; outline: 2px dashed #60a5fa; }
.preset-chips { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 5px; }
.chip { padding: 2px 7px; font-size: 11px; border-radius: 999px; border: 1px solid #cbd5e1;
  background: #fff; color: #475569; cursor: pointer; }
.chip:hover { background: #f1f5f9; }
.chip.on { background: #2563eb; border-color: #2563eb; color: #fff; }
.subcard { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 8px; margin: 8px 0; }
.essay-body { margin-top: 6px; }
.tier-row { display: flex; align-items: center; gap: 4px; margin-top: 4px; }
.tier-row input[type=number] { width: 58px; flex: none; padding: 4px 5px; }
.tier-row input[type=text] { flex: 1; min-width: 0; padding: 4px 6px; }
.diff-cols { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin: 6px 0; }
.diff-cols textarea { min-height: 110px; }
.history-drawer input { margin: 6px 0; }
.history-list { list-style: none; padding: 0; margin: 4px 0 0; max-height: 180px; overflow-y: auto; }
.history-item { padding: 6px 0; border-top: 1px solid #e2e8f0; }
.history-item:first-child { border-top: 0; }
.history-meta { display: flex; justify-content: space-between; gap: 6px; font-size: 12px; }
.history-preview { margin: 2px 0; font-size: 11px; }
.img-bar { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin: 8px 0 4px;
  padding: 5px 8px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; flex-wrap: wrap; }
.img-bar-tags { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.img-bar-title { font-size: 12px; color: #475569; font-weight: 600; }
.img-bar-actions { display: flex; align-items: center; gap: 8px; }
.box-picker { margin: 6px 0; padding: 6px 8px; background: #eff6ff; border: 1px solid #bfdbfe; border-radius: 6px; }
.box-picker-head { display: flex; align-items: center; justify-content: space-between; font-size: 12px; color: #1e40af; font-weight: 600; }
.crop-view { display: flex; flex-direction: column; gap: 8px; }
.crop-head { display: flex; align-items: baseline; justify-content: space-between; gap: 6px; }
.seg-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.seg-label { font-size: 12px; color: #475569; font-weight: 600; }
.seg-group { display: inline-flex; border: 1px solid #cbd5e1; border-radius: 6px; overflow: hidden; }
.seg-btn { border: 0; background: #fff; color: #334155; padding: 4px 10px; font-size: 12px; cursor: pointer; }
.seg-btn + .seg-btn { border-left: 1px solid #cbd5e1; }
.seg-btn.active { background: #2563eb; color: #fff; font-weight: 600; }
.crop-wrap { display: flex; align-items: center; justify-content: center; width: 100%; min-height: 120px;
  border: 1px solid #cbd5e1; border-radius: 6px; background: #f1f5f9; overflow: hidden; }
.crop-wrap.loading { cursor: wait; }
.crop-stage { position: relative; display: inline-block; line-height: 0; user-select: none; touch-action: none; cursor: crosshair; }
.crop-loading { font-size: 12px; color: #64748b; }
.crop-img { max-width: 100%; max-height: 280px; width: auto; height: auto; display: block; pointer-events: none; }
.crop-box { position: absolute; border: 2px dashed #2563eb; background: rgba(37, 99, 235, 0.16);
  box-shadow: 0 0 0 9999px rgba(15, 23, 42, 0.35); pointer-events: none; box-sizing: border-box; }
.points-box { margin: 6px 0 8px; display: flex; flex-direction: column; gap: 6px; }
.point-item { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 6px 8px; }
.point-item.edited { border-color: #93c5fd; background: #eff6ff; }
.point-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.point-title { font-size: 12px; font-weight: 600; color: #1e293b; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.point-delta { font-weight: 400; color: #64748b; margin-left: 4px; }
.lvl-group { display: inline-flex; border: 1px solid #cbd5e1; border-radius: 6px; overflow: hidden; flex-shrink: 0; }
.lvl-btn { border: 0; background: #fff; color: #475569; padding: 2px 7px; font-size: 11px; cursor: pointer; line-height: 1.4; }
.lvl-btn + .lvl-btn { border-left: 1px solid #cbd5e1; }
.lvl-btn:hover:not(:disabled) { background: #f1f5f9; }
.lvl-btn:disabled { opacity: .5; cursor: not-allowed; }
.lvl-btn.on.none { background: #dc2626; color: #fff; font-weight: 600; }
.lvl-btn.on.partial { background: #d97706; color: #fff; font-weight: 600; }
.lvl-btn.on.full { background: #16a34a; color: #fff; font-weight: 600; }
.point-meta { margin-top: 3px; font-size: 11px; color: #475569; line-height: 1.4; }
.point-quote { color: #334155; }
.point-missing { color: #9a3412; }
.corr-box { margin: 6px 0 8px; padding: 6px 8px; background: #fffbeb; border: 1px solid #fde68a; border-radius: 8px; }
.corr-head { font-size: 11px; color: #92400e; margin-bottom: 4px; }
.corr-note { margin-top: 6px; padding: 4px 7px; font-size: 12px; }
.layout-confirm { margin: 0 0 10px; padding: 8px 10px; background: #eff6ff; border: 1px solid #93c5fd; border-radius: 8px; }
.layout-confirm-meta { font-size: 12px; font-weight: 600; color: #1e40af; margin-top: 4px; }
.layout-confirm-reason { font-size: 11px; color: #475569; margin-top: 2px; line-height: 1.4; }
.layout-confirm-preview { margin-top: 6px; display: flex; align-items: center; justify-content: center; min-height: 90px;
  border: 1px solid #cbd5e1; border-radius: 6px; background: #fff; overflow: hidden; }
.layout-confirm-preview.loading { font-size: 12px; color: #64748b; }
.layout-confirm-preview img { max-width: 100%; max-height: 220px; width: auto; height: auto; display: block; }
`;
