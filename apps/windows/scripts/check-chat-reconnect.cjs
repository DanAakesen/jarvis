// Run with Electron while the local Vite preview is listening on port 5178.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-route-')));
const check = async()=>{
 const React=(await import('/node_modules/.vite/deps/react.js')).default;
 const DOM=(await import('/node_modules/.vite/deps/react-dom_client.js')).default;
 const {usePreviewChat}=await import('/src/chat/usePreviewChat.ts');
 let online=false,chat, sent=0, reads=0, event, resumes=0;
 let feed, remote=false, reject=false, hold=null;
 const steers=[];
 const messages=[];
 const add=(text,role='dan')=>{const row={text,role,id:String(10+messages.length),at:new Date().toISOString()};messages.push(row);return row};
 let draft={text:"Keep this sample",revision:1};
 window.jarvisWindow=new Proxy({
   onWorkspaceEvent:fn=>{feed=fn;return ()=>{}},
   steerChat:async(text,revision,id,explicit)=>{
     steers.push({text,id,explicit});
     if(id!=="10"||explicit!=="10"||revision!==draft.revision)throw Error('Wrong turn or draft');
     if(hold)await hold;
     if(reject)throw Error('Reply finished');
     if(draft.text===text)draft={text:"",revision:draft.revision+1};
     return add(text);
   },
   workspace:async (op,input)=>{
     if(op==="writeDraft")return draft={text:input.text,revision:draft.revision+1};
     if(op==="draft")return draft;
     if(op==="history"){
       reads++;
       if(!online)throw Error("Error invoking remote method 'owner:workspace': Error: Jarvis could not reach the server.");
       const eligible=messages.filter(m=>!input.before||Number(m.id)<Number(input.before));
       const page=eligible.slice(-input.limit);
       return {messages:page,nextCursor:eligible.length>input.limit?page[0].id:null};
     }
     throw Error(op);
   },
   sendChat:async()=>{sent++},onChatEvent:fn=>{event=fn;return ()=>{}},resumeChat:async()=>{resumes++;
     if(!remote)return false;
     event({name:'user',data:messages[0],turnId:"10",own:false});
     event({name:'delta',data:{text:"Checking the notes."},turnId:"10",own:false});
     event({name:'acknowledgment',data:{text:"Checking the notes."},turnId:"10",own:false});
     event({name:'delta',data:{text:"Partial"},turnId:"10",own:false});
     return true;}
 },{get:(o,key)=>o[key]??(String(key).startsWith("on")?()=>()=>{}:async()=>{})});
 const tasks=[];
 function Test(){chat=usePreviewChat(tasks,'fixture');return null;}
 DOM.createRoot(document.body.appendChild(document.createElement('section'))).render(React.createElement(Test));
 async function until(test){
   for(let i=0;i<200;i++){if(test())return;await new Promise(r=>setTimeout(r,50));}
   throw Error('Refresh timed out');
 }
 await until(()=>chat?.retrySync&&chat.state.draft===draft.text);
 if(chat.error.includes('owner:'))throw Error("IPC name exposed");
 online=true;
 window.dispatchEvent(new Event('online'));
 await until(()=>!chat.error);
 online=false;window.dispatchEvent(new Event('focus'));
 await until(()=>chat.retrySync);
 online=true;chat.retrySync();
 await until(()=>!chat.error);
 const before=resumes;
 event({name:"disconnected",data:{}});
 await until(()=>chat.retrySync);
 await until(()=>resumes>before&&!chat.error);
 if(reads<5||sent||chat.state.draft!==draft.text)throw Error('Unsafe retry');
 remote=true;add("Phone request");
 feed({type:"conversation",started:true});
 await until(()=>chat.busy&&chat.state.messages.at(-1)?.text==="Partial");
 if(chat.status!=="Checking the notes.")throw Error("Live progress was lost or duplicated in the reply");
 if(chat.foreignTurn!=="10"||chat.runningTurn?.id!=="10"||chat.runningTurn.own)throw Error("The other device's reply was not recognised");
 // Enter/Send never turns unrelated text into a correction of a reply this app only follows.
 chat.dispatch({type:"send",text:chat.state.draft});
 await until(()=>chat.error.startsWith("A reply is still running"));
 if(/another device|waits/i.test(chat.error))throw Error("The refusal claims more than is known");
 if(steers.length||sent||chat.state.draft!=="Keep this sample")throw Error("Plain Send steered or posted a reply from another device");
 chat.dispatch({type:"draft",text:"Keep this sample, then more"});
 await until(()=>chat.state.draft==="Keep this sample, then more");
 if(steers.length||sent)throw Error("Typing after the notice posted something");
 // Dan chooses that exact reply; typing while it is in flight is kept.
 let release;hold=new Promise(r=>{release=r;});
 chat.steerReply(chat.runningTurn.id);
 await until(()=>steers.length===1);
 if(steers[0].text!=="Keep this sample, then more"||steers[0].explicit!=="10")throw Error("Explicit steer did not name the exact reply");
 chat.dispatch({type:"draft",text:"Typed later"});
 await until(()=>chat.state.draft==="Typed later");
 release();hold=null;
 await until(()=>chat.state.messages.length===3);
 if(chat.state.draft!=="Typed later")throw Error("Later typing was lost when the steer was accepted");
 add("Second phone instruction");
 await until(()=>chat.state.messages.length===4);
 if(chat.state.messages.at(-1).text!=="Partial")throw Error("Steering lost live reply");
 event({name:"continued",turnId:"10",own:false,data:add("First reply","jarvis")});
 reject=true;
 chat.dispatch({type:"draft",text:"Late instruction"});
 await until(()=>chat.state.draft==="Late instruction");
 // A control drawn for reply 10 is refused once the composer has moved on to another reply; nothing is posted.
 event({name:"delta",data:{text:"Next"},turnId:"11",own:false});
 await until(()=>chat.runningTurn?.id==="11");
 chat.steerReply("10");
 await until(()=>chat.error.startsWith("That reply changed or finished"));
 if(steers.length!==1||sent||chat.state.draft!=="Late instruction")throw Error("A stale target posted or lost the draft");
 event({name:"delta",data:{text:"Back"},turnId:"10",own:false});
 await until(()=>chat.runningTurn?.id==="10");
 chat.steerReply(chat.runningTurn.id);
 await until(()=>chat.error==="Reply finished");
 if(steers.length!==2||sent)throw Error("A refused steer was retried or posted");
 remote=false;
 event({name:"done",turnId:"10",own:false,data:add("Final reply","jarvis")});
 await until(()=>!chat.busy&&chat.state.messages.map(m=>m.id).join()==="10,11,12,13,14");
 if(sent||chat.state.draft!=="Late instruction"||chat.foreignTurn)throw Error("Unsafe late steer");
 for(let i=0;i<117;i++)add('Other client '+i,i%2?'dan':'jarvis');
 feed({type:"ready"});
 await until(()=>chat.state.messages.length===122);
 if(chat.state.messages.some((m,i)=>m.id!==String(10+i)))throw Error("Gap or duplicate after sleep");
 return 'Multi-page catch-up, reconnect, incoming turn, exact-target steering of another device, plain Send refusal, later typing and late draft retention passed.';
};
app.whenReady().then(async () => {
    const window = new BrowserWindow({
        show: false,
        webPreferences: { sandbox: true, backgroundThrottling: false }
    });
    await window.loadURL('http://127.0.0.1:5178/');
    console.log(await window.webContents.executeJavaScript('(' + check.toString() + ')()'));
    app.exit(0);
}).catch(error => {
    console.error(error);
    app.exit(1);
});
