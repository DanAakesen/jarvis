import {app,BrowserWindow} from "electron";
import assert from "node:assert/strict";
import {mkdtempSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {createServer} from "node:http";
import {once} from "node:events";
import {registerPanelBrowser} from "../electron/panel-browser.mjs";
import {startBrowserHost} from "../electron/browser-host.mjs";
import {workspaceFeed} from "../electron/workspace-feed.mjs";
import {createChatTransport} from "../electron/chat-transport.mjs";
import {createVoiceTransport} from "../electron/voice-transport.mjs";

const temp=mkdtempSync(join(tmpdir(),"jarvis-routing-"));
app.setPath("userData",temp);
setTimeout(()=>{console.error("Routing test timed out.");app.exit(1);},90000).unref();

async function check(){
  const {createServer:createViteServer}=await import("vite");
  const vite=await createViteServer({root:resolve(process.env.JARVIS_BACKEND_SOURCE??"../backend"),configFile:false,envDir:false,cacheDir:join(temp,"vite"),
    server:{middlewareMode:true,watch:null,hmr:false},optimizeDeps:{noDiscovery:true,include:[]}});
  const load=p=>vite.ssrLoadModule("/src/core/"+p+".ts");
  const {WorkspaceCommandBroker}=await load("workspace-commands");
  const {windowsTurn,withVoiceTab,sharedVoiceTab}=await load("windows-origin");
  const {createBrowserAgent}=await load("browser-agent");
  const broker=new WorkspaceCommandBroker(),owner="fixture",lease=crypto.randomUUID();
  const ids=[0,1].map(()=>"web-"+crypto.randomUUID());
  const win=new BrowserWindow({show:false,width:900,height:600});
  await win.loadURL("about:blank");
  // The WebView2 helper cannot be handed a fake HTTPS origin, so the two pages come from a local server.
  const fixture=createServer((r,res)=>{res.writeHead(200,{"Content-Type":"text/html"});
    res.end("<title>Same title</title>"+(r.url==="/forecast"?"Forecast ready":'<a href="/forecast">Forecast</a><input aria-label="City"><select aria-label="Days"><option>One</option><option>Two</option></select><input type="password" aria-label="Private">'));});
  fixture.listen(0,"127.0.0.1");await once(fixture,"listening");
  const site="http://127.0.0.1:"+fixture.address().port;
  let call,host;
  const panel=registerPanelBrowser({window:win,owns:e=>e===owner,allowed:()=>true,userData:temp,ipcMain:{handle:(_,fn)=>call=fn},startHost:o=>host=startBrowserHost(o)});
  const evaluate=(i,script)=>host.request("evaluate",{tab:ids[i],script});
  for(const [i,id] of ids.entries()){
    await call(owner,id,"register");
    await call(owner,id,"bounds",{x:0,y:250*i,width:500,height:245});
    await call(owner,id,"navigate",site+"/page"+i);
  }
  // Navigation answers at once; a page counts as loaded once it shows the address asked for and is complete.
  const loaded=async(i,url)=>{for(let n=0;n<100&&await evaluate(i,'location.href+" "+document.readyState').catch(()=>"")!==url+" complete";n++)await new Promise(r=>setTimeout(r,50));};
  await loaded(0,site+"/page0");await loaded(1,site+"/page1");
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
  assert.equal(await evaluate(0,"document.querySelector('input').value+document.querySelector('select').value"),"VejleTwo");
  const before=await inspect();
  const link=before.elements.find(e=>e.role==="link"&&e.name==="Forecast");
  assert(link);
  const request={principal:{objectId:owner},server:{ownerObjectId:owner,workspaceCommands:{
    requestWindowsBrowser:broker.requestWindowsBrowser.bind(broker),execute:async()=>undefined},
    jarvisTools:{get:()=>{throw Error("Unexpected PC bridge request");}}},
    requireSharedScreenContext:true,sharedScreenContext:submitted.sharedScreenContext,log:{info(){},warn(){}}};
  const reached=async()=>await evaluate(0,"location.href")===site+"/forecast";
  let verified=false;
  const agent=createBrowserAgent({decide:async()=>await reached()?{operation:"done",confidence:1}:{operation:"click",targetIndex:link.index,confidence:1}},
    {generateText:async()=>null,verifyCompletion:async()=>{
      verified=await reached();
      return {status:verified?"complete":"not_complete"};
    }});
  const result=await windowsTurn.run(origin,()=>agent.runSharedTask({goal:"Open forecast",screenDescription:"Shared tab"},request,signal));
  assert.equal(result.status,"completed");
  assert(verified&&await reached());
  assert.equal(await evaluate(1,"location.href"),site+"/page1");
  await call(owner,ids[0],"navigate",site+"/page0");
  await loaded(0,site+"/page0");
  verified=false;
  const spoken=await windowsTurn.run(voiceOrigin,()=>agent.runSharedTask(
    {goal:"Open forecast",screenDescription:"Shared tab"},{...request,sharedScreenContext:sharedVoiceTab(voiceOrigin)},signal));
  assert.equal(spoken.status,"completed");assert(verified&&await reached());
  assert.equal(await evaluate(1,"location.href"),site+"/page1");
  const pending=panel.runDecision({kind:"inspect",tabId:ids[0],grant:granted.grant,expiresAt:Date.now()+5000},signal);
  const rejected=assert.rejects(pending);
  await call(owner,ids[0],"share",false);
  await rejected;
  assert.throws(()=>feed.confirmShare(captured),/Sharing ended/);
  await call(owner,ids[0],"share",true);
  assert.throws(()=>feed.confirmShare(captured),/Sharing ended/);
  await assert.rejects(inspect());
  // Start without sharing. The owner shares the second real WebView2 tab during the same call.
  await feed.publish(lease,snapshot(1));
  const liveSocket=new Socket(),events=[];
  const live=createVoiceTransport({origin:"https://example.org",owner:async()=>({token:"fixture"}),emit:e=>events.push(e),
    origins:feed,revokeShare:panel.revokeShare,connect:()=>liveSocket});
  const receive=frame=>liveSocket.dispatchEvent(new MessageEvent("message",{data:JSON.stringify(frame)}));
  await live.start(feed.captureOrigin());
  receive({type:"jarvis.session.ready",windowsVoiceContextUpdates:true});
  live.send({type:"jarvis.voice.input_audio.append",audio:"AAAA"});
  assert.equal(liveSocket.frame.windowsTabGrant,undefined);
  await call(owner,ids[1],"share",true);
  await live.refresh();
  const update=liveSocket.frame;
  assert.equal(update.type,"jarvis.voice.windows.context");
  assert.equal(update.windowsOrigin.tabId,ids[1]);
  assert(!events.some(e=>e.type==="windows-share"&&e.tab));
  const midCall=withVoiceTab(broker.resolveWindowsOrigin(owner,update.windowsOrigin),update.windowsTabGrant);
  receive({type:"jarvis.voice.windows.context.result",revision:update.revision,applied:true});
  assert.equal(events.at(-1).tab.id,ids[1]);
  const readSecond=()=>broker.requestWindowsBrowser(midCall,{kind:"inspect",tabId:ids[1]},signal);
  // A local button with the same label as the reported control, without setting any browser preferences.
  await evaluate(1,`(()=>{const b=document.createElement("button");b.textContent="Afvis alle";
    b.onclick=()=>b.textContent="Clicked";document.body.prepend(b);return true;})()`);
  const second=await readSecond();
  assert.equal(second.url,site+"/page1");
  const button=second.elements.find(e=>e.name==="Afvis alle");
  assert(button);
  await broker.requestWindowsBrowser(midCall,{kind:"act",tabId:ids[1],input:{
    tabId:ids[1],snapshotId:second.snapshotId,elementIndex:button.index,action:"click"}},signal);
  assert.equal(await evaluate(1,"document.querySelector('button').textContent"),"Clicked");
  assert(await reached());
  // Reveal the previous tab without relying on permission to read a hidden tab.
  const secondSite=createServer((_req,res)=>{
    res.writeHead(200,{"Content-Type":"text/html"});
    res.end("<!doctype html><title>Other site</title><h1>Another origin</h1>");
  });
  secondSite.listen(0,"127.0.0.1");await once(secondSite,"listening");
  const destination="http://127.0.0.1:"+secondSite.address().port+"/other-site";
  await call(owner,ids[1],"hide");
  let revealed=0;
  const send=win.webContents.send.bind(win.webContents);
  win.webContents.send=(channel,event)=>{
    if(channel==="panel:state"&&event.reveal){
      assert.equal(event.id,ids[1]);
      assert.equal(event.revealUrl,destination);
      revealed++;
      void call(owner,event.id,"bounds",{x:0,y:250,width:500,height:245,reveal:event.reveal});
    }else send(channel,event);
  };
  const desktop=broker.resolveWindowsOrigin(owner,{sessionId:fresh.sessionId,surface:"desktop"});
  const opened=await broker.requestWindowsBrowser(desktop,{kind:"open",tabId:ids[1],create:false,url:destination},signal);
  win.webContents.send=send;
  assert.equal(revealed,1);
  assert.equal(opened.tabId,ids[1]);
  assert.equal((await readSecond()).url,destination);
  assert.equal(panel.sharedContext(ids[1])?.windowsTab.grant,update.windowsTabGrant);
  await evaluate(1,`(()=>{const list=document.createElement("section");list.setAttribute("aria-label","Headlines");
    list.style.cssText="height:100px;overflow:auto";list.innerHTML="<p>Headline</p>".repeat(20);
    document.body.style.minHeight="400vh";document.body.prepend(list);return true;})()`);
  for(const direction of ["down","up"]){
    const snapshot=await readSecond();
    const area=snapshot.elements.find(e=>e.role==="scroll area"&&e.name==="Headlines");
    assert(area);
    await broker.requestWindowsBrowser(midCall,{kind:"act",tabId:ids[1],input:{
      tabId:ids[1],snapshotId:snapshot.snapshotId,elementIndex:area.index,action:"scroll",direction}},signal);
    assert.equal(await evaluate(1,"document.querySelector('section').scrollTop > 0"),direction==="down");
    assert.equal(await evaluate(1,"window.scrollY"),0);
  }
  // The server can pick a page scroll by index even when the first real control scrolls a different list.
  for(const direction of ["down","up"]){
    const snapshot=await readSecond(),page=snapshot.elements[0];
    assert.equal(page.role,"scroll area");
    assert.equal(page.name,"Page");
    assert.equal(page.value,direction==="down"?"more below":"more above and below");
    const receipt=await broker.requestWindowsBrowser(midCall,{kind:"act",tabId:ids[1],input:{
      tabId:ids[1],snapshotId:snapshot.snapshotId,elementIndex:page.index,action:"scroll",direction}},signal);
    assert.equal(receipt.acted,true);
    assert.equal(receipt.action,"scroll");
    assert.equal(await evaluate(1,"window.scrollY > 0"),direction==="down");
    assert.equal(await evaluate(1,"document.querySelector('section').scrollTop"),0);
  }
  assert.equal((await readSecond()).elements[0].value,"more below");
  assert(await reached());
  await call(owner,ids[1],"share",false);
  await live.refresh();
  assert.equal(liveSocket.frame.revision,update.revision+1);
  assert.equal(liveSocket.frame.windowsTabGrant,undefined);
  await assert.rejects(readSecond());
  secondSite.close();
  live.reset();
  feed.stop(lease);disconnect();web.close();await panel.reset();fixture.close();await vite.close();
  console.log("Original Chat and Voice tab, reconnect, Decision loop, post-action check, second tab, mid-call share, click, hidden tab reuse across origins, indexed page and nested scrolling and revocation passed.");
}
app.whenReady().then(check).then(()=>app.exit(0)).catch(e=>{console.error(e);app.exit(1);});
