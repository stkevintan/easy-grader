/** 内容脚本入口：只负责响应 popup 的打开/关闭面板请求，不主动改动页面 */
import type { TabRequest } from '../shared/protocol';
import { Panel } from './panel';

declare global {
  interface Window {
    __easyGrader?: Panel;
  }
}

// 同一页面重复注入（动态注册 + 手动注入）时只保留一个实例
if (!window.__easyGrader && window.top === window) {
  const panel = new Panel();
  window.__easyGrader = panel;
  const dispatch = (m: TabRequest) => {
    if (m.cmd === 'panel.toggle') {
      panel.toggle();
      return { ok: true };
    }
    if (m.cmd === 'panel.status') {
      return panel.status();
    }
    return undefined;
  };
  if (window.__easyGraderDesktop) {
    window.__easyGraderDesktop.onCommand(dispatch);
  } else if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((m: TabRequest, sender, sendResponse) => {
      if (sender.id !== chrome.runtime.id) return false;
      const res = dispatch(m);
      if (res !== undefined) sendResponse(res);
      return false;
    });
  }
}
