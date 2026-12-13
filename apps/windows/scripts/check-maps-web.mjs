import {app,BrowserWindow,screen} from "electron";
import {mkdtempSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {registerPanelBrowser} from "../electron/panel-browser.mjs";
import {startBrowserHost} from "../electron/browser-host.mjs";
import {mapLink} from "../shared/map-link.mjs";

const userData=mkdtempSync(join(tmpdir(),"jarvis-map-check-"));
app.setPath("userData",userData);
setTimeout(()=>app.exit(1),60000).unref();
void app.whenReady().then(async()=>{
  const win=new BrowserWindow({show:true,width:1024,height:768});
  await win.loadURL("about:blank");
  let call,host,panel;
  const owner={},id="web-"+crypto.randomUUID();
  // The check reads the page through the helper directly, in the same isolated world Jarvis reads it in.
  panel=registerPanelBrowser({window:win,owns:e=>e===owner,allowed:()=>true,userData,ipcMain:{handle:(_,fn)=>{call=fn;}},
    scale:()=>screen.getDisplayMatching(win.getBounds()).scaleFactor,startHost:options=>host=startBrowserHost(options)});
  await call(owner,id,"navigate",mapLink("walking","Central Park, New York","Times Square, New York"));
  await call(owner,id,"bounds",{x:0,y:0,width:900,height:680});
  let content="";
  for(let i=0;i<30;i++){
    await new Promise(r=>setTimeout(r,700));
    content=await host.request("evaluate",{tab:id,script:'document.body.innerText+" "+[...document.querySelectorAll("input")].map(i=>i.value).join(" ")'});
    if(/Central Park/i.test(content)&&/Times Square/i.test(content)&&/AvoidStairs/.test(content)&&/ETA/.test(content)){
      console.log("Apple Maps displayed both public landmarks, walking options and an ETA.");
      await panel.reset();app.exit(0);return;
    }
  }
  throw Error("Walking route not confirmed. Check Maps availability and language. The page said: "+String(content).replace(/\s+/g," ").slice(0,300));
}).catch(e=>{console.error(e.message);app.exit(1);});
