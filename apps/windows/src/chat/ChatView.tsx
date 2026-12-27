import { conversationRows, repeatsCardTitle } from "./conversation-rows.mjs";
import { writeAnswer } from "./native-results.mjs";
import { VoiceDock, useVoiceDock } from "./VoiceDock";
import { SentAttachment } from "./SentAttachment";
import { ReplyHeading, ReplyContent } from "./ReplyContent";
import { MarkdownText } from "../ui/MarkdownText";
import { ChatReading, ChatResultSlot, type Reading } from "./ChatResultSlot";
import { openedUnverified, placeActivity, savedCalls, type ActivityMessage } from "./tool-activity";
import { lazy, Suspense, type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type UIEvent, useContext, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  ArrowUp, ArrowDown, ClosedCaptioning,
  Microphone,
  MicrophoneSlash, PhoneDisconnect,
  Waveform,
  Stop,
  ArrowsOutSimple,
  X,
  ArrowCounterClockwise, ChatCircle, CalendarCheck, Lightbulb, ListChecks, ClockCounterClockwise, Quotes,
  SquaresFour, Info,
} from "@phosphor-icons/react";
import { ChatOrbStage } from "../orb/ChatOrbStage";
import { JarvisOrb } from "../orb/JarvisOrb";
import { replyNotice } from "../../shared/chat.mjs";
import type { PreviewChat } from "./usePreviewChat";
import { ChatComposer } from "./ChatComposer";
import { CallBand, CallControls } from "./CallComposer";
import { LiveStopButtons, LiveWork, liveWorkKeys } from "./LiveControls";
import { Button, IconButton } from "../design/Buttons";
import { ChatSearch } from "./ChatSearch";
import { exchangeAtLine, exchangeScrollTop, groupExchanges } from "./chat-exchanges";
import { InsightsTimeline } from "./InsightsTimeline";
import { resolveRowInsights, resolveTurnInsights, type InsightEntry } from "./chat-insights";
import { ManualActivity } from "./ManualActivity";
import type { PanelTabs } from "./usePanelTabs";
import type { WorkspaceDisplay } from "./useWorkspaceDisplay";
import { SynapseDivider, SynapseOrb, SynapseSources, useOrbStage, useOrbWake, useSynapseLayout } from "./Synapse";
import { ResultIcon, SynapseActions, useResultOpen } from "./SynapseActions";
import { SynapseWires } from "./SynapseWires";
import { leavingResults, synapseFrame, turnOf, turnSteps } from "./synapse-model";
import "../design/chat.css";
import "../design/interactive-chat.css";
import "../design/horizon-chat.css";
import "../design/synapse.css";
import { setVoiceCaptions, useVoiceCaptions } from "../ui/device-preferences";
import { LiveIcon, liveKind } from "../design/LiveIcon";
import type { GeneratedView } from "@jarvis/contracts";
const InlineResults=lazy(()=>import("./InlineResults"));
const InteractiveBrowser=lazy(()=>import("./InteractiveBrowser").then(m=>({default:m.InteractiveBrowser})));
/** Ways to start an empty conversation: a name, and the words it puts in the composer. Nothing is sent until the owner sends it. */
const starters=[
  [CalendarCheck,"Plan my day","Help me plan my day"],
  [Lightbulb,"Think it through","Talk an idea through"],
  [ListChecks,"What needs me","What needs my attention today?"],
  [ClockCounterClockwise,"Catch me up","Catch me up on what changed since yesterday"],
] as const;
const greeting=()=>{const hour=new Date().getHours();return hour<5?"Still up?":hour<12?"Good morning":hour<18?"Good afternoon":"Good evening";};
/** Room kept above an exchange when the conversation scrolls to it, and how far below the top edge the reading line sits. */
const READING_LEAD=24, READING_LINE=READING_LEAD+40;
/** How near the end counts as still following the newest turn. */
const FOLLOW_SLACK=60;
/** How long a result counts as just drawn, when a spoken question is saved after it. */
const SPOKEN_RESULT_MS=4000;
/** Where a node starts inside the scrolled content. */
const offsetIn=(scroller:HTMLElement,node:HTMLElement)=>node.getBoundingClientRect().top-scroller.getBoundingClientRect().top+scroller.scrollTop;

/** A typed Voice message the server saved and never answered. Text and icon only; it is session state, never a Chat row. */
function ReplyUnavailable({id,state}:{id:string;state:PreviewChat["state"]}){
  const notice=replyNotice(state,id);
  return notice?<p className="jv-unanswered" role="status" data-unanswered={id}><Info aria-hidden="true"/><span>{notice}</span></p>:null;
}

/** The lookups the running call announced: one row each, with its own Stop. Only the announced pair goes to the server; the number is just a label. A stop ends that lookup and nothing else. */
function VoiceLookups({chat}:{chat:PreviewChat}){
  const {lookups}=chat;
  return <>{lookups.map((row,index)=>{
    const name=lookups.length>1?`lookup ${index+1}`:"lookup";
    const text=row.state==="stopped"?`Stopped ${name}`:row.state==="finished"?`Finished ${name}`:row.state==="stopping"?`Stopping ${name}…`:`Running ${name}`;
    return <div className="voice-sharing" key={row.callId+" "+row.responseId} role="status" data-lookup={row.state}>
      <span>{text}</span>
      {(row.state==="running"||row.state==="stopping")&&<Button variant="quiet" disabled={row.state==="stopping"} aria-label={`Stop ${name}`} onClick={()=>void chat.stopLookup(row.callId,row.responseId)}>Stop</Button>}
    </div>;
  })}</>;
}

export function Activity({ chat }: { chat: PreviewChat }) {
  return (
    <span
      className={`chat-activity ${chat.busy ? "is-busy" : ""}`}
      role="status"
    >
      {chat.busy ? <LiveIcon kind={liveKind(chat.status)} /> : <span className="activity-mark" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>}
      <span className={chat.busy ? "state-shimmer" : ""}>{chat.status}</span>
    </span>
  );
}
export function ChatView({
  chat,
  reduced,
  full = false,
  beside, backgroundMotion, openResult, onNote, account, replyTarget, clearTarget, openReminder, jump, onExpand,
  panelTabs, workspace,
}: {
  beside?: { context: string; expand: () => void; close: () => void };
  /** The widget only: carries the voice session over to the full window. */
  onExpand?:()=>void;
  jump:(id:string)=>void;
  chat: PreviewChat;
  reduced: boolean;
  full?: boolean;
  backgroundMotion: boolean;
  replyTarget:string|null;
  clearTarget:(id:null)=>void;
  openReminder:(id:string)=>void;
  openResult:(id:string,view:GeneratedView,trusted?:boolean,version?:number)=>void;
  onNote:(path:string,directory:string)=>void;
  account:string|null;
  panelTabs?: PanelTabs;
  workspace?: WorkspaceDisplay;
}) {
  const { state, dispatch, busy, turnBusy } = chat;
  // Chat in the full window is one layout: the sources, the conversation around the orb and the actions. Beside a page
  // and in the widget it is the conversation alone.
  const synapse = full && !beside;
  const browserOpen = synapse && !!workspace?.display.panelOpen && !!panelTabs;
  const columnsShown = synapse && !browserOpen;
  const frame = useRef<HTMLDivElement>(null);
  const layout = useSynapseLayout(frame, synapse);
  const narrow = columnsShown && layout.columns.narrow;
  const [drawer,setDrawer]=useState<"sources"|"actions"|null>(null);
  useEffect(()=>{if(!narrow)setDrawer(null);},[narrow]);
  // Studio keeps the exchange it was opened on, so reading on never changes which results leave the transcript.
  const [studioId,setStudioId]=useState<string|null>(null);
  // Commit interactive controls first. React can yield while preparing the history without delaying the opening gesture.
  const ready=useDeferredValue(true,false);
  const threadMessages: typeof state.messages = useMemo(()=>conversationRows(state.messages),[state.messages]);
  // The conversation is one scrolling transcript of every loaded turn. Exchanges only give it scroll anchors for navigation.
  const exchanges=useMemo(()=>groupExchanges<(typeof threadMessages)[number]>(threadMessages),[threadMessages]);
  // Visual results that Studio can show in place of the actions. A card that is the whole reply stays in the reply.
  const withResults=(group?:(typeof exchanges)[number])=>group?group.replies.filter(m=>Array.isArray(m.blocks)&&m.blocks.length>0&&!repeatsCardTitle(m)):[];
  const studioReplies=synapse?withResults(exchanges.find(group=>group.id===studioId)):[];
  const studio=studioReplies.length>0&&!browserOpen;
  const actionsShown = columnsShown && !studio && (!narrow || drawer === "actions");
  const resultOpen = useResultOpen(workspace?.display.front ?? null, workspace?.display.focusRevision);
  // The live result panels on screen: the ones open in the actions column, or the tabs the open browser shows. Nothing is guessed from titles or dates.
  const shownPanel = columnsShown
    ? actionsShown ? (workspace?.display.windows ?? []).filter(window => !window.minimised && resultOpen.isOpen(window.id)).map(window => window.id) : []
    : !!workspace?.display.panelOpen && panelTabs ? [panelTabs.first, panelTabs.second].filter((id): id is string => !!id && id.startsWith("result:")).map(id => id.slice("result:".length)) : [];
  const visibleResults = useMemo(() => new Map(shownPanel.map(id => [id, {}] as const)), [shownPanel.join("\n")]);
  // An archived Voice document is hidden only while its live view is drawn and confirmed in this account's panel, by delivery id, artifact and revision.
  const deliveredResults = useMemo(() => {
    const claims = new Map<string, { artifactId: string; version: number }>();
    for (const window of workspace?.display.windows ?? []) {
      const { delivery, view } = window, live = workspace?.shown.get(window.id);
      if (!delivery || window.minimised || view.renderer !== "html-app" || !live) continue;
      if (live.owner !== account || live.revision !== (window.revision ?? 0) || live.version !== delivery.artifactVersion || live.artifactId.toLowerCase() !== view.data.artifactId.toLowerCase()) continue;
      claims.set(delivery.id, { artifactId: view.data.artifactId, version: delivery.artifactVersion });
    }
    return claims;
  }, [workspace?.display.windows, workspace?.shown, account]);
  const voiceInline = synapse && state.voice;
  const voiceDocked = full && !synapse && state.voice;
  // What the actions column holds follows the conversation: a result brought forward takes Studio's place.
  const focused = useRef(workspace?.display.focusRevision);
  useEffect(() => {
    const revision = workspace?.display.focusRevision;
    if (focused.current === revision) return;
    focused.current = revision;
    setStudioId(null);
    if (narrow) setDrawer("actions");
  }, [workspace?.display.focusRevision]);
  // When each result was first drawn here, so a new question can tell the earlier turn's from its own.
  const drawn = useRef(new Map<string,{view:unknown;at:number}>());
  useLayoutEffect(() => {
    const now = Date.now();
    for (const result of workspace?.display.windows ?? []) {
      const known = drawn.current.get(result.id);
      if (!known || known.view !== result.view) drawn.current.set(result.id, { view: result.view, at: now });
    }
  }, [workspace?.display.windows]);
  // A new question moves the earlier results into the header chips and starts collecting the new turn's own.
  let latestUser: (typeof state.messages)[number] | undefined;
  for (let at = state.messages.length - 1; at >= 0 && !latestUser; at--) if (state.messages[at].role === "user") latestUser = state.messages[at];
  const seenUser = useRef(latestUser?.id);
  const turned = useRef(false);
  const [turnResults,setTurnResults]=useState<ReadonlySet<string>>(()=>new Set());
  useEffect(() => {
    if (!state.messages.length) { seenUser.current = undefined; return; }
    const id = latestUser?.id, previous = seenUser.current;
    if (!id || id === previous) return;
    seenUser.current = id;
    if (previous === undefined && latestUser?.historical) return;
    const now = Date.now();
    turned.current = true;
    if (!synapse || !workspace) return;
    const times = new Map(Array.from(drawn.current, ([key, value]) => [key, value.at]));
    leavingResults(workspace.display.windows, times, { spoken: state.voice, now }).forEach(result => workspace.minimise(result));
    setTurnResults(new Set(state.voice ? workspace.display.windows.filter(result => now - (times.get(result.id) ?? 0) < SPOKEN_RESULT_MS).map(result => result.id) : []));
  }, [latestUser?.id, state.messages.length]);
  useEffect(() => {
    const fresh = (workspace?.display.windows ?? []).filter(result => turned.current && (drawn.current.get(result.id)?.at ?? 0) >= Date.now() - 500);
    if (fresh.length) setTurnResults(current => fresh.every(result => current.has(result.id)) ? current : new Set([...current, ...fresh.map(result => result.id)]));
  }, [workspace?.display.windows]);
  const [quoteSelection, setQuoteSelection] = useState<{ text: string; top: number; left: number } | null>(null);
  // The exchange being read, measured from the scroll position. -1 until the first measurement means the newest.
  const [readIndex,setReadIndex]=useState(-1);
  // Near the bottom two exchanges can share a scroll offset. Keep an explicit History choice by ID until
  // the reader moves, chooses another exchange or returns to the live turn.
  const [picked,setPicked]=useState<string|null>(null);
  const pickedIndex=picked===null?-1:exchanges.findIndex(group=>group.id===picked);
  const currentIndex=pickedIndex>=0?pickedIndex:exchanges.length?Math.min(readIndex<0?exchanges.length-1:readIndex,exchanges.length-1):-1;
  const [historyOpen,setHistoryOpen]=useState(false);
  // A navigation scroll owns the position until it ends, the reader takes over or the timer runs out.
  const navLock=useRef<{timer:number;returning?:boolean;resized?:boolean;again?:()=>void}|null>(null);
  const dock=useVoiceDock(voiceDocked);
  const results=useContext(ChatResultSlot);
  // The widget opens on the last two turns and adds the rest of the recent tail once its opening has settled.
  const [settled,setSettled]=useState(!!full||reduced);
  useEffect(()=>{
    if (settled || full || reduced) return;
    const timer=window.setTimeout(()=>setSettled(true),240);
    return ()=>clearTimeout(timer);
  },[settled,full,reduced]);
  const [existing]=useState(()=>new Set(threadMessages.map((message:ActivityMessage)=>message.id)));
  const placement=placeActivity(ready?threadMessages:[],chat.tools,turnBusy);
  const messages = useRef<HTMLDivElement>(null);
  const scrollFade=useRef(0);
  useEffect(()=>()=>clearTimeout(scrollFade.current),[]);
  const composer = useRef<HTMLTextAreaElement>(null);
  const transcript=useRef<HTMLDivElement>(null);
  const followVoice=useRef(true);
  useLayoutEffect(()=>{followVoice.current=true;},[state.speaker,state.voice]);
  useLayoutEffect(()=>{
    const view=transcript.current;
    if(view&&followVoice.current)view.scrollTop=view.scrollHeight;
  },[state.voice,state.speaker,state.transcript]);
  const lastAssistant = [...threadMessages]
    .reverse()
    .find((message: { role: string }) => message.role === "assistant");
  // Keep the first visible message fixed as the pane changes width. A reader at the end follows new replies.
  const localReading=useRef<Reading>({});
  const reading=useContext(ChatReading)??localReading.current;
  const [follow,setFollow]=useState(!reading.id);
  const measured=useRef(0);
  function rememberLine(el:HTMLElement) {
    const top=el.getBoundingClientRect().top;
    const rows=el.querySelectorAll<HTMLElement>("[data-message]");
    let low=0, high=rows.length;
    while(low<high){
      const middle=(low+high)>>>1;
      if(rows[middle].getBoundingClientRect().bottom<=top)low=middle+1;
      else high=middle;
    }
    const row=rows[low];
    if(row){reading.id=row.dataset.message;reading.offset=row.getBoundingClientRect().top-top;}
  }
  // Captions (CC) stay as chosen on this PC.
  const captions = useVoiceCaptions();
  function toggleCaptions(){setVoiceCaptions(!captions);}
  const anchor=useRef<{row:Element;top:number}|null>(null);
  // Only mount the recent tail on open. Keep its first ID stable while
  // reading so incoming turns cannot push the reader out of the window.
  const [firstId,setFirstId]=useState<string|null>(reading.first??null);
  const indexOf=(id:string|null|undefined)=>id?threadMessages.findIndex((m:ActivityMessage)=>m.id===id):-1;
  const first=indexOf(firstId), target=indexOf(replyTarget), readingRow=indexOf(reading.id);
  // Open on eight recent turns plus any live conversation. Prepend older history as the reader scrolls up.
  const liveStart=full?threadMessages.findIndex((m:ActivityMessage)=>!m.historical):-1;
  const recent=threadMessages.length-(settled||full||reduced?8:2);
  // The full Chat mounts every loaded turn: they fade under the orb and come back on the way up.
  const start=synapse||firstId==="all"?0:Math.max(0,Math.min(
    first>=0?first:recent,liveStart>=0?liveStart:Infinity,target>=0?target-2:Infinity,readingRow>=0?readingRow-2:Infinity));
  function earlier(){
    const row=messages.current?.querySelector("[data-message]");
    if(row)anchor.current={row,top:row.getBoundingClientRect().top};
    setFollow(false);
    if(start>0)setFirstId(threadMessages[Math.max(0,start-10)].id);
    else {if(!synapse)setFirstId("all");void chat.more?.();}
  }
  const maxTop=(el:HTMLElement)=>Math.max(0,el.scrollHeight-el.clientHeight);
  // A scroll event that moved nothing (the layout changed under the reader) is not the reader leaving. The layout observer re-places the view.
  const lastTop=useRef<number|null>(null);
  const place=(el:HTMLElement)=>{el.scrollTop=maxTop(el);lastTop.current=el.scrollTop;};
  const syncRead=(el:HTMLElement)=>{
    if(!synapse||navLock.current)return;
    const marks=el.querySelectorAll<HTMLElement>("[data-exchange-start]");
    if(!marks.length)return;
    const at=exchangeAtLine(Array.from(marks,mark=>offsetIn(el,mark)),el.scrollTop,READING_LINE,el.clientHeight,maxTop(el));
    setReadIndex(current=>current===at?current:at);
  };
  const releaseNav=()=>{
    const lock=navLock.current;
    if(!lock)return;
    clearTimeout(lock.timer);
    navLock.current=null;
    const el=messages.current;
    if(!el)return;
    // A width change drops the jump part way, so it is applied again, even if the layout observer has not seen it yet.
    const resized=lock.resized||(!!measured.current&&measured.current!==el.clientWidth);
    measured.current=el.clientWidth;
    if(resized)lock.again?lock.again():place(el);
    // Content that arrived while returning to the newest turn is still followed.
    else if(lock.returning&&maxTop(el)-el.scrollTop<FOLLOW_SLACK)place(el);
    syncRead(el);
    if(el.scrollTop<90&&(start>0||chat.more)&&!anchor.current&&!follow)earlier();
  };
  const releaseNavLater=useRef(releaseNav);
  releaseNavLater.current=releaseNav;
  useEffect(()=>()=>{if(navLock.current)clearTimeout(navLock.current.timer);},[]);
  useLayoutEffect(()=>{
    const element=messages.current;
    if(!element)return;
    const saved=anchor.current;
    if(saved && saved.row!==element.querySelector("[data-message]")){
      element.scrollTop+=saved.row.getBoundingClientRect().top-saved.top;
      anchor.current=null;
    }else if(follow&&!navLock.current){
      const frame=requestAnimationFrame(()=>{place(element);syncRead(element);});
      return ()=>cancelAnimationFrame(frame);
    }
  },[threadMessages,state.phase,state.voice,full&&dock.mode!=="expanded"&&state.transcript,chat.tools,chat.voiceWork,follow,start,ready,synapse,browserOpen]);
  useLayoutEffect(()=>{
    const element=messages.current;
    if(!element||!replyTarget||(!full&&state.voice))return;
    const row=element.querySelector<HTMLElement>('[data-message="'+CSS.escape(replyTarget)+'"]');
    if(!row)return;
    if(!synapse)setFirstId(threadMessages[start]?.id??null);
    setPicked(null);
    setFollow(false);
    row.focus({preventScroll:true});
    // Scroll the transcript itself: scrollIntoView would also move the page and take the header away.
    const rowTop=offsetIn(element,row);
    element.scrollTop=Math.max(0,Math.min(maxTop(element),rowTop-READING_LEAD));
    lastTop.current=element.scrollTop;
    rememberLine(element);
    if(!synapse)reading.first=threadMessages[start]?.id;
    syncRead(element);
    if(!reduced)row.animate([{opacity:0.5},{opacity:1}],{duration:350});
    clearTarget(null);
  },[replyTarget,threadMessages,state.voice,clearTarget,reduced,ready]);
  useLayoutEffect(()=>{
    const element=messages.current;
    if(!element||(!full&&state.voice)||replyTarget||!ready)return;
    const position=()=>{
      const resized=!!measured.current&&measured.current!==element.clientWidth;
      measured.current=element.clientWidth;
      if(navLock.current){if(resized)navLock.current.resized=true;return;}
      if(follow){
        place(element);
        syncRead(element);
        return;
      }
      if(!reading.id||anchor.current)return;
      const row=element.querySelector<HTMLElement>('[data-message="'+CSS.escape(reading.id)+'"]');
      if(row)element.scrollTop+=row.getBoundingClientRect().top-element.getBoundingClientRect().top-(reading.offset??0);
      else if(threadMessages.length){reading.id=undefined;setFollow(true);}
      syncRead(element);
    };
    position();
    const resize=new ResizeObserver(position);
    resize.observe(element);
    const thread=element.querySelector(".jv-thread");
    if(thread)resize.observe(thread);
    return ()=>resize.disconnect();
  },[follow,state.voice,replyTarget,threadMessages.at(-1)?.id,ready,synapse,browserOpen]);
  const latest=(scroll=true)=>{
    setPicked(null);
    anchor.current=null;
    reading.id=undefined;
    reading.first=undefined;
    if(navLock.current){clearTimeout(navLock.current.timer);navLock.current=null;}
    setFollow(true);
    if(scroll&&messages.current)place(messages.current);
  };
  const backToNow=()=>{
    const el=messages.current;
    if(!el||reduced||maxTop(el)-el.scrollTop>el.clientHeight*3){latest();return;}
    latest(false);
    navLock.current={timer:window.setTimeout(()=>releaseNavLater.current(),1600),returning:true};
    el.scrollTo({top:maxTop(el),behavior:"smooth"});
  };
  useEffect(() => {
    if (!replyTarget && !state.voice && state.input === "typing")
      composer.current?.focus({ preventScroll: true });
  }, [state.voice, state.input]);
  const startVoice = () => {
    dispatch({ type: "voice", active: true });
    if (!busy) dispatch({ type: "capture", input: "voice" });
  };
  // The large orb sits behind the conversation, so a click on the empty space over it reaches it through the scroller.
  // Docked, it has its own band and nothing in the conversation stands in for it.
  const orbPlace=useOrbStage(frame,messages,columnsShown&&ready,threadMessages.length>0);
  const orbWake=useOrbWake(chat);
  const pressed=useRef<{x:number;y:number;top:number}|null>(null);
  useEffect(()=>{const el=messages.current;if(el?.hasAttribute("data-over-orb")){el.removeAttribute("data-over-orb");el.title="";}},[orbPlace]);
  const overOrb=(event:ReactMouseEvent|ReactPointerEvent)=>{
    const target=event.target as HTMLElement;
    if(!columnsShown||!follow||orbPlace!=="hero"||!target.matches(".jv-chatscroll, .jv-thread, .jv-turn, .jv-reply"))return false;
    const box=frame.current?.querySelector(".jv-syn-orb__box")?.getBoundingClientRect();
    return !!box&&Math.hypot(event.clientX-box.left-box.width/2,event.clientY-box.top-box.height/2)<box.width*.42;
  };
  // A press that dragged, or that the conversation scrolled under, was not aimed at the orb.
  const moved=(event:ReactMouseEvent<HTMLDivElement>)=>{
    const from=pressed.current;
    return !!from&&(Math.hypot(event.clientX-from.x,event.clientY-from.y)>4||Math.abs(event.currentTarget.scrollTop-from.top)>1);
  };
  const toggleCall=()=>{
    if(chat.voiceStarting)return;
    if(state.voice)dispatch({type:"voice",active:false});
    else startVoice();
  };
  const pointOrb=(event:ReactPointerEvent<HTMLDivElement>)=>{
    const element=event.currentTarget, over=overOrb(event);
    if(element.hasAttribute("data-over-orb")===over)return;
    element.toggleAttribute("data-over-orb",over);
    element.title=over?state.voice?"End the call":"Call Jarvis":"";
  };
  const scrolled=(event:UIEvent<HTMLDivElement>)=>{
    const el=event.currentTarget;
    if(!el.hasAttribute("data-scrolling"))el.setAttribute("data-scrolling","");
    clearTimeout(scrollFade.current);
    scrollFade.current=window.setTimeout(()=>el.removeAttribute("data-scrolling"),650);
    if(navLock.current){
      clearTimeout(navLock.current.timer);
      navLock.current.timer=window.setTimeout(()=>releaseNavLater.current(),140);
      if(navLock.current.returning)return;
    }
    if(measured.current && measured.current!==el.clientWidth)return;
    const moved=lastTop.current===null||Math.abs(el.scrollTop-lastTop.current)>=1;
    lastTop.current=el.scrollTop;
    if(follow&&!moved){syncRead(el);return;}
    if(moved&&!navLock.current)setPicked(null);
    const bottom=maxTop(el)-el.scrollTop<FOLLOW_SLACK && !(picked && navLock.current);
    // The line being read is remembered, so loading older turns or changing width lands on the same place.
    if(bottom){reading.id=undefined;reading.first=undefined;}
    else if(!anchor.current){
      rememberLine(el);
      if(!synapse){
        reading.first=threadMessages[start]?.id;
        if(!firstId)setFirstId(reading.first??null);
      }
    }
    setFollow(bottom);
    syncRead(el);
    if(!bottom&&!navLock.current&&el.scrollTop<90&&(start>0||chat.more)&&!anchor.current)earlier();
  };
  const clock=(at?:string)=>at&&!Number.isNaN(Date.parse(at))?new Date(at).toLocaleTimeString(undefined,{hour:"2-digit",minute:"2-digit"}):"";
  const dayOf=(at?:string)=>{
    if(!at||Number.isNaN(Date.parse(at)))return "";
    const date=new Date(at), today=new Date(), days=Math.round((new Date(today.getFullYear(),today.getMonth(),today.getDate()).getTime()-new Date(date.getFullYear(),date.getMonth(),date.getDate()).getTime())/86400000);
    return days===0?"Today":days===1?"Yesterday":date.toLocaleDateString(undefined,{weekday:"short",day:"numeric",month:"short"});
  };
  type Row=ActivityMessage&{at?:string};
  const rows:Row[]=!ready?[]:threadMessages.slice(start);
  // Every exchange opens with the message that anchors it; History and search scroll to these.
  const exchangeStarts=useMemo(()=>new Set(exchanges.map(group=>group.id)),[exchanges]);
  const all:Row[]=threadMessages, last=all.at(-1);
  const streaming=last?.id==="streaming";
  function followUp(prompt: string) {
    if (state.voice && !full) return "End Voice to add a typed follow-up.";
    if (state.input === "dictation") return "Finish dictation before adding a follow-up.";
    const text = state.draft.endsWith(prompt) ? state.draft : state.draft.trim() ? state.draft + "\n\n" + prompt : prompt;
    if (text.length > (chat.live ? 20000 : 4000)) return "Shorten the draft to make room for this follow-up.";
    dispatch({type:"draft", text});
    composer.current?.focus({preventScroll:true});
    return "";
  }
  // Selection-to-quote: selecting text in a message offers a lightweight quote pill for the composer.
  useEffect(()=>{
    if(!synapse||browserOpen){setQuoteSelection(null);return;}
    const readSelection=()=>{
      const sel=window.getSelection();
      const container=messages.current;
      if(!sel||sel.isCollapsed||!container||!sel.rangeCount){setQuoteSelection(null);return;}
      const range=sel.getRangeAt(0);
      if(!container.contains(range.commonAncestorContainer)){setQuoteSelection(null);return;}
      const node=range.commonAncestorContainer instanceof Element?range.commonAncestorContainer:range.commonAncestorContainer.parentElement;
      if(!node?.closest("[data-message]")){setQuoteSelection(null);return;}
      const text=sel.toString().replace(/\s+/g," ").trim();
      if(text.length<3){setQuoteSelection(null);return;}
      const rect=range.getBoundingClientRect();
      if(!rect.width&&!rect.height){setQuoteSelection(null);return;}
      const top=Math.max(56,rect.top-38);
      const left=Math.max(16,Math.min(window.innerWidth-160,rect.left+rect.width/2-68));
      setQuoteSelection({text:text.slice(0,320),top,left});
    };
    const clearIfAway=()=>requestAnimationFrame(readSelection);
    document.addEventListener("mouseup",clearIfAway);
    document.addEventListener("keyup",clearIfAway);
    document.addEventListener("selectionchange",readSelection);
    return ()=>{
      document.removeEventListener("mouseup",clearIfAway);
      document.removeEventListener("keyup",clearIfAway);
      document.removeEventListener("selectionchange",readSelection);
    };
  },[synapse,browserOpen]);
  function quoteInComposer(excerpt:string){
    if((state.voice&&!full)||state.input==="dictation")return;
    const quoted="> "+excerpt.replace(/\n+/g,"\n> ");
    const next=state.draft.trim()?quoted+"\n\n"+state.draft:quoted+"\n\n";
    const max=chat.live?20000:4000;
    dispatch({type:"draft",text:next.slice(0,max)});
    window.getSelection()?.removeAllRanges();
    setQuoteSelection(null);
    requestAnimationFrame(()=>{
      const el=composer.current;
      if(!el)return;
      el.focus({preventScroll:true});
      el.setSelectionRange(el.value.length,el.value.length);
    });
  }
  // The compact summary beside the browser follows the exchange being read, or the newest one while following. A reply from another turn never stands in for live work.
  const summaryGroup=follow?exchanges.at(-1):exchanges[currentIndex];
  const lastUserRow=summaryGroup?.question;
  const latestCompactReply=summaryGroup?.replies.at(-1);
  const compactActivityId=latestCompactReply?.id??lastUserRow?.id;
  // A note from elsewhere stands as its own exchange, but it does not end the newest question's turn.
  const asked=exchanges.map(group=>!!group.question).lastIndexOf(true);
  const turnExchanges=exchanges.slice(asked<0?-1:asked);
  const noticeRow=lastUserRow??(follow?turnExchanges[0]?.question:undefined);
  const readReplies=synapse?withResults(exchanges[currentIndex]):[];
  const latestCompactInsights=useMemo(
    ()=>browserOpen&&compactActivityId?resolveRowInsights(chat.insights,placement,compactActivityId,turnBusy):{items:[],active:false},
    [browserOpen,chat.insights,compactActivityId,placement,turnBusy],
  );
  // History navigation and scrollback inspect the exchange being read. Jump to latest resumes the live one.
  const selected=follow?turnExchanges[0]:summaryGroup;
  const selectedTurn=turnOf(threadMessages,selected?.question?.id ?? (follow?undefined:selected?.id));
  const owners=[...selectedTurn.questions].map(id=>({id}));
  const current=columnsShown?turnSteps(chat.steps,savedCalls(placement,[...owners,...(selected?.messages??[])]),selectedTurn):[];
  const currentIds=new Set(current.map(step=>step.id));
  // The thread and composer of the Jarvis design system, in the full window and in the widget. The page header belongs to
  // the full window. Desktop Voice shares this thread.
  // The empty conversation beside a page keeps a slot as tall as the composer, so the composer can rest in it whatever it holds.
  const hello=full&&!synapse&&ready&&!all.length&&!state.voice;
  useEffect(()=>{
    const root=frame.current, dock=root?.querySelector<HTMLElement>(":scope > .jv-dock");
    if(!(hello||synapse)||!root||!dock)return;
    const fit=new ResizeObserver(()=>root.style.setProperty("--jv-dock-h",dock.offsetHeight+"px"));
    fit.observe(dock);
    return ()=>fit.disconnect();
  },[hello,synapse]);
  const contextLine=beside ? "["+beside.context.replace(/\s+/g," ").slice(0,320)+"]" : "";
  const withContext=state.draft ? state.draft+"\n\n"+contextLine : contextLine+"\n";
  const included=state.draft.split("\n").includes(contextLine);
  const jumpMessage=(id:string)=>{
    if(browserOpen)workspace?.setPanel(false);
    jump(id);
  };
  const exchangeLabel=(group:{question?:Row;replies:Row[]})=>(group.question?.text??group.replies[0]?.text??"").replace(/\s+/g," ").trim().slice(0,90)||"Message";
  const goTo=(index:number)=>{
    setHistoryOpen(false);
    const el=messages.current, group=exchanges[index];
    const mark=el&&group?el.querySelector<HTMLElement>('[data-exchange-start="'+CSS.escape(group.id)+'"]'):null;
    if(!el||!mark)return;
    const target=()=>index===exchanges.length-1?maxTop(el):exchangeScrollTop(maxTop(el),offsetIn(el,mark),READING_LEAD);
    const top=target();
    const smooth=!reduced&&Math.abs(top-el.scrollTop)<el.clientHeight*3;
    anchor.current=null;
    if(navLock.current)clearTimeout(navLock.current.timer);
    navLock.current={timer:window.setTimeout(()=>releaseNavLater.current(),smooth?1600:200),again:()=>{if(mark.isConnected)el.scrollTop=target();}};
    const newest=index===exchanges.length-1;
    setPicked(newest?null:group.id);
    setFollow(newest);
    setReadIndex(index);
    el.scrollTo({top,behavior:smooth?"smooth":"auto"});
  };
  const historyRef=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    if(!historyOpen)return;
    const close=(event:PointerEvent)=>{if(!historyRef.current?.contains(event.target as Node))setHistoryOpen(false);};
    document.addEventListener("pointerdown",close);
    return ()=>document.removeEventListener("pointerdown",close);
  },[historyOpen]);
  // History and Studio sit in the page header so they take no height from the conversation.
  const exchangeTools=columnsShown&&ready&&(exchanges.length>1||!!chat.more||readReplies.length>0||studio)?<div className="jv-ic-tools">
    <div className="jv-ic-history" ref={historyRef} onKeyDown={event=>{if(event.key==="Escape"&&historyOpen){event.preventDefault();event.stopPropagation();setHistoryOpen(false);}}}>
      <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" aria-label="History" title="History" aria-expanded={historyOpen} aria-haspopup="dialog" onClick={()=>setHistoryOpen(open=>!open)}><ClockCounterClockwise size={14} aria-hidden="true"/><span>History</span></button>
      {historyOpen&&<div className="jv-ic-history__list" role="dialog" aria-label="Conversation history">
        {[...exchanges].reverse().map(group=>{
          const index=exchanges.indexOf(group), when=[dayOf(group.messages[0].at),clock(group.messages[0].at)].filter(Boolean).join(" · ");
          return <button type="button" key={group.id} aria-current={index===currentIndex?"true":undefined} onClick={()=>goTo(index)}>
            <span className="jv-trunc">{exchangeLabel(group)}</span>{when&&<small>{when}</small>}
          </button>;
        })}
        {chat.more&&<button type="button" className="jv-ic-history__more" onClick={()=>{setHistoryOpen(false);earlier();}}>Load earlier conversations</button>}
      </div>}
    </div>
    {(readReplies.length>0||studio)&&<button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" aria-label="Studio" title="Studio" aria-pressed={studio} onClick={()=>setStudioId(studio?null:exchanges[currentIndex]?.id??null)}><SquaresFour size={14} aria-hidden="true"/><span>Studio</span></button>}
  </div>:null;
  const studioPane=studio?<aside className="jv-ic-studio" aria-label="Studio">
    <div className="jv-ic-studio__bar">
      <b>Studio</b><span>{studioReplies.length} {studioReplies.length===1?"reply":"replies"} with results</span>
      <span className="jv-grow"/>
      {panelTabs&&workspace&&<button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={()=>workspace.setPanel(true)}>Open browser</button>}
      <IconButton label="Close Studio" onClick={()=>setStudioId(null)}><X size={15}/></IconButton>
    </div>
    <div className="jv-ic-studio__body">{studioReplies.map(message=><Suspense key={message.id} fallback={null}>
      <InlineResults nativeResults={account&&chat.live?message.nativeResults:undefined} visible={visibleResults} delivered={deliveredResults} blocks={message.blocks!} open={openResult} onNote={onNote} account={account}/>
    </Suspense>)}</div>
  </aside>:null;
  // Tool rows the actions column shows are not repeated in the conversation beside it.
  const actionsColumn=columnsShown&&!narrow&&!studio;
  const threadItems=(items:InsightEntry[])=>actionsColumn?items.filter(item=>item.kind!=="tool"||!item.toolId||!currentIds.has(item.toolId)):items;
  const minimised=columnsShown?(workspace?.display.windows??[]).filter(result=>result.minimised):[];
  // Results drawn for the newest question stay reachable from its reply. Those opened from the transcript already sit in it.
  const chips=synapse?(workspace?.display.windows??[]).filter(result=>turnResults.has(result.id)&&!result.id.startsWith("history_")):[];
  const still=reduced||!backgroundMotion;
  const toggleDrawer=(name:"sources"|"actions")=><button type="button" className="jv-btn jv-btn--sm jv-btn--ghost jv-syn-toggle" aria-expanded={drawer===name} onClick={()=>setDrawer(open=>open===name?null:name)}>{name==="sources"?"Sources":"Actions"}</button>;
  let renderedActiveInsights=false;
  const thread=<div ref={frame} className={"jv jv-chat"+(full?"":" jv-chat--widget")+(synapse?" is-synapse":"")+(studio||browserOpen?" is-studio":"")+(voiceInline?" is-voicing":"")}
    data-chat-mode={synapse?"synapse":undefined} data-columns={columnsShown?"true":undefined} data-narrow={narrow?"true":undefined}
    data-short={columnsShown&&layout.height<700?"true":undefined} data-reading={synapse&&!follow?"true":undefined} data-stage={columnsShown?orbPlace:undefined}
    style={columnsShown?synapseFrame(layout.width,layout.height,layout.columns,studio) as CSSProperties:undefined} inert={!full&&state.voice} aria-hidden={!full&&state.voice}>
    {full&&<header className="jv-pagehead">
      <h1>Chat</h1>
      {!beside&&!state.voice&&!chat.live&&<span className="jv-sub">Sample conversation</span>}
      {chat.live?<span className={"jv-fresh"+(chat.error?" is-failed":"")} title={chat.error||undefined}>{chat.error?"Connection problem":"Connected"}</span>:<span className="jv-fresh is-stale">Preview</span>}
      <span className="jv-grow"/>
      {narrow&&<>{toggleDrawer("sources")}{toggleDrawer("actions")}</>}
      {minimised.length>0&&<div className="jv-syn-tray" role="group" aria-label="Minimised results">{minimised.map(result=><button type="button" key={result.id} className="jv-syn-chip" title={result.view.title} onClick={()=>workspace!.focus(result.id)}><ResultIcon renderer={result.view.renderer} size={13}/><span>{result.view.title}</span></button>)}</div>}
      <ChatSearch chat={chat} account={account} jump={jumpMessage}/>
      {exchangeTools}
      {beside&&<>
        <IconButton label="Expand Chat" onClick={beside.expand}><ArrowsOutSimple size={15}/></IconButton>
        <IconButton label="Close Chat beside page" onClick={beside.close}><X size={15}/></IconButton>
      </>}
    </header>}
    {full&&state.voice&&<div className="voice-context">{chat.sharedTab&&<div className="voice-sharing"><span>Sharing · {chat.sharedTab.title}</span><Button variant="quiet" onClick={chat.stopSharing}>Stop sharing</Button></div>}<VoiceLookups chat={chat}/></div>}
    {voiceDocked&&dock.mode==="hidden"&&<VoiceDock.Header chat={chat} restore={dock.restore}/> }
    {beside&&!state.voice&&<div className="jv-context-choice">
      <span className="jv-trunc" title={contextLine}>{contextLine.slice(1,-1)}</span>
      <button type="button" className="jv-btn jv-btn--sm" disabled={included||state.input==="dictation"||withContext.length>(chat.live?20000:4000)}
        title="Insert this context as editable text in your shared draft" onClick={()=>{
          dispatch({type:"draft",text:withContext});
          composer.current?.focus({preventScroll:true});
        }}>{included?"In draft":"Add to draft"}</button>
    </div>}
    {columnsShown&&(!narrow||drawer==="sources")&&<SynapseSources chat={chat} steps={current} drawer={narrow}/>}
    {columnsShown&&!narrow&&<SynapseDivider side="left" layout={layout}/>}
    {columnsShown&&<SynapseOrb chat={chat} still={still} reading={!follow} stage={orbPlace} wakeAt={orbWake.wakeAt} onToggle={toggleCall}/>}
    <div className="jv-stage"><div className="jv-reading">
    {browserOpen&&panelTabs&&workspace?<div className="jv-ic-workspace">
      <Suspense fallback={null}><InteractiveBrowser tabs={panelTabs} workspace={workspace} account={account} onNote={onNote}/></Suspense>
      <div className={"jv-ic-compact"+(voiceInline?" is-voicing":"")} aria-label="Conversation summary">
        <div className="jv-ic-compact__row">
          <span className="jv-ic-compact__label">
            <span className="jv-ic-mini-orb" aria-hidden="true"><span className="jv-ic-mini-orb__canvas"><JarvisOrb reduced={reduced} activity={busy?"thinking":"idle"}/></span></span>
            {busy?chat.status:latestCompactReply?"Jarvis":"Conversation"}
          </span>
          <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={()=>workspace.setPanel(false)}>Close browser</button>
        </div>
        {latestCompactInsights.items.length>0&&<InsightsTimeline items={latestCompactInsights.items} active={latestCompactInsights.active} hasReply={Boolean(latestCompactReply?.text?.trim())} reduced={reduced} compact/>}
        {voiceInline&&chat.voiceWork.items.length>0&&<InsightsTimeline items={chat.voiceWork.items} active={chat.voiceWork.active} hasReply={false} reduced={reduced} compact/>}
        {voiceInline&&<LiveWork chat={chat}/>}
        {latestCompactReply?.text&&<div className="jv-ic-compact__reply"><MarkdownText source={latestCompactReply.text}/></div>}
        {/* A reply that is only a visual has no words to summarise, so the compact view draws the visual itself rather than going blank. */}
        {!latestCompactReply?.text?.trim()&&Array.isArray(latestCompactReply?.blocks)&&latestCompactReply.blocks.length>0&&<Suspense fallback={null}><InlineResults nativeResults={account&&chat.live?latestCompactReply.nativeResults:undefined} visible={visibleResults} delivered={deliveredResults} blocks={latestCompactReply.blocks} open={openResult} onNote={onNote} account={account}/></Suspense>}
        {noticeRow&&<ReplyUnavailable id={noticeRow.id} state={state}/>}
        {results}
      </div>
    </div>:<div className="jv-chatscroll" ref={messages} onScroll={event=>{if(quoteSelection)setQuoteSelection(null);if(event.currentTarget.hasAttribute("data-over-orb")){event.currentTarget.removeAttribute("data-over-orb");event.currentTarget.title="";}scrolled(event);}} onWheel={releaseNav} onPointerDown={event=>{pressed.current={x:event.clientX,y:event.clientY,top:event.currentTarget.scrollTop};releaseNav();}} onKeyDown={releaseNav}
      onClick={event=>{if(!moved(event)&&overOrb(event)&&!window.getSelection()?.toString())toggleCall();}} onPointerMove={pointOrb} role="log" aria-label="Conversation" aria-live="polite" aria-relevant="additions">
      <div className="jv-thread">
        {ready&&(start>0||chat.more)&&<button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={earlier}><ArrowUp size={14} aria-hidden="true"/>Earlier messages</button>}
        {/* The widget and Chat beside a page greet an empty conversation. The full Chat leaves the orb and the composer alone. */}
        {ready&&!all.length&&!state.voice&&!synapse&&(full?<div className="jv-empty jv-hello"><h2>{greeting()}</h2><span>What’s on your mind? A thought, a plan, a little clarity.</span>
          <div className="jv-hello__slot" aria-hidden="true"/>
          <div className="jv-hello__starts">{starters.map(([Icon,name,text])=><button type="button" key={name} className="jv-hello__start" onClick={()=>{dispatch({type:"draft",text});composer.current?.focus();}}><Icon aria-hidden="true"/><b>{name}</b><span>{text}</span></button>)}</div></div>
        :<div className="jv-empty"><ChatCircle aria-hidden="true"/><h2>What’s on your mind?</h2><span>A thought, a plan, a little clarity. Start wherever you are.</span>
          <div className="jv-row">{starters.slice(0,2).map(([,,text])=><button type="button" key={text} className="jv-btn jv-btn--sm" onClick={()=>{dispatch({type:"draft",text});composer.current?.focus();}}>{text}</button>)}</div></div>)}
        {rows.map((message,index)=>{
          const before=rows[index-1], user=message.role==="user";
          const blocks=Array.isArray(message.blocks)&&message.blocks.length>0&&!(studio&&studioReplies.includes(message))&&<Suspense fallback={null}><InlineResults nativeResults={!user&&account&&chat.live?message.nativeResults:undefined} answer={user?undefined:writeAnswer(message,placement.groups.get(message.id)?.calls)} visible={visibleResults} delivered={deliveredResults} blocks={message.blocks} open={openResult} onNote={onNote} account={account}/></Suspense>;
          const day=dayOf(message.at), label=day&&(!before||dayOf(before.at)!==day)?day:"";
          const live=message.id==="streaming";
          const exchangeClass=!message.historical&&!existing.has(message.id)&&!reduced?" is-arriving":"";
          const interactiveGroup=placement.groups.get(message.id);
          const insights=resolveRowInsights(chat.insights,placement,message.id,turnBusy);
          const userInsights=user?insights:null;
          const replyInsights=user?null:insights;
          if(userInsights?.active||replyInsights?.active)renderedActiveInsights=true;
          const timeline=(turn:{items:InsightEntry[];active:boolean},hasReply:boolean)=>{
            const items=threadItems(turn.items);
            return items.length>0&&(synapse
              ? <InsightsTimeline items={items} active={turn.active} hasReply={hasReply} reduced={reduced}/>
              : <ManualActivity items={items} active={turn.active}/>);
          };
          const readTogether=synapse&&!browserOpen&&panelTabs&&workspace&&message===last&&!turnBusy&&!user
            ? {
              tabs:panelTabs.items.length,
              read:(url?:string)=>{
                if(url&&!panelTabs.openWeb(url))return false;
                workspace.setPanel(true);return true;
              },
              compare:()=>{
                if(panelTabs.items.length<2)return false;
                workspace.setPanel(true);
                if(!panelTabs.selection.split)panelTabs.split();
                return true;
              },
            }
            : undefined;
          return <div className={"jv-turn "+(user?"is-user":"is-reply")+exchangeClass} tabIndex={-1} data-message={message.id} data-exchange-start={synapse&&!browserOpen&&exchangeStarts.has(message.id)?message.id:undefined} key={message.id}>
            {label&&message.id!=="streaming"&&<div className="jv-divider"><span>{label}</span></div>}
            {user?<>
              <motion.div className="jv-bubble" initial={message.historical||existing.has(message.id)?false:{opacity:0,y:reduced?0:28}} animate={{opacity:1,y:0}} transition={{duration:reduced?0:.32,ease:[.2,.8,.2,1]}}>
                <span className="jv-sr">You: </span>
                {!!message.attachments?.length&&<div className="sent-files">{message.attachments.map(f=><SentAttachment file={f} key={f.id}/>)}</div>}
                {message.text}
              </motion.div>
              <ReplyUnavailable id={message.id} state={state}/>
              {userInsights&&(userInsights.active?userInsights.items.length>0:threadItems(userInsights.items).length>0)&&<div className="jv-reply"><ReplyHeading status={userInsights.active?chat.status:undefined}/>{timeline(userInsights,false)}</div>}
            </>:<div className="jv-reply">
              {!chat.live&&<span className="jv-sr">Sample reply</span>}
              <ReplyHeading status={live?"Replying":undefined} time={clock(message.at)} copy={live?undefined:message.text}/>
              {replyInsights&&timeline(replyInsights,Boolean(message.text?.trim()))}
              {!!message.attachments?.length&&<div className="sent-files">{message.attachments.map(f=><SentAttachment file={f} key={f.id}/>)}</div>}
              {!live&&repeatsCardTitle(message)?blocks:full&&!live?<ReplyContent source={message.text} latest={message===last&&!turnBusy} openTable={openResult} append={followUp}
                lead moments={synapse} browser={readTogether}
                failed={!!interactiveGroup?.calls.some(c=>c.outcome==="error"&&!openedUnverified(c))}>{blocks}</ReplyContent>
                :<><MarkdownText source={message.text}/>{blocks}</>}
              {message.reminderItemId&&<div className="jv-msgmeta"><button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={()=>openReminder(message.reminderItemId!)}>View reminder</button></div>}
            </div>}
            {user&&message.reminderItemId&&<div className="jv-msgmeta"><button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={()=>openReminder(message.reminderItemId!)}>View reminder</button></div>}
          </div>;
        })}
        {chips.length>0&&<div className="jv-syn-chips" role="group" aria-label="Results for this request">{chips.map(result=><button type="button" key={result.id} className="jv-syn-chip" title={result.view.title} onClick={()=>workspace!.focus(result.id)}><ResultIcon renderer={result.view.renderer} size={13}/><span>{result.view.title}</span></button>)}</div>}
        {!columnsShown&&results}
        {voiceDocked&&dock.mode!=="expanded"&&captions&&state.transcript&&<div className="voice-live-caption">{state.transcript}</div>}
        {turnBusy&&!streaming&&!renderedActiveInsights&&(()=>{
          const loose=resolveTurnInsights(chat.insights,{busy:turnBusy});
          const items=threadItems(loose.items);
          return <div className="jv-reply" role="status"><ReplyHeading status={chat.status}/>{items.length>0&&(synapse?<InsightsTimeline items={items} active={true} hasReply={false} reduced={reduced}/>:<ManualActivity items={items} active={true}/>)}</div>;
        })()}
        {voiceInline&&!browserOpen&&chat.voiceWork.items.length>0&&!(actionsColumn&&current.some(step=>step.spoken))&&<div className="jv-reply jv-ic-voice-work"><InsightsTimeline items={chat.voiceWork.items} active={chat.voiceWork.active} hasReply={false} reduced={reduced}/></div>}
        {voiceInline&&!browserOpen&&!actionsColumn&&chat.liveControls&&<div className="jv-reply jv-ic-voice-work"><LiveWork chat={chat}/></div>}
        {state.phase==="stopped"&&<div className="jv-msgmeta"><span>Reply stopped.</span><button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={()=>dispatch({type:"retry"})}><ArrowCounterClockwise size={14} aria-hidden="true"/>Try again</button></div>}
      </div>
    </div>}
    </div>
    {studioPane}
    </div>
    {actionsShown&&<SynapseActions steps={follow?chat.steps:[]} current={current} workspace={workspace!} results={resultOpen} account={account} onNote={onNote} drawer={narrow}
      live={actionsColumn&&voiceInline&&chat.liveControls?{node:<LiveWork chat={chat}/>,keys:liveWorkKeys(chat)}:undefined}/>}
    {columnsShown&&!narrow&&!studio&&<SynapseDivider side="right" layout={layout}/>}
    {columnsShown&&<SynapseWires root={frame} still={still}/>}
    {synapse&&!browserOpen&&quoteSelection&&<button
      type="button"
      className="jv-quote-pill"
      style={{top:quoteSelection.top,left:quoteSelection.left}}
      onMouseDown={event=>{event.preventDefault();quoteInComposer(quoteSelection.text);}}
      onClick={()=>quoteInComposer(quoteSelection.text)}
    ><Quotes size={13} aria-hidden="true"/>Quote in reply</button>}
    {synapse?!follow&&!browserOpen&&<button type="button" className="jv-syn-now" onClick={backToNow}><ArrowDown size={13} aria-hidden="true"/>Back to now</button>
      :!follow&&<button type="button" className="jv-icon-btn jv-chat__jump" aria-label="Jump to latest message" title="Jump to latest message" onClick={()=>latest()}><ArrowDown size={16} aria-hidden="true"/></button>}
    {(!state.voice||full)&&<ChatComposer typeDuringCall={full} onSend={()=>{orbWake.rouse();latest();}} onActivity={orbWake.rouse} chat={chat} reduced={reduced} full={full} composer={composer} onVoice={startVoice}
      inlineVoice={voiceInline?<CallControls chat={chat}/>:undefined}
      voiceBand={voiceInline?<CallBand chat={chat} still={still} browser={browserOpen}/>:undefined}/>}
  </div>;
  return (
    <div
      className={`chat-view ${full ? "chat-view-full chat-desk" : ""}`}
      ref={dock.root} data-dock={voiceDocked?dock.mode:undefined} data-voice={state.voice}
      data-motion={reduced ? "still" : "live"}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        if(drawer){event.stopPropagation();event.preventDefault();setDrawer(null);return;}
        if(voiceDocked){event.stopPropagation();event.preventDefault();dock.hide();return;}
        if(voiceInline)return;
        if (state.input === "dictation" || state.voice) {
          event.stopPropagation();
          event.preventDefault();
          dispatch(
            state.input === "dictation"
              ? { type: "cancel-capture" }
              : { type: "voice", active: false },
          );
        }
      }}
    >
      {!synapse&&<VoiceDock dock={dock} chat={chat} full={full}>
      {state.voice&&<ChatOrbStage activity={chat.orbState} still={reduced || !backgroundMotion} levels={chat.levels}/>}
      <AnimatePresence initial={false}>
        {state.voice && (
          <motion.div
            key="voice"
            className="voice-view"
            initial={{ opacity: 0, y: reduced ? 0 : 7 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            transition={{ duration: reduced ? 0 : .25, ease:[.16,1,.3,1] }}
          >
            <div className="voice-orb-space" aria-hidden="true"/>
            <Activity chat={chat} />
            <LiveWork chat={chat} full={full} />
            <div
              ref={transcript}
              onScroll={e=>{
                const view=e.currentTarget;
                followVoice.current=view.scrollHeight-view.scrollTop-view.clientHeight<36;
              }}
              className="voice-transcript"
              style={captions?undefined:{display:"none"}}
              role="log"
              aria-label="Voice transcript"
              aria-live="polite"
            >
              {state.input === "voice" ? (
                <p className={state.speaker==="assistant"?"voice-reply":undefined}>
                  <span className="sr-only">{state.speaker==="assistant"?"Jarvis":"You"} </span>
                  {state.transcript || (state.muted?"Microphone muted":"Speak when you’re ready.")}
                  {state.speaker!=="assistant"&&!state.muted&&<span className="transcript-caret" />}
                </p>
              ) : state.phase === "speaking" || (!busy && lastAssistant) ? (
                <p className="voice-reply">{lastAssistant?.text}</p>
              ) : (
                <p>
                  {threadMessages.at(-1)?.text ||
                    "A little room to think out loud."}
                </p>
              )}
            </div>
            {!full&&results}
            {!full&&chat.sharedTab&&<div className="voice-sharing">
              <span title={chat.sharedTab.title}>Sharing · {chat.sharedTab.title}</span>
              <Button variant="quiet" onClick={chat.stopSharing}>Stop sharing</Button>
            </div>}
            {!full&&<VoiceLookups chat={chat}/>}
            <div className="voice-controls">
              <IconButton className="voice-cc" label={captions?"Hide captions":"Show captions"} aria-pressed={captions} onClick={toggleCaptions}><ClosedCaptioning size={20} /></IconButton>
              <IconButton
                autoFocus
                label={
                  state.muted ? (state.micWait ? "Microphone waiting for Jarvis to take your message" : "Unmute microphone") : "Mute microphone"
                }
                disabled={state.micWait && state.muted}
                aria-pressed={state.muted}
                onClick={() => dispatch({ type: "mute" })}
              >
                {state.muted ? (
                  <MicrophoneSlash size={20} />
                ) : (
                  <Microphone size={20} />
                )}
              </IconButton>
              <LiveStopButtons chat={chat} />
              {chat.live ? null : busy ? (
                <Button onClick={() => dispatch({ type: "stop" })}>
                  <Stop size={17} />
                  Stop reply
                </Button>
              ) : (
                <Button
                  disabled={state.muted || state.input === "voice"}
                  title={
                    state.muted
                      ? "Unmute to try another sample"
                      : "Play a sample voice turn"
                  }
                  onClick={() => dispatch({ type: "capture", input: "voice" })}
                >
                  <Waveform size={18} />
                  {state.input === "voice" ? "Listening…" : "Try a voice turn"}
                </Button>
              )}
              {onExpand&&<IconButton label="Show in the full window" onClick={onExpand}><ArrowsOutSimple size={19} /></IconButton>}
              {full?<IconButton className="voice-hangup" label="End voice and return to typing" onClick={() => dispatch({ type: "voice", active: false })}><PhoneDisconnect size={19} /></IconButton>
                :<Button className="voice-end" aria-label="End voice and return to typing" onClick={() => dispatch({ type: "voice", active: false })}>End</Button>}
            </div>
            {!chat.live && <p className="chat-footnote">Microphone and audio are off in this preview.</p>}
          </motion.div>
        )}
      </AnimatePresence>
      </VoiceDock>}
      {thread}
    </div>
  );
}
