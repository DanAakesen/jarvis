// Run with Electron while the local Vite DEV server is listening on port 5178 (`npm run dev`). Hidden window, no focus, no native input.
// Real: the Windows Chat hook (usePreviewChat + useSharedDraft) and the same `dispatch({type:"send"})` that Enter and the Send button call.
// Simulated: the server (draft, consume-on-accept and one-acceptance-per-revision rules copied from apps/backend conversation-drafts.ts
// sendDraft at 50cda4bb1: a revision at or below sentRevision is refused with 409 draft_already_sent, the busy check comes first) and the
// iPhone (b7bf2847e: a 409 on a new turn queues the plain text once as its own next turn; the shared draft stays until that POST is
// accepted and the POST carries the draft revision it read when Send was pressed). Nothing reaches a network, a device or a paid model.
// The real backend handlers and the real transport are exercised by scripts/check-chat-draft-backend.mjs.
// Use JARVIS_PREVIEW_PORT to point at a dev server on another port.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-collision-')));
const check = async()=>{
 const React=(await import('/node_modules/.vite/deps/react.js')).default;
 const DOM=(await import('/node_modules/.vite/deps/react-dom_client.js')).default;
 const {usePreviewChat,alreadySentNotice,alreadySentElsewhereNotice,newerSentNotice}=await import('/src/chat/usePreviewChat.ts');
 const D="Book the dentist for Tuesday morning";
 const tick=ms=>new Promise(r=>setTimeout(r,ms));
 let S,chat,feed,event,root;
 const posts=[];
 const newServer=name=>({name,draft:{text:D,revision:1},messages:[],active:null,seq:100,queue:null,started:Date.now(),sentRevision:0,sentMessageId:null,sentSession:'here',refusal:null,lose:false});
 const row=(role,text)=>({id:String(++S.seq),role,text,at:new Date().toISOString()});
 const log=(device,real,kind,text,rev,status,id,consumed)=>posts.push({scn:S.name,device:(device==='windows'?'Windows':device)+(real?' (real hook)':' (simulated)'),kind,id:id??'-',text,rev:rev??'-',status,consumed:!!consumed});
 // Backend addMessage: the message is saved first, then the draft is consumed only when its revision still matches.
 const accept=(device,real,kind,text,rev)=>{
  const m=row('dan',text);S.messages.push(m);
  const consumed=rev!==undefined&&S.draft.revision===rev;
  if(consumed)S.draft={text:'',revision:S.draft.revision+1};
  if(rev!==undefined&&rev>S.sentRevision){S.sentRevision=rev;S.sentMessageId=m.id;}
  log(device,real,kind,text,rev,'accepted',m.id,consumed);
  return m;
 };
 // Backend sendDraft: a revision at or below sentRevision is refused before anything is stored; messageId only for the exact revision.
 const refuseSent=(device,real,kind,text,rev)=>{
  S.refusal=null;
  if(rev===undefined||rev<=0||rev>S.sentRevision)return false;
  const exact=rev===S.sentRevision;
  S.refusal={draftAlreadySent:{draftRevision:rev,sentRevision:S.sentRevision,exact,sessionId:S.sentSession,inThisConversation:S.sentSession==='here',...(exact?{messageId:S.sentMessageId}:{})}};
  log(device,real,kind,text,rev,'409 draft_already_sent');
  return true;
 };
 const startTurn=(device,real,text,rev)=>{
  if(S.active){log(device,real,'turn',text,rev,'409');return null;}
  if(refuseSent(device,real,'turn',text,rev))return null;
  const m=accept(device,real,'turn',text,rev);
  S.active={id:m.id,device};
  return m;
 };
 const tell=(name,data,turnId,own)=>event({name,data,turnId,own});
 const finish=()=>{
  const a=S.active,r=row('jarvis','Reply to '+a.id);S.messages.push(r);S.active=null;
  tell('done',r,a.id,a.device==='windows');
 };
 const writeDraft=(text,expected)=>{
  const p=S.draft;
  if(p.revision!==expected)return text===p.text&&expected<p.revision?p:{conflict:p};
  if(text!==''&&p.text===text)return p;
  return S.draft={text,revision:p.revision+1};
 };
 const phone={
  // iPhone b7bf2847e: the revision is read when Send is pressed; a 409 queues the plain text once and keeps the shared draft.
  send(){const rev=S.draft.revision,text=S.draft.text;
   if(S.active){log('iPhone',false,'turn',text,rev,'409');phone.queue={text,rev};return null;}
   const m=startTurn('iPhone',false,text,rev);if(m){tell('user',m,m.id,false);tell('delta',{text:'Working.'},m.id,false);}return m;},
  flush(){const q=phone.queue;phone.queue=null;const m=startTurn('iPhone',false,q.text,q.rev);if(m){tell('user',m,m.id,false);tell('delta',{text:'Working.'},m.id,false);}return m;},
  queue:null
 };
 window.jarvisWindow=new Proxy({
  onWorkspaceEvent:fn=>{feed=fn;return ()=>{}},
  onChatEvent:fn=>{event=fn;return ()=>{}},
  resumeChat:async()=>false,
  sendChat:async(text,revision)=>{
   if(S.active){log('Windows',true,'turn',text,revision,'409');throw Error('Jarvis refused to start this message (HTTP 409), and that does not show why. Your text is still here and was not sent.');}
   const m=startTurn('windows',true,text,revision);
   if(!m)return S.refusal;
   // A lost response: the server accepted the turn, but Windows never saw the answer or the stream.
   if(S.lose){S.lose=false;throw Error('Jarvis did not confirm this message. Your text is still here; check the conversation before sending it again.');}
   setTimeout(()=>tell('user',m,m.id,true),0);
   return m;
  },
  steerChat:async(text,revision,turnId)=>{
   if(!S.active||S.active.id!==turnId){log('Windows',true,'steer',text,revision,'refused');throw Error('That reply changed or finished. Your text is still here.');}
   if(refuseSent('Windows',true,'steer',text,revision))return S.refusal;
   return accept('windows',true,'steer',text,revision);
  },
  workspace:async(op,input)=>{
   // Backend a80ce38df: the marker rides on a read, a save answer or a 409 body only for the one revision the backend's own passage write made.
   const marked=d=>S.handoff&&(S.always||d.revision===S.handoff.baseRevision+1)?{...d,handoff:S.handoff}:{...d};
   if(op==='draft')return marked(S.draft);
   if(op==='writeDraft'){
    if(S.down)throw Error('The server is not reachable.');
    S.saves.push(input);
    const written=writeDraft(input.text,input.expectedRevision);
    return written.conflict?{conflict:marked(written.conflict)}:marked(written);
   }
   if(op==='loadLocal')return null;
   if(op==='saveLocal')return undefined;
   if(op==='history'){
    const eligible=S.messages.filter(m=>!input.before||Number(m.id)<Number(input.before));
    const page=eligible.slice(-input.limit);
    return {messages:page,nextCursor:eligible.length>input.limit?page[0].id:null};
   }
   throw Error(op);
  }
 },{get:(o,key)=>o[key]??(String(key).startsWith("on")?()=>()=>{}:async()=>{})});
 function Test(){chat=usePreviewChat([],'fixture');return null;}
 async function until(test,what){
  for(let i=0;i<100;i++){if(test())return;await tick(30);}
  throw Error('Timed out: '+what);
 }
 const mount=async name=>{
  if(root)root.unmount();
  chat=null;S=newServer(name);phone.queue=null;
  root=DOM.createRoot(document.body.appendChild(document.createElement('section')));
  root.render(React.createElement(Test));
  await until(()=>chat&&chat.state.draft===D,name+' draft loaded');
  await tick(60);
 };
 // Windows is answering its own earlier question when the phone presses Send.
 const windowsOwnTurn=async()=>{
  const m=startTurn('windows',true,'Earlier question',undefined);
  tell('user',m,m.id,true);tell('delta',{text:'Looking.'},m.id,true);
  await until(()=>chat.busy&&!chat.foreignTurn,'own turn busy');
  posts.pop();// the earlier question is set-up, not a collision POST
 };
 const enter=async()=>{chat.dispatch({type:'send',text:chat.state.draft});await tick(250);};
 const count=(scn,pred)=>posts.filter(p=>p.scn===scn&&pred(p)).length;
 const accepted=(scn,text)=>count(scn,p=>p.status==='accepted'&&p.text===text);
 const step=async name=>{if(Date.now()-S.started>4500)throw Error(name+': too slow, a poll or probe could have changed the picture');};
 const out=[];

 // A. The phone's queued POST is still waiting; Windows presses Enter first on the visible shared draft.
 await mount('A enter-first');
 await windowsOwnTurn();
 phone.send();
 await tick(60);
 if(S.draft.text!==D||S.draft.revision!==1||chat.state.draft!==D)throw Error('A: the shared draft left before the phone POST was accepted');
 if(count('A enter-first',p=>p.status==='409')!==1)throw Error('A: the phone did not queue exactly once');
 await enter();
 if(count('A enter-first',p=>p.device.startsWith('Windows'))!==0)throw Error('A: ordinary Enter posted during a reply: '+JSON.stringify(posts.filter(p=>p.scn==='A enter-first')));
 if(!chat.error.startsWith('A reply is still running')||/another device|waits/i.test(chat.error))throw Error('A: no truthful refusal: '+chat.error);
 if(chat.state.draft!==D||S.draft.revision!==1)throw Error('A: the refused Enter changed the draft');
 // Only Dan's explicit choice of the exact visible reply steers it. The phone's queued POST is invisible to Windows; the server now
 // accepts exactly one of the two for this draft revision, and refuses the phone's queued turn with draft_already_sent.
 chat.steerReply(chat.runningTurn.id);
 await tick(250);
 if(count('A enter-first',p=>p.device.startsWith('Windows')&&p.kind==='steer'&&p.status==='accepted')!==1)throw Error('A: the explicit steer did not post once: error="'+chat.error+'" posts='+JSON.stringify(posts.filter(p=>p.scn==='A enter-first')));
 if(chat.state.draft!==''||S.draft.revision!==2)throw Error('A: the accepted steer did not consume the draft');
 finish();phone.flush();
 await tick(100);
 if(accepted('A enter-first',D)!==1||count('A enter-first',p=>p.device==='iPhone (simulated)'&&p.status==='409 draft_already_sent')!==1)throw Error('A: expected one acceptance and the phone\'s queued turn refused: '+JSON.stringify(posts.filter(p=>p.scn==='A enter-first')));
 await step('A');
 out.push('A: ordinary Enter while the phone\'s POST is queued: 0 Windows POSTs, the draft and the notice stay. Only the explicit "Steer this reply" posted (1 steer, accepted); the phone\'s queued turn for the same revision was then refused with draft_already_sent: 1 accepted.');

 // B1. The phone's queued POST was accepted first; Windows still follows it as another device's reply and has not read the new draft yet.
 await mount('B1 phone-first, reply running');
 await windowsOwnTurn();
 phone.send();finish();phone.flush();
 await until(()=>chat.foreignTurn,'B1 foreign');
 if(chat.state.draft!==D)throw Error('B1: Windows should still show the old draft before it refreshes');
 await enter();
 if(count('B1 phone-first, reply running',p=>p.device.startsWith('Windows'))!==0)throw Error('B1: Windows posted into the phone\'s reply');
 if(!chat.error.startsWith('A reply is still running')||chat.state.draft!==D)throw Error('B1: no notice, or the draft was lost');
 feed({type:'conversation',started:true});
 await until(()=>chat.state.draft==='','B1 refresh');
 if(count('B1 phone-first, reply running',p=>p.device.startsWith('Windows'))!==0)throw Error('B1: a refresh posted');
 await step('B1');
 out.push('B1: phone accepted first while its reply runs: Enter is refused with the notice (0 Windows POSTs); after the conversation event the draft is empty.');

 // B2. Same, but the phone's reply has finished and Windows has not read the draft yet (the conversation event or probe has not landed).
 await mount('B2 phone-first, stale window');
 await windowsOwnTurn();
 phone.send();finish();phone.flush();
 await until(()=>chat.foreignTurn,'B2 foreign');
 finish();
 await until(()=>!chat.busy,'B2 idle');
 if(chat.state.draft!==D)throw Error('B2: precondition, Windows should still hold the old draft');
 await enter();
 const b2=accepted('B2 phone-first, stale window',D);
 if(b2!==1||count('B2 phone-first, stale window',p=>p.device.startsWith('Windows')&&p.status==='409 draft_already_sent')!==1)throw Error('B2: expected one acceptance and the stale Send refused, got '+JSON.stringify(posts.filter(p=>p.scn==='B2 phone-first, stale window')));
 if(chat.state.draft!==''||chat.error!==alreadySentNotice||chat.busy)throw Error('B2: the refused Send left a draft, a wrong notice or a phantom reply: "'+chat.error+'"');
 if(S.messages.filter(m=>m.role==='dan'&&m.text===D).length!==1)throw Error('B2: a duplicate message was stored');
 await step('B2');
 out.push('B2: phone accepted and finished, Windows not yet refreshed: Enter posted the stale revision once, the server refused it with draft_already_sent (exact), Windows cleared the draft, showed "Jarvis already received this message" and stored no second copy: 1 accepted.');

 // B3. After the refresh there is nothing left to send.
 await mount('B3 phone-first, refreshed');
 await windowsOwnTurn();
 phone.send();finish();phone.flush();
 await until(()=>chat.foreignTurn,'B3 foreign');
 finish();
 await until(()=>!chat.busy,'B3 idle');
 window.dispatchEvent(new Event('focus'));
 await until(()=>chat.state.draft==='','B3 refresh');
 if(count('B3 phone-first, refreshed',p=>p.device.startsWith('Windows'))!==0)throw Error('B3: Windows posted');
 await step('B3');
 out.push('B3: after a refresh the composer is empty; Send has nothing to send and Windows posted 0.');

 // C. Distinct edits: Windows edits the shared draft before the phone's queued POST is accepted.
 await mount('C distinct edits');
 await windowsOwnTurn();
 phone.send();
 const D2=D+', and bring the insurance card';
 chat.dispatch({type:'draft',text:D2});
 await until(()=>S.draft.text===D2&&S.draft.revision===2,'C edit synced');
 finish();phone.flush();
 await until(()=>chat.foreignTurn,'C foreign');
 if(S.draft.text!==D2||chat.state.draft!==D2)throw Error('C: the stale phone POST disturbed the newer draft');
 await enter();
 if(count('C distinct edits',p=>p.device.startsWith('Windows'))!==0)throw Error('C: Windows posted into the phone\'s reply');
 finish();
 await until(()=>!chat.busy,'C idle');
 if(chat.state.draft!==D2)throw Error('C: later draft lost');
 await enter();
 if(accepted('C distinct edits',D)!==1||accepted('C distinct edits',D2)!==1||S.draft.text!==''||chat.state.draft!=='')throw Error('C: expected two distinct accepted messages');
 await step('C');
 out.push('C: distinct edits: the phone\'s text and Windows\' edited text were each accepted once, nothing posted automatically, the newer draft survived the stale POST.');

 // C2. Typing after the phone's acceptance but before Windows has read the consumed draft: a conflict, nothing posted, text kept.
 await mount('C2 typing in the stale window');
 await windowsOwnTurn();
 phone.send();finish();phone.flush();
 await until(()=>chat.foreignTurn,'C2 foreign');
 finish();
 await until(()=>!chat.busy,'C2 idle');
 const later=D+' and also call the bank';
 chat.dispatch({type:'draft',text:later});
 await tick(30);
 await enter();
 if(count('C2 typing in the stale window',p=>p.device.startsWith('Windows'))!==0)throw Error('C2: Windows posted over a changed draft');
 if(!chat.error.includes('also changed on another device')||!chat.conflict)throw Error('C2: no conflict shown: '+chat.error);
 if(chat.state.draft!==later)throw Error('C2: the later typing was lost');
 chat.dispatch({type:'draft',text:later+'!'});
 await tick(60);
 if(chat.state.draft!==later+'!')throw Error('C2: typing after the conflict was lost');
 await step('C2');
 out.push('C2: typing after the phone\'s acceptance but before the refresh: Windows shows a draft conflict, posts 0 and keeps every typed character.');

 // D. Intentional identical requests from both devices are two requests.
 await mount('D identical requests');
 phone.send();
 finish();
 feed({type:'conversation',started:true});
 await until(()=>chat.state.draft==='','D refresh');
 chat.dispatch({type:'draft',text:D});
 await until(()=>S.draft.text===D&&S.draft.revision===3,'D typed');
 await enter();
 if(accepted('D identical requests',D)!==2)throw Error('D: expected two accepted identical requests');
 const ids=posts.filter(p=>p.scn==='D identical requests'&&p.status==='accepted').map(p=>p.id);
 if(new Set(ids).size!==2)throw Error('D: ids are not distinct');
 await step('D');
 out.push('D: the same text typed again on purpose, after the first was accepted and read: 2 accepted POSTs with distinct ids; nothing deduplicated.');

 // E. The phone sent this draft and then a newer one; Windows still holds the old text at the old revision.
 await mount('E older revision');
 phone.send();
 await until(()=>chat.foreignTurn,'E foreign');
 finish();
 await until(()=>!chat.busy,'E idle');
 const newer=D+', and call the bank';
 S.draft={text:newer,revision:S.draft.revision+1};
 phone.send();
 finish();
 if(chat.state.draft!==D)throw Error('E: precondition, Windows should still hold the old draft');
 await enter();
 if(accepted('E older revision',D)!==1||accepted('E older revision',newer)!==1)throw Error('E: expected both phone messages stored once: '+JSON.stringify(posts.filter(p=>p.scn==='E older revision')));
 if(count('E older revision',p=>p.device.startsWith('Windows')&&p.status==='409 draft_already_sent')!==1)throw Error('E: the stale Send was not refused once');
 if(chat.error!==newerSentNotice||chat.busy)throw Error('E: wrong notice or phantom reply: "'+chat.error+'"');
 await step('E');
 out.push('E: the phone sent this draft and then a newer one; the stale Windows Send (older revision) was refused without messageId, nothing was stored, and Windows said Jarvis already has a newer version. Draft after refresh: '+JSON.stringify(chat.state.draft)+' (the phone consumed it; newer typing would be kept, see C2).');

 // F. The same draft was already sent in another conversation: it is not claimed for this one.
 await mount('F other conversation');
 phone.send();
 await until(()=>chat.foreignTurn,'F foreign');
 finish();
 await until(()=>!chat.busy,'F idle');
 S.sentSession='elsewhere';
 await enter();
 if(count('F other conversation',p=>p.device.startsWith('Windows')&&p.status==='409 draft_already_sent')!==1||accepted('F other conversation',D)!==1)throw Error('F: expected one acceptance and one refusal');
 if(chat.error!==alreadySentElsewhereNotice||chat.state.draft!=='')throw Error('F: wrong notice or draft: "'+chat.error+'"');
 await step('F');
 out.push('F: the draft was already sent in another conversation: Windows posted once, was refused, said so with that wording and posted nothing more.');

 // G. A lost response: the server accepted the turn but Windows never saw the answer. Windows does not retry by itself.
 await mount('G lost response');
 S.lose=true;
 await enter();
 if(accepted('G lost response',D)!==1||chat.state.draft!==D||!chat.error)throw Error('G: expected the text kept with a notice after the lost answer: "'+chat.error+'"');
 if(count('G lost response',p=>p.device.startsWith('Windows'))!==1)throw Error('G: an automatic retry was posted');
 finish();
 await tick(250);
 if(count('G lost response',p=>p.device.startsWith('Windows'))!==1)throw Error('G: a delayed retry was posted');
 await enter();
 if(accepted('G lost response',D)!==1||count('G lost response',p=>p.device.startsWith('Windows'))!==2||S.messages.filter(m=>m.role==='dan'&&m.text===D).length!==1)throw Error('G: the manual retry stored a duplicate: '+JSON.stringify(posts.filter(p=>p.scn==='G lost response')));
 if(chat.state.draft!==''||chat.error!==alreadySentNotice)throw Error('G: the retry did not reconcile: "'+chat.error+'"');
 await step('G');
 out.push('G: lost response: the first POST was accepted, Windows kept the text and posted nothing by itself; Dan\'s own retry was refused with draft_already_sent (exact) and cleared the draft: 1 accepted, 2 Windows POSTs.');

 const table=posts.map((p,i)=>[String(i+1).padStart(2),p.scn,p.device,p.kind,p.id,JSON.stringify(p.text.length>30?'…'+p.text.slice(-26):p.text),'rev '+p.rev,p.status+(p.consumed?' +consumed draft':'')].join(' | '));
 const per=[...new Set(posts.map(p=>p.scn))].map(s=>s+': '+count(s,()=>true)+' POSTs, '+count(s,p=>p.status==='accepted')+' accepted, '+count(s,p=>p.status!=='accepted')+' refused (409 or stale)');
 return ['All POSTs (simulated server; Windows rows run the real hook):',...table,'',...per,'',...out].join('\n');
};
app.whenReady().then(async () => {
    const window = new BrowserWindow({
        show: false,
        webPreferences: { sandbox: true, backgroundThrottling: false }
    });
    await window.loadURL('http://127.0.0.1:' + (process.env.JARVIS_PREVIEW_PORT || 5178) + '/');
    console.log(await window.webContents.executeJavaScript('(' + check.toString() + ')()'));
    app.exit(0);
}).catch(error => {
    console.error(error);
    app.exit(1);
});
