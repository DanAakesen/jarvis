// Drives the browser pane's real engine (the WebView2 helper in dist/native/browser-host; run `npm run build` first)
// with two local pages: npx electron scripts/check-panel-browser.mjs
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { app, BrowserWindow, screen } from "electron";
import { registerPanelBrowser } from "../electron/panel-browser.mjs";

const userData=mkdtempSync(join(tmpdir(),"jarvis-panel-smoke-"));
app.setPath("userData",userData);
const timeout=setTimeout(()=>{console.error("Native panel smoke timed out.");app.exit(1);},60000);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
void app.whenReady().then(async()=>{
const fixture=createServer((req,res)=>{
  if(req.url==="/icon.svg"){
    res.writeHead(200,{"content-type":"image/svg+xml"});
    res.end('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="7"/></svg>');
    return;
  }
  res.writeHead(200,{"content-type":"text/html"});
  res.end(req.url==="/escape"?`<title>Escape</title><script>location.href="jarvis-custom:open"</script>`:
    `<title>Panel ${req.url.slice(1)}</title><link rel="icon" href="/icon.svg"><p>Local browser fixture</p><a href="/forecast">Open forecast</a><form><input type="password" value="hidden-example"></form>`);
});
fixture.listen(0,"127.0.0.1");
await once(fixture,"listening");
const url="http://127.0.0.1:"+fixture.address().port;
const win=new BrowserWindow({width:900,height:600,show:true,frame:false,transparent:true,webPreferences:{sandbox:true,contextIsolation:true}});
await win.loadURL("about:blank");
const events=[];
win.webContents.send=(channel,value)=>{if(channel==="panel:state")events.push(value);};
const owner={},one="web-"+crypto.randomUUID(),two="web-"+crypto.randomUUID();
let call;
const panel=registerPanelBrowser({window:win,owns:e=>e===owner,allowed:()=>true,userData,ipcMain:{handle:(_channel,fn)=>{call=fn;}},
  scale:()=>screen.getDisplayMatching(win.getBounds()).scaleFactor});
const latest=id=>events.findLast(e=>e.id===id&&"url" in e);
async function until(id,test,what){
  for(const end=Date.now()+15000;Date.now()<end;await sleep(50)){const e=latest(id);if(e&&test(e))return e;}
  throw Error("Waited for "+what+": "+JSON.stringify(latest(id)));
}
try{
  await assert.rejects(call({},one,"navigate",url));
  await assert.rejects(call(owner,one,"navigate","file:///windows/"));
  await Promise.all([call(owner,one,"navigate",url+"/first"),call(owner,two,"navigate",url+"/second")]);
  await call(owner,one,"bounds",{x:0,y:65,width:440,height:500});
  await call(owner,two,"bounds",{x:450,y:65,width:440,height:500});
  await until(one,e=>e.url===url+"/first"&&e.title==="Panel first"&&!e.loading,"first page");
  await until(two,e=>e.url===url+"/second"&&!e.loading,"second page");
  await until(one,()=>events.some(e=>e.id===one&&e.favicon?.startsWith("iVBORw0KGgo")),"Edge site icon");
  await call(owner,one,"navigate",url+"/second");
  await until(one,e=>e.url===url+"/second"&&e.back&&!e.loading,"history");
  await call(owner,one,"back");
  await until(one,e=>e.url===url+"/first"&&e.forward&&e.title==="Panel first","back");
  await call(owner,two,"navigate",url+"/escape");
  await until(two,e=>e.url===url+"/escape"&&!e.loading,"escape page");
  await sleep(500);
  assert.equal(latest(two).url,url+"/escape","a page left http(s)");
  const signal=new AbortController().signal;
  const decision=(kind,tabId,input)=>panel.runDecision({kind,tabId,input,expiresAt:Date.now()+10000},signal);
  const seen=await decision("inspect",one);
  const activity=id=>events.filter(e=>e.id===id&&"operation" in e).map(e=>e.operation);
  assert.deepEqual(activity(one),["Reading",""]);
  assert.deepEqual(activity(two),[]);
  assert.equal(seen.url,url+"/first");
  assert.doesNotMatch(JSON.stringify(seen),/hidden-example/);
  const link=seen.elements.find(e=>e.role==="link"&&e.name==="Open forecast");
  assert.ok(link);
  const follow={tabId:one,snapshotId:seen.snapshotId,elementIndex:link.index,action:"click"};
  await assert.rejects(decision("act",two,follow));
  await decision("act",one,follow);
  assert.equal((await decision("inspect",one)).url,url+"/forecast");
  assert.equal((await decision("inspect",two)).url,url+"/escape");
  await assert.rejects(decision("act",one,follow));
  assert.deepEqual(activity(one).slice(-2),["Interacting",""],"failed actions also clear the working indicator");
  await call(owner,one,"share",true);
  assert.equal(panel.sharedContext(one).windowsTab.id,one);
  await call(owner,one,"hide");
  assert.equal(panel.sharedContext(one),undefined,"a hidden tab is still shared without a grant check");
  await call(owner,one,"bounds",{x:0,y:65,width:440,height:500});
  await call(owner,one,"share",false);
  await call(owner,two,"close");
  await assert.rejects(decision("inspect",two));
  console.log("PASS: two WebView2 tabs displayed together, independent navigation and history, http(s) only, tab-bound link navigation, post-action observation, stale-snapshot rejection, sharing, hide/restore and close.");
}catch(e){console.error(e);process.exitCode=1;}
finally{clearTimeout(timeout);await panel.reset();win.destroy();fixture.closeAllConnections();fixture.close();app.exit(process.exitCode??0);}

}).catch(e=>{console.error(e);app.exit(1);});
