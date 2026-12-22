const {app,BrowserWindow}=require('electron');
const {mkdtempSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
app.setPath('userData',mkdtempSync(join(tmpdir(),'jarvis-stage-check-')));
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('autoplay-policy','no-user-gesture-required');
const deadline=setTimeout(()=>{console.error('Desktop check timed out');app.exit(1)},90000);
void app.whenReady().then(async()=>{
 const win=new BrowserWindow({width:1280,height:840,useContentSize:true,show:false,webPreferences:{offscreen:true,backgroundThrottling:false,sandbox:true,contextIsolation:true}});
 const wc=win.webContents;
 wc.setFrameRate(30);wc.setAudioMuted(true);
 wc.session.setPermissionRequestHandler((_,__,reply)=>reply(false));
 await win.loadURL("http://127.0.0.1:5178/");
 const failed=await wc.executeJavaScript(`(async()=>{
   const dep=name=>performance.getEntriesByType('resource').find(r=>r.name.includes('/deps/'+name+'.js'))?.name;
   const {default:React}=await import(dep('react'));
   const {default:dom}=await import(dep('react-dom_client'));
   const {CameraCapture}=await import('/src/chat/CameraCapture.tsx');
   const {useVisualFeed}=await import('/src/chat/useVisualFeed.tsx');
   const wait=async predicate=>{
     for(let i=0;i<150;i++){if(predicate())return;await new Promise(r=>setTimeout(r,30));}
     throw Error("Timeout: "+predicate);
   };
   const check=(ok,message)=>{if(!ok)throw Error(message)};
   const host=document.createElement('div');document.body.append(host);
   const root=dom.createRoot(host);
   const canvas=document.createElement("canvas");
   canvas.width=640;canvas.height=360;
   const ctx=canvas.getContext("2d");
   ctx.fillStyle="orange";
   const timer=setInterval(()=>ctx.fillRect(0,0,640,360),50);
   let track,photo,feed,selected,stopMedia;
   const tracks=[];
   function stream(options){
     check(options.audio===false,"audio requested");
     const stream=canvas.captureStream(10);
     track=stream.getVideoTracks()[0];
     tracks.push(track);
     return stream;
   }
   navigator.mediaDevices.getUserMedia=async o=>stream(o);
   navigator.mediaDevices.getDisplayMedia=async o=>{check(selected==="sample","missing choice");return stream(o)};
   window.jarvisWindow={prepareCamera:async()=>{},onMediaStop:fn=>{stopMedia=fn;return ()=>{}},
     listDisplays:async()=>[{id:"sample",name:"Sample window"}],chooseDisplay:async id=>{selected=id}};
   root.render(React.createElement(CameraCapture,{onPhoto:f=>photo=f,onClose:()=>root.render(null)}));
   const button=title=>[...host.querySelectorAll('button')].find(b=>b.innerText===title||b.ariaLabel===title);
   await wait(()=>button("Take photo")&&!button("Take photo").disabled);
   button("Take photo").click();
   await wait(()=>photo&&track.readyState==="ended");
   const image=await createImageBitmap(photo);
   check(photo.type==="image/jpeg"&&image.width===640&&image.height===360,"invalid capture");
   image.close();
   function Test(){feed=useVisualFeed();return feed.controls;}
   root.render(React.createElement(Test));await wait(()=>feed);
   for(const source of ["screen","camera"]){
     if(source==="screen"){
       await feed.actions[0].run();await wait(()=>host.querySelector("select"));
       const select=host.querySelector("select");
       select.value="sample";select.dispatchEvent(new Event("change",{bubbles:true}));
       await wait(()=>!button("Preview").disabled);button("Preview").click();
     }else await feed.actions[1].run();
     await wait(()=>host.querySelector("video")?.readyState>=2);
     const frame=feed.sample();
     check(frame.source===source&&frame.frame.startsWith("/9j/"),"wrong frame");
     if(source==="screen")button("Stop sharing").click();else stopMedia();
     await wait(()=>track.readyState==="ended"&&!host.querySelector("video"));
     check(!feed.sample(),"stale frame");
   }
   let grant;
   navigator.mediaDevices.getUserMedia=o=>new Promise(resolve=>grant=()=>resolve(stream(o)));
   const pending=feed.actions[1].run();await wait(()=>grant);
   feed.stop();grant();await pending;
   check(track.readyState==="ended"&&!feed.sample(),"late permission leaked");
   // A choice made during a Live call ends with it, so a permission that arrives after End never leaves the camera on; a feed chosen before the call is left alone.
   const call=await import('/src/chat/live-video.ts');
   call.callBegan();
   navigator.mediaDevices.getUserMedia=o=>new Promise(resolve=>grant=()=>resolve(stream(o)));
   grant=null;
   const during=feed.actions[1].run();await wait(()=>grant);
   call.callOver();grant();await during;
   await wait(()=>!host.querySelector("video")&&!host.querySelector("[role=status]"));
   check(track.readyState==="ended"&&!feed.sample(),"a camera chosen for a call outlived it");
   call.callBegan();
   await feed.actions[0].run();await wait(()=>host.querySelector("select"));
   call.callOver();
   await wait(()=>!host.querySelector("select"));
   navigator.mediaDevices.getUserMedia=async o=>stream(o);
   await feed.actions[1].run();await wait(()=>host.querySelector("video")?.readyState>=2);
   call.callBegan();call.callOver();
   check(track.readyState==="live"&&!!feed.sample(),"a feed chosen before the call was stopped by the call ending");
   // While a call is on, the Chat capture in hand counts as its capture: another pick is refused and leaves it running.
   call.callBegan();
   const kept=track;
   await feed.actions[1].run();
   check(kept.readyState==="live"&&feed.source==="camera"&&tracks.filter(t=>t.readyState==="live").length===1,"a pick during a call replaced or doubled the capture in hand");
   feed.stop();
   await wait(()=>kept.readyState==="ended"&&!host.querySelector("video"));
   await feed.actions[1].run();await wait(()=>host.querySelector("video")?.readyState>=2);
   call.callOver();
   await wait(()=>track.readyState==="ended"&&!host.querySelector("video"));
   check(!feed.sample(),"a camera started for a call kept running after it");
   // The composer's "+" and the Voice stage each own a hook; a Live call has one capture between them, bound to the call it was made in.
   let first,second,share=null,waiting=[];
   function Pair(){first=useVisualFeed(false,share);second=useVisualFeed(true,share);return React.createElement(React.Fragment,null,first.controls,second.controls);}
   const settle=()=>new Promise(r=>setTimeout(r,150));
   const render=async next=>{share=next;root.render(React.createElement(Pair));await settle();};
   const liveTracks=()=>tracks.filter(t=>t.readyState==="live").length;
   const grantAll=async()=>{await settle();waiting.splice(0).forEach(grant=>grant());await settle();};
   const reset=async()=>{first.stop();second.stop();await grantAll();call.callOver();tracks.splice(0).forEach(t=>t.stop());await render(null);};
   const alertText=()=>host.querySelector("[role=alert]")?.textContent??"";
   const captions=()=>[...host.querySelectorAll(".visual-feed small")].map(n=>n.textContent);
   navigator.mediaDevices.getUserMedia=o=>new Promise(resolve=>waiting.push(()=>resolve(stream(o))));
   tracks.length=0;
   await render(null);
   // A camera chosen for a call whose permission answers after End, or after the next call began, is released and never kept as a Chat preview.
   call.callBegan();void first.actions[1].run();await settle();call.callOver();await grantAll();
   check(liveTracks()===0&&!host.querySelector("video"),"a camera granted after End stayed on");
   call.callBegan();void first.actions[1].run();await settle();call.callOver();call.callBegan();await grantAll();
   check(liveTracks()===0&&!host.querySelector("video"),"a camera granted after the next call began stayed on");
   await reset();
   // A second choice while the first is still being asked for is refused and leaves exactly one capture.
   call.callBegan();void first.actions[1].run();await settle();
   void second.actions[1].run();await settle();
   check(/Stop the sharing in hand/.test(alertText()),"a second pick while starting was not refused in words");
   await grantAll();
   check(liveTracks()===1&&first.source==="camera"&&!second.source,"a second pick while starting left two captures");
   // A pick while one is shared is refused too, and the preview names only the source that is really shared.
   await render({state:"running",source:"camera",label:"Camera"});
   void second.actions[0].run();await settle();
   check(!host.querySelector("select")&&/Stop the sharing in hand/.test(alertText()),"a second source picker opened while sharing");
   void second.actions[1].run();await grantAll();
   check(liveTracks()===1&&!second.source,"a second pick while sharing left two captures");
   check(captions().length===1&&captions()[0]==="Shared live with Jarvis","the shared camera was not named as shared");
   await render({state:"running",source:"screen",label:"Sample window"});
   check(captions()[0]==="Not shared with Jarvis yet","a preview of another source read as shared");
   // Stop frees the call: the next choice, from the other hook, is taken.
   first.stop();await settle();
   check(liveTracks()===0,"Stop left the capture on");
   await render({state:"stopped",source:"camera",label:"Camera"});
   void second.actions[1].run();await grantAll();
   check(liveTracks()===1&&second.source==="camera","a choice after Stop was refused");
   await reset();
   // A picker left open closes when the other hook takes the call's capture.
   call.callBegan();await first.actions[0].run();await wait(()=>host.querySelector("select"));
   void second.actions[1].run();await grantAll();
   check(!host.querySelector("select")&&liveTracks()===1&&second.source==="camera","an open picker survived the other capture taking the call");
   await reset();
   // An ordinary Chat capture is replaced by the next choice, and a call beginning and ending leaves it alone.
   void first.actions[1].run();await grantAll();void first.actions[1].run();await grantAll();
   check(liveTracks()===1&&first.source==="camera","a second Chat choice did not replace the first");
   call.callBegan();call.callOver();await settle();
   check(liveTracks()===1&&first.source==="camera","a Chat capture was stopped by a call beginning and ending");
   await reset();
   check(liveTracks()===0,"the Chat capture kept running after it was stopped");
   clearInterval(timer);root.unmount();
 })().then(()=>"",e=>String(e&&e.message||e))`);
 if(failed)throw Error(failed);
 console.log("Photo, camera and display frames, source selection, stop, late grant, a choice outliving a Live call and one capture at a time on a call passed.");
 clearTimeout(deadline);app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
