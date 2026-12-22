const {app,BrowserWindow}=require('electron');
const {mkdtempSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
app.setPath('userData',mkdtempSync(join(tmpdir(),'jarvis-stage-check-')));
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('autoplay-policy','no-user-gesture-required');
const deadline=setTimeout(()=>{console.error('Desktop check timed out');app.exit(1)},90000);
// Needs the vite dev server on 127.0.0.1:5178. Every source is a drawn canvas: nothing on this PC is captured.
void app.whenReady().then(async()=>{
 const win=new BrowserWindow({width:1280,height:840,useContentSize:true,show:false,webPreferences:{offscreen:true,backgroundThrottling:false,sandbox:true,contextIsolation:true}});
 const wc=win.webContents;
 wc.setFrameRate(30);wc.setAudioMuted(true);
 wc.session.setPermissionRequestHandler((_,__,reply)=>reply(false));
 await win.loadURL("http://127.0.0.1:5178/");
 await wc.executeJavaScript(`(async()=>{
   const dep=name=>performance.getEntriesByType('resource').find(r=>r.name.includes('/deps/'+name+'.js'))?.name;
   const {default:React}=await import(dep('react'));
   const {default:dom}=await import(dep('react-dom_client'));
   const {CameraCapture}=await import('/src/chat/CameraCapture.tsx');
   const {VisualShareProvider,useVisualFeed,ShareStatus}=await import('/src/chat/useVisualFeed.tsx');
   const wait=async predicate=>{
     for(let i=0;i<150;i++){if(predicate())return;await new Promise(r=>setTimeout(r,30));}
     throw Error("Timeout: "+predicate);
   };
   const check=(ok,message)=>{if(!ok)throw Error(message)};
   document.getElementById('root').style.display='none';
   const host=document.createElement('div');document.body.append(host);
   const root=dom.createRoot(host);
   const canvas=document.createElement("canvas");
   canvas.width=640;canvas.height=360;
   const ctx=canvas.getContext("2d");
   ctx.fillStyle="orange";
   setInterval(()=>ctx.fillRect(0,0,640,360),50);
   let track,photo,feed,selected,handedBack,refusal;
   const tracks=[];
   function stream(options){
     check(options.audio===false,"audio requested");
     const stream=canvas.captureStream(10);
     track=stream.getVideoTracks()[0];
     tracks.push(track);
     return stream;
   }
   const jarvis={kind:"jarvis",id:"window:77:0",name:"Jarvis window"};
   const main={kind:"screen",id:"screen:1:0",name:"Screen 1 · 1920×1080 · main"};
   const second={kind:"screen",id:"screen:2:0",name:"Screen 2 · 2560×1440"};
   let choices=[jarvis,main,second];
   const stops=new Set();
   const stopMedia=()=>stops.forEach(fn=>fn());
   navigator.mediaDevices.getUserMedia=async o=>stream(o);
   navigator.mediaDevices.getDisplayMedia=async o=>{
     check(selected,"captured without a choice");
     const result=stream(o),id=handedBack||selected;
     track.getSettings=()=>({displaySurface:id.startsWith("screen:")?"monitor":"window",deviceId:id});
     return result;
   };
   window.jarvisWindow={prepareCamera:async()=>{},onMediaStop:fn=>{stops.add(fn);return ()=>stops.delete(fn)},
     listDisplays:async()=>choices,chooseDisplay:async id=>{if(refusal)throw Error(refusal);selected=id}};
   root.render(React.createElement(CameraCapture,{onPhoto:f=>photo=f,onClose:()=>root.render(null)}));
   const button=title=>[...host.querySelectorAll('button')].find(b=>b.innerText===title||b.ariaLabel===title);
   await wait(()=>button("Take photo")&&!button("Take photo").disabled);
   button("Take photo").click();
   await wait(()=>photo&&track.readyState==="ended");
   const image=await createImageBitmap(photo);
   check(photo.type==="image/jpeg"&&image.width===640&&image.height===360,"invalid capture");
   image.close();

   const call=await import('/src/chat/live-video.ts');
   // End closes the photo camera too, also while its permission is still being asked for.
   let closed=0;
   const openPhoto=()=>root.render(React.createElement(CameraCapture,{onPhoto:()=>{},onClose:()=>{closed++;root.render(null)}}));
   openPhoto();await wait(()=>button("Take photo")&&!button("Take photo").disabled);
   call.stopAllCaptures();await wait(()=>closed===1&&track.readyState==="ended"&&!button("Take photo"));
   let allow;navigator.mediaDevices.getUserMedia=o=>new Promise(resolve=>allow=()=>resolve(stream(o)));
   const earlier=track;openPhoto();await wait(()=>allow);call.stopAllCaptures();allow();
   await wait(()=>closed===2&&track!==earlier&&track.readyState==="ended"&&!button("Take photo"));
   navigator.mediaDevices.getUserMedia=async o=>stream(o);

   function Probe(){feed=useVisualFeed();return null;}
   root.render(React.createElement(VisualShareProvider,null,React.createElement(Probe),React.createElement(ShareStatus)));
   await wait(()=>feed&&feed.actions.length===3);
   const preview=()=>host.querySelector(".share-preview");
   const playing=()=>host.querySelector(".share-preview video")?.readyState>=2;
   const gone=async what=>{await wait(()=>!preview()&&track.readyState==="ended");check(!feed.sample(),what+": stale frame");};
   const jarvisAction=()=>feed.actions[0].run("composer"),screenAction=()=>feed.actions[1].run("composer"),cameraAction=()=>feed.actions[2].run("composer");

   // The Jarvis window is taken by its own identity, never picked from a list; hiding keeps the frames and Stop.
   jarvisAction();await wait(playing);
   check(selected===jarvis.id&&!feed.picking&&feed.feed.label==="Jarvis window","Jarvis was not captured by identity");
   check(feed.sample().source==="screen"&&feed.sample().frame.startsWith("/9j/"),"wrong frame");
   check(host.querySelector(".visual-feed").innerText.includes("One frame with each sent message"),"preview not told apart from sent");
   check(host.querySelectorAll("video").length===1,"duplicate preview");
   button("Hide preview").click();await wait(()=>preview().classList.contains("is-hidden"));
   check(!!feed.sample()&&!!host.querySelector(".share-preview__stop"),"hiding lost the frames or Stop");
   window.dispatchEvent(new Event("blur"));window.dispatchEvent(new Event("focus"));
   check(track.readyState==="live"&&!!feed.sample(),"a focus change stopped the feed");
   host.querySelector(".share-preview__stop").click();await gone("preview Stop");

   // Two monitors: the one that asked chooses, and only that display is captured.
   selected=null;screenAction();await wait(()=>feed.picking);
   check(feed.picking.owner==="composer"&&feed.picking.monitors.map(m=>m.id).join()===main.id+","+second.id,"wrong monitor list");
   check(!selected&&!preview(),"captured before a monitor was chosen");
   feed.chooseMonitor(second);await wait(playing);
   check(selected===second.id&&feed.feed.label===second.name,"the other monitor was captured");
   screenAction();await wait(()=>feed.picking);
   feed.cancelPick("someone else");await new Promise(r=>setTimeout(r,60));
   check(!!feed.picking,"another composer cancelled the choice");
   feed.cancelPick("composer");await wait(()=>!feed.picking);
   check(track.readyState==="live"&&feed.feed.label===second.name,"cancelling the choice stopped the share");
   button("Stop sharing").click();await gone("composer Stop");
   choices=[jarvis,main];
   screenAction();await wait(playing);
   check(selected===main.id&&!feed.picking,"one monitor still asked");
   // Windows ending the source (a screen unplugged, "Stop sharing" in the system bar) is said out loud.
   track.dispatchEvent(new Event("mute"));await wait(()=>preview().innerText.includes("Paused"));
   track.dispatchEvent(new Event("unmute"));await wait(()=>!preview().innerText.includes("Paused"));
   track.dispatchEvent(new Event("ended"));await gone("external end");
   check(feed.error.includes("no longer available"),"external end was silent");

   // Nothing stands in for the chosen source: another source, a refusal and an empty list all share nothing.
   handedBack=jarvis.id;screenAction();await wait(()=>feed.error.includes("different source"));
   await gone("wrong source");handedBack=null;
   refusal="That screen is no longer connected. Choose again.";
   const before=track;screenAction();await wait(()=>feed.error===refusal);
   check(!preview()&&track===before,"a refused choice still captured");refusal=null;
   choices=[jarvis];selected=null;screenAction();await wait(()=>feed.error.includes("no screen to share"));
   check(!selected&&!preview(),"the app stood in for a screen");
   choices=[main];jarvisAction();await wait(()=>feed.error.includes("Jarvis window cannot be shared"));
   check(!selected&&!preview(),"a screen stood in for the app");
   choices=[jarvis,main,second];

   cameraAction();await wait(playing);
   check(!!feed.sample()&&host.querySelector("video").classList.contains("is-mirrored"),"camera preview");
   button("Mirror preview").click();await wait(()=>!host.querySelector("video").classList.contains("is-mirrored"));
   stopMedia();await gone("media stop");

   let grant;
   const delayed=()=>{grant=null;navigator.mediaDevices.getUserMedia=o=>new Promise(resolve=>grant=()=>resolve(stream(o)));};
   const late=async end=>{
     delayed();cameraAction();await wait(()=>grant);
     const old=track;end();grant();
     await wait(()=>track!==old&&track.readyState==="ended"&&!preview()&&!host.querySelector("[role=status]"));
     check(!feed.sample(),"late permission leaked");
   };
   await late(()=>feed.stop());
   // A choice made during a Live call ends with it, so a late permission never leaves the camera on; a call that only fails or drops leaves a feed chosen before it alone.
   call.callBegan();
   await late(()=>call.callOver());
   call.callBegan();screenAction();await wait(()=>feed.picking);
   call.callOver();await wait(()=>!feed.picking);
   navigator.mediaDevices.getUserMedia=async o=>stream(o);
   cameraAction();await wait(playing);
   call.callBegan();call.callOver();
   check(track.readyState==="live"&&!!feed.sample(),"a feed chosen before the call was stopped by the call ending");
   // A feed chosen before the call is the call's one capture: another choice is refused until Stop.
   call.callBegan();cameraAction();await wait(()=>feed.error.includes("Stop the sharing in hand"));
   check(track.readyState==="live"&&!!feed.sample(),"a refused choice took the running feed away");
   call.callOver();feed.stop();await gone("Stop before a call's own choice");
   call.callBegan();cameraAction();await wait(playing);
   call.callOver();await gone("camera started for a call");

   // A Live call holds one capture, whichever composer asks for another.
   const liveTracks=()=>tracks.filter(t=>t.readyState==="live").length;
   const onCall=async share=>{
     root.render(React.createElement(VisualShareProvider,{chat:{state:{liveCall:!!share,liveShare:share},live:false}},React.createElement(Probe),React.createElement(ShareStatus)));
     await new Promise(r=>setTimeout(r,60));
   };
   const caption=()=>host.querySelector(".visual-feed small").innerText;
   const refused=()=>feed.error.includes("Stop the sharing in hand");
   call.callBegan();await onCall({state:"off"});
   check(liveTracks()===0,"a capture was left over");
   delayed();cameraAction();await wait(()=>grant);
   feed.actions[2].run("popover");await wait(refused);
   grant();await wait(playing);
   check(liveTracks()===1,"a second pick while starting left two captures");
   feed.setError("");await wait(()=>!feed.error);
   feed.actions[1].run("popover");await wait(refused);
   navigator.mediaDevices.getUserMedia=async o=>stream(o);
   feed.actions[2].run("popover");await new Promise(r=>setTimeout(r,150));
   check(!feed.picking&&liveTracks()===1&&feed.busy,"a second pick while sharing was taken");
   await onCall({state:"running",source:"camera",label:"Camera"});
   check(caption()==="Shared live with Jarvis","the shared camera was not named as shared");
   await onCall({state:"running",source:"screen",label:second.name});
   check(caption()==="Not shared with Jarvis yet","a preview of another source read as shared");
   feed.stop();await gone("Stop on a call");
   check(liveTracks()===0,"Stop left a capture on");
   await onCall({state:"stopped",source:"camera",label:"Camera"});
   cameraAction();await wait(playing);
   check(liveTracks()===1,"a choice after Stop was refused");
   feed.stop();await gone("Stop after a second choice");
   delayed();cameraAction();await wait(()=>grant);
   call.callOver();call.callBegan();grant();
   await wait(()=>liveTracks()===0&&!preview()&&!host.querySelector("[role=status]"));
   navigator.mediaDevices.getUserMedia=async o=>stream(o);
   screenAction();await wait(()=>feed.picking);
   cameraAction();await wait(playing);
   check(!feed.picking&&liveTracks()===1,"an open picker survived the capture");
   call.callOver();await gone("End");

   // Without a call a new Chat choice replaces the old one, and a call beginning and ending leaves it alone.
   await onCall(null);
   cameraAction();await wait(playing);cameraAction();await new Promise(r=>setTimeout(r,150));await wait(playing);
   check(liveTracks()===1,"a second Chat choice did not replace the first");
   call.callBegan();call.callOver();await new Promise(r=>setTimeout(r,60));
   check(liveTracks()===1&&!!feed.sample(),"a Chat capture was stopped by a call");
   feed.stop();await gone("Chat Stop");

   // Switching source ends the old capture, and a screen list that answers after a newer choice opens nothing.
   cameraAction();await wait(playing);
   screenAction();await wait(()=>feed.picking);feed.chooseMonitor(second);
   await wait(()=>playing()&&feed.feed.label===second.name);
   check(liveTracks()===1,"switching source left the old capture on");
   let answer;window.jarvisWindow.listDisplays=()=>new Promise(resolve=>answer=()=>resolve(choices));
   screenAction();await wait(()=>answer);
   cameraAction();await wait(()=>playing()&&feed.feed.label==="Camera");
   answer();await new Promise(r=>setTimeout(r,150));
   check(!feed.picking&&!feed.starting&&liveTracks()===1&&feed.feed.label==="Camera","a late screen list took over a newer choice");
   window.jarvisWindow.listDisplays=async()=>choices;
   feed.stop();await gone("Stop after switching");

   // End stops everything this PC is capturing or still asking for, including what was chosen before the call.
   const end=()=>{call.callOver();call.stopAllCaptures();};
   const quiet=what=>check(!preview()&&liveTracks()===0&&!feed.picking&&!feed.starting,what);
   // Moving to another composer (widget to Chat) keeps the one preview on the same live track.
   cameraAction();await wait(playing);
   const shared=track;
   root.render(React.createElement(VisualShareProvider,{chat:{state:{liveCall:false,liveShare:null},live:false}},React.createElement(Probe),React.createElement(ShareStatus,{key:"chat"})));
   await new Promise(r=>setTimeout(r,60));
   check(shared.readyState==="live"&&host.querySelector(".share-preview video").srcObject.getVideoTracks()[0]===shared&&!!feed.sample(),"moving to another composer left a dead preview");
   call.callBegan();end();await gone("End of a share chosen before the call");
   shared.dispatchEvent(new Event("ended"));await new Promise(r=>setTimeout(r,60));
   check(!feed.error&&!preview(),"a stale track spoke after End");
   await late(()=>{call.callBegan();end();});
   let listed;window.jarvisWindow.listDisplays=()=>new Promise(resolve=>listed=()=>resolve(choices));
   screenAction();await wait(()=>listed);call.callBegan();end();listed();await new Promise(r=>setTimeout(r,150));
   quiet("a screen list that answered after End opened a choice or share");
   window.jarvisWindow.listDisplays=async()=>choices;
   screenAction();await wait(()=>feed.picking);call.callBegan();end();await wait(()=>!feed.picking);
   quiet("End left a monitor choice open");
   navigator.mediaDevices.getUserMedia=async o=>stream(o);

   screenAction();await wait(()=>feed.picking);feed.chooseMonitor(main);await wait(playing);
   window.__check={wait,preview,playing,stop:()=>feed.stop()};
 })()`);

 // Real input, as a mouse would send it: the preview moves and never leaves the window.
 const box=()=>wc.executeJavaScript(`(()=>{const r=document.querySelector(".share-preview").getBoundingClientRect();
   const g=document.querySelector(".share-preview__grip").getBoundingClientRect();
   return {left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,gx:Math.round(g.left+20),gy:Math.round(g.top+g.height/2),w:innerWidth,h:innerHeight}})()`);
 // Longer than the width transition, so the settled place is what is measured.
 const settle=()=>new Promise(r=>setTimeout(r,500));
 const drag=async(x,y)=>{
   const from=await box();
   wc.sendInputEvent({type:'mouseMove',x:from.gx,y:from.gy});
   wc.sendInputEvent({type:'mouseDown',x:from.gx,y:from.gy,button:'left',clickCount:1});
   wc.sendInputEvent({type:'mouseMove',x,y,button:'left',modifiers:['leftbuttondown']});
   wc.sendInputEvent({type:'mouseUp',x,y,button:'left',clickCount:1});
   await settle();
   return box();
 };
 const inside=(b,what)=>{if(b.left<7||b.top<7||b.right>b.w-7||b.bottom>b.h-7)throw Error(what+" left the window: "+JSON.stringify(b));};
 wc.focus();
 const start=await box();inside(start,"new preview");
 const topLeft=await drag(1,1);inside(topLeft,"drag to the top left");
 if(topLeft.left>9||topLeft.top>9)throw Error("drag did not move the preview: "+JSON.stringify(topLeft));
 const bottomRight=await drag(1279,839);inside(bottomRight,"drag to the bottom right");
 if(bottomRight.right<bottomRight.w-9)throw Error("drag did not reach the far edge: "+JSON.stringify(bottomRight));
 await wc.executeJavaScript(`document.querySelector(".share-preview__grip").dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowLeft",bubbles:true}))`);
 await settle();
 const nudged=await box();
 if(Math.abs(bottomRight.left-nudged.left-16)>1)throw Error("arrow key did not move the preview");
 await wc.executeJavaScript(`document.querySelector('[aria-label="Enlarge preview"]').click()`);
 await settle();
 const wide=await box();inside(wide,"enlarged preview");
 if(wide.width<=start.width)throw Error("enlarge did not grow the preview");
 win.setContentSize(760,560);await settle();await settle();
 inside(await box(),"preview after the window shrank");
 const held=await wc.executeJavaScript(`document.documentElement.hasAttribute("data-interactive")`);
 if(held)throw Error("drag left the window click-blocking");
 await wc.executeJavaScript(`window.__check.stop();window.__check.wait(()=>!window.__check.preview())`);
 console.log("Photo, Jarvis and monitor identity, wrong source, external end, preview move and clamp, stop, late grant, a choice outliving a Live call and one capture at a time on a call passed.");
 clearTimeout(deadline);app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
