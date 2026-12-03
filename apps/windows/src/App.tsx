import {EventDraft} from "./chat/EventDraft";
import {MapDrafts} from "./ui/MapDrafts";
import { useAppearance, useTheme } from "./ui/useAppearance";
import {
  useLayoutEffect, startTransition, Activity as ActivityBoundary,
  useCallback,
  useEffect,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  AnimatePresence,
  animate as animateValue,
  motion,
  useMotionValue,
  useTransform,
} from "motion/react";
import {
  NotePencil,
  CheckCircle,
  ChatCircle,
  X,
  CaretLeft,
  CaretRight,
  ArrowUp,
  ArrowDown,
  Circle,
  Rectangle,
  Check,
  ArrowCounterClockwise,
  Cursor,
  Minus,
  ArrowsOutSimple,
} from "@phosphor-icons/react";
import { JarvisOrb } from "./orb/JarvisOrb";
import { DockAttachment } from "./DockAttachment";
import { WidgetActionIcon } from "./WidgetActionIcon";
import { WidgetResizeHandles } from "./WidgetResizeHandles";
import { validWidgetSize } from "../shared/resize.mjs";
import { useDevicePreferences } from "./ui/device-preferences";
import { AccountAccess } from "./ui/AccountAccess";
import { Activity, useActivity } from "./ui/Activity";
import { ChatView } from "./chat/ChatView";
import FullChatApp from "./chat/FullChatApp";
import { Button, IconButton } from "./ui/Controls";
import { NotesView, TasksView } from "./library/LibraryView";
import { useExitGuard } from "./ui/useExitGuard";
import { useLibrary } from "./library/useLibrary";
import { visibleReplyRows } from "../shared/chat.mjs";
import { OrbReply } from "./chat/OrbReply";
import { usePreviewChat } from "./chat/usePreviewChat";
import "./chat/chat.css";
import {
  anchorFor,
  nearestDock,
  widgetLayout,
  EDGES,
  clamp,
  REST_RETRACTION,
  dockTranslation,
  headerOffsets,
  CHAT_PANEL_HEIGHT,
  CHAT_ROW_WIDTH,
  replyLayout,
} from "../shared/geometry.mjs";
import { transition, createInitialState } from "../shared/state.mjs";

import type { Destination, DesktopPage, Section } from "./chat/DesktopNavigation";
import { useWorkspaceDisplay } from "./chat/useWorkspaceDisplay";
import { usePanelTabs } from "./chat/usePanelTabs";
type DisplayMode = "orb" | "mini";
const displayModeKey = "jarvis.windows.displayMode";
const widgetSizeKey = "jarvis.windows.widgetSize";
const displayModes = [
  { id: "orb" as const, label: "Orb only", Icon: Circle },
  { id: "mini" as const, label: "Mini bar", Icon: Rectangle },
];
const MotionButton = motion.create(Button);
const sections = [
  { id: "notes" as const, label: "Notes", Icon: NotePencil },
  { id: "tasks" as const, label: "Tasks", Icon: CheckCircle },
  { id: "chat" as const, label: "Chat", Icon: ChatCircle },
];
const edgeIcons = {
  left: CaretLeft,
  right: CaretRight,
  top: ArrowUp,
  bottom: ArrowDown,
};
const spring = {
  type: "spring" as const,
  stiffness: 440,
  damping: 39,
  mass: 0.9,
};
// Physics preserves momentum on reversal; the small overshoot gives the reveal its lift.
const revealSpring = {
  type: "spring" as const,
  stiffness: 540,
  damping: 32,
  mass: 0.85,
};
const closeSpring = {
  type: "spring" as const,
  stiffness: 620,
  damping: 42,
  mass: 0.85,
};
const reducedMotionQuery = "(prefers-reduced-motion: reduce)";
function subscribeReducedMotion(change: () => void) {
  const media = window.matchMedia(reducedMotionQuery);
  media.addEventListener("change", change);
  return () => media.removeEventListener("change", change);
}
const readReducedMotion = () => window.matchMedia(reducedMotionQuery).matches;
export function App() {
  const native = Boolean(window.jarvisWindow);
  const appearance = useAppearance();
  useTheme(appearance.profile);
  const library = useLibrary(appearance.account?.name ?? null);
  const chat = usePreviewChat(library.tasks.items,appearance.account?.name ?? null);
  useExitGuard(() => library.saving || library.notes.edits.size > 0 ||
    library.tasks.edits.size > 0 || chat.attachments.items.length > 0);
  const [fullApp, setFullApp] = useState(false);
  const [windowError, setWindowError] = useState("");
  const changingWindow = useRef(false);
  const changeWindowMode = useCallback(async (value: boolean) => {
    if (changingWindow.current) return;
    changingWindow.current = true;
    try {
      if (window.jarvisWindow) await window.jarvisWindow.setFullApp(value);
      setFullApp(value);
      setWindowError("");
    } catch {
      setWindowError("Couldn’t change the window. Please try again.");
    } finally {
      changingWindow.current = false;
    }
  }, []);
  const [state, dispatch] = useReducer(transition, null, () => {
    try {
      return createInitialState(localStorage.getItem(displayModeKey));
    } catch {
      return createInitialState("orb");
    }
  });
  const [modeSaveError, setModeSaveError] = useState(false);
  const [edge, setEdge] = useState<Edge>("right");
  const [ratio, setRatio] = useState(0.43);
  const [placement, setPlacement] = useState<Placement | null>(null);
  const [widgetSize, setWidgetSize] = useState<WidgetSize | null>(() => {
    if (native) return null;
    try {
      const saved = JSON.parse(localStorage.getItem(widgetSizeKey) ?? "null");
      return validWidgetSize(saved) ? saved : null;
    } catch {
      return null;
    }
  });
  const [resizing, setResizing] = useState(false);
  const actualEdge = placement?.edge ?? edge;
  const verticalDock = actualEdge === "top" || actualEdge === "bottom";
  const [viewport, setViewport] = useState({
    width: window.innerWidth,
    height: window.innerHeight,
  });
  const [forceReduced, setForceReduced] = useState(false);
  const [previewSolid, setSolid] = useState(false);
  const device=useDevicePreferences();
  const solid=previewSolid||device.solid;
  const systemReduced = useSyncExternalStore(
    subscribeReducedMotion,
    readReducedMotion,
  );
  const reduced = forceReduced || device.reduceMotion || Boolean(systemReduced);
  const rawWidth = useMotionValue(64);
  const surfaceHeight = useMotionValue(64);
  const surfaceY = useMotionValue(0);
  const retraction = useMotionValue(REST_RETRACTION);
  const [dragging, setDragging] = useState(false);
  const stage = useRef<HTMLDivElement>(null);
  const widget = useRef<HTMLDivElement>(null);
  const orb = useRef<HTMLButtonElement>(null);
  const nav = useRef<HTMLDivElement>(null);
  const settingsMenu = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);
  const orbPressOpen = useRef<boolean | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  const collapse = useCallback(() => {
    dispatch({ type: "collapse" });
  }, []);
  const setDisplayMode = (displayMode: DisplayMode) => {
    dispatch({ type: "set-display-mode", displayMode });
    try {
      localStorage.setItem(displayModeKey, displayMode);
      setModeSaveError(false);
    } catch {
      setModeSaveError(true);
    }
    orb.current?.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (state.more)
      settingsMenu.current
        ?.querySelector<HTMLButtonElement>('[aria-checked="true"]')
        ?.focus({ preventScroll: true });
  }, [state.more]);
  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    const resize = () =>
      setViewport({ width: element.clientWidth, height: element.clientHeight });
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    resize();
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    document.documentElement.dataset.native = String(native);
    const api = window.jarvisWindow;
    if (!api) return;
    let alive = true;
    api
      .getPlacement()
      .then((value) => {
        if (alive && value) {
          setPlacement(value);
          setWidgetSize(value.size ?? null);
        }
      })
      .catch(() => {});
    const off = api.onPlacement((value) => {
      setPlacement(value);
      setWidgetSize(value.size ?? null);
      setResizing(Boolean(value.resizing));
      setEdge(value.edge);
      setDragging(value.dragging);
    });
    const dismiss = api.onDismiss(collapse);
    const reveal = api.onReveal(() => {
      dispatch({ type: "orb-toggle", open: true });
      orb.current?.focus();
    });
    return () => {
      alive = false;
      off();
      dismiss();
      reveal();
    };
  }, [native, collapse]);
  useEffect(
    () =>
      window.jarvisWindow?.onReturnToWidget(() => void changeWindowMode(false)),
    [changeWindowMode],
  );
  useEffect(() => {
    document.documentElement.dataset.motion = reduced ? "reduced" : "full";
    document.documentElement.dataset.transparency = solid ? "solid" : "glass";
  }, [reduced, solid]);
  useEffect(() => {
    const visibility = () => {
      document.documentElement.dataset.hidden = String(document.hidden);
    };
    visibility();
    document.addEventListener("visibilitychange", visibility);
    return () => document.removeEventListener("visibilitychange", visibility);
  }, []);
  useEffect(() => {
    const keyboard = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (fullApp) {
          void changeWindowMode(false);
          return;
        }
        dispatch({ type: "escape" });
        orb.current?.focus({ preventScroll: true });
      }
    };
    const outside = (event: PointerEvent) => {
      if (widget.current && !widget.current.contains(event.target as Node)) {
        orb.current?.blur();
      }
    };
    window.addEventListener("keydown", keyboard);
    window.addEventListener("pointerdown", outside);
    return () => {
      window.removeEventListener("keydown", keyboard);
      window.removeEventListener("pointerdown", outside);
    };
  }, [collapse, fullApp, changeWindowMode]);
  useEffect(() => {
    const api = window.jarvisWindow;
    if (!api) return;
    const move = (event: MouseEvent) => {
      const node = document.elementFromPoint(event.clientX, event.clientY);
      const active =
        Boolean(node?.closest("[data-interactive]")) || Boolean(drag.current);
      api.setInteractive(active);
    };
    const leave = () => {
      if (!drag.current) api.setInteractive(false);
    };
    window.addEventListener("mousemove", move);
    document.addEventListener("mouseleave", leave);
    return () => {
      window.removeEventListener("mousemove", move);
      document.removeEventListener("mouseleave", leave);
    };
  }, [native]);
  const anchor =
    placement?.anchor ?? anchorFor({ x: 0, y: 0, ...viewport }, edge, ratio);
  const side =
    placement?.side ??
    (edge === "left" || (["top", "bottom"].includes(edge) && ratio < 0.5)
      ? "left"
      : "right");
  const mode = state.mode;
  const panelOpen = mode === "open";
  const [showPanel,setShowPanel]=useState(false);
  useLayoutEffect(()=>{
    if(!panelOpen||reduced){setShowPanel(panelOpen);return;}
    // Paint the opening frame before activating transcript layout and focus.
    let timer=0;
    const frame=requestAnimationFrame(()=>{
      timer=window.setTimeout(()=>startTransition(()=>setShowPanel(true)),0);
    });
    return ()=>{cancelAnimationFrame(frame);clearTimeout(timer);};
  },[panelOpen,reduced]);
  const layout = widgetLayout(
    viewport,
    anchor,
    side,
    mode,
    actualEdge,
    mode === "open" && widgetSize ? widgetSize.height - 64 : CHAT_PANEL_HEIGHT,
    mode === "open" && widgetSize
      ? widgetSize.width
      : panelOpen
        ? CHAT_ROW_WIDTH
        : undefined,
  );
  const widthLimit = Math.min(
    mode === "open" && widgetSize
      ? widgetSize.width + 16
      : panelOpen
        ? 500
        : 428,
    verticalDock
      ? 2 * Math.min(anchor.x - 2, viewport.width - anchor.x - 2)
      : (side === "right" ? anchor.x : viewport.width - anchor.x) + 30,
  );
  const surfaceWidth = useTransform(rawWidth, (value) =>
    clamp(value, 64, widthLimit),
  );
  const surfaceX = useTransform(
    () => dockTranslation(actualEdge, retraction.get()).x,
  );
  const translatedY = useTransform(
    () =>
      (verticalDock
        ? actualEdge === "top"
          ? anchor.y - 32
          : anchor.y + 32 - surfaceHeight.get()
        : surfaceY.get()) + dockTranslation(actualEdge, retraction.get()).y,
  );
  const widgetLeft = useTransform(() =>
    verticalDock
      ? anchor.x - surfaceWidth.get() / 2
      : side === "left"
        ? anchor.x - 32
        : anchor.x + 32 - surfaceWidth.get(),
  );
  const orbSize = 56;
  const orbLeft = useTransform(surfaceWidth,width=>(width-orbSize)/2);
  const orbTop = useTransform(surfaceHeight,height=>headerOffsets(height,actualEdge).orbTop+4);
  const rowTop = useTransform(
    surfaceHeight,
    (height) => headerOffsets(height, actualEdge).rowTop,
  );
  const optionsTop = useTransform(rowTop, (top) => top + 10);
  const bodyTop = useTransform(
    surfaceHeight,
    (height) => headerOffsets(height, actualEdge).bodyTop,
  );
  const bodyHeight = useTransform(
    surfaceHeight,
    (height) => headerOffsets(height, actualEdge).bodyHeight,
  );
  const edgeReach = useTransform(
    () => (verticalDock ? 40 : surfaceWidth.get() / 2 + 8) - retraction.get(),
  );
  const optionWidth = useTransform(surfaceWidth, (width) => width - 16);
  const previousMode=useRef(mode);
  useLayoutEffect(()=>{
    const wasOpen=previousMode.current==="open";
    previousMode.current=mode;
    const element=widget.current;
    if(!element||!panelOpen||wasOpen||reduced||resizing||dragging)return;
    // Commit the final layout once. Chromium can reveal it on the compositor while
    // React activates the conversation, without resizing text and glass every frame.
    const oldWidth=surfaceWidth.get(),oldHeight=surfaceHeight.get();
    const oldCenterX=widgetLeft.get()+surfaceX.get()+oldWidth/2;
    const oldCenterY=translatedY.get()+headerOffsets(oldHeight,actualEdge).rowTop+32;
    const w=layout.width,h=layout.height, bottom=actualEdge==="bottom";
    const finalX=verticalDock?anchor.x:side==="left"?anchor.x-32+w/2:anchor.x+32-w/2;
    const finalY=verticalDock?anchor.y:layout.y+32;
    const insetX=Math.max(0,(w-oldWidth)/2),insetY=Math.max(0,h-oldHeight);
    const start={translate:(oldCenterX-finalX)+"px "+(oldCenterY-finalY)+"px",
      clipPath:`inset(${bottom?insetY:0}px ${insetX}px ${bottom?0:insetY}px ${insetX}px round 32px)`};
    const reveal=element.animate([start,{translate:"0px 0px",clipPath:"inset(0px 0px 0px 0px round 20px)"}],
      {duration:360,easing:"cubic-bezier(.18,.84,.24,1)"});
    return ()=>reveal.cancel();
  },[mode,panelOpen,reduced,resizing,dragging,actualEdge,verticalDock,side,anchor.x,anchor.y,layout.width,layout.height,layout.y,
    surfaceWidth,surfaceHeight,widgetLeft,surfaceX,translatedY]);
  useLayoutEffect(() => {
    const transition = reduced || resizing || panelOpen ? { duration: 0 } : spring;
    const position = animateValue(surfaceY, layout.y, transition);
    const tuck = animateValue(
      retraction,
      mode === "rest" && !dragging ? REST_RETRACTION : 0,
      transition,
    );
    return () => {
      position.stop();
      tuck.stop();
    };
  }, [layout.y, mode, dragging, reduced, resizing, surfaceY, retraction]);
  useLayoutEffect(() => {
    const controls = animateValue(
      rawWidth,
      layout.width,
      reduced || resizing || panelOpen
        ? { duration: 0 }
        : layout.width === 64
          ? closeSpring
          : { ...revealSpring, delay: verticalDock ? 0.035 : -0.012 },
    );
    return () => controls.stop();
  }, [layout.width, rawWidth, reduced, resizing, verticalDock,panelOpen]);
  const rowWidth = widgetLayout(
    viewport,
    anchor,
    side,
    "hover",
    actualEdge,
    undefined,
    mode === "open" && widgetSize
      ? widgetSize.width
      : panelOpen
        ? CHAT_ROW_WIDTH
        : undefined,
  ).width;
  const menuWidth = Math.min(214, viewport.width - 16);
  const menuHeight = modeSaveError ? 174 : 134;
  const menuX = clamp(
    layout.width - menuWidth - 8,
    8 - layout.x,
    viewport.width - menuWidth - 8 - layout.x,
  );
  const menuTop = useTransform(() => {
    const headerY = translatedY.get() + rowTop.get();
    const below = headerY + 70;
    const desired =
      actualEdge === "bottom" || below + menuHeight > viewport.height - 8
        ? headerY - menuHeight - 6
        : below;
    return (
      clamp(desired, 8, viewport.height - menuHeight - 8) - translatedY.get()
    );
  });
  const select = (id: Section) => {
    dispatch({ type: "select", section: id });
  };
  const minimizeChat = () => {
    if (chat.state.input === "dictation")
      chat.dispatch({ type: "finish-dictation" });
    collapse();
    (document.activeElement as HTMLElement | null)?.blur();
  };
  const openChat = () => {
    dispatch({ type: "orb-toggle", open: true });
  };
  const reply = replyLayout(
    viewport,
    anchor,
    actualEdge,
    layout,
    state.displayMode === "mini",
  );
  const [widgetReplyIds,setWidgetReplyIds]=useState<Set<string>>(()=>new Set());
  const canPreview = !fullApp && mode !== "open" && chat.state.request > 0 &&
    chat.state.dismissed !== chat.state.request;
  const replyRows = canPreview ? visibleReplyRows(chat.state, native ? widgetReplyIds : undefined) : [];
  const showReply = canPreview && (chat.busy || chat.state.phase === "stopped" || replyRows.length > 0);
  const dragStart = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    orbPressOpen.current = stateRef.current.mode !== "open";
    drag.current = { x: event.clientX, y: event.clientY, moved: false };
    suppressClick.current = false;
    event.currentTarget.setPointerCapture(event.pointerId);
    window.jarvisWindow?.beginDrag();
  };
  const dragMove = (event: React.PointerEvent<HTMLButtonElement>) => {
    const current = drag.current;
    if (!current) return;
    if (
      !current.moved &&
      Math.hypot(event.clientX - current.x, event.clientY - current.y) > 6
    ) {
      current.moved = true;
      setDragging(true);
    }
    if (current.moved && !native) {
      const bounds = stage.current!.getBoundingClientRect();
      const dock = nearestDock(
        { x: event.clientX - bounds.x, y: event.clientY - bounds.y },
        { x: 0, y: 0, ...viewport },
      );
      setEdge(dock.edge as Edge);
      setRatio(dock.ratio);
    }
  };
  const dragEnd = (event: React.PointerEvent<HTMLButtonElement>) => {
    suppressClick.current = drag.current?.moved ?? false;
    drag.current = null;
    setDragging(false);
    window.jarvisWindow?.endDrag();
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
  };
  const resizeWidget = (size: WidgetSize, active: boolean) => {
    if (!native && active && !resizing && !verticalDock)
      setRatio((layout.y + 32) / viewport.height);
    setWidgetSize(size);
    setResizing(active);
    if (window.jarvisWindow) window.jarvisWindow.resizeWidget(size, active);
    else if (!active) {
      try {
        localStorage.setItem(widgetSizeKey, JSON.stringify(size));
      } catch {
        setWindowError(
          "The size changed, but could not be saved for the next launch.",
        );
      }
    }
  };
  const resizeContext = () => {
    const rect = widget.current!.getBoundingClientRect();
    const stageRect = stage.current!.getBoundingClientRect();
    const offset = placement?.bounds ?? { x: 0, y: 0 };
    return {
      frame: {
        x: rect.left - stageRect.left - stage.current!.clientLeft + offset.x,
        y: rect.top - stageRect.top - stage.current!.clientTop + offset.y,
        width: rect.width,
        height: rect.height,
      },
      area: placement?.workArea ?? { x: 0, y: 0, ...viewport },
    };
  };
  const animate = reduced || resizing ? { duration: 0 } : spring;
  const optionMotion = (index: number) => {
    // Overlap the tails so the controls still arrive in sequence.
    const order = [2, 0, 1, 3][index];
    const delay =
      reduced || mode === "rest"
        ? 0
        : (verticalDock ? 0.115 : 0.045) + order * 0.055;
    return {
      initial: false as const,
      whileFocus: {
        opacity: 1,
        x: 0,
        scale: 1,
        transition: { duration: 0, delay: 0 },
      },
      animate: {
        opacity: mode === "rest" ? 0 : 1,
        x: mode === "rest" ? (index < 2 ? 16 : -16) : 0,
        scale: mode === "rest" ? 0.86 : 1,
      },
      transition: reduced
        ? { duration: 0 }
        : {
            default: {
              type: "spring" as const,
              stiffness: 650,
              damping: 31,
              mass: 0.65,
              delay,
            },
            opacity: {
              duration: mode === "rest" ? 0.09 : 0.11,
              ease: "easeOut" as const,
              delay,
            },
          },
    };
  };
  const section = state.section as Section;
  const [desktopPage, setDesktopPage] = useState<DesktopPage | null>(null);
  function openDestination(id: Destination) {
    if (id === "chat" || id === "notes" || id === "tasks") {
      setDesktopPage(null);
      if (id !== section) select(id);
    } else {
      setDesktopPage(id);
    }
    if (!fullApp) void changeWindowMode(true);
  }
  const account = appearance.account?.name ?? null;
  const workspace = useWorkspaceDisplay(account, fullApp ? desktopPage ?? section : "widget", openDestination, chat.state.voice);
  const attention = useActivity(account, workspace.focus, item=>{
    const {draft,anchor}=library.tasks;
    if(library.saving||draft&&(!anchor||JSON.stringify(anchor)!==JSON.stringify(draft)))return false;
    const scope=item.suggestionScope==="work"?"Work":"Personal";
    library.setScope(scope);
    library.suggestTask(item.title,item.dueAt,scope);
    openDestination("tasks");
    return true;
  },()=>openDestination("factory"),()=>{if(fullApp)openDestination("chat");else openChat();});
  const panelTabs = usePanelTabs(workspace, account);
  const deliveredReplies=useRef(new Set<string>());
  const [replyTarget,setReplyTarget]=useState<string|null>(null);
  useEffect(()=>{
    setReplyTarget(null);
    deliveredReplies.current.clear();
    setWidgetReplyIds(new Set());
    window.jarvisWindow?.notify("clear");
  },[account]);
  useEffect(()=>window.jarvisWindow?.onWidgetReply?.(id=>{
    if(deliveredReplies.current.has(id))setWidgetReplyIds(ids=>new Set([...ids,id]));
  }),[account]);
  const seenActivity=useRef<string|null>(null);
  useEffect(()=>{window.jarvisWindow?.backgroundAlerts?.(!!account&&device.notifications);},[account,device.notifications]);
  const approvalId=attention.pending.at(-1)?.id;
  useEffect(()=>{
    const api=window.jarvisWindow;
    if(!api||!account||chat.state.owner!==account)return;
    let delivered=false;
    for(const message of chat.state.messages){
      if(message.role!=="assistant"||message.historical!==false||deliveredReplies.current.has(message.id))continue;
      deliveredReplies.current.add(message.id);
      delivered=true;
      api.notify("reply",message.id,!fullApp&&mode!=="open");
    }
    if(delivered&&fullApp)chat.dispatch({type:"dismiss-reply",request:chat.state.request});
  },[chat.state.messages,chat.state.owner,account,fullApp,mode]);
  useEffect(()=>{
    if(account&&device.notifications&&approvalId)window.jarvisWindow?.notify("approval",approvalId);
  },[approvalId,device.notifications,account]);
  useEffect(()=>{seenActivity.current=null;},[account,device.notifications]);
  useEffect(()=>{
    if(!account||!device.notifications||!attention.data)return;
    const previous=seenActivity.current;
    const newest=attention.data.items.reduce((max,item)=>
      /^[1-9]\d{0,18}$/.test(item.id)&&BigInt(item.id)>BigInt(max)?item.id:max,previous??"0");
    seenActivity.current=newest;
    if(previous!==null&&previous!==newest)window.jarvisWindow?.notify("activity",newest);
  },[account,device.notifications,attention.data]);
  useEffect(()=>window.jarvisWindow?.onNotificationOpen(({kind,id})=>{
    if(!account)return;
    if(kind==="activity"||kind==="reminder"){
      if(!fullApp)openChat();
      attention.setTarget(kind+":"+id);return;
    }
    if(fullApp)openDestination("chat");else openChat();
    if(kind==="approval")attention.setTarget(id);
    else setReplyTarget(id);
  }),[account,fullApp,section]);
  function renderSection(full: boolean) {
    if(native && !appearance.account) return <AccountAccess controller={appearance}/>;
    if (section === "notes") return <NotesView library={library} full={full} />;
    if (section === "tasks")
      return (
        <TasksView
          full={full}
          library={library}
          showSource={(id) => {
            library.openSource(id);
            select("notes");
          }}
        />
      );
    return <ChatView replyTarget={replyTarget} clearTarget={setReplyTarget} account={account} openResult={workspace.openView}
      openReminder={id=>attention.setTarget("reminder:"+id)}
      onNote={(path,directory)=>{library.setFolder(directory);void library.notes.open(path);select("notes");}}
      chat={chat} reduced={reduced} backgroundMotion={appearance.profile?.effective["background-motion"] !== false} full={full} />;
  }
  return (
    <EventDraft owner={account}>
    <MapDrafts owner={appearance.account?.name??null}>
    <div className={native ? "app native" : "app preview"}>
      {!native && (
        <header className="preview-header">
          <div>
            <h1>Jarvis</h1>
            <p>Windows widget · interaction preview</p>
          </div>
          <span className="preview-status">
            <span />
            UI only
          </span>
        </header>
      )}
      <div className="stage" ref={stage}>
        {!fullApp && (
          <>
            {!native && (
              <div
                className="stage-hint"
                aria-hidden="true"
                style={{
                  opacity: mode === "rest" ? 1 : 0,
                  transition: reduced ? "none" : "opacity 160ms ease",
                }}
              >
                <Cursor size={20} weight="light" />
                <p>Meet Jarvis at the edge.</p>
                <span>Click the orb to open Chat. Drag to dock.</span>
              </div>
            )}
            <motion.div
              ref={widget}
              className={"widget " + (dragging ? "is-dragging" : "")}
              data-mode={mode}
              data-display-mode={state.displayMode}
              data-edge={actualEdge}
              data-side={side}
              data-vertical={verticalDock}
              data-compact={rowWidth < (panelOpen ? 462 : 380)}
              data-panel-open={panelOpen}
              data-resizing={resizing}
              initial={false}
              animate={{
                height: layout.height,
              }}
              transition={panelOpen?{duration:0}:animate}
              style={{
                position: "absolute",
                left: widgetLeft,
                top: 0,
                width: surfaceWidth,
                height: surfaceHeight,
                x: surfaceX,
                y: translatedY,
              }}
              onPointerEnter={() => window.jarvisWindow?.setInteractive(true)}
              onFocusCapture={() => window.jarvisWindow?.setInteractive(true)}
            >
              <DockAttachment
                edge={actualEdge}
                width={surfaceWidth}
                height={surfaceHeight}
                reach={edgeReach}
                active={mode === "open" || state.displayMode === "mini"}
                detached={mode !== "rest"}
                reduced={reduced}
                borderTrigger={`${mode}:${state.section}:${chat.state.voice ? "voice" : "typing"}`}
              />
              {mode === "open" && (
                <WidgetResizeHandles
                  edge={actualEdge}
                  getContext={resizeContext}
                  onChange={resizeWidget}
                />
              )}
              <motion.button
                ref={orb}
                type="button"
                className="orb-button"
                data-attention={attention.pending.length>0}
                data-interactive
                aria-label={mode === "open" ? "Close Jarvis" : "Open Chat"}
                aria-expanded={panelOpen}
                onKeyDown={(event) => {
                  if (
                    event.key === "ContextMenu" ||
                    (event.key === "F10" && event.shiftKey)
                  ) {
                    if (native) {
                      event.preventDefault();
                      window.jarvisWindow?.contextMenu();
                    }
                  }
                }}
                style={{
                  left: orbLeft,
                  top: orbTop,
                  width: orbSize,
                  height: orbSize,
                }}
                onPointerDown={dragStart}
                onPointerMove={dragMove}
                onPointerUp={dragEnd}
                onPointerCancel={dragEnd}
                onContextMenu={(event) => {
                  if (native) {
                    event.preventDefault();
                    window.jarvisWindow?.contextMenu();
                  }
                }}
                onClick={(event) => {
                  if (suppressClick.current) {
                    suppressClick.current = false;
                    return;
                  }
                  const open =
                    event.detail > 0
                      ? (orbPressOpen.current ??
                        stateRef.current.mode !== "open")
                      : stateRef.current.mode !== "open";
                  orbPressOpen.current = null;
                  dispatch({ type: "orb-toggle", open });
                  if (!open && event.detail > 0) orb.current?.blur();
                }}
              >
                <JarvisOrb
                  awake={mode !== "rest" || chat.busy}
                  reduced={reduced || (appearance.profile?.effective["background-motion"] === false && chat.orbState === "idle")}
                  activity={chat.orbState}
                />
              </motion.button>
              <motion.div
                className="glass-surface"
                initial={false}
                animate={{
                  borderBottomLeftRadius: mode === "open" ? 24 : 32,
                  borderBottomRightRadius: mode === "open" ? 24 : 32,
                }}
                transition={animate}
              >
                <motion.div
                  className="header-hit"
                  data-interactive
                  style={{ height: 64, top: rowTop }}
                />
                <motion.div
                  ref={nav}
                  className="option-row"
                  data-interactive
                  role="toolbar"
                  aria-label="Widget controls"
                  aria-hidden={mode === "rest"}
                  inert={mode === "rest"}
                  style={{
                    width: optionWidth,
                    top: optionsTop,
                    left: 8,
                  }}
                  animate={{
                    opacity: mode === "rest" ? 0 : 1,
                  }}
                  transition={{
                    duration: reduced ? 0 : 0.1,
                    ease: "easeOut",
                  }}
                  onKeyDown={(event) => {
                    const items = Array.from(
                      nav.current?.querySelectorAll<HTMLButtonElement>(
                        "button",
                      ) ?? [],
                    );
                    const index = items.indexOf(
                      document.activeElement as HTMLButtonElement,
                    );
                    if (
                      ["ArrowLeft", "ArrowRight", "Home", "End"].includes(
                        event.key,
                      )
                    ) {
                      event.preventDefault();
                      const next =
                        event.key === "Home"
                          ? 0
                          : event.key === "End"
                            ? items.length - 1
                            : (index +
                                (event.key === "ArrowRight" ? 1 : -1) +
                                items.length) %
                              items.length;
                      items[next]?.focus();
                    }
                  }}
                >
                  {panelOpen && (
                    <IconButton
                      className="header-minimize"
                      label="Return to orb or mini bar"
                      onClick={minimizeChat}
                    >
                      <Minus size={18} />
                    </IconButton>
                  )}
                  <div
                    className="nav-tabs"
                    role="tablist"
                    aria-label="Jarvis views"
                  >
                    {sections.map(({ id, label }, index) => (
                      <MotionButton
                        variant="quiet"
                        {...optionMotion(index)}
                        key={id}
                        type="button"
                        role="tab"
                        id={"tab-" + id}
                        aria-label={label}
                        title={rowWidth < 380 ? label : undefined}
                        aria-controls={"panel-" + id}
                        aria-selected={mode === "open" && state.section === id}
                        className={
                          "nav-action " +
                          (mode === "open" && state.section === id
                            ? "is-selected"
                            : "")
                        }
                        onClick={() => select(id)}
                      >
                        <WidgetActionIcon action={id} />
                        <span className="nav-label">{label}</span>
                      </MotionButton>
                    ))}
                  </div>
                  <MotionButton
                    variant="quiet"
                    {...optionMotion(3)}
                    type="button"
                    className={
                      "nav-action more-action " +
                      (state.more ? "is-selected" : "")
                    }
                    aria-label="More options"
                    aria-expanded={state.more}
                    aria-haspopup="menu"
                    onClick={() => dispatch({ type: "more" })}
                  >
                    <WidgetActionIcon action="more" />
                  </MotionButton>
                  {panelOpen && (
                    <IconButton
                      className="header-expand"
                      label="Expand to full app"
                      onClick={() => void changeWindowMode(true)}
                    >
                      <ArrowsOutSimple size={18} />
                    </IconButton>
                  )}
                </motion.div>
                <motion.div
                  className="body-clip"
                  data-interactive
                  style={{ top: bodyTop, height: bodyHeight, bottom: "auto" }}
                  aria-hidden={mode !== "open"}
                  inert={mode !== "open"}
                >
                  <ActivityBoundary mode={panelOpen&&showPanel?"visible":"hidden"}>
                    <AnimatePresence initial={false} mode="popLayout">
                      <motion.section
                        key={state.section}
                        id={"panel-" + state.section}
                        role="tabpanel"
                        aria-labelledby={"tab-" + state.section}
                        tabIndex={0}
                        className="panel-shell chat-shell"
                        style={{width:layout.width,height:Math.max(0,layout.height-64),
                          left:"50%",marginLeft:-layout.width/2,
                          top:actualEdge==="bottom"?"auto":0,
                          bottom:actualEdge==="bottom"?0:"auto"}}
                        initial={{
                          opacity: 0,
                          y: reduced
                            ? 0
                            : verticalDock && actualEdge === "bottom"
                              ? 16
                              : -16,
                        }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{
                          opacity: 0,
                          y: reduced ? 0 : -6,
                        }}
                        transition={{
                          duration: reduced ? 0 : 0.26,
                          ease: [0.16, 1, 0.3, 1],
                        }}
                      >
                        <>
                          {account&&(!library.connected||library.queued>0)&&<small role="status" className="sync-state">{library.connected?"Syncing":"Offline"}{library.queued?" · "+library.queued+" pending":""}</small>}
                          <Activity key={account} feed={attention} widget library={library} openTask={id=>{library.tasks.open(id);select("tasks");}}/>
                          {renderSection(false)}
                        </>
                      </motion.section>
                    </AnimatePresence>
                  </ActivityBoundary>
                </motion.div>
              </motion.div>
              <AnimatePresence>
                {state.more && mode !== "rest" && (
                  <motion.div
                    ref={settingsMenu}
                    className="more-menu"
                    role="menu"
                    aria-label="Widget mode"
                    data-interactive
                    initial={{
                      opacity: 0,
                      y: reduced ? 0 : -6,
                      scale: reduced ? 1 : 0.97,
                    }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: reduced ? 0 : -4 }}
                    transition={{ duration: reduced ? 0 : 0.16 }}
                    style={{ left: menuX, top: menuTop, width: menuWidth }}
                    onKeyDown={(event) => {
                      if (
                        !["ArrowDown", "ArrowUp", "Home", "End"].includes(
                          event.key,
                        )
                      )
                        return;
                      event.preventDefault();
                      const items = Array.from(
                        settingsMenu.current?.querySelectorAll<HTMLButtonElement>(
                          '[role="menuitemradio"]',
                        ) ?? [],
                      );
                      const current = items.indexOf(
                        document.activeElement as HTMLButtonElement,
                      );
                      const next =
                        event.key === "Home"
                          ? 0
                          : event.key === "End"
                            ? items.length - 1
                            : (current +
                                (event.key === "ArrowDown" ? 1 : -1) +
                                items.length) %
                              items.length;
                      items[next]?.focus();
                    }}
                  >
                    <p className="menu-title">Widget mode</p>
                    {displayModes.map(({ id, label, Icon }) => (
                      <Button
                        variant="quiet"
                        role="menuitemradio"
                        aria-checked={state.displayMode === id}
                        onClick={() => setDisplayMode(id)}
                        key={id}
                      >
                        <Icon size={20} />
                        <span>{label}</span>
                        {state.displayMode === id && (
                          <Check
                            className="mode-check"
                            size={17}
                            aria-hidden="true"
                          />
                        )}
                      </Button>
                    ))}
                    {modeSaveError && (
                      <p className="mode-save-error" role="status">
                        Mode applies until the app closes.
                      </p>
                    )}
                  </motion.div>
                )}
              </AnimatePresence>
            </motion.div>
            <AnimatePresence>
              {showReply && (
                <OrbReply
                  key="orb-reply"
                  rows={replyRows}
                  chat={chat}
                  reduced={reduced}
                  layout={reply}
                  onOpen={id=>{setReplyTarget(id??null);openChat();}}
                />
              )}
            </AnimatePresence>
          </>
        )}
        {fullApp && (
          <FullChatApp
            appearance={appearance}
            chat={chat}
            library={library}
            section={section}
            desktopPage={desktopPage}
            openDestination={openDestination}
            workspace={workspace}
            panelTabs={panelTabs}
            attention={attention}
            reduced={reduced}
            onReturn={() => void changeWindowMode(false)}
          >
            {renderSection(true)}
          </FullChatApp>
        )}
        {library.error && <div className="window-error" role="alert">{library.error}<Button variant="quiet" onClick={library.refresh}>Refresh library</Button></div>}
        {windowError && (
          <div className="window-error" role="alert">
            {windowError}
            <button
              onClick={() => setWindowError("")}
              aria-label="Dismiss window error"
            >
              <X size={16} />
            </button>
          </div>
        )}
      </div>
      {!native && (
        <footer className="preview-controls">
          <div
            className="edge-controls"
            role="group"
            aria-label="Dock position"
          >
            {EDGES.map((value) => {
              const e = value as Edge;
              const Icon = edgeIcons[e];
              return (
                <button
                  key={e}
                  type="button"
                  aria-label={"Dock " + e}
                  aria-pressed={edge === e}
                  className={edge === e ? "active" : ""}
                  onClick={() => {
                    setEdge(e);
                    setRatio(0.5);
                  }}
                >
                  <Icon size={17} />
                  <span>{e}</span>
                </button>
              );
            })}
          </div>
          <div className="preview-settings">
            <label>
              <input
                type="checkbox"
                checked={forceReduced}
                onChange={(e) => setForceReduced(e.target.checked)}
              />
              Reduce motion
            </label>
            <label>
              <input
                type="checkbox"
                checked={solid}
                onChange={(e) => setSolid(e.target.checked)}
              />
              Solid glass
            </label>
            <button
              className="reset-button"
              type="button"
              onClick={() => {
                collapse();
                orb.current?.blur();
              }}
              aria-label="Reset to rest"
            >
              <ArrowCounterClockwise size={18} />
            </button>
          </div>
        </footer>
      )}
    </div>
    </MapDrafts>
    </EventDraft>
  );
}
