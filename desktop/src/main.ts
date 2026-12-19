import { app, BaseWindow, BrowserWindow, ipcMain, session, shell, WebContentsView } from 'electron';
import { join } from 'node:path';
import type { BgRequest } from '../../extension/src/shared/protocol';
import { DesktopBgHandler } from './bg-handler';
import { BundleUpdater, type LoadedBundle } from './bundle-updater';
import {
  CONTENT_WORLD_ID,
  DEFAULT_HOME_URL,
  normalizeNavigationUrl,
  QUICK_SITES,
  resolveServerOrigin,
} from './config';
import type { ToolbarState } from './preload-toolbar';
import { JsonStore } from './store';

const TOOLBAR_HEIGHT = 48;
const allowInsecureDev =
  !app.isPackaged &&
  (process.env.NODE_ENV === 'development' || process.env.EG_ALLOW_INSECURE_DEV === '1');
const serverOrigin = resolveServerOrigin(process.env.EG_SERVER_URL, allowInsecureDev);

let mainWindow: BaseWindow | null = null;
let toolbarView: WebContentsView | null = null;
let pageView: WebContentsView | null = null;
let loginWindow: BrowserWindow | null = null;
let activeBundle: LoadedBundle | null = null;
let bundleStatus = '检查更新中…';
let updater: BundleUpdater;
let store: JsonStore;
let bgHandler: DesktopBgHandler;

function currentToolbarState(): ToolbarState {
  const wc = pageView?.webContents;
  const user = store?.get().user;
  return {
    url: wc ? wc.getURL() : '',
    canGoBack: wc ? wc.navigationHistory.canGoBack() : false,
    canGoForward: wc ? wc.navigationHistory.canGoForward() : false,
    loading: wc ? wc.isLoading() : false,
    username: user?.username ?? null,
    bundleVersion: activeBundle?.version ?? null,
    bundleStatus,
    quickSites: QUICK_SITES.map((s) => ({ ...s })),
  };
}

function pushToolbarState(): void {
  if (!toolbarView || toolbarView.webContents.isDestroyed()) return;
  toolbarView.webContents.send('eg:toolbar:state', currentToolbarState());
}

function layoutViews(): void {
  if (!mainWindow || !toolbarView || !pageView) return;
  const [width, height] = mainWindow.getContentSize();
  toolbarView.setBounds({ x: 0, y: 0, width, height: TOOLBAR_HEIGHT });
  pageView.setBounds({
    x: 0,
    y: TOOLBAR_HEIGHT,
    width,
    height: Math.max(0, height - TOOLBAR_HEIGHT),
  });
}

async function injectScript(code: string, label: string, isolated = false): Promise<void> {
  if (!pageView || pageView.webContents.isDestroyed()) return;
  const url = pageView.webContents.getURL();
  if (!url.startsWith('http://') && !url.startsWith('https://')) return;
  try {
    if (isolated) {
      await pageView.webContents.executeJavaScriptInIsolatedWorld(CONTENT_WORLD_ID, [{ code }]);
    } else {
      await pageView.webContents.executeJavaScript(code, false);
    }
  } catch (err) {
    console.warn(`[easy-grader] 注入 ${label} 失败:`, err);
  }
}

async function injectCurrentBundle(): Promise<void> {
  if (!activeBundle) return;
  await injectScript(activeBundle.insertCode, 'insert.js', false);
  await injectScript(activeBundle.contentCode, 'content.js', true);
}

async function syncRemoteBundle(reloadIfUpdated: boolean): Promise<void> {
  bundleStatus = '检查更新中…';
  pushToolbarState();
  const res = await updater.checkAndUpdate();
  if (res.bundle) {
    activeBundle = res.bundle;
    bundleStatus = res.error
      ? `v${res.bundle.version}（离线缓存）`
      : res.updated
        ? `v${res.bundle.version}（已热更新）`
        : `v${res.bundle.version}`;
    if (res.updated && reloadIfUpdated && pageView && !pageView.webContents.isDestroyed()) {
      pageView.webContents.reload();
    } else if (res.updated) {
      await injectCurrentBundle();
    }
  } else {
    bundleStatus = res.error ? `更新失败：${res.error}` : '未加载脚本';
  }
  pushToolbarState();
}

function openLoginWindow(): void {
  if (loginWindow && !loginWindow.isDestroyed()) {
    loginWindow.focus();
    return;
  }
  loginWindow = new BrowserWindow({
    width: 360,
    height: 290,
    resizable: false,
    minimizable: false,
    maximizable: false,
    parent: mainWindow ?? undefined,
    modal: Boolean(mainWindow),
    title: '登录 Easy Grader',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, 'preload-login.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  loginWindow.on('closed', () => {
    loginWindow = null;
  });
  void loginWindow.loadFile(join(__dirname, 'login.html'));
}

function createWindow(): void {
  const userData = app.getPath('userData');
  store = new JsonStore(join(userData, 'store.json'));
  updater = new BundleUpdater({
    serverUrl: serverOrigin,
    allowInsecureDev,
    cacheDir: join(userData, 'client-bundles'),
  });
  activeBundle = updater.loadCached();
  if (activeBundle) {
    bundleStatus = `v${activeBundle.version}`;
  }

  const gradingSession = session.fromPartition('persist:easy-grader');

  bgHandler = new DesktopBgHandler({
    serverOrigin,
    getClientVersion: () => activeBundle?.version || app.getVersion(),
    store,
    imageFetchImpl: (input, init) =>
      gradingSession.fetch(input instanceof URL ? input.toString() : input, init),
    capturePage: async () => {
      if (!pageView || pageView.webContents.isDestroyed()) {
        throw new Error('阅卷页面未就绪');
      }
      const image = await pageView.webContents.capturePage();
      return image.toDataURL();
    },
    getPageUrl: () => (pageView && !pageView.webContents.isDestroyed() ? pageView.webContents.getURL() : undefined),
    openExternalUrl: async (url) => {
      const parsed = new URL(url);
      if (parsed.protocol === 'https:' || (allowInsecureDev && parsed.protocol === 'http:')) {
        await shell.openExternal(parsed.toString());
      }
    },
  });

  mainWindow = new BaseWindow({
    width: 1360,
    height: 880,
    minWidth: 960,
    minHeight: 640,
    title: 'Easy Grader',
  });

  toolbarView = new WebContentsView({
    webPreferences: {
      preload: join(__dirname, 'preload-toolbar.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  pageView = new WebContentsView({
    webPreferences: {
      session: gradingSession,
      preload: join(__dirname, 'preload-content.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.contentView.addChildView(toolbarView);
  mainWindow.contentView.addChildView(pageView);
  layoutViews();
  mainWindow.on('resize', layoutViews);
  mainWindow.on('closed', () => {
    if (loginWindow && !loginWindow.isDestroyed()) loginWindow.close();
    if (toolbarView && !toolbarView.webContents.isDestroyed()) toolbarView.webContents.close();
    if (pageView && !pageView.webContents.isDestroyed()) pageView.webContents.close();
    mainWindow = null;
    toolbarView = null;
    pageView = null;
    loginWindow = null;
  });

  const wc = pageView.webContents;
  wc.setWindowOpenHandler(({ url }) => {
    const safe = normalizeNavigationUrl(url);
    if (safe) void wc.loadURL(safe);
    return { action: 'deny' };
  });

  wc.on('dom-ready', () => {
    if (activeBundle) void injectScript(activeBundle.insertCode, 'insert.js');
  });
  wc.on('did-finish-load', () => {
    const current = wc.getURL();
    if (current.startsWith('http://') || current.startsWith('https://')) {
      store.set({ lastUrl: current });
    }
    if (activeBundle) {
      void injectCurrentBundle();
    }
    pushToolbarState();
  });
  wc.on('did-start-loading', pushToolbarState);
  wc.on('did-stop-loading', pushToolbarState);
  wc.on('did-navigate', pushToolbarState);
  wc.on('did-navigate-in-page', pushToolbarState);

  void toolbarView.webContents.loadFile(join(__dirname, 'toolbar.html'));
  const startUrl = normalizeNavigationUrl(store.get().lastUrl || '') || DEFAULT_HOME_URL;
  void wc.loadURL(startUrl);
  // 启动检查发现新版本时自动刷新页面，确保不是继续运行已初始化的旧面板
  void syncRemoteBundle(true);
}

function assertToolbarSender(event: Electron.IpcMainInvokeEvent): void {
  if (!toolbarView || event.sender !== toolbarView.webContents) {
    throw new Error('仅允许工具栏发起此操作');
  }
}

function assertLoginSender(event: Electron.IpcMainInvokeEvent): void {
  if (!loginWindow || event.sender !== loginWindow.webContents) {
    throw new Error('仅允许登录窗口发起此操作');
  }
}

function assertPageMainFrame(event: Electron.IpcMainInvokeEvent): void {
  if (!pageView || event.sender !== pageView.webContents || event.senderFrame !== pageView.webContents.mainFrame) {
    throw new Error('仅允许当前阅卷主页面发起后台请求');
  }
}

function registerIpc(): void {
  ipcMain.handle('eg:bg', (event, req: BgRequest) => {
    assertPageMainFrame(event);
    return bgHandler.invoke(req);
  });
  ipcMain.handle('eg:toolbar:state', (event) => {
    assertToolbarSender(event);
    return currentToolbarState();
  });
  ipcMain.handle('eg:toolbar:navigate', (event, rawUrl: string) => {
    assertToolbarSender(event);
    const safe = normalizeNavigationUrl(rawUrl);
    if (safe && pageView && !pageView.webContents.isDestroyed()) {
      void pageView.webContents.loadURL(safe);
    }
  });
  ipcMain.handle('eg:toolbar:back', (event) => {
    assertToolbarSender(event);
    if (pageView?.webContents.navigationHistory.canGoBack()) {
      pageView.webContents.navigationHistory.goBack();
    }
  });
  ipcMain.handle('eg:toolbar:forward', (event) => {
    assertToolbarSender(event);
    if (pageView?.webContents.navigationHistory.canGoForward()) {
      pageView.webContents.navigationHistory.goForward();
    }
  });
  ipcMain.handle('eg:toolbar:reload', (event) => {
    assertToolbarSender(event);
    if (!pageView || pageView.webContents.isDestroyed()) return;
    if (pageView.webContents.isLoading()) pageView.webContents.stop();
    else pageView.webContents.reload();
  });
  ipcMain.handle('eg:toolbar:toggle-panel', async (event) => {
    assertToolbarSender(event);
    if (!pageView || pageView.webContents.isDestroyed()) return;
    if (activeBundle) {
      await injectCurrentBundle();
    }
    pageView.webContents.send('eg:tab-cmd', { cmd: 'panel.toggle' });
  });
  ipcMain.handle('eg:toolbar:open-login', (event) => {
    assertToolbarSender(event);
    openLoginWindow();
  });
  ipcMain.handle('eg:toolbar:logout', async (event) => {
    assertToolbarSender(event);
    await bgHandler.invoke({ cmd: 'auth.logout' });
    pushToolbarState();
    if (pageView && !pageView.webContents.isDestroyed()) {
      pageView.webContents.reload();
    }
  });
  ipcMain.handle('eg:login:submit', async (event, creds: { username: string; password: string }) => {
    assertLoginSender(event);
    const res = await bgHandler.invoke({
      cmd: 'auth.login',
      username: creds?.username || '',
      password: creds?.password || '',
    });
    if (res.ok) {
      if (loginWindow && !loginWindow.isDestroyed()) loginWindow.close();
      pushToolbarState();
      if (pageView && !pageView.webContents.isDestroyed()) {
        pageView.webContents.reload();
      }
      return { ok: true };
    }
    return { ok: false, error: res.error };
  });
  ipcMain.handle('eg:login:cancel', (event) => {
    assertLoginSender(event);
    if (loginWindow && !loginWindow.isDestroyed()) loginWindow.close();
  });
  ipcMain.handle('eg:toolbar:check-update', async (event) => {
    assertToolbarSender(event);
    await syncRemoteBundle(true);
  });
}

app.whenReady().then(() => {
  registerIpc();
  createWindow();
  app.on('activate', () => {
    if (!mainWindow) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
