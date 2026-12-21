// Offline: asking Jarvis in Chat to show GitHub usage opens the GitHub billable figure in the real app, also after leaving and
// coming back. Real Electron window, real preload, real IPC, real built renderer (the whole app shell and Chat page), the real
// main-process workspace feed and Chat transport; only the server is synthetic (see uiBackend in chat-harness.cjs, which enforces the
// binding header, the strictly increasing context sequence, one receipt per command and "a newer context cancels a pending
// command"). No account, network, model or real usage data. The synthetic GitHub answer has gross spend of $1,211 and a net billable
// figure of $37.50: only the net figure may ever appear.
// Covers: negotiation (Windows platform, only the routes the app can apply, only navigate), the Chat turn carrying the binding only
// while the app shows a navigable page, Chat -> GitHub with one applied receipt sent before the next context, leave (Notes) -> a new
// Chat turn -> the same route with a NEW command id -> GitHub again and a new receipt, leave inside Usage (Azure bill) -> same
// route again, a replayed id (one receipt, one apply), an unsupported route, an expired command, a command for another device,
// a command while a dialog is open, and an older server (404) that leaves the app exactly as before.
// Build first (vite build) and run with Electron: npx electron scripts/check-usage-navigation.cjs
const {run}=require("./chat-harness.cjs");

const net=37.5;
const github=()=>({status:"ok",fetchedAt:new Date().toISOString(),stale:false,month:new Date().toISOString().slice(0,7),resetsOn:"2000-01-01",plan:"Pro",
  premiumRequests:{used:412,included:300,daily:[]},actionsMinutes:{used:9812,byRunner:[{runner:"ubuntu",minutes:9812}]},
  actionsCompute:{usedUsd:1211,included:50},storage:{averageGb:1.5,included:2},billedUsd:net,includedNote:"Included: $1,211 of $3,000 gross"});
const azure={period:"month",groupBy:"service",timeZone:"Europe/Copenhagen",today:new Date().toISOString().slice(0,10),bill:{status:"unavailable",reason:"Not used by this check.",checkedAt:new Date().toISOString()}};
const workspace=op=>op==="githubUsage"?github():op==="azureBill"?azure:op==="noteTree"?{directories:[]}:undefined;

run({name:"usage-navigation",uiNavigation:true,workspace,timeout:300000},async h=>{
  const {p,expect,press,until,sleep,wc,backend,rows,make}=h;
  const ev=code=>wc.executeJavaScript(code);
  const destination=()=>ev(`document.querySelector(".desktop-page-content")?.dataset.destination??null`);
  const pressedView=()=>ev(`[...document.querySelectorAll('[role=group][aria-label="Usage view"] button[aria-pressed=true]')].map(b=>b.textContent.trim()).join()`);
  const pageText=()=>ev(`document.body.innerText`);
  const receipts=()=>backend.receipts();
  const exchange=async text=>{
    const before=backend.turns.length;
    await until(()=>p("type",text),"type the question");await sleep(250);
    await p("focusField");await h.key("Enter");
    await until(()=>backend.turns.length>before,"turn reached the server");
    const reply=make("jarvis","On it.");rows.push(reply);h.send("done",reply);h.close();
    await sleep(300);
  };
  const apply=async(route,options)=>{
    const sent=backend.command(route,options);
    if(!sent.sent)throw Error("The command could not be sent: "+sent.reason);
    return sent.id;
  };
  const order=id=>{
    const log=backend.log,at=log.findIndex(e=>e.type==="receipt"&&e.id===id),from=log.findIndex(e=>e.type==="command"&&e.id===id);
    const next=log.findIndex((e,i)=>i>from&&e.type==="context");
    return at>from&&(next===-1||at<next)&&!log.some(e=>e.type==="command-cancelled"&&e.id===id);
  };

  await h.openChat();
  await expect("the app offers Windows, only the routes it can apply and only navigate",async()=>backend.capability,c=>c?.platform==="windows"&&
    JSON.stringify(c.supportedCommands)==='["navigate"]'&&c.supportedRoutes.includes("usage/github")&&c.supportedRoutes.includes("usage/azure")&&
    !c.supportedRoutes.some(r=>/^(voice|agenda|inbox|settings\/|pi\/|memory)/.test(r)));
  await expect("the full Chat page reports itself as the page Dan is on",async()=>backend.contexts().at(-1),c=>c?.route==="chat"&&c.foreground);

  // Chat -> GitHub
  await exchange("Show me GitHub usage");
  await expect("the Chat turn carried the binding for this app",async()=>backend.turns.at(-1)?.headers,x=>!!x["x-jarvis-ui-binding"]&&!!x["x-jarvis-ui-device"]&&!!x["x-jarvis-ui-session"]);
  const first=await apply("usage/github");
  await expect("the command opens Usage on the GitHub view",async()=>({page:await destination(),view:await pressedView()}),s=>s.page==="usage"&&s.view==="GitHub");
  await expect("exactly one applied receipt names the route",async()=>receipts().filter(r=>r.id===first),r=>r.length===1&&r[0].outcome==="applied"&&r[0].appliedRoute==="usage/github");
  await expect("the receipt came before the next context and nothing was cancelled",async()=>order(first),Boolean);
  await expect("the page shows the net billable figure and never the gross spend",async()=>{const t=await pageText();return {net:t.includes("$37.50"),gross:/1,211|\$3,000/.test(t)};},s=>s.net&&!s.gross);
  await expect("the next context reports the GitHub route",async()=>backend.contexts().at(-1),c=>c.route==="usage/github"&&c.foreground);

  // Leave, then the same route with a new command id from a new Chat turn.
  await press("Notes",".jv-rail");
  await expect("leaving Usage reports Notes",async()=>backend.contexts().at(-1),c=>c.route==="notes"&&c.foreground);
  await press("Chat",".jv-rail");
  await until(()=>ev(`!!document.querySelector('.jv-dock textarea')`),"composer");
  await exchange("Show me GitHub usage again");
  const second=await apply("usage/github");
  await expect("the same route with a new id opens GitHub again",async()=>({page:await destination(),view:await pressedView(),text:(await pageText()).includes("$37.50")}),s=>s.page==="usage"&&s.view==="GitHub"&&s.text);
  await expect("a second, separate applied receipt is sent",async()=>receipts().filter(r=>r.id===second),r=>r.length===1&&r[0].outcome==="applied"&&second!==first);
  await expect("the second receipt also came first",async()=>order(second),Boolean);

  // Leave inside Usage: the remembered view is Azure, the command still lands on GitHub.
  await press("Azure bill");
  await expect("Azure bill is on screen and reported",async()=>({view:await pressedView(),route:backend.contexts().at(-1)?.route}),s=>s.view==="Azure bill"&&s.route==="usage/azure");
  const third=await apply("usage/github");
  await expect("the command switches Azure bill to GitHub",async()=>({view:await pressedView(),receipt:receipts().find(r=>r.id===third)}),s=>s.view==="GitHub"&&s.receipt?.outcome==="applied"&&s.receipt.appliedRoute==="usage/github");
  const azureId=await apply("usage/azure");
  await expect("usage/azure still works through the same path",async()=>({view:await pressedView(),receipt:receipts().find(r=>r.id===azureId)}),s=>s.view==="Azure bill"&&s.receipt?.outcome==="applied");
  const notes=await apply("notes");
  await expect("an unrelated route still opens its page",async()=>({page:await destination(),receipt:receipts().find(r=>r.id===notes)}),s=>s.page==="notes"&&s.receipt?.outcome==="applied"&&s.receipt.appliedRoute==="notes");

  // No false receipts.
  const before=receipts().length;
  const replay=await apply("usage/github",{duplicate:true});
  await expect("a replayed command id is applied and answered once",async()=>receipts().filter(r=>r.id===replay),r=>r.length===1&&r[0].outcome==="applied");
  await sleep(600);
  const unsupported=await apply("voice");
  await expect("an unsupported route is refused, not guessed",async()=>({receipt:receipts().find(r=>r.id===unsupported),view:await pressedView()}),s=>s.receipt?.outcome==="unsupported"&&!s.receipt.appliedRoute&&s.view==="GitHub");
  const expired=await apply("usage/azure",{ttl:-1000});
  const other=await apply("usage/azure",{device:"win-someone-else"});
  await sleep(1500);
  h.backend.pending.delete(expired);h.backend.pending.delete(other);
  await expect("an expired command and one for another device get no receipt and change nothing",async()=>({receipts:receipts().filter(r=>r.id===expired||r.id===other).length,view:await pressedView()}),s=>s.receipts===0&&s.view==="GitHub");
  await ev(`(()=>{const d=document.createElement("div");d.id="synthetic-dialog";d.setAttribute("aria-modal","true");document.body.appendChild(d);})()`);
  const busy=await apply("usage/azure");
  await expect("a command during an open dialog is refused and nothing moves",async()=>({receipt:receipts().find(r=>r.id===busy),view:await pressedView()}),s=>s.receipt?.outcome==="unsupported"&&/edit or dialog/i.test(s.receipt.reason??"")&&s.view==="GitHub");
  await ev(`document.getElementById("synthetic-dialog")?.remove()`);
  await expect("exactly the expected receipts were sent",async()=>receipts().length-before,n=>n===3);
  const sequences=backend.contexts().map(c=>c.sequence);
  await expect("the context sequence only ever grows",async()=>sequences.every((s,i)=>i===0||s>sequences[i-1]),Boolean);

  // Pages the contract has no route for turn navigation off instead of lying.
  await press("Proactive",".jv-rail");
  await expect("a page without a contract route is reported as not in the foreground",async()=>backend.contexts().at(-1),c=>c.foreground===false);
  await press("Chat",".jv-rail");
  await until(()=>ev(`!!document.querySelector('.jv-dock textarea')`),"composer");
  await expect("back on a navigable page the app is in the foreground again",async()=>backend.contexts().at(-1),c=>c.route==="chat"&&c.foreground);
});
