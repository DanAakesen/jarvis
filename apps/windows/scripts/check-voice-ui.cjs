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
   const {useDesktopVoice}=await import('/src/chat/useDesktopVoice.ts');
   const {createVoiceTransport}=await import('/electron/voice-transport.mjs');
   const wait=async predicate=>{
     for(let i=0;i<150;i++){if(predicate())return;await new Promise(r=>setTimeout(r,30));}
     throw Error("Timeout: "+predicate);
   };
   const check=(ok,message)=>{if(!ok)throw Error(message)};
   const sockets=[];
   let voice,emit,track,ended=0,error="",status="",state={};
   const context=new AudioContext(),osc=context.createOscillator(),output=context.createMediaStreamDestination();
   osc.connect(output);osc.start();await context.resume();
   navigator.mediaDevices.getUserMedia=async()=>{
     const stream=output.stream.clone();
     track=stream.getAudioTracks()[0];
     return stream;
   };
   class Socket extends EventTarget{
     readyState=1;bufferedAmount=0;frames=[];
     send(value){this.frames.push(JSON.parse(value));}
     close(){this.readyState=3;this.dispatchEvent(new Event("close"));}
     receive(type,extra={}){this.dispatchEvent(new MessageEvent("message",{data:JSON.stringify({type,...extra})}));}
     audio(){return this.frames.filter(f=>f.type==="jarvis.voice.input_audio.append");}
   }
   let panelEvent;
   const origin={surface:"widget",clientId:"sample"};
   const transport=createVoiceTransport({origin:"https://jarvis.invalid",owner:async()=>({token:"fixture"}),
     origins:{resolveOrigin:async o=>o},emit:e=>emit?.(e),connect:()=>{const s=new Socket();sockets.push(s);return s;}});
   window.jarvisWindow={
     prepareMicrophone:async()=>({id:"sample-tab",title:"Forecast"}),onMediaStop:()=>()=>{},
     onPanelBrowser:cb=>{panelEvent=cb;return ()=>{};},
     panelBrowser:async(id,action,value)=>{check(id==="sample-tab"&&action==="share"&&value===false,"wrong tab");panelEvent({id,shared:false});},
     onVoiceEvent:fn=>{emit=fn;return()=>{emit=null}},
     startVoice:()=>transport.start(origin),stopVoice:async()=>transport.stop(),voiceFrame:transport.send
   };
   function Test(){
     voice=useDesktopVoice("sample",{patch:p=>Object.assign(state,p),status:s=>status=s,error:e=>error=e,ended:()=>ended++});
     return null;
   }
   const root=dom.createRoot(document.createElement('div'));
   root.render(React.createElement(Test));await wait(()=>voice);
   await voice.start();await voice.start();
   check(!error&&sockets.length===1&&!track.enabled,"start must wait for relay");
   const a=sockets[0];a.receive("jarvis.session.ready");
   await wait(()=>a.audio().some(f=>/[^A=]/.test(f.audio)));
   check(a.audio()[0].windowsOrigin.surface==="widget","origin missing");
   await wait(()=>voice.sharedTab?.title==="Forecast");
   panelEvent({id:"other",title:"Wrong page"});
   voice.stopSharing();await wait(()=>!voice.sharedTab);
   check(state.voice&&!ended,"unsharing ended the call");
   voice.mute(true);const count=a.audio().length;
   await new Promise(r=>setTimeout(r,350));
   check(!track.enabled&&a.audio().length===count&&voice.levels().input===0,"mute");
   a.close();await wait(()=>sockets.length===2);
   const b=sockets[1];b.receive("jarvis.session.ready");
   await new Promise(r=>setTimeout(r,350));
   check(!track.enabled&&b.audio().length===0&&state.muted,"reconnect unmuted microphone");
   voice.mute(false);await wait(()=>b.audio().length>0);
   check(b.audio()[0].windowsOrigin.surface==="widget","reconnect lost origin");
   b.receive("jarvis.voice.input_transcript.delta",{itemId:"test",delta:"Hello"});
   check(state.transcript==="Hello","input transcript");
   const reply=(type,extra)=>b.receive("jarvis.voice."+type,{responseId:"abc",...extra});
   reply("response.started");reply("output_transcript.delta",{delta:"Welcome"});
   reply("audio.delta",{delta:btoa(String.fromCharCode(0).repeat(4800))});
   reply("response.completed");
   await wait(()=>b.frames.some(f=>f.type==="jarvis.voice.playback.completed"));
   reply("audio.delta",{delta:btoa(String.fromCharCode(0).repeat(4800))});
   reply("output_transcript.delta",{delta:"late"});
   check(state.transcript==="Welcome"&&state.phase==="idle"&&status==="Listening","late response");
   voice.stop();
   check(track.readyState==="ended"&&!state.voice&&ended===1&&!error,"release");
   check(b.frames.at(-1).type==="jarvis.session.end","end frame");
   b.receive("jarvis.session.ended");
   root.unmount();transport.reset();osc.stop();await context.close();
 })()`);
 console.log("Generated input, mute, reconnect, transcripts, playback and release passed.");
 clearTimeout(deadline);app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
