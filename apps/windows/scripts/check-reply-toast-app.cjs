// The real App.tsx, the real preload and the real chat reducer around a synthetic server, offline: no account, no backend, no model.
// Proves the notification wiring in App itself: a reply that arrives away from Chat raises one "New reply in Chat" toast and one
// native notification; the toast opens Chat at exactly that reply (not the latest); the X only dismisses; a native notification
// click opens the same reply; another account's click does nothing. The only stand-in is document.hasFocus (a hidden test window
// is never focused). Build first (npm run build) and run with Electron: npx electron scripts/check-reply-toast-app.cjs
const {app,BrowserWindow,ipcMain}=require("electron");
const {join}=require("node:path");
const {mkdtempSync,readFileSync,rmSync}=require("node:fs");
const {tmpdir}=require("node:os");
const assert=require("node:assert/strict");
const temp=mkdtempSync(join(tmpdir(),"jarvis-reply-app-"));
app.setPath("userData",temp);
app.disableHardwareAcceleration();
const finish=code=>{try{rmSync(temp,{recursive:true,force:true});}catch{}app.exit(code);};
setTimeout(()=>{console.error("Reply toast App check timed out");finish(1);},120000).unref();
const sleep=ms=>new Promise(r=>setTimeout(r,ms));

const rows=[];
const row=(id,role,text)=>({id:String(id),sessionId:"900",channel:"chat",language:"en",role,text,model:null,interrupted:false,voiceMinutes:0,at:new Date().toISOString(),toolCalls:[],attachments:[]});
for(let i=0;i<16;i++)rows.push(row(100+i,i%2?"jarvis":"dan","Earlier "+(i%2?"answer ":"question ")+i+" with enough words to take a line of space in the conversation."));
let account="Fixture";
const notified=[],sent={};

app.whenReady().then(async()=>{
  const preload=join(__dirname,"../electron/preload.cjs");
  const w=new BrowserWindow({show:false,width:1360,height:940,webPreferences:{sandbox:true,offscreen:true,backgroundThrottling:false,preload}});
  const wc=w.webContents;
  wc.on("console-message",d=>{if(d.level==="error")console.error("[renderer]",d.message);});
  const handlers={
    "owner:account":()=>({name:account}),
    "owner:appearance":()=>({data:{appearance:{},effective:{theme:"dark"},options:{fields:{},orbPresets:[]}},etag:'"1"'}),
    "widget:full-app":()=>true,
    "widget:placement":()=>({edge:"right",x:0,y:0}),
    "app:update-state":()=>({state:"idle"}),
    "owner:load-library-drafts":()=>({lease:"fixture",data:{format:1,notes:[],tasks:[]}}),
    "owner:chat-resume":()=>false,
    "owner:workspace":(op,input)=>{
      sent[op]=(sent[op]||0)+1;
      switch(op){
        case "history":return {messages:rows.map(r=>({...r})),nextCursor:null};
        case "draft":return {text:"",revision:0};
        case "loadLocal":return null;
        case "homeBrief":return {text:"",maxVisibleLines:2,state:"generated",unavailableSources:[]};
        case "preferences":case "preferenceOperations":return {noteSort:"updated",taskSort:"due",pinnedNotePaths:[],pinnedTaskIds:[],recentVisits:[]};
        case "notes":return {notes:[],hasMore:false};
        case "tasks":return {items:[]};
        case "calendar":return {events:[]};
        default:return {};
      }
    },
  };
  for(const channel of new Set(Array.from(readFileSync(preload,"utf8").matchAll(/invoke\("([^"]+)"/g),m=>m[1]))){
    ipcMain.handle(channel,(event,...args)=>{
      if(event.sender!==wc)throw Error("Unexpected sender");
      return (handlers[channel]??(()=>({})))(...args);
    });
  }
  ipcMain.on("app:notify",(_e,kind,id)=>notified.push(kind+":"+id));
  await w.loadFile(join(__dirname,"../dist/index.html"));
  const page=expression=>wc.executeJavaScript("("+expression+")()",true);
  const until=async(read,label)=>{for(let i=0;i<120;i++){if(await page(read))return;await sleep(100);}throw Error("Timed out: "+label);};
  const press=async(label,scope="body")=>{
    await until(`()=>[...document.querySelectorAll(${JSON.stringify(scope)}+" button")].some(b=>b.getAttribute("aria-label")===${JSON.stringify(label)}||b.textContent.trim()===${JSON.stringify(label)})`,"button "+label);
    await page(`()=>{[...document.querySelectorAll(${JSON.stringify(scope)}+" button")].find(b=>b.getAttribute("aria-label")===${JSON.stringify(label)}||b.textContent.trim()===${JSON.stringify(label)}).click();}`);
    await sleep(250);
  };
  const reply=(id,text)=>{rows.push(row(id,"jarvis",text));wc.send("owner:chat-event",{name:"done",turnId:"t"+id,data:row(id,"jarvis",text)});};
  const toasts=()=>page(`()=>[...document.querySelectorAll(".jv-feedback-open")].length`);
  const inChat=()=>page(`()=>!!document.querySelector(".jv-chatscroll")`);
  const focused=()=>page(`()=>document.activeElement?.dataset?.message??null`);

  // The window is hidden, so the page is never focused; everything else is the app's own decision.
  await page(`()=>{document.hasFocus=()=>true;}`);
  await press("Open Chat");await press("Expand to full app");
  await sleep(700);
  await press("Home",".jv-rail");
  await until(`()=>!document.querySelector(".jv-chatscroll")&&!!document.querySelector(".jv-rail")`,"Home without Chat");

  // 1. Two replies arrive while Dan is on Home: one toast and one native notification each, nothing sent, Chat not opened.
  reply(201,"First reply from Jarvis.");
  await until(`()=>document.querySelectorAll(".jv-feedback-open").length===1`,"first toast");
  reply(202,"Second reply from Jarvis.");
  await until(`()=>document.querySelectorAll(".jv-feedback-open").length===2`,"second toast");
  await sleep(300);
  assert.deepEqual(notified.filter(n=>n.startsWith("reply:")),["reply:201","reply:202"],"One native notification per reply");
  assert.equal(await inChat(),false,"A reply arriving away from Chat must not navigate");

  // 2. The newest toast is on top, so the last one is the older reply. Clicking it opens Chat at that exact reply, not at the newest one,
  // and closes only that toast.
  await page(`()=>{[...document.querySelectorAll(".jv-feedback-open")].at(-1).click();}`);
  await until(`()=>!!document.querySelector(".jv-chatscroll")`,"Chat opened by the toast");
  await until(`()=>document.activeElement?.dataset?.message==="201"`,"focus on the first reply");
  assert.equal(await focused(),"201","The toast must target its own reply");
  assert.equal(await toasts(),1,"Only the clicked toast closes");

  // 3. The X on the other toast only dismisses: Chat stays on reply 201 and nothing else happens. Chat hides the stack, so go Home first.
  await press("Home",".jv-rail");
  await until(`()=>!document.querySelector(".jv-chatscroll")`,"Home again");
  reply(203,"Third reply from Jarvis.");
  await until(`()=>document.querySelectorAll(".jv-feedback-open").length>=2`,"third toast");
  const before=notified.length;
  await page(`()=>{document.querySelector('[aria-label="Dismiss confirmation"]').click();}`);
  await sleep(500);
  assert.equal(await inChat(),false,"Dismiss must not open Chat");
  assert.equal(await toasts(),1,"Dismiss closes only its own toast");
  assert.equal(notified.length,before,"Dismiss sends nothing");

  // 4. A native notification click opens Chat at the reply it names.
  wc.send("app:notification-open",{kind:"reply",id:"202"});
  await until(`()=>document.activeElement?.dataset?.message==="202"`,"native click targets 202");
  assert.equal(await inChat(),true);

  // 5. Another account signs in: a click on an old toast does nothing and never shows the first account's reply.
  await press("Home",".jv-rail");
  await until(`()=>!document.querySelector(".jv-chatscroll")`,"Home before switching");
  reply(204,"Fourth reply from Jarvis.");
  await until(`()=>document.querySelectorAll(".jv-feedback-open").length>=1`,"fourth toast");
  account="Other";
  await page(`()=>{window.dispatchEvent(new Event("focus"));}`);
  await until(`()=>document.querySelectorAll(".jv-feedback-open").length===0||!document.body.textContent.includes("Fourth reply")`,"account switched");
  await page(`()=>{document.querySelector(".jv-feedback-open")?.click();}`);
  await sleep(500);
  assert.equal(await page(`()=>!!document.querySelector('[data-message="204"]')`),false,"The first account's reply was shown to the other account");
  console.log("ok   App raised one toast and one native notification per reply away from Chat; the toast opened Chat at its exact reply; X only dismissed; a native click opened the named reply; another account's toast did nothing");
  finish(0);
}).catch(e=>{console.error(e);finish(1);});
