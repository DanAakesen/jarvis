// Signed-in readiness only. No snapshot publication, conversation turn or audio.
import {app,BrowserWindow} from "electron";
import {join} from "node:path";
import {mkdtempSync,writeFileSync,unlinkSync,rmdirSync} from "node:fs";
import {tmpdir} from "node:os";
import {registerOwnerService} from "../electron/owner-service.mjs";

if(process.env.JARVIS_LIVE_READS!=="1")throw Error("Set JARVIS_LIVE_READS=1 for this check.");
const userData=join(app.getPath("appData"),"@jarvis","windows");
app.setPath("userData",userData);
const folder=mkdtempSync(join(tmpdir(),"jarvis-capability-"));
const preload=join(folder,"probe.cjs");
const lease=crypto.randomUUID();
writeFileSync(preload,'const {contextBridge,ipcRenderer}=require("electron");contextBridge.exposeInMainWorld("probe",()=>ipcRenderer.invoke("owner:workspace-connect","'+lease+'"));');
let service;
function finish(code){
  service?.close();
  unlinkSync(preload);rmdirSync(folder);
  app.exit(code);
}
setTimeout(()=>{console.error("No ready event.");finish(1);},35000).unref();
app.whenReady().then(async()=>{
  const win=new BrowserWindow({show:false,webPreferences:{partition:"capability",sandbox:true,contextIsolation:true,preload}});
  const wc=win.webContents;
  service=registerOwnerService({userData,owns:e=>e.sender===wc&&e.senderFrame===wc.mainFrame,
    resetPanel(){},artifacts:{clear(){}},panelDecision:async()=>{throw Error("Read-only check");},
    send(channel,event){
      if(channel!=="owner:workspace-event"||event.type!=="ready")return;
      const {windowsTurnOrigin,windowsVoiceTab}=event;
      console.log({windowsTurnOrigin,windowsVoiceTab});
      finish(windowsTurnOrigin&&windowsVoiceTab?0:1);
    }});
  await win.loadURL("about:blank");
  await wc.executeJavaScript("window.probe()");
}).catch(()=>{console.error("Windows readiness check unavailable.");finish(1);});
