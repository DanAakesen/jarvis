const {contextBridge,ipcRenderer}=require("electron");
contextBridge.exposeInMainWorld("fixture",{
  invoke:(...args)=>ipcRenderer.invoke("fixture",...args)
});