// Hidden Electron check (show:false, offscreen). Run while the local Vite preview listens on port 5178, or set JARVIS_PREVIEW_PORT.
// The real ChatComposer and usePreviewChat in the widget Dock, the full Dock and the compact Bar, against a simulated transport.
// Nothing leaves this PC, no focus, no native input.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-send-rules-')));
app.disableHardwareAcceleration();
const check = async()=>{
 const dep=name=>performance.getEntriesByType('resource').find(r=>r.name.includes('/deps/'+name+'.js'))?.name;
 const React=(await import(dep('react'))).default;
 const DOM=(await import(dep('react-dom_client'))).default;
 const {usePreviewChat}=await import('/src/chat/usePreviewChat.ts');
 const {ChatComposer}=await import('/src/chat/ChatComposer.tsx');
 const tick=ms=>new Promise(r=>setTimeout(r,ms));
 const D="Also add lunch with Sam.";
 let event,server,posts,host,root,hold;
 const reset=()=>{posts=[];server={text:D,revision:1};hold=null;};
 window.jarvisWindow=new Proxy({
  onChatEvent:fn=>{event=fn;return ()=>{}},
  resumeChat:async()=>false,
  sendChat:async(text,revision)=>{
   posts.push({kind:'turn',text,revision});
   if(hold==='pending')return new Promise(()=>{});
   if(hold)throw Error(hold);
   return {id:'500',role:'dan',text,at:new Date().toISOString()};
  },
  steerChat:async(text,revision,turnId,explicit)=>{
   posts.push({kind:'steer',text,revision,turnId,explicit});
   server={text:'',revision:server.revision+1};
   return {id:'600',role:'dan',text,at:new Date().toISOString()};
  },
  workspace:async(op,input)=>{
   if(op==='draft')return {...server};
   if(op==='writeDraft')return server={text:input.text,revision:server.revision+1};
   if(op==='history')return {messages:[],nextCursor:null};
   if(op==='loadLocal')return null;
   if(op==='saveLocal')return undefined;
   throw Error(op);
  }
 },{get:(o,key)=>o[key]??(String(key).startsWith("on")?()=>()=>{}:async()=>{})});
 let chat;
 const mount=async(full,bar)=>{
  if(root){root.unmount();host.remove();}
  reset();
  host=document.body.appendChild(document.createElement('div'));
  root=DOM.createRoot(host);
  function Test(){
   chat=usePreviewChat([],'fixture');
   return React.createElement(ChatComposer,{chat,full,bar,reduced:true,composer:React.useRef(null),onVoice:()=>{}});
  }
  root.render(React.createElement(Test));
  for(let i=0;i<80&&host.querySelector('textarea')?.value!==D;i++)await tick(30);
  if(host.querySelector('textarea')?.value!==D)throw Error('Draft not ready');
 };
 const field=()=>host.querySelector('textarea');
 const enter=async()=>{field().dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));await tick(150);};
 const control=()=>[...host.querySelectorAll('button')].find(b=>b.ariaLabel==='Steer this reply'||b.textContent==='Steer this reply');
 const has=label=>[...host.querySelectorAll('button')].some(b=>b.ariaLabel===label||b.textContent===label);
 const notice=()=>host.textContent;
 const out=[];
 for(const [name,full,bar] of [['Dock (widget)',false,false],['Dock (full window)',true,false],['Bar',false,true]]){
  // 1. Own turn running, as when Dan sent from this app.
  await mount(full,bar);
  event({name:'user',data:{id:'10',role:'dan',text:'Plan my Friday.',at:new Date().toISOString()},turnId:'10',own:true});
  event({name:'delta',data:{text:'Checking.'},turnId:'10',own:true});
  for(let i=0;i<60&&!control();i++)await tick(30);
  if(!control())throw Error(name+': no explicit steer control while a reply runs');
  if(!has('Stop reply')&&!has('Stop'))throw Error(name+': Stop missing while a reply runs');
  if(has('Steer reply')||has('Send message'))throw Error(name+': the trailing button still looks like a send or a steer');
  await enter();
  if(posts.length)throw Error(name+': Enter posted '+JSON.stringify(posts));
  if(field().value!==D)throw Error(name+': Enter changed the draft');
  if(!notice().includes('A reply is still running')&&!(bar&&field().placeholder==='A reply is running'))throw Error(name+': no truthful refusal: '+notice());
  if(/another device|waits/i.test(notice()))throw Error(name+': unproven claim: '+notice());
  // 2. The explicit control steers exactly that reply, once.
  control().click();await tick(250);
  if(posts.length!==1||posts[0].kind!=='steer'||posts[0].turnId!=='10'||posts[0].explicit!=='10'||posts[0].text!==D)throw Error(name+': explicit steer wrong: '+JSON.stringify(posts));
  // 3. The reply changes: the control now names the new reply.
  await mount(full,bar);
  event({name:'user',data:{id:'10',role:'dan',text:'Phone request',at:new Date().toISOString()},turnId:'10',own:false});
  event({name:'delta',data:{text:'A'},turnId:'10',own:false});
  event({name:'delta',data:{text:'B'},turnId:'11',own:false});
  for(let i=0;i<60&&!control();i++)await tick(30);
  control().click();await tick(250);
  if(posts.length!==1||posts[0].explicit!=='11'||posts[0].turnId!=='11')throw Error(name+': steer did not name the visible reply: '+JSON.stringify(posts));
  // 4. Reply ends: the notice clears and Enter is a new message again, once.
  await mount(full,bar);
  event({name:'user',data:{id:'10',role:'dan',text:'Phone request',at:new Date().toISOString()},turnId:'10',own:false});
  event({name:'delta',data:{text:'A'},turnId:'10',own:false});
  for(let i=0;i<60&&!control();i++)await tick(30);
  await enter();
  event({name:'done',data:{id:'12',role:'jarvis',text:'Done.',at:new Date().toISOString()},turnId:'10',own:false});
  for(let i=0;i<60&&control();i++)await tick(30);
  if(control()||notice().includes('A reply is still running'))throw Error(name+': the notice stayed after the reply ended');
  if(field().value!==D)throw Error(name+': the draft was lost');
  await enter();
  if(posts.length!==1||posts[0].kind!=='turn'||posts[0].text!==D)throw Error(name+': Enter after the reply was not one new message: '+JSON.stringify(posts));
  // 5. A generic 409 never claims a reply is running, keeps the draft, and is not replayed.
  await mount(full,bar);
  hold='Jarvis refused to start this message (HTTP 409), and that does not show why. Your text is still here and was not sent. Check the conversation, then send it again yourself.';
  await enter();await tick(300);
  if(posts.length!==1)throw Error(name+': a 409 was replayed: '+posts.length);
  if(field().value!==D)throw Error(name+': the 409 lost the draft');
  if(/is running|another device|waits/i.test(notice())&&!/does not show why/.test(notice()))throw Error(name+': the 409 claimed busy: '+notice());
  if(control())throw Error(name+': a generic 409 offered a steer');
  // 6. Starting: no reply id is known yet, so nothing can be steered, and Enter still posts nothing more.
  await mount(full,bar);
  hold='pending';
  await enter();
  await enter();
  if(posts.length!==1)throw Error(name+': Enter during start posted again: '+posts.length);
  if(control())throw Error(name+': a steer was offered before any reply was known');
  // 7. Restart: the draft survives a remount, nothing is posted.
  server={text:D,revision:server.revision};
  root.unmount();
  root=DOM.createRoot(host);
  const before=posts.length;
  function Again(){chat=usePreviewChat([],'fixture');return React.createElement(ChatComposer,{chat,full,bar,reduced:true,composer:React.useRef(null),onVoice:()=>{}});}
  root.render(React.createElement(Again));
  for(let i=0;i<80&&field()?.value!==D;i++)await tick(30);
  if(field()?.value!==D||posts.length!==before)throw Error(name+': restart lost or posted the draft');
  out.push(name+': ok');
 }
 return out.join('; ');
};
app.whenReady().then(async () => {
 const window = new BrowserWindow({ show: false, webPreferences: { offscreen: true, sandbox: true, backgroundThrottling: false } });
 await window.loadURL('http://127.0.0.1:' + (process.env.JARVIS_PREVIEW_PORT || 5178) + '/');
 console.log(await window.webContents.executeJavaScript('(' + check.toString() + ')()'));
 app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
