import type { HealthRoute } from "./health-data";
import { AccountAccess } from "../ui/AccountAccess";
import { Activity, type useActivity } from "../ui/Activity";
import "./desktop-insights.css";
import { OpenPanelLink } from "../ui/OpenPanelLink";
import type { PanelTabs } from "./usePanelTabs";

import { ChatResultSlot } from "./ChatResultSlot";
import type { WorkspaceDisplay } from "./useWorkspaceDisplay";
import { DesktopNavigation, navigationLabel, type Destination, type DesktopPage, type Section } from "./DesktopNavigation";
import type { AppearanceController } from "../ui/useAppearance";
import type { PreviewChat } from "./usePreviewChat";
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { motion } from "motion/react";
import { SidebarSimple, ArrowUpRight } from "@phosphor-icons/react";
import { DesktopCommands } from "./DesktopCommands";
import "./desktop-heading.css";
import { WindowTitleBar } from "./WindowTitleBar";
import { Button, IconButton } from "../ui/Controls";
import type { Library } from "../library/useLibrary";

const ChatSidePanel=lazy(()=>import("./ChatSidePanel").then(m=>({default:m.ChatSidePanel})));

const DesktopFactory=lazy(()=>import("./DesktopFactory").then(m=>({default:m.DesktopFactory})));
const DesktopHealth=lazy(()=>import("./DesktopHealth").then(m=>({default:m.DesktopHealth})));
const DesktopSettings=lazy(()=>import("../ui/DesktopSettings").then(m=>({default:m.DesktopSettings})));
const DesktopUsage=lazy(()=>import("./DesktopUsage").then(m=>({default:m.DesktopUsage})));
const DesktopStatus=lazy(()=>import("./DesktopStatus").then(m=>({default:m.DesktopStatus})));
import type {Detail} from "./SearchPane";
const RecordPane=lazy(()=>import("./SearchPane").then(m=>({default:m.SearchPane})));
const DesktopCalendar=lazy(()=>import("./DesktopCalendar").then(m=>({default:m.DesktopCalendar})));
const AppearanceView=lazy(()=>import("../ui/AppearanceView").then(m=>({default:m.AppearanceView})));
const HomeView=lazy(()=>import("../home/HomeView").then(m=>({default:m.HomeView})));
const DesktopOverview=lazy(()=>import("./DesktopOverview").then(m=>({default:m.DesktopOverview})));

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
  const [healthRoute,setHealthRoute]=useState<HealthRoute>();
  useEffect(()=>{if(desktopPage!=="health")setHealthRoute(undefined);},[desktopPage]);
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.ctrlKey && !event.altKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        const field=document.querySelector<HTMLInputElement>(".graph-tools .overview-search input");
        if(field){field.focus();field.select();}
        else openDestination("search");
      }
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [openDestination]);
  const account=appearance.account?.name??null;
  const [record,setRecord]=useState<Detail>();
  useEffect(()=>{setRecord(undefined);},[desktopPage,account]);
  const host=record?document.querySelector<HTMLElement>(".desktop-columns"):null;
  function inspectNote(id:string,parent?:Detail){
    library.notes.close();void library.notes.open(id);
    setRecord({kind:"Note",note:{id},parent,open:()=>{library.setFolder(id.split("/").slice(0,-1).join("/"));openDestination("notes");}});
  }
  function inspectTask(id:string){
    library.tasks.open(id);
    setRecord({kind:"Task",task:{id},open:()=>openDestination("tasks")});
  }
  function createRecord(kind:"notes"|"tasks",date?:string){
    if(kind==="notes"){
      library.newNote();
      setRecord({kind:"Note",note:{id:library.notes.selected()!},open:()=>openDestination("notes")});
    }else{
      library.suggestTask("",date??null,library.scope);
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
  const headingActions=<div className="full-heading-actions">
    {account&&(!library.connected||library.queued>0)&&<small role="status" className="sync-state">{library.connected?"Syncing":"Offline"}{library.queued?" · "+library.queued+" pending":""}</small>}
    {(!window.jarvisWindow||account)&&<Activity key={account} feed={attention} library={library} openTask={inspectTask}/> }
    {!desktopPage&&section==="chat"&&<IconButton label={workspace.display.panelOpen?"Hide side panel":"Show side panel"} aria-expanded={workspace.display.panelOpen} aria-controls="chat-side-panel" onClick={()=>workspace.setPanel(!workspace.display.panelOpen)}><SidebarSimple size={19} style={{transform:"scaleX(-1)"}}/></IconButton>}
  </div>;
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
      case "calendar": return <DesktopCalendar account={account} library={library} openTask={inspectTask} createTask={date=>createRecord("tasks",date)}/>;
      case "home": return <HomeView key={account??"preview"} account={account} library={library} chat={chat} reduced={reduced} actions={headingActions}
        records={{inspectNote,inspectTask,createRecord}} navigate={openDestination}
        openHealth={route=>{setHealthRoute(route);openDestination("health");}}
        openFactory={location=>{if(location)attention.setFactory(location);openDestination("factory");}}/>;
      case "knowledge":
      case "search": return <DesktopOverview key={account??"preview"} pane={panelTabs} account={account} library={library} chat={chat} reduced={reduced} navigate={openDestination}/>;
    }
  }
  return (
    <motion.section
      className={`full-chat-app ${maximized ? "is-maximized" : ""}`}
      data-interactive
      aria-label="Jarvis desktop"
      data-reduced={reduced}
      initial={appearance.profile?.effective["opening-screen"]===false?false:{ opacity: 0.78 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0, scale: reduced ? 1 : 0.98 }}
      transition={{ duration: reduced ? 0 : 0.18, ease: [0.16, 1, 0.3, 1] }}
    >
      <WindowTitleBar
        commands={<DesktopCommands page={desktopPage??section} go={openDestination} library={library} browse={()=>{openDestination("chat");panelTabs.newTab();workspace.setPanel(true);}}/>}
        maximized={maximized}
        onMaximized={setMaximized}
        onReturn={onReturn}
      />
      <div className="full-app-body">
        <DesktopNavigation current={desktopPage??section} onOpen={openDestination} reduced={reduced}/>
        <div className="desktop-columns">
        <OpenPanelLink.Provider value={!desktopPage && section==="chat" ? openLink : null}>
        <main className="full-chat-main" data-home={home} data-chat={!desktopPage && section==="chat" && (!window.jarvisWindow || !!account)}>
          {/* Home draws its own page header from the design system and places these actions in it. */}
          {!home&&<header className="full-chat-heading">
            <h1>{navigationLabel(desktopPage??section)}</h1>
            {headingActions}
          </header>}
          <motion.div key={desktopPage??section} className="desktop-page-content" data-destination={desktopPage??section}
            initial={reduced?false:{opacity:0.76,y:5}} animate={{opacity:1,y:0}}
            transition={{duration:reduced?0:.19,ease:[.16,1,.3,1]}}>
            <Suspense fallback={<div className="desktop-loading" role="status">Opening {navigationLabel(desktopPage??section)}…</div>}>{pageContent()}</Suspense>
          </motion.div>
        </main>
        {record&&host&&desktopPage&&["calendar","home","health"].includes(desktopPage)&&<Suspense fallback={null}>
          <RecordPane pane={panelTabs} host={host} reduced={reduced} library={library} detail={record}
            origin={navigationLabel(desktopPage)} close={()=>setRecord(undefined)}
            back={()=>setRecord(record.kind==="Note"?record.parent:undefined)}
            source={id=>inspectNote(id,record.kind==="Task"?record:undefined)}>{null}</RecordPane>
        </Suspense>}
        {!desktopPage&&section==="chat"&&workspace.display.panelOpen&&<Suspense fallback={null}><ChatSidePanel tabs={panelTabs} workspace={workspace} account={account} onNote={openGraphNote} reduced={reduced}/></Suspense>}
        </OpenPanelLink.Provider>
        </div>
      </div>
    </motion.section>
  );
}
