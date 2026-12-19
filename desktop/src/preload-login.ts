import { contextBridge, ipcRenderer } from 'electron';

const api = {
  login: (username: string, password: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('eg:login:submit', { username, password }),
  cancel: (): Promise<void> => ipcRenderer.invoke('eg:login:cancel'),
};

contextBridge.exposeInMainWorld('__egLogin', api);
