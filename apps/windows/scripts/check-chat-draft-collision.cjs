// Run with Electron while the local Vite DEV server is listening on port 5178 (`npm run dev`). Hidden window, no focus, no native input.
// Real: the Windows Chat hook (usePreviewChat + useSharedDraft) and the same `dispatch({type:"send"})` that Enter and the Send button call.
// Simulated: the server (draft and consume-on-accept rules copied from apps/backend conversation-drafts.ts) and the iPhone (b7bf2847e:
// a 409 on a new turn queues the plain text once as its own next turn; the shared draft stays until that POST is accepted and the POST
// carries the draft revision it read when Send was pressed). Scenarios E-I add the stopped-passage hand-off marker of backend a80ce38df:
// a valid marker joins an unsent edit once, anything else stays a conflict, and no save ever carries the marker.
// Nothing reaches a network, a device or a paid model.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-collision-')));
const check = async()=>{
 const React=(await import('/node_modules/.vite/deps/react.js')).default;
 const DOM=(await import('/node_modules/.vite/deps/react-dom_client.js')).default;
 const {usePreviewChat}=await import('/src/chat/usePreviewChat.ts');
 const D="Book the dentist for Tuesday morning";
 const tick=ms=>new Promise(r=>setTimeout(r,ms));
 let S,chat,feed,event,root;
 const posts=[];
 const newServer=name=>({name,draft:{text:D,revision:1},messages:[],active:null,seq:100,queue:null,started:Date.now(),handoff:null,always:false,down:false,saves:[]});
 const row=(role,text)=>({id:String(++S.seq),role,text,at:new Date().toISOString()});
 const log=(device,real,kind,text,rev,status,id,consumed)=>posts.push({scn:S.name,device:(device==='windows'?'Windows':device)+(real?' (real hook)':' (simulated)'),kind,id:id??'-',text,rev:rev??'-',status,consumed:!!consumed});
 // Backend addMessage: the message is saved first, then the draft is consumed only when its revision still matches.
 const accept=(device,real,kind,text,rev)=>{
  const m=row('dan',text);S.messages.push(m);
  const consumed=rev!==undefined&&S.draft.revision===rev;
  if(consumed)S.draft={text:'',revision:S.draft.revision+1};
  log(device,real,kind,text,rev,'accepted',m.id,consumed);
  return m;
 };
 const startTurn=(device,real,text,rev)=>{
  if(S.active){log(device,real,'turn',text,rev,'409');return null;}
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
   const m=startTurn('iPhone',false,text,rev);tell('user',m,m.id,false);tell('delta',{text:'Working.'},m.id,false);return m;},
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
   setTimeout(()=>tell('user',m,m.id,true),0);
   return m;
  },
  steerChat:async(text,revision,turnId)=>{
   if(!S.active||S.active.id!==turnId){log('Windows',true,'steer',text,revision,'refused');throw Error('That reply changed or finished. Your text is still here.');}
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
 // Only Dan's explicit choice of the exact visible reply steers it. The phone's queued POST is invisible to Windows, so this is the
 // one duplicate left, and only by choice; closing it needs a shared submission identity on the draft.
 chat.steerReply(chat.runningTurn.id);
 await tick(250);
 if(count('A enter-first',p=>p.device.startsWith('Windows')&&p.kind==='steer'&&p.status==='accepted')!==1)throw Error('A: the explicit steer did not post once: error="'+chat.error+'" posts='+JSON.stringify(posts.filter(p=>p.scn==='A enter-first')));
 if(chat.state.draft!==''||S.draft.revision!==2)throw Error('A: the accepted steer did not consume the draft');
 finish();phone.flush();
 await tick(100);
 if(accepted('A enter-first',D)!==2)throw Error('A: expected the explicit steer and the phone\'s queued turn');
 await step('A');
 out.push('A: ordinary Enter while the phone\'s POST is queued: 0 Windows POSTs, the draft and the notice stay. Only the explicit "Steer this reply" posted (1 steer): then the phone\'s queued turn made it 2 accepted, because Windows cannot see the phone\'s queue.');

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
 if(b2!==2)throw Error('B2: expected the observed duplicate, got '+b2);
 await step('B2');
 out.push('B2: phone accepted and finished, Windows not yet refreshed: Enter posted the draft again (stale draftRevision 1). A window of one conversation event (about 180 ms) or the next probe; no server check stops it.');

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

 // E-I. A stopped passage (backend a80ce38df). The server adds one passage and marks that revision; Windows joins its own unsent edit and the passage only when the marker proves it.
 const P='Stopped passage: «Æble» på 5 møder 🙂';
 const LE=D+', and bring the insurance card',JE=LE+'\n\n'+P;
 const sha=async text=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)))].map(b=>b.toString(16).padStart(2,'0')).join('');
 const backendAdds=async(passage,marker={})=>{
  const before=S.draft;
  S.draft={text:before.text.trim()?before.text+'\n\n'+passage:passage,revision:before.revision+1};
  S.handoff=marker.none?null:{id:'stop-1',baseRevision:before.revision,digest:marker.digest??await sha(passage)};
 };
 const keysOnly=name=>{if(S.saves.some(b=>Object.keys(b).sort().join()!=='expectedRevision,text'||JSON.stringify(b).includes('handoff')))throw Error(name+': a save carried more than the text and the revision: '+JSON.stringify(S.saves));};
 const refresh=()=>window.dispatchEvent(new Event('focus'));
 const joined=(text,at)=>chat.state.draft===text&&S.draft.text===text&&S.draft.revision===at&&!chat.conflict;

 // E. Read: the unsent edit could not be saved; the next read carries a valid marker, joins once and saves on top of the new revision.
 await mount('E passage joins an unsent edit (read)');
 S.down=true;chat.dispatch({type:'draft',text:LE});await tick(600);S.down=false;
 await backendAdds(P);
 S.down=true;refresh();
 await until(()=>chat.state.draft===JE,'E joined');
 refresh();await tick(300);
 if(chat.state.draft!==JE||chat.conflict||S.draft.revision!==2)throw Error('E: a repeated read changed the draft, doubled the passage or showed a conflict');
 S.down=false;refresh();
 await until(()=>joined(JE,3),'E saved on top of the new revision');
 keysOnly('E');
 out.push('E: a valid marker on a read joined the unsent edit and the passage once, a repeated read did not double it, and the joined draft was saved on the new revision with only the text and the revision.');

 // F. 409: the save of the unsent edit is refused with the marker; the join is saved later, never the passage twice.
 await mount('F passage joins an unsent edit (409)');
 chat.dispatch({type:'draft',text:LE});
 await backendAdds(P);
 await until(()=>joined(JE,3),'F joined and saved after the 409');
 keysOnly('F');
 if(S.saves.length!==2||S.saves[0].text!==LE||S.saves[0].expectedRevision!==1||S.saves[1].text!==JE||S.saves[1].expectedRevision!==2)throw Error('F: unexpected saves '+JSON.stringify(S.saves));
 out.push('F: the save was refused with a valid marker: joined once, then saved on the new revision (2 saves, none with the marker).');

 // G. Sending during that 409 never posts a passage Dan has not read: it stops with a notice, shows the joined text and sends it only on the next Send.
 await mount('G send waits for the joined passage');
 chat.dispatch({type:'draft',text:LE});
 await backendAdds(P);
 await enter();
 if(count('G send waits for the joined passage',p=>p.device.startsWith('Windows'))!==0)throw Error('G: Windows posted before the passage was read');
 if(!chat.error.includes('A passage was added to your draft')||chat.state.draft!==JE)throw Error('G: no notice, or the box does not show the passage: '+chat.error);
 await until(()=>joined(JE,3),'G saved');
 await enter();
 if(accepted('G send waits for the joined passage',JE)!==1||S.draft.text!==''||chat.state.draft!=='')throw Error('G: the second Send did not post the joined text once');
 out.push('G: Send during the 409 posted 0 and showed the notice with the joined text; the next Send posted it once.');

 // H. Without proof the draft stays a conflict and every typed character stays.
 const stays=async(name,L,setup)=>{
  await mount(name);
  S.down=true;chat.dispatch({type:'draft',text:L});await tick(600);S.down=false;
  await setup();
  refresh();
  await until(()=>chat.conflict,name+' conflict');
  await tick(200);
  if(chat.state.draft!==L||S.saves.length)throw Error(name+': the unsent text changed or was saved over the other draft');
 };
 await stays('H1 no marker',LE,()=>backendAdds(P,{none:true}));
 await stays('H2 wrong digest',LE,async()=>backendAdds(P,{digest:await sha('other words')}));
 await stays('H3 a later edit',LE,async()=>{await backendAdds(P);S.always=true;S.draft={text:S.draft.text+' and call the bank',revision:S.draft.revision+1};});
 await stays('H4 pasted identical words','Pasted: '+P,()=>backendAdds(P));
 out.push('H: no marker, a wrong digest, a later edit on top of the passage and the same words pasted by Dan each stayed a conflict: nothing joined, nothing saved, the unsent text kept.');

 // I. Windows typed the same words: the save answer carries a marker, but the draft is already what Dan wrote, so nothing is joined or doubled.
 await mount('I identical words typed on Windows');
 const LI=D+'\n\n'+P;
 chat.dispatch({type:'draft',text:LI});
 await backendAdds(P);
 await until(()=>S.saves.length===1,'I saved');
 await tick(700);
 if(chat.state.draft!==LI||S.draft.text!==LI||S.draft.revision!==2||chat.conflict||S.saves.length!==1)throw Error('I: the identical words were joined again, saved again or shown as a conflict');
 keysOnly('I');
 out.push('I: Windows typed the same words the backend added: the save answer carried a marker and was ignored; the draft was not doubled.');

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
