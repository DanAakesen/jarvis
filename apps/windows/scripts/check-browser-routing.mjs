import {app,BrowserWindow,WebContentsView,session} from "electron";
import assert from "node:assert/strict";
import {mkdtempSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {registerPanelBrowser} from "../electron/panel-browser.mjs";
import {workspaceFeed} from "../electron/workspace-feed.mjs";
import {createChatTransport} from "../electron/chat-transport.mjs";
import {createVoiceTransport} from "../electron/voice-transport.mjs";

const temp=mkdtempSync(join(tmpdir(),"jarvis-routing-"));
app.setPath("userData",temp);
setTimeout(()=>{console.error("Routing test timed out.");app.exit(1);},90000).unref();

async function check(){
  const {createServer}=await import("vite");
  const vite=await createServer({root:resolve(process.env.JARVIS_BACKEND_SOURCE??"../backend"),configFile:false,envDir:false,cacheDir:join(temp,"vite"),
    server:{middlewareMode:true,watch:null,hmr:false},optimizeDeps:{noDiscovery:true,include:[]}});
  const load=p=>vite.ssrLoadModule("/src/core/"+p+".ts");
  const {WorkspaceCommandBroker}=await load("workspace-commands");
  const {windowsTurn,withVoiceTab,sharedVoiceTab}=await load("windows-origin");
  const {createBrowserAgent}=await load("browser-agent");
  const broker=new WorkspaceCommandBroker(),owner="fixture",lease=crypto.randomUUID();
  const ids=[0,1].map(()=>"web-"+crypto.randomUUID());
  const win=new BrowserWindow({show:false,width:900,height:600});
  await win.loadURL("about:blank");
  let call;
  const panel=registerPanelBrowser({window:win,owns:e=>e===owner,allowed:()=>true,session,WebContentsView,ipcMain:{handle:(_,fn)=>call=fn}});
  const tabs=[];
  for(const [i,id] of ids.entries()){
    await call(owner,id,"register");
    await call(owner,id,"bounds",{x:0,y:250*i,width:500,height:245});
    const tab=win.contentView.children.at(-1).webContents;
    if(!i)tab.session.protocol.handle("https",r=>new Response("<title>Same title</title>"+(new URL(r.url).pathname==="/forecast"?"Forecast ready":'<a href="/forecast">Forecast</a><input aria-label="City"><select aria-label="Days"><option>One</option><option>Two</option></select><input type="password" aria-label="Private">'),{headers:{"Content-Type":"text/html"}}));
    await call(owner,id,"navigate","https://example.org/page"+i);tabs.push(tab);
  }
  await call(owner,ids[0],"share",true);
  let ready,disconnect;
  const untilReady=()=>new Promise(r=>ready=r);
  const feed=workspaceFeed(async(method,path,body,headers)=>{
    if(path==="/now/events"){
      assert.equal(headers["x-jarvis-windows-client"],lease);
      const client=broker.connect(owner,()=>true,false,lease);
      return new Response(new ReadableStream({start(controller){
        const send=(name,data)=>{controller.enqueue(new TextEncoder().encode("event: "+name+"\ndata: "+JSON.stringify(data)+"\n\n"));return true;};
        const close=broker.windowsBrowser.connect(owner,client.sessionId,frame=>send(frame.kind==="cancel"?"windows-browser-cancel":"windows-browser",frame));
        disconnect=()=>{close();client.close();controller.close();};
        send("workspace-ready",{sessionId:client.sessionId,windowsTurnOrigin:true,windowsVoiceTab:true});
      }}));
    }
    if(path==="/now/workspace/state"){
      const {sessionId,...snapshot}=body;
      assert(broker.updateSnapshot(owner,sessionId,snapshot,headers["x-jarvis-windows-client"]));
    }else{
      assert.equal(method,"POST");
      assert(broker.windowsBrowser.receipt(owner,body.sessionId,path.split("/").at(-2),body.tabId,body.success,body.result));
    }
    return new Response("{}");
  },e=>{if(e.type==="ready")ready();},panel.runDecision,panel.sharedContext);
  const start=untilReady();feed.start(lease);await start;
  const snapshot=i=>({device:{kind:"desktop",label:"Jarvis Windows"},contextPanelOpen:true,view:{page:"home",focusedViewId:ids[i]},
    windows:ids.map((viewId,n)=>({viewId,title:"Same title",front:i===n,state:"open",pinned:false,placement:"auto"}))});
  await feed.publish(lease,snapshot(0));
  const captured=feed.captureOrigin();
  let submitted;
  const chat=createChatTransport(async(_method,path,body)=>{
    if(path==="/conversation/sessions"){
      await feed.publish(lease,snapshot(1));
      return Response.json({id:"1"});
    }
    submitted=body;throw Error("Intercepted");
  },()=>{},feed);
  await assert.rejects(chat.send("Open forecast"),/Intercepted/);
  assert.equal(submitted.windowsOrigin.tabId,ids[0]);
  assert.equal(submitted.sharedScreenContext.windowsTab.id,ids[0]);
  const origin=broker.resolveWindowsOrigin(owner,submitted.windowsOrigin);
  assert(origin);
  const web=broker.connect(owner,()=>{throw Error("Wrong desktop client");},true);
  broker.updateSnapshot(owner,web.sessionId,{device:{kind:"desktop"},contextPanelOpen:false,windows:[]});
  const next=untilReady();disconnect();await next;
  await feed.publish(lease,snapshot(1));
  const fresh=await feed.resolveOrigin(captured);
  assert.notEqual(fresh.sessionId,submitted.windowsOrigin.sessionId);
  assert.equal(fresh.tabId,ids[0]);
  class Socket extends EventTarget{
    readyState=1;bufferedAmount=0;
    send(data){this.frame=JSON.parse(data);}
    close(){}
  }
  const socket=new Socket();
  const voice=createVoiceTransport({origin:"https://example.org",owner:async()=>({token:"fixture"}),emit(){},origins:feed,connect:()=>socket});
  await voice.start(captured);
  socket.dispatchEvent(new MessageEvent("message",{data:JSON.stringify({type:"jarvis.session.ready"})}));
  voice.send({type:"jarvis.voice.input_audio.append",audio:"AAAA"});
  assert.deepEqual(socket.frame.windowsOrigin,fresh);
  assert.equal(socket.frame.windowsTabGrant,captured.share.windowsTab.grant);
  const voiceOrigin=withVoiceTab(broker.resolveWindowsOrigin(owner,fresh),socket.frame.windowsTabGrant);
  assert.equal(sharedVoiceTab(voiceOrigin).windowsTab.id,ids[0]);
  voice.send({type:"jarvis.voice.input_audio.append",audio:"AAAA"});
  assert.equal(socket.frame.windowsTabGrant,undefined);
  voice.reset();

  const signal=new AbortController().signal;
  const granted={...origin,grant:captured.share.windowsTab.grant};
  const inspect=()=>broker.requestWindowsBrowser(granted,{kind:"inspect",tabId:ids[0]},signal);
  for(const [name,action,fields] of [["City","type",{text:"Vejle"}],["Days","select",{value:"Two"}]]){
    const snap=await inspect();
    assert(!snap.elements.some(el=>el.name==="Private"));
    const field=snap.elements.find(el=>el.name===name);
    assert(field);
    await broker.requestWindowsBrowser(granted,{kind:"act",tabId:ids[0],input:{tabId:ids[0],snapshotId:snap.snapshotId,action,elementIndex:field.index,...fields}},signal);
  }
  assert.equal(await tabs[0].executeJavaScript("document.querySelector('input').value+document.querySelector('select').value"),"VejleTwo");
  const before=await inspect();
  const link=before.elements.find(e=>e.role==="link"&&e.name==="Forecast");
  assert(link);
  const request={principal:{objectId:owner},server:{ownerObjectId:owner,workspaceCommands:{
    requestWindowsBrowser:broker.requestWindowsBrowser.bind(broker),execute:async()=>undefined},
    jarvisTools:{get:()=>{throw Error("Unexpected PC bridge request");}}},
    requireSharedScreenContext:true,sharedScreenContext:submitted.sharedScreenContext,log:{info(){},warn(){}}};
  const reached=()=>tabs[0].getURL()==="https://example.org/forecast";
  let verified=false;
  const agent=createBrowserAgent({decide:async()=>reached()?{operation:"done",confidence:1}:{operation:"click",targetIndex:link.index,confidence:1}},
    {generateText:async()=>null,verifyCompletion:async()=>verified=reached()});
  const result=await windowsTurn.run(origin,()=>agent.runSharedTask({goal:"Open forecast",screenDescription:"Shared tab"},request,signal));
  assert.equal(result.status,"completed");
  assert(verified&&reached());
  assert.equal(tabs[1].getURL(),"https://example.org/page1");
  await call(owner,ids[0],"navigate","https://example.org/page0");
  verified=false;
  const spoken=await windowsTurn.run(voiceOrigin,()=>agent.runSharedTask(
    {goal:"Open forecast",screenDescription:"Shared tab"},{...request,sharedScreenContext:sharedVoiceTab(voiceOrigin)},signal));
  assert.equal(spoken.status,"completed");assert(verified&&reached());
  assert.equal(tabs[1].getURL(),"https://example.org/page1");
  const pending=panel.runDecision({kind:"inspect",tabId:ids[0],grant:granted.grant,expiresAt:Date.now()+5000},signal);
  const rejected=assert.rejects(pending);
  await call(owner,ids[0],"share",false);
  await rejected;
  assert.throws(()=>feed.confirmShare(captured),/Sharing ended/);
  await call(owner,ids[0],"share",true);
  assert.throws(()=>feed.confirmShare(captured),/Sharing ended/);
  await assert.rejects(inspect());
  feed.stop(lease);disconnect();web.close();panel.reset();await vite.close();
  console.log("Original Chat and Voice tab, reconnect, Decision loop, post-action check, second tab and grant revocation passed.");
}
app.whenReady().then(check).then(()=>app.exit(0)).catch(e=>{console.error(e);app.exit(1);});
