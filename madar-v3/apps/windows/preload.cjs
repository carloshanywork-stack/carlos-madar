const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('madarV3Desktop', Object.freeze({
  product: 'MADAR V3',
  platform: 'windows',
  getLocalStatus: () => ipcRenderer.invoke('madar-v3:status'),
  checkLocalApi: () => ipcRenderer.invoke('madar-v3:check-local-api'),
  getAuthStatus: () => ipcRenderer.invoke('madar-v3:auth-status'),
  login: (credentials) => ipcRenderer.invoke('madar-v3:auth-login', credentials),
  logout: () => ipcRenderer.invoke('madar-v3:auth-logout'),
  previewDiagnostic: (incident) => ipcRenderer.invoke('madar-v3:diagnostic-preview', incident),
  saveDiagnostic: (previewToken) => ipcRenderer.invoke('madar-v3:diagnostic-save', previewToken),
  openWorkspace: () => ipcRenderer.invoke('madar-v3:open-workspace')
}));
