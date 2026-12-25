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
 const D="Also add lunch with Sam.",A="Make it 12.",B="Invite Kim too.";
 const gate=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};};
 let event,server,posts,stops,host,root,hold,steerGate,sendGate;
 const reset=()=>{posts=[];stops=0;server={text:D,revision:1};hold=null;steerGate=null;sendGate=null;};
 window.jarvisWindow=new Proxy({
  onChatEvent:fn=>{event=fn;return ()=>{}},
  resumeChat:async()=>false,
  stopChat:async()=>{stops++;},
  sendChat:async(text,revision)=>{
   posts.push({kind:'turn',text,revision});
   if(hold)throw Error(hold);
   if(sendGate)await sendGate.promise;
   return {id:'500',role:'dan',text,at:new Date().toISOString()};
  },
  steerChat:async(text,revision,turnId,explicit)=>{
   posts.push({kind:'steer',text,revision,turnId,explicit});
   if(steerGate)await steerGate.promise;
   if(revision===server.revision)server={text:'',revision:server.revision+1};
   return {id:String(600+posts.length),role:'dan',text,at:new Date().toISOString()};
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
 let chat,shape;
 function Test(){
  chat=usePreviewChat([],'fixture');
  return React.createElement(ChatComposer,{chat,...shape,reduced:true,composer:React.useRef(null),onVoice:()=>{}});
 }
 const field=()=>host.querySelector('textarea');
 const ready=async()=>{
  for(let i=0;i<80&&field()?.value!==D;i++)await tick(30);
  if(field()?.value!==D)throw Error('Draft not ready');
 };
 const mount=async(full,bar)=>{
  if(root){root.unmount();host.remove();}
  reset();shape={full,bar};
  host=document.body.appendChild(document.createElement('div'));
  root=DOM.createRoot(host);
  root.render(React.createElement(Test));
  await ready();
 };
 const type=async text=>{
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field(),text);
  field().dispatchEvent(new Event('input',{bubbles:true}));await tick(60);
 };
 const enter=async()=>{field().dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));await tick(150);};
 const button=label=>[...host.querySelectorAll('button')].find(b=>b.ariaLabel===label||b.textContent===label);
 // Failures reach Dan through the app's notification layer, which reads chat.error.
 const notice=()=>host.textContent+' '+chat.error;
 const running=async(id,own)=>{
  event({name:'user',data:{id,role:'dan',text:'Plan my Friday.',at:new Date().toISOString()},turnId:id,own});
  event({name:'delta',data:{text:'Checking.'},turnId:id,own});
  for(let i=0;i<60&&!button('Stop reply');i++)await tick(30);
  if(!button('Stop reply'))throw Error('Stop missing while a reply runs');
 };
 const finish=async id=>{event({name:'done',data:{id:'12',role:'jarvis',text:'Done.',at:new Date().toISOString()},turnId:id,own:true});await tick(250);};
 const sent=()=>posts.map(p=>p.kind+':'+p.text+(p.kind==='steer'?'@'+p.explicit:'')).join(' | ');
 const expect=(name,what)=>{if(sent()!==what)throw Error(name+': expected ['+what+'] got ['+sent()+']');};
 const out=[];
 for(const [name,full,bar] of [['Dock (widget)',false,false],['Dock (full window)',true,false],['Bar',false,true]]){
  // 1. One press adds the text to the running reply; Stop stays its own control; an empty field posts nothing.
  await mount(full,bar);await running('10',true);
  if(button('Steer this reply'))throw Error(name+': a separate steer control is still there');
  if(!button('Send message'))throw Error(name+': no Send while text is typed during a reply');
  await enter();
  expect(name,'steer:'+D+'@10');
  if(posts[0].turnId!=='10')throw Error(name+': wrong turn '+JSON.stringify(posts));
  if(field().value!=='')throw Error(name+': the accepted follow-up stayed in the box');
  if(notice().includes('A reply is still running'))throw Error(name+': one press was refused: '+notice());
  if(button('Send message')||!button('Stop reply'))throw Error(name+': an empty field during a reply must offer only Stop');
  await enter();
  expect(name,'steer:'+D+'@10');
  await type(A);button('Send message').click();await tick(250);
  expect(name,'steer:'+D+'@10 | steer:'+A+'@10');
  // 2. Rapid follow-ups: a press made while the previous one is on its way goes after it, and a double press is one message.
  await mount(full,bar);await running('10',false);
  steerGate=gate();
  await type(A);await enter();await enter();
  await type(B);await enter();await enter();
  expect(name,'steer:'+A+'@10');
  steerGate.resolve();await tick(300);
  expect(name,'steer:'+A+'@10 | steer:'+B+'@10');
  if(field().value!=='')throw Error(name+': box not empty after both follow-ups: '+field().value);
  // 3. A reply started on another device is corrected in place, and the newest visible reply is the one named.
  await mount(full,bar);await running('10',false);
  event({name:'delta',data:{text:'B'},turnId:'11',own:false});await tick(100);
  await enter();
  expect(name,'steer:'+D+'@11');
  // 4. Stop keeps the draft and posts nothing.
  await mount(full,bar);await running('10',true);
  button('Stop reply').click();await tick(150);
  if(stops!==1||posts.length||field().value!==D)throw Error(name+': Stop was not independent: '+stops+' '+sent());
  // 5. The reply finishes while a second press waits: it is not turned into a new message, and the words stay.
  await mount(full,bar);await running('10',true);
  steerGate=gate();
  await type(A);await enter();await type(B);await enter();
  await finish('10');steerGate.resolve();await tick(300);
  expect(name,'steer:'+A+'@10');
  if(field().value!==B)throw Error(name+': the waiting words were lost: '+field().value);
  if(!notice().includes('That reply changed or finished'))throw Error(name+': the unsent press was not explained: '+notice());
  await enter();
  expect(name,'steer:'+A+'@10 | turn:'+B);
  // 6. The reply finishes during Send: the server refusal keeps the words, nothing is replayed, and the next press is one new message.
  await mount(full,bar);await running('10',true);
  steerGate=gate();
  await enter();
  steerGate.reject(Error('That reply has already finished, so the follow-up was not added to it. Your text is still here and was not sent.'));await tick(150);
  await finish('10');
  expect(name,'steer:'+D+'@10');
  if(field().value!==D)throw Error(name+': the refused follow-up was lost');
  steerGate=null;await enter();
  expect(name,'steer:'+D+'@10 | turn:'+D);
  // 7. Files never ride on a follow-up and are never dropped.
  await mount(full,bar);await running('10',true);
  chat.attachments.add([new File(['x'],'note.txt',{type:'text/plain'})]);await tick(150);
  await enter();
  if(posts.length||field().value!==D||chat.attachments.items.length!==1)throw Error(name+': a follow-up with a file must be refused and kept: '+sent());
  if(!notice().includes('Send attachments after the active reply finishes.'))throw Error(name+': the file refusal was not shown: '+notice());
  // 8. A generic 409 never claims a reply is running, keeps the draft, and is not replayed.
  await mount(full,bar);
  hold='Jarvis refused to start this message (HTTP 409), and that does not show why. Your text is still here and was not sent. Check the conversation, then send it again yourself.';
  await enter();await tick(300);
  if(posts.length!==1)throw Error(name+': a 409 was replayed: '+posts.length);
  if(field().value!==D)throw Error(name+': the 409 lost the draft');
  if(/is running|another device|waits/i.test(notice())&&!/does not show why/.test(notice()))throw Error(name+': the 409 claimed busy: '+notice());
  // 9. Starting: the reply has no id yet. A double press is one message; a changed one is added once the reply is named.
  await mount(full,bar);
  sendGate=gate();
  await enter();await enter();
  await type(A);await enter();
  expect(name,'turn:'+D);
  event({name:'user',data:{id:'10',role:'dan',text:D,at:new Date().toISOString()},turnId:'10',own:true});
  sendGate.resolve();await tick(400);
  expect(name,'turn:'+D+' | steer:'+A+'@10');
  // 10. Restart: the draft survives a remount, nothing is posted.
  await mount(full,bar);
  root.unmount();
  root=DOM.createRoot(host);
  root.render(React.createElement(Test));
  await ready();
  if(posts.length)throw Error(name+': restart posted the draft');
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
