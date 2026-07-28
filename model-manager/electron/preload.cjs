const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("modelManager", {
  selectDirectory: () => ipcRenderer.invoke("select-directory"),
});
