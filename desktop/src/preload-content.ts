import { contextBridge, ipcRenderer } from 'electron';
import type { BgRequest, BgResponse, DesktopBridge, TabRequest } from '../../extension/src/shared/protocol';
import { CONTENT_WORLD_ID } from './config';

const bridge: DesktopBridge = {
  invoke<T = unknown>(req: BgRequest): Promise<BgResponse<T>> {
    return ipcRenderer.invoke('eg:bg', req) as Promise<BgResponse<T>>;
  },
  onCommand(handler: (req: TabRequest) => unknown): () => void {
    const listener = (_event: Electron.IpcRendererEvent, req: TabRequest) => {
      handler(req);
    };
    ipcRenderer.on('eg:tab-cmd', listener);
    return () => ipcRenderer.removeListener('eg:tab-cmd', listener);
  },
};

contextBridge.exposeInIsolatedWorld(CONTENT_WORLD_ID, '__easyGraderDesktop', bridge);
