import type { HealthRoute } from "./HomeActivity";
import { AccountAccess } from "../ui/AccountAccess";
import { Activity, type useActivity } from "../ui/Activity";
import "./desktop-overview.css";
import "./desktop-insights.css";
import { OpenPanelLink } from "../ui/OpenPanelLink";
import type { PanelTabs } from "./usePanelTabs";

import { ChatResultSlot } from "./ChatResultSlot";
import type { WorkspaceDisplay } from "./useWorkspaceDisplay";
import { DesktopNavigation, navigationLabel, type Destination, type DesktopPage, type Section } from "./DesktopNavigation";
import type { AppearanceController } from "../ui/useAppearance";
import type { PreviewChat } from "./usePreviewChat";
import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import { motion } from "motion/react";
import { ArrowsInSimple, SidebarSimple, ArrowUpRight } from "@phosphor-icons/react";
import { DesktopCommands } from "./DesktopCommands";
import { WindowTitleBar } from "./WindowTitleBar";
import { Button, IconButton } from "../ui/Controls";
import type { Library } from "../library/useLibrary";

const ChatSidePanel=lazy(()=>import("./ChatSidePanel").then(m=>({default:m.ChatSidePanel})));
const DesktopGraph=lazy(()=>import("./DesktopGraph").then(m=>({default:m.DesktopGraph})));
const DesktopFactory=lazy(()=>import("./DesktopFactory").then(m=>({default:m.DesktopFactory})));
const DesktopHealth=lazy(()=>import("./DesktopHealth").then(m=>({default:m.DesktopHealth})));
const DesktopSettings=lazy(()=>import("../ui/DesktopSettings").then(m=>({default:m.DesktopSettings})));
const DesktopUsage=lazy(()=>import("./DesktopUsage").then(m=>({default:m.DesktopUsage})));
const DesktopStatus=lazy(()=>import("./DesktopStatus").then(m=>({default:m.DesktopStatus})));
const DesktopCalendar=lazy(()=>import("./DesktopCalendar").then(m=>({default:m.DesktopCalendar})));
const AppearanceView=lazy(()=>import("../ui/AppearanceView").then(m=>({default:m.AppearanceView})));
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
        openDestination("search");
      }
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [openDestination]);
  const account=appearance.account?.name??null;
  function openGraphNote(path:string,directory:string){library.setFolder(directory);library.notes.setQuery("");void library.notes.open(path);openDestination("notes");}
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
      case "knowledge": return <DesktopGraph key={account??"preview"} account={account} onNote={openGraphNote}/>;
      case "factory": return <DesktopFactory key={account??"preview"} account={account}/>;
      case "health": return <DesktopHealth initial={healthRoute} key={account??"preview"} account={account} notes={library.notes.items} open={openGraphNote}/>;
      case "usage": return <DesktopUsage account={account}/>;
      case "status": return <DesktopStatus account={account}/>;
      case "calendar": return <DesktopCalendar account={account} library={library} openTask={id=>{library.setScope("All");library.tasks.setQuery("");library.tasks.open(id);openDestination("tasks");}}/>;
      case "search":
      case "home": return <DesktopOverview openHealth={route=>{setHealthRoute(route);openDestination("health");}} account={account} openCalendar={()=>openDestination("calendar")} page={desktopPage} library={library} chat={chat} reduced={reduced} navigate={openDestination}/>;
    }
  }
  return (
    <motion.section
      className={`full-chat-app ${maximized ? "is-maximized" : ""}`}
      data-interactive
      aria-label="Jarvis desktop"
      data-reduced={reduced}
      initial={appearance.profile?.effective["opening-screen"]===false?false:{ opacity: 0, scale: reduced ? 1 : 0.96, y: reduced ? 0 : 18 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      exit={{ opacity: 0, scale: reduced ? 1 : 0.98 }}
      transition={{ duration: reduced ? 0 : 0.38, ease: [0.16, 1, 0.3, 1] }}
    >
      <WindowTitleBar
        commands={<DesktopCommands page={desktopPage??section} go={openDestination} library={library} browse={()=>{openDestination("chat");panelTabs.newTab();workspace.setPanel(true);}}/>}
        maximized={maximized}
        onMaximized={setMaximized}
        onReturn={onReturn}
      />
      <div className="full-app-body">
        <DesktopNavigation current={desktopPage??section} onOpen={openDestination} onReturn={onReturn} reduced={reduced}/>
        <div className="desktop-columns">
        <OpenPanelLink.Provider value={!desktopPage && section==="chat" ? url=>{if(panelTabs.newTab(url))workspace.setPanel(true);} : null}>
        <main className="full-chat-main" data-chat={!desktopPage && section==="chat" && (!window.jarvisWindow || !!account)}>
          <header className="full-chat-heading">
            <h1>{navigationLabel(desktopPage??section)}</h1>
            <div className="full-heading-actions">
              {(!window.jarvisWindow||account)&&<Activity key={account} feed={attention}/> }
              {!desktopPage&&section==="chat"&&<IconButton label={workspace.display.panelOpen?"Hide side panel":"Show side panel"} aria-expanded={workspace.display.panelOpen} aria-controls="chat-side-panel" onClick={()=>workspace.setPanel(!workspace.display.panelOpen)}><SidebarSimple size={19} style={{transform:"scaleX(-1)"}}/></IconButton>}
              <span>{window.jarvisWindow ? appearance.account?.name : "UI preview"}</span>
              <IconButton label="Return to widget" onClick={onReturn}>
                <ArrowsInSimple size={18} />
              </IconButton>
            </div>
          </header>
          <motion.div key={desktopPage??section} className="desktop-page-content" data-destination={desktopPage??section}
            initial={reduced?false:{opacity:0,y:5}} animate={{opacity:1,y:0}}
            transition={{duration:reduced?0:.19,ease:[.16,1,.3,1]}}>
            <Suspense fallback={<div className="desktop-loading" role="status">Opening {navigationLabel(desktopPage??section)}…</div>}>{pageContent()}</Suspense>
          </motion.div>
        </main>
        {!desktopPage&&section==="chat"&&workspace.display.panelOpen&&<Suspense fallback={null}><ChatSidePanel tabs={panelTabs} workspace={workspace} account={account} onNote={openGraphNote} reduced={reduced}/></Suspense>}
        </OpenPanelLink.Provider>
        </div>
      </div>
    </motion.section>
  );
}
