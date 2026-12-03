import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { app, BrowserWindow, WebContentsView, session } from "electron";
import { registerPanelBrowser } from "../electron/panel-browser.mjs";

app.setPath("userData",mkdtempSync(join(tmpdir(),"jarvis-panel-smoke-")));
const timeout=setTimeout(()=>{console.error("Native panel smoke timed out.");app.exit(1);},25000);
void app.whenReady().then(async()=>{
const fixture=createServer((req,res)=>{
  res.writeHead(200,{"content-type":"text/html"});
  res.end(`<title>Panel ${req.url==="/first"?"one":"two"}</title><p>Local browser fixture</p><a href="/forecast">Open forecast</a><form><input type="password" value="hidden-example"></form>`);
});
fixture.listen(0,"127.0.0.1");
await once(fixture,"listening");
const url="http://127.0.0.1:"+fixture.address().port;
const win=new BrowserWindow({width:900,height:600,show:false,webPreferences:{sandbox:true,contextIsolation:true}});
const owner={},one="web-"+crypto.randomUUID(),two="web-"+crypto.randomUUID();
let call;
const panel=registerPanelBrowser({window:win,WebContentsView,session,owns:e=>e===owner,allowed:()=>true,ipcMain:{handle:(_channel,fn)=>{call=fn;}}});
try{
  await win.loadURL("about:blank");
  await assert.rejects(call({},one,"navigate",url));
  await assert.rejects(call(owner,one,"navigate","file:///windows/"));
  await Promise.all([call(owner,one,"navigate",url+"/first"),call(owner,two,"navigate",url+"/second")]);
  await call(owner,one,"bounds",{x:400,y:65,width:440,height:200});
  await call(owner,two,"bounds",{x:400,y:269,width:440,height:200});
  const guests=win.contentView.children.filter(v=>v.webContents&&v.webContents!==win.webContents);
  assert.equal(guests.length,2);
  assert.equal(guests[0].webContents.getURL(),url+"/first");
  assert.equal(guests[1].webContents.getURL(),url+"/second");
  assert.notEqual(guests[0].webContents.session,win.webContents.session);
  assert.equal(guests[0].webContents.session,guests[1].webContents.session);
  assert.equal(await guests[0].webContents.executeJavaScript("typeof window.jarvisWindow"),"undefined");
  await call(owner,one,"navigate",url+"/second");
  assert.equal(guests[0].webContents.navigationHistory.canGoBack(),true);
  const loaded=once(guests[0].webContents,"did-finish-load");
  await call(owner,one,"back");await loaded;
  assert.equal(guests[0].webContents.getURL(),url+"/first");
  await call(owner,one,"hide");
  assert.ok(!win.contentView.children.includes(guests[0]));
  assert.equal(guests[0].webContents.getURL(),url+"/first");
  await call(owner,one,"bounds",{x:400,y:65,width:440,height:200});
  assert.ok(win.contentView.children.includes(guests[0]));
  const signal=new AbortController().signal;
  const decision=(kind,tabId,input)=>panel.runDecision({kind,tabId,input,expiresAt:Date.now()+10000},signal);
  const seen=await decision("inspect",one);
  assert.equal(seen.url,url+"/first");
  assert.doesNotMatch(JSON.stringify(seen),/hidden-example/);
  const link=seen.elements.find(e=>e.role==="link"&&e.name==="Open forecast");
  assert.ok(link);
  const follow={tabId:one,snapshotId:seen.snapshotId,elementIndex:link.index,action:"click"};
  await assert.rejects(decision("act",two,follow));
  await decision("act",one,follow);
  assert.equal((await decision("inspect",one)).url,url+"/forecast");
  assert.equal((await decision("inspect",two)).url,url+"/second");
  await assert.rejects(decision("act",one,follow));
  await call(owner,two,"close");
  assert.ok(!win.contentView.children.includes(guests[1]));
  console.log("PASS: two native browser tabs displayed together, independent navigation and history, isolated browsing session, tab-bound link navigation, post-action observation, stale-snapshot rejection, hide/restore and close.");
}catch(e){console.error(e);process.exitCode=1;}
finally{clearTimeout(timeout);panel.reset();win.destroy();fixture.closeAllConnections();fixture.close();app.exit(process.exitCode??0);}

}).catch(e=>{console.error(e);app.exit(1);});
