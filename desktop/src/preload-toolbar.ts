import { contextBridge, ipcRenderer } from 'electron';

export interface ToolbarState {
  url: string;
  canGoBack: boolean;
  canGoForward: boolean;
  loading: boolean;
  username: string | null;
  bundleVersion: string | null;
  bundleStatus: string;
  quickSites: Array<{ label: string; url: string }>;
}

const api = {
  getState: (): Promise<ToolbarState> => ipcRenderer.invoke('eg:toolbar:state'),
  navigate: (url: string): Promise<void> => ipcRenderer.invoke('eg:toolbar:navigate', url),
  back: (): Promise<void> => ipcRenderer.invoke('eg:toolbar:back'),
  forward: (): Promise<void> => ipcRenderer.invoke('eg:toolbar:forward'),
  reload: (): Promise<void> => ipcRenderer.invoke('eg:toolbar:reload'),
  togglePanel: (): Promise<void> => ipcRenderer.invoke('eg:toolbar:toggle-panel'),
  openLogin: (): Promise<void> => ipcRenderer.invoke('eg:toolbar:open-login'),
  logout: (): Promise<void> => ipcRenderer.invoke('eg:toolbar:logout'),
  checkUpdate: (): Promise<void> => ipcRenderer.invoke('eg:toolbar:check-update'),
  onState: (cb: (state: ToolbarState) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: ToolbarState) => cb(state);
    ipcRenderer.on('eg:toolbar:state', listener);
    return () => ipcRenderer.removeListener('eg:toolbar:state', listener);
  },
};

contextBridge.exposeInMainWorld('__egToolbar', api);
