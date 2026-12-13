import { Feedback } from "../design/Feedback";
import type { HealthRoute } from "./health-data";
import { AccountAccess } from "../ui/AccountAccess";
import { Activity, type useActivity } from "../ui/Activity";
import "./desktop-insights.css";
import { OpenPanelLink } from "../ui/OpenPanelLink";
import type { PanelTabs } from "./usePanelTabs";

import { ChatReading, ChatResultSlot } from "./ChatResultSlot";
import type { WorkspaceDisplay } from "./useWorkspaceDisplay";
import { DesktopNavigation, navigationLabel, type Destination, type DesktopPage, type Section } from "./DesktopNavigation";
import type { AppearanceController } from "../ui/useAppearance";
import type { PreviewChat } from "./usePreviewChat";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { PageView, usePageHistory } from "../design/PageMemory";
import { PageChat } from "./PageChat";
import { AnimatePresence, motion } from "motion/react";
import { SidebarSimple, ArrowUpRight } from "@phosphor-icons/react";
import { DesktopCommands } from "./DesktopCommands";
import "@fontsource-variable/geist";
import "../design/tokens.css";
import "../design/components.css";
import "../design/polish.css";
import "./desktop-heading.css";
import "../design/shell.css";
import { WindowTitleBar } from "./WindowTitleBar";
import { JarvisOrb } from "../orb/JarvisOrb";
import { rememberWindow, windowMemory } from "../ui/window-memory";
import { Button, IconButton } from "../design/Buttons";
import type { Library } from "../library/useLibrary";

const ChatSidePanel=lazy(()=>import("./ChatSidePanel").then(m=>({default:m.ChatSidePanel})));

const DesktopFactory=lazy(()=>import("./DesktopFactory").then(m=>({default:m.DesktopFactory})));
const DesktopHealth=lazy(()=>import("./DesktopHealth").then(m=>({default:m.DesktopHealth})));
const DesktopSettings=lazy(()=>import("../ui/DesktopSettings").then(m=>({default:m.DesktopSettings})));
const DesktopUsage=lazy(()=>import("./DesktopUsage").then(m=>({default:m.DesktopUsage})));
const DesktopProactive=lazy(()=>import("../ui/ProactiveSettings").then(m=>({default:m.DesktopProactive})));
const DesktopStatus=lazy(()=>import("./DesktopStatus").then(m=>({default:m.DesktopStatus})));
import type {Detail} from "./SearchPane";
const RecordPane=lazy(()=>import("./SearchPane").then(m=>({default:m.SearchPane})));
const DesktopCalendar=lazy(()=>import("./DesktopCalendar").then(m=>({default:m.DesktopCalendar})));
const AppearanceView=lazy(()=>import("../ui/AppearanceView").then(m=>({default:m.AppearanceView})));
const HomeView=lazy(()=>import("../home/HomeView").then(m=>({default:m.HomeView})));
const SearchView=lazy(()=>import("../search/SearchView").then(m=>({default:m.SearchView})));

// Whether the opening screen has had its turn since the app started, and the choice in Appearance as last seen.
let opened = false;
const openingKey = "jarvis.windows.opening-screen.v1";
const openingWanted = () => { try { return localStorage.getItem(openingKey) !== "false"; } catch { return true; } };

export default function FullChatApp({
  section,
  appearance,
  library,
  chat,
  desktopPage, openDestination, workspace, panelTabs, attention,
  reduced,
  onReturn,
  children,
}: {
  section: Section;
  appearance: AppearanceController;
  library: Library;
  chat: PreviewChat;
  desktopPage: DesktopPage | null;
  openDestination: (id: Destination) => void;
  workspace: WorkspaceDisplay;
  panelTabs: PanelTabs;
  attention: ReturnType<typeof useActivity>;
  reduced: boolean;
  onReturn: () => void;
  children: ReactNode;
}) {
  // The opening screen: the orb alone for a moment before the first page, once for each start of the app. The choice in
  // Appearance is remembered on this PC (off too when Motion is Reduced), because the account has not answered yet when the app starts.
  const chosen=appearance.profile?.effective["opening-screen"];
  const wanted=typeof chosen==="boolean"?chosen&&appearance.profile?.effective.motion!=="reduced":undefined;
  useEffect(()=>{if(typeof wanted==="boolean")try{localStorage.setItem(openingKey,String(wanted));}catch{/* The opening screen then shows until the account answers. */}},[wanted]);
  // Its beats: 0 the orb arrives and gathers, 1 it works, 2 it grows and dissolves while the app comes into focus behind it, 3 over.
  const [beat,setBeat]=useState(()=>!opened&&!reduced&&openingWanted()?0:3);
  useEffect(()=>{
    opened=true;
    if(beat===3)return;
    const timers=[[1,1150],[2,2500],[3,3900]].map(([next,after])=>window.setTimeout(()=>setBeat(next!),after));
    return ()=>timers.forEach(timer=>window.clearTimeout(timer));
  },[]);

  const hello=useState(()=>{const hour=new Date().getHours();return hour<5?"Good night":hour<12?"Good morning":hour<18?"Good afternoon":"Good evening";})[0];
  const [healthRoute,setHealthRoute]=useState<HealthRoute>();
  useEffect(()=>{if(desktopPage!=="health")setHealthRoute(undefined);},[desktopPage]);
  const [maximized, setMaximizedState] = useState(false);
  const setMaximized = useCallback((value: boolean) => { setMaximizedState(value); if (window.jarvisWindow) rememberWindow({ maximized: value }); }, []);
  // A window that was closed maximized opens maximized.
  useEffect(() => {
    if (!window.jarvisWindow || !windowMemory().maximized) return;
    void window.jarvisWindow.windowAction("maximize").then(value => { if (value) setMaximizedState(true); else void window.jarvisWindow?.windowAction("maximize").then(setMaximizedState); }).catch(() => {});
  }, []);

  const account=appearance.account?.name??null;
  const page=desktopPage??section, history=usePageHistory(account);
  const reading=useMemo(()=>({}),[account]);
  const [topic,describe]=useState(""), [sideChat,setSideChat]=useState(false), [searchDetail,setSearchDetail]=useState(false);
  const [chatWidth,setChatWidth]=useState(36);
  const [record,setRecord]=useState<Detail>();
  useEffect(()=>{setRecord(undefined);},[desktopPage,account]);
  const available=page!=="chat"&&(!window.jarvisWindow||!!account)&&!record&&!searchDetail;
  const beside=available&&sideChat;
  useLayoutEffect(()=>{setSideChat(false);setSearchDetail(false);},[page,account]);
  const host=record?document.querySelector<HTMLElement>(".desktop-columns"):null;
  function inspectNote(id:string,parent?:Detail){
    library.notes.close();void library.notes.open(id);
    setRecord({kind:"Note",note:{id},parent,open:()=>{library.setFolder(id.split("/").slice(0,-1).join("/"));openDestination("notes");}});
  }
  function inspectTask(id:string){
    library.tasks.open(id);
    setRecord({kind:"Task",task:{id},open:()=>openDestination("tasks")});
  }
  // `scope` is the list the task is made from, when the place it was made shows one; otherwise the Tasks page's own.
  function createRecord(kind:"notes"|"tasks",date?:string,scope?:"All"|"Work"|"Personal"){
    if(kind==="notes"){
      library.newNote();
      setRecord({kind:"Note",note:{id:library.notes.selected()!},open:()=>openDestination("notes")});
    }else{
      library.suggestTask("",date??null,scope&&scope!=="All"?scope:library.scope);
      setRecord({kind:"Task",task:{id:library.tasks.selected()!},open:()=>openDestination("tasks")});
    }
  }
  function openGraphNote(path:string,directory:string){library.setFolder(directory);library.notes.setQuery("");void library.notes.open(path);openDestination("notes");}
  const links=useRef({panelTabs,workspace});
  links.current={panelTabs,workspace};
  const openLink=useCallback((url:string)=>{
    const {panelTabs,workspace}=links.current;
    if(!panelTabs.newTab(url))return false;
    workspace.setPanel(true);return true;
  },[]);
  const home=desktopPage==="home"&&(!window.jarvisWindow||!!account);
  const searchPage=(desktopPage==="search"||desktopPage==="knowledge")&&(!window.jarvisWindow||!!account);
  const chatPage=!desktopPage&&section==="chat"&&(!window.jarvisWindow||!!account);
  // Every page draws its own header (.jv-pagehead) inside a .jv root; the shell lays its actions over the right end of it.
  const own=true;
  const headingActions=<div className="full-heading-actions">
    {account&&(!library.connected||library.queued>0)&&<small role="status" className="sync-state">{library.connected?"Syncing":"Offline"}{library.queued?" · "+library.queued+" pending":""}</small>}
    {(!window.jarvisWindow||account)&&<Activity key={account} feed={attention} library={library} openTask={inspectTask}/> }
    {!desktopPage&&section==="chat"&&<IconButton label={workspace.display.panelOpen?"Hide side panel":"Show side panel"} aria-expanded={workspace.display.panelOpen} aria-controls="chat-side-panel" onClick={()=>workspace.setPanel(!workspace.display.panelOpen)}><SidebarSimple size={19} style={{transform:"scaleX(-1)"}}/></IconButton>}
  </div>;
  // The navigation shows icons only, or the names beside them; the choice is remembered.
  const [navWide,setNavWideState]=useState(()=>{try{return localStorage.getItem("jarvis.windows.nav.wide")==="1";}catch{return false;}});
  const setNavWide=(wide:boolean)=>{setNavWideState(wide);try{localStorage.setItem("jarvis.windows.nav.wide",wide?"1":"0");}catch{/* The choice then lasts for this session. */}};
  function pageContent(){
    if(!desktopPage && section==="chat") {
      const {display}=workspace;
      return <ChatResultSlot.Provider value={display.windows.length?<div className="chat-result-links">{display.windows.map(result=><Button variant="quiet" key={result.id} onClick={()=>workspace.focus(result.id)}>{result.view.title}<ArrowUpRight size={14}/></Button>)}</div>:null}>{children}</ChatResultSlot.Provider>;
    }
    if(!desktopPage)return children;
    if(window.jarvisWindow&&!account&&desktopPage!=="settings"&&desktopPage!=="appearance"){
      return <AccountAccess controller={appearance}/>;
    }
    switch(desktopPage){
      case "settings": return <DesktopSettings key={account??"guest"} controller={appearance} openAppearance={()=>openDestination("appearance")}/>;
      case "appearance": return <AppearanceView controller={appearance}/>;

      case "factory": return <DesktopFactory key={account??"preview"} account={account} incoming={attention.factory} consume={attention.setFactory}/>;
      case "health": return <DesktopHealth initial={healthRoute} key={account??"preview"} account={account} notes={library.notes.items} open={id=>inspectNote(id)}/>;
      case "usage": return <DesktopUsage key={account??"preview"} account={account} openTask={location=>{attention.setFactory(location);attention.navigate();}}/>;
      case "status": return <DesktopStatus account={account}/>;
      case "proactive": return <DesktopProactive key={account??"preview"} account={account} openSettings={()=>openDestination("settings")}/>;
      case "calendar": return <DesktopCalendar account={account} library={library} openTask={inspectTask} createTask={date=>createRecord("tasks",date)}/>;
      case "home": return <HomeView beside={beside} key={account??"preview"} account={account} appearance={appearance} library={library} chat={chat} reduced={reduced}
        records={{inspectNote,inspectTask,createRecord}} navigate={id=>{if(id==="chat")workspace.setPanel(false);openDestination(id);}}
        openHealth={route=>{setHealthRoute(route);openDestination("health");}}
        openFactory={location=>{if(location)attention.setFactory(location);openDestination("factory");}}/>;
      case "knowledge":
      case "search": return <SearchView onDetail={setSearchDetail} key={account??"preview"} pane={panelTabs} account={account} library={library} reduced={reduced} navigate={openDestination}/>;
    }
  }
  return (
    <motion.section
      className={`full-chat-app ${maximized ? "is-maximized" : ""}${beat<2?" is-opening":beat===2?" is-revealing":""}`}
      data-interactive
      aria-label="Jarvis desktop"
      data-reduced={reduced}
      initial={{ opacity: 0.78 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0, scale: reduced ? 1 : 0.98 }}
      transition={{ duration: reduced ? 0 : 0.18, ease: [0.16, 1, 0.3, 1] }}
    >
      <WindowTitleBar
        commands={<DesktopCommands key={account} sideChat={beside} toggleChat={available?()=>setSideChat(open=>!open):undefined} wide={navWide} setWide={setNavWide} page={desktopPage??section} go={openDestination} library={library} browse={()=>{openDestination("chat");panelTabs.newTab();workspace.setPanel(true);}}/>}
        maximized={maximized}
        onMaximized={setMaximized}
        onReturn={onReturn}
      />
      <div className="full-app-body">
        <DesktopNavigation wide={navWide} current={desktopPage??section} onOpen={openDestination}/>
        <div className="desktop-columns">
        {/* The page colour and the slow dot grid of the design system, behind every page. It holds no content, so its tokens reach nothing else. */}
        <div className="jv jv-window-backdrop" aria-hidden="true"/>
        <ChatReading.Provider value={reading}>
        <OpenPanelLink.Provider value={!desktopPage && section==="chat" ? openLink : null}>
        <main className="full-chat-main" data-home={home} data-chat={chatPage} data-search={searchPage} data-own={own}>
          {/* Home and Chat draw their own page header; the shell lays the same actions over its right end. */}
          {own?headingActions:<header className="full-chat-heading">
            <h1>{navigationLabel(desktopPage??section)}</h1>
            {headingActions}
          </header>}
          <PageView key={JSON.stringify([account,page])} name={page} history={history} describe={describe} reduced={reduced}
            linked={!!(page==="health"&&healthRoute||page==="factory"&&attention.factory)}>
            <Suspense fallback={null}>{pageContent()}</Suspense>
          </PageView>
        </main>
        {beside&&<PageChat chat={chat} reduced={reduced} account={account} backgroundMotion={appearance.profile?.effective["background-motion"]!==false}
          context={[navigationLabel(page),topic].filter(Boolean).join(" · ")} width={chatWidth} setWidth={setChatWidth}
          close={()=>setSideChat(false)} expand={()=>openDestination("chat")} onNote={openGraphNote}
          openReminder={id=>attention.setTarget("reminder:"+id)} openResult={workspace.openView}
          onLink={url=>{if(!openLink(url))return false;openDestination("chat");return true;}}/>}
        {record&&host&&desktopPage&&["calendar","home","health"].includes(desktopPage)&&<Suspense fallback={null}>
          <RecordPane pane={panelTabs} host={host} reduced={reduced} library={library} detail={record}
            origin={navigationLabel(desktopPage)} close={()=>setRecord(undefined)}
            back={()=>setRecord(record.kind==="Note"?record.parent:undefined)}
            source={id=>inspectNote(id,record.kind==="Task"?record:undefined)}>{null}</RecordPane>
        </Suspense>}
        {!desktopPage&&section==="chat"&&<Suspense fallback={null}><AnimatePresence>
          {workspace.display.panelOpen&&<ChatSidePanel key="browser" tabs={panelTabs} workspace={workspace} account={account} onNote={openGraphNote} reduced={reduced}/>}
        </AnimatePresence></Suspense>}
        </OpenPanelLink.Provider>
        </ChatReading.Provider>
        </div>
      </div>
      <Feedback key={account} library={library}/>
      {beat<3&&<div className={"jv jv-opening"+(beat===2?" is-leaving":"")} aria-hidden="true">
        <span className="jv-opening__orb"><JarvisOrb reduced={false} activity={beat===0?"connecting":beat===1?"thinking":"idle"}/></span>
        <b>{[..."Jarvis"].map((letter,i)=><i key={i} style={{animationDelay:.55+i*.07+"s"}}>{letter}</i>)}</b>
        <small>{hello}</small>
      </div>}
    </motion.section>
  );
}
