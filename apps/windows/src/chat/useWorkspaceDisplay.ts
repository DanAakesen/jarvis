import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { GeneratedView, WorkspaceCommand, WorkspaceSettingsSection, WorkspaceSnapshot } from "@jarvis/contracts";
import { factoryLocation, resolveFactory, type FactoryLocation } from "./factory-navigation";
import type { Project } from "./factory-data";
import type { Destination } from "./DesktopNavigation";
import { createWorkspaceControl, workspacePage } from "../control/workspace-control.mjs";
import { panelSnapshot } from "./panel-snapshot.mjs";
import { capabilities, showData } from "../control/useGuidedView";
import { calendarSequence } from "./calendar-changes.mjs";
import { createSeen, exactVersion } from "./html-identity.mjs";

export type ResultWindow={id:string;view:GeneratedView;minimised:boolean;pinned:boolean;/** Set only by a workspace create or update command; a view opened from history or a context panel never offers actions on its events. */trusted?:boolean;/** The calendar change counter when this view was drawn, so a later confirmed change can mark a schedule stale. */shown?:number;/** How many times Jarvis updated this document live; each update draws it again. */revision?:number;/** The archived revision a history window was opened at. A live window follows the latest and has none. */version?:number;/** The server's identity for this live Voice document (the id its archived `voice-window` block also carries, and the revision), set only by a negotiated create or update of the current session and dropped when the session ends or an update arrives without one. */delivery?:{id:string;artifactVersion:number}};
/** What a live document reports once it is truly drawn: its window, artifact, owner, draw and the revision the server confirmed it returned. */
export type LiveShown={artifactId:string;owner:string|null;revision:number;version:number};
type Display={windows:ResultWindow[];front:string|null;focusRevision?:number;panelOpen:boolean};
const empty=():Display=>({windows:[],front:null,panelOpen:false});
export type PanelController={
  windows:WorkspaceSnapshot["windows"];
  preferredWebId:string|null;
  focus:(id:string)=>boolean;
  close:(id:string)=>void;
  arrange:(split:boolean,ids?:string[])=>boolean;
  active:string|null;
};
type Surface = Destination | "widget";
type Route=(id:Destination)=>void;

const categories: Partial<Record<WorkspaceSettingsSection,string>> = {
  jarvis:"Models", personality:"Instructions", voice:"Voice", memory:"Memory",
  projects:"Project defaults", credentials:"Account",
};
function settingsSection(): WorkspaceSettingsSection | undefined {
  const group = document.querySelector<HTMLElement>("[data-settings-category]")?.dataset.settingsCategory;
  return (Object.keys(categories) as WorkspaceSettingsSection[]).find(key=>categories[key]===group);
}

function routeFor(command:Extract<WorkspaceCommand,{operation:"navigate"}>):Destination|undefined {
  if(command.page==="settings")return command.section==="appearance"?"appearance":command.section&&!categories[command.section]?undefined:"settings";
  if(command.page==="factory")return "factory";
  const routes:Partial<Record<typeof command.page,Destination>>={daily:"calendar",health:"health",usage:"usage",status:"status",home:"home",notes:"notes",knowledge:"knowledge"};
  return routes[command.page];
}

function snapshot(display:Display,page:Surface,panel:PanelController|null,controlContext:WorkspaceSnapshot["controlContext"]):WorkspaceSnapshot {
  // A page the contract cannot name sends no view, never a wrong one; controlContext still names the surface.
  const name=workspacePage(page) as NonNullable<WorkspaceSnapshot["view"]>["page"]|undefined;
  // With the centre panel closed, the front result is the one shown beside the conversation, so "close that" means it.
  const focused=page!=="chat"?null:display.panelOpen?panel?.active??null:display.windows.find(w=>w.id===display.front&&!w.minimised)?.id??null;
  return {device:{kind:"desktop",label:"Jarvis Windows"},contextPanelOpen:page==="chat"&&display.panelOpen,
    ...(name?{view:{page:name,...(page==="factory"?factoryLocation():{}),...(page==="appearance"?{section:"appearance" as const}:page==="settings"?{section:settingsSection()}:{}),...(focused?{focusedViewId:focused}:{})}}:{}),
    windows:panelSnapshot(display.windows.map(w=>({viewId:w.id,title:w.view.title,state:w.minimised?"minimised" as const:"open" as const,placement:"auto" as const,pinned:w.pinned})),
      panel?.windows??[],focused,panel?.preferredWebId??null),
    ...(controlContext?{controlContext}:{})};
}
export function useWorkspaceDisplay(account:string|null,page:Surface,navigate:Route,voice=false,dirty=()=>false,reduced=false) {
  const guard=useRef({dirty,reduced});
  useLayoutEffect(()=>{guard.current={dirty,reduced};});
  const editing=()=>guard.current.dirty()||!!document.querySelector(".jv-home-page.is-editing, dialog[open], [aria-modal=true]");
  const [display,setDisplay]=useState<Display>(empty),[status,setStatus]=useState<"connecting"|"connected"|"offline">("connecting");
  const latest=useRef({page,navigate}),current=useRef(display);
  useEffect(()=>{latest.current={page,navigate};},[page,navigate]);
  const change=useCallback((next:Display)=>{current.current=next;setDisplay(next);},[]);
  const panel=useRef<PanelController|null>(null);
  const [control]=useState(()=>createWorkspaceControl());
  // Before the pages offer their items in this commit, so nothing from another account or page survives a change.
  useLayoutEffect(()=>{control.setAccount(account);control.setSurface(page);},[control,account,page]);
  const channel=useRef<{lease:string;publish:()=>void}|null>(null);
  // What each live document reports once it is drawn; a document that unmounts, reloads or fails reports nothing.
  const [shown,setShown]=useState<ReadonlyMap<string,LiveShown>>(()=>new Map());
  const reportShown=useCallback((id:string,info:LiveShown|null)=>setShown(previous=>{
    const had=previous.get(id);
    if(!info?!had:had&&had.artifactId===info.artifactId&&had.owner===info.owner&&had.revision===info.revision&&had.version===info.version)return previous;
    const next=new Map(previous);
    if(info)next.set(id,info);else next.delete(id);
    return next;
  }),[]);
  const openView=useCallback((id:string,view:GeneratedView,trusted=false,version?:number,delivery?:ResultWindow["delivery"])=>{
    const values=current.current.windows;
    if(!values.some(v=>v.id===id)&&values.length+(panel.current?.windows.length??0)>=32)throw Error("Close a result to open another.");
    const previous=values.find(v=>v.id===id);
    // A live update of a document is a new draw of it, even though its artifact ID stays the same. Reopening from history changes nothing.
    const redraw=trusted&&view.renderer==="html-app"&&previous?.view.renderer==="html-app";
    // An update without an identity never keeps the old one: the window then holds a revision nobody has named.
    const next={id,view,minimised:false,pinned:previous?.pinned??false,trusted,shown:calendarSequence(),revision:(previous?.revision??0)+(redraw?1:0),...(trusted?{}:{version:exactVersion(version)}),...(trusted&&view.renderer==="html-app"&&delivery?{delivery}:{})};
    const windows=previous?values.map(v=>v.id===id?next:v):[...values,next];
    change({focusRevision:(current.current.focusRevision??0)+1,panelOpen:current.current.panelOpen,windows,front:id});
    if(latest.current.page!=="chat") latest.current.navigate("chat");
  },[change]);
  function focus(id:string){const values=current.current.windows;if(!values.some(v=>v.id===id))return false;
    change({focusRevision:(current.current.focusRevision??0)+1,panelOpen:current.current.panelOpen,windows:values.map(v=>v.id===id?{...v,minimised:false}:v),front:id});if(latest.current.page!=="chat") latest.current.navigate("chat");return true;}
  function close(id:string){const values=current.current.windows.filter(v=>v.id!==id);change({...current.current,windows:values,front:current.current.front===id?values .slice().reverse().find(v=>!v.minimised)?.id??null:current.current.front});}
  function minimise(id:string){const values=current.current.windows.map(v=>v.id===id?{...v,minimised:true}:v);change({...current.current,windows:values,front:current.current.front===id?values .slice().reverse().find(v=>!v.minimised)?.id??null:current.current.front});}
  function pin(id:string,pinned:boolean){change({...current.current,windows:current.current.windows.map(v=>v.id===id?{...v,pinned}:v)});}
  useEffect(()=>{
    const api=window.jarvisWindow;change(empty());setStatus(api?"connecting":"connected");
    if(!api||!account)return;
    const lease=crypto.randomUUID(),aborted=new Set<string>(),applied=createSeen();
    let alive=true,ready=false,queue=Promise.resolve(),epoch=0;
    // A delivery identity belongs to one workspace session: when it ends or another begins, every live view loses it and its archived answer comes back.
    const forget=()=>{
      const values=current.current.windows;
      if(values.some(v=>v.delivery))change({...current.current,windows:values.map(({delivery:_gone,...rest})=>rest)});
    };
    async function publish(){
      if(!alive||!ready)return;
      try {
        const desktop=latest.current.page!=="widget";
        const context=account?{...control.context(),version:2,...(desktop?{showData:capabilities()}:{})}:undefined;
        await api!.publishWorkspace(lease,snapshot(current.current,latest.current.page,panel.current,context as WorkspaceSnapshot["controlContext"]),desktop?"desktop":"widget");
        if(alive && ready)setStatus("connected");
      } catch { if(alive && ready)setStatus("offline"); }
    }
    channel.current={lease,publish};
    async function apply(cmd:WorkspaceCommand,until:number,born:number,delivery?:ResultWindow["delivery"]){
      // A command that began in an earlier session never applies, binds an identity or acknowledges in a later one.
      const valid=()=>alive&&ready&&born===epoch&&!aborted.has(cmd.commandId)&&Date.now()<until;
      if(!valid())return;
      let factory:FactoryLocation|undefined, requested=false, applies=false, expectedRevision="";
      let reason="",expectedBrowser="",expectedLayout:boolean|undefined,expectedView="",expectedPage:Destination|undefined,expectedPanel:boolean|undefined;
      const values=current.current.windows;
      try{
        const dirty=editing;
        if((cmd.operation==="navigate"||cmd.operation==="conversation")&&dirty())
          throw Error("Finish the current edit or dialog before switching views.");
        const isBrowser="viewId" in cmd && panel.current?.windows.some(w=>w.viewId===cmd.viewId);
        if(cmd.operation==="show-data"){
          await showData(control,cmd,latest.current.navigate,valid,()=>guard.current.dirty(),guard.current.reduced);
        }else if(cmd.operation==="control"){
          // Only the page's own handler acts, once; the receipt waits for the state it produced.
          const refused=await control.execute(cmd,{valid,dirty,wait:()=>new Promise(resolve=>setTimeout(resolve,35))});
          if(refused)throw Error(refused);
        }else if(isBrowser && (cmd.operation==="show"||cmd.operation==="restore"||cmd.operation==="focus")){
          if(!panel.current?.focus(cmd.viewId))throw Error("The browser tab has closed.");
          change({...current.current,panelOpen:true});expectedBrowser=cmd.viewId;latest.current.navigate("chat");
        }else if(isBrowser && cmd.operation==="close"){
          panel.current?.close(cmd.viewId);
        }else switch(cmd.operation){
          case "create":case "update":
            // Acknowledge browser_do status updates without consuming a result slot or stealing focus.
            // The browser opens independently. Chat retains the tool outcome.
            if(cmd.viewId.startsWith("browserTask_")&&cmd.view.renderer==="text"&&cmd.view.source.id==="now")break;
            if(cmd.operation==="update"&&!values.some(v=>v.id===cmd.viewId))throw Error("The requested view is closed.");
            // A document command the server delivers twice draws it once: it is acknowledged again, never applied again.
            if(cmd.view.renderer==="html-app"){
              applies=true;
              if(!applied.has(cmd.commandId)||!values.some(v=>v.id===cmd.viewId))openView(cmd.viewId,cmd.view,true,undefined,delivery);
              expectedRevision=String(current.current.windows.find(v=>v.id===cmd.viewId)?.revision??0);
            }else openView(cmd.viewId,cmd.view,true);
            expectedView=cmd.viewId;break;
          case "focus":case "show":case "restore":
            if(!focus(cmd.viewId))throw Error("The requested view is closed.");
            expectedView=cmd.viewId;break;
          case "close":case "minimise":case "pin":case "unpin":{
            if(!values.some(v=>v.id===cmd.viewId))throw Error("The requested view is closed.");
            if(cmd.operation==="close")close(cmd.viewId);
            else if(cmd.operation==="minimise")minimise(cmd.viewId);
            else pin(cmd.viewId,cmd.operation==="pin");
            break;
          }
          case "close-all":{
            for (const tab of panel.current?.windows ?? []) panel.current?.close(tab.viewId);
            change(empty());
            expectedPanel=false;
            break;
          }
          case "restore-all":case "minimise-all":{
            const mini=cmd.operation==="minimise-all";change({...current.current,windows:values.map(v=>({...v,minimised:mini})),front:mini?null:values.at(-1)?.id??null});break;
          }
          case "layout":case "arrange":{
            const split=cmd.operation==="layout"?cmd.arrangement==="tiled":cmd.layout!=="cascade";
            const ids=cmd.operation==="arrange"?cmd.viewIds:undefined;
            if(!panel.current?.arrange(split,ids))throw Error("This layout needs one or two open tabs.");
            change({...current.current,panelOpen:true});latest.current.navigate("chat");
            expectedPanel=true;expectedLayout=split;break;
          }
          case "context-panel":{
            const open=cmd.action==="toggle"?!current.current.panelOpen:cmd.action==="open";
            if(open && cmd.action==="open" && cmd.view){
              expectedView="context-"+cmd.commandId;
              openView(expectedView,cmd.view);
              change({...current.current,panelOpen:true});
            }else{
              change({...current.current,panelOpen:open});
              if(open && latest.current.page!=="chat") latest.current.navigate("chat");
            }
            expectedPanel=open;
            if(open)expectedPage="chat";
            break;
          }
          case "navigate":
            expectedPage=routeFor(cmd);
            if(!expectedPage)throw Error("This destination is unavailable on Windows.");
            if(cmd.page==="factory" && (cmd.taskId || cmd.issueNumber)){
              const projects=await api!.workspace<Project[]>("factoryProjects",{});
              if(!valid())return;
              const projectId=await resolveFactory(cmd,projects,
                id=>api!.workspace("factoryTask",{id,eventLimit:"1"}),
                project=>api!.workspace("factoryBoard",{project}));
              if(!valid())return;
              factory={projectId,commandId:cmd.commandId,taskId:cmd.taskId,issueNumber:cmd.issueNumber};
            }
            latest.current.navigate(expectedPage);
            break;
          case "conversation":expectedPage=cmd.action==="show"?"chat":"home";latest.current.navigate(expectedPage);break;
          default:throw Error("This workspace action is unavailable on Windows.");
        }
        if(expectedView||expectedBrowser||expectedPage||expectedPanel!==undefined){
          const category = cmd.operation==="navigate" && cmd.page==="settings" && cmd.section ? categories[cmd.section] : undefined;
          let visible=false;
          while(valid()){
            if(expectedBrowser){visible=!!document.querySelector('[data-visible-tab="'+CSS.escape(expectedBrowser)+'"]')?.getClientRects().length;}
            else if(expectedView){
              const el=document.querySelector<HTMLElement>('[data-result-id="'+CSS.escape(expectedView)+'"]');
              if(el?.dataset.renderStatus==="error")throw Error("The requested content could not be displayed.");
              // A redrawn document is "ready" only once the new draw has loaded, never the one it replaced.
              visible=!!el?.getClientRects().length&&el.dataset.renderStatus==="ready"&&(!expectedRevision||el.dataset.artifactRevision===expectedRevision);
            }else {
              const matchesPage=!expectedPage||document.querySelector(".desktop-page-content")?.getAttribute("data-destination")===expectedPage;
              const panel=document.getElementById("chat-side-panel");
              const layout=panel?.querySelector(".context-tiles")?.getAttribute("data-layout");
              const settings = category && document.querySelector<HTMLElement>("[data-settings-category]");
              const matchesGroup = !category || !!settings && settings.dataset.settingsCategory === category && !settings.dataset.filtered;
              if(matchesPage && settings && !matchesGroup)
                window.dispatchEvent(new CustomEvent("jarvis-settings-category",{detail:category}));
              let matchesFactory=!factory;
              if(matchesPage && factory){
                const page=document.querySelector<HTMLElement>("[data-factory-project]");
                if(page && !requested){
                  if(page.dataset.creating)throw Error("Finish creating the current Factory task first.");
                  requested=true;
                  window.dispatchEvent(new CustomEvent("jarvis-factory-target",{detail:factory}));
                }
                const location=factoryLocation();
                matchesFactory=page?.dataset.factoryProject===factory.projectId &&
                  page.dataset.command===factory.commandId &&
                  location.taskId===factory.taskId &&
                  (!factory.issueNumber || location.issueNumber===factory.issueNumber);
                if(matchesFactory) page?.querySelector("[data-factory-task], [data-focused-issue]")?.scrollIntoView({block:"nearest",inline:"center"});
              }
              visible=matchesPage&&matchesGroup&&matchesFactory&&(expectedPanel===undefined||Boolean(panel?.getClientRects().length)===expectedPanel)&&(expectedLayout===undefined||(expectedLayout?layout==="columns"||layout==="stack":layout==="single"));
            }
            if(visible)break;
            await new Promise(resolve=>setTimeout(resolve,35));
          }
          if(!visible)throw Error("The view did not open before the command expired.");
        }
      }catch(e){reason=e instanceof Error?e.message:"The command could not be applied.";}
      if(applies&&!reason)applied.add(cmd.commandId);
      if(valid()){
        try{await api!.acknowledgeWorkspace(lease,cmd.commandId,!reason,reason||undefined);}catch{if(alive)setStatus("offline");}
        void publish();
      }
      aborted.delete(cmd.commandId);
    }
    const unsubscribe=api.onWorkspaceEvent(event=>{
      if(!alive)return;
      if(event.type==="ready"){epoch++;forget();ready=true;setStatus("connected");void publish();return;}
      if(event.type==="disconnected"){epoch++;forget();ready=false;setStatus("offline");return;}
      if(event.type==="cancel"&&event.id){aborted.add(event.id);return;}
      if(event.type==="command"&&event.command&&event.expiresAt){const cmd=event.command,end=event.expiresAt,born=epoch,delivery=event.delivery;queue=queue.catch(()=>{}).then(()=>apply(cmd,end,born,delivery));}
      if(event.type==="now"||event.type==="board"||event.type==="job")window.dispatchEvent(new CustomEvent("jarvis-workspace-update",{detail:event.type}));
    });
    void api.connectWorkspace(lease).catch(()=>{if(alive)setStatus("offline");});
    return ()=>{alive=false;ready=false;channel.current=null;unsubscribe();void api.disconnectWorkspace(lease).catch(()=>{});};
  },[account,change,control]);
  useEffect(()=>control.subscribe(()=>{void channel.current?.publish();}),[control]);
  useEffect(()=>{
    const before=current.current;
    if(!voice||!before.windows.some(w=>!w.minimised))return;
    let active=true;
    async function applyVoicePreference(){
      const api=window.jarvisWindow;
      const minimise=api
        ? (await api.workspace<{settings:{voice?:{minimizeWindowsOnVoiceStart?:boolean}}}>("settings",{})).settings.voice?.minimizeWindowsOnVoiceStart
        : (await import("../ui/DesktopSettings")).previewVoiceMinimises();
      // Never hide a new result, a manually restored view or an embedded tab.
      if(!active||minimise!==true||before!==current.current)return;
      change({...before,front:null,panelOpen:before.panelOpen&&!!panel.current?.windows.length,
        windows:before.windows.map(w=>({...w,minimised:true}))});
    }
    // An unavailable preference must never stop the call or dismiss content.
    void applyVoicePreference().catch(()=>{});
    return ()=>{active=false;};
  },[voice,account,change]);
  useEffect(()=>{channel.current?.publish();},[display,page]);
  useEffect(()=>{
    const report=()=>{void channel.current?.publish();};
    window.addEventListener("jarvis-settings-visible",report);
    window.addEventListener("jarvis-factory-visible",report);
    return ()=>{
      window.removeEventListener("jarvis-settings-visible",report);
      window.removeEventListener("jarvis-factory-visible",report);
    };
  },[]);
  return {control,display,status,dirty:editing,lease:()=>channel.current?.lease,shown,reportShown,openView,focus,close,minimise,pin,panel,showBrowser:()=>{change({...current.current,panelOpen:true});latest.current.navigate("chat");},publishPanel:()=>channel.current?.publish(),setPanel:(open:boolean)=>change({...current.current,panelOpen:open})};
}
export type WorkspaceDisplay=ReturnType<typeof useWorkspaceDisplay>;
