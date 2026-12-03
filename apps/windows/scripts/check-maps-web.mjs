import {app,BrowserWindow,WebContentsView,session} from "electron";
import {mkdtempSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {registerPanelBrowser} from "../electron/panel-browser.mjs";
import {mapLink} from "../shared/map-link.mjs";

app.setPath("userData",mkdtempSync(join(tmpdir(),"jarvis-map-check-")));
setTimeout(()=>app.exit(1),60000).unref();
void app.whenReady().then(async()=>{
  const win=new BrowserWindow({show:false,width:1024,height:768});
  await win.loadURL("about:blank");
  let call;
  const owner={},id="web-"+crypto.randomUUID();
  registerPanelBrowser({window:win,WebContentsView,session,owns:e=>e===owner,allowed:()=>true,ipcMain:{handle:(_,fn)=>{call=fn;}}});
  await call(owner,id,"navigate",mapLink("walking","Central Park, New York","Times Square, New York"));
  await call(owner,id,"bounds",{x:0,y:0,width:900,height:680});
  const tab=win.contentView.children.find(v=>v.webContents&&v.webContents!==win.webContents).webContents;
  tab.setBackgroundThrottling(false);
  let content="";
  for(let i=0;i<30;i++){
    await new Promise(r=>setTimeout(r,700));
    content=await tab.executeJavaScript('document.body.innerText+" "+[...document.querySelectorAll("input")].map(i=>i.value).join(" ")');
    if(/Central Park/i.test(content)&&/Times Square/i.test(content)&&/AvoidStairs/.test(content)&&/ETA/.test(content)){
      console.log("Apple Maps displayed both public landmarks, walking options and an ETA.");
      app.exit(0);return;
    }
  }
  throw Error("Walking route not confirmed. Check Maps availability and language.");
}).catch(e=>{console.error(e.message);app.exit(1);});
