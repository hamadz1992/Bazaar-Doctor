'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('doctor', {
  getProject: () => ipcRenderer.invoke('doctor:get-project'),
  chooseInstalled: () => ipcRenderer.invoke('doctor:choose-installed'),
  chooseInstalledPath: root => ipcRenderer.invoke('doctor:choose-installed-path', root),
  discoverInstalled: () => ipcRenderer.invoke('doctor:discover-installed'),
  runDiagnostics: () => ipcRenderer.invoke('doctor:diagnostics'),
  inspectDatabase: () => ipcRenderer.invoke('doctor:database-inspect'),
  testFirebaseFull: () => ipcRenderer.invoke('doctor:firebase-full-test'),
  repair: action => ipcRenderer.invoke('doctor:repair', action),
  autoRepair: () => ipcRenderer.invoke('doctor:auto-repair'),
  exportReport: () => ipcRenderer.invoke('doctor:export-report')
});
