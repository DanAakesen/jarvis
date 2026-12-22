const {app,BrowserWindow}=require('electron');
const {mkdtempSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
app.setPath('userData',mkdtempSync(join(tmpdir(),'jarvis-stage-check-')));
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('autoplay-policy','no-user-gesture-required');
const deadline=setTimeout(()=>{console.error('Desktop check timed out');app.exit(1)},45000);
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
   function stream(options){
     check(options.audio===false,"audio requested");
     const stream=canvas.captureStream(10);
     track=stream.getVideoTracks()[0];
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
   call.callBegan();
   await feed.actions[1].run();await wait(()=>host.querySelector("video")?.readyState>=2);
   call.callOver();
   await wait(()=>track.readyState==="ended"&&!host.querySelector("video"));
   check(!feed.sample(),"a camera started for a call kept running after it");
   clearInterval(timer);root.unmount();
 })()`);
 console.log("Photo, camera and display frames, source selection, stop, late grant and a choice outliving a Live call passed.");
 clearTimeout(deadline);app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
