import {Feedback, notify as notifyReply, useFailureNotice} from "./design/Feedback";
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
  Book,
  CheckCircle,
  ChatCircle,
  X,
  CaretLeft,
  CaretRight,
  CaretUp,
  CaretDown,
  ArrowUp,
  ArrowDown,
  Circle,
  Rectangle,
  Check,
  ArrowCounterClockwise,
  ArrowSquareOut,
  Cursor,
  DotsThree,
  GearSix,
  WarningCircle,
} from "@phosphor-icons/react";
import { WidgetMark } from "./WidgetMark";
import { WidgetResizeHandles } from "./WidgetResizeHandles";
import { validWidgetSize } from "../shared/resize.mjs";
import { useDevicePreferences } from "./ui/device-preferences";
import { AccountAccess } from "./ui/AccountAccess";
import { Activity, useActivity } from "./ui/Activity";
import { ChatView } from "./chat/ChatView";
import { ChatComposer } from "./chat/ChatComposer";
import { DesktopCallBar } from "./chat/VoiceBar";
import { replyToastAction } from "./chat/reply-toast.mjs";
import FullChatApp from "./chat/FullChatApp";
import { NotesView, TasksView } from "./library/LibraryView";
import { useExitGuard } from "./ui/useExitGuard";
import { rememberWindow, windowMemory } from "./ui/window-memory";
import { suggestionDeadline } from "./ui/proactive-data";
import { localDate, useLibrary } from "./library/useLibrary";
import { useGroceries } from "./library/useGroceries";
import "./design/tokens.css";
import "./design/components.css";
import "./design/polish.css";
import "./design/widget.css";
import { desktopCallBar, visibleReplyRows } from "../shared/chat.mjs";
import { OrbReply } from "./chat/OrbReply";
import { VisualShareProvider } from "./chat/useVisualFeed";
import { usePreviewChat } from "./chat/usePreviewChat";
import "./chat/chat.css";
import {
  anchorFor,
  nearestDock,
  widgetLayout,
  EDGES,
  clamp,
  CHAT_PANEL_HEIGHT,
  CHAT_ROW_WIDTH,
  replyLayout,
} from "../shared/geometry.mjs";
import { transition, createInitialState } from "../shared/state.mjs";

import type { Destination, DesktopPage, Section } from "./chat/DesktopNavigation";
import { useWorkspaceDisplay } from "./chat/useWorkspaceDisplay";
import { ControlScope, useNoteRecents, useScreenControls } from "./control/useWorkspaceControl";
import { usePanelTabs } from "./chat/usePanelTabs";
type DisplayMode = "orb" | "mini";
const displayModeKey = "jarvis.windows.displayMode";
const widgetSizeKey = "jarvis.windows.widgetSize";
const displayModes = [
  { id: "orb" as const, label: "Orb only", Icon: Circle },
  { id: "mini" as const, label: "Mini bar", Icon: Rectangle },
];
const sections = [
  { id: "chat" as const, label: "Chat", Icon: ChatCircle },
  { id: "notes" as const, label: "Notes", Icon: Book },
  { id: "tasks" as const, label: "Tasks", Icon: CheckCircle },
];
// The top bar of the open widget and the mini bar are this high. The widget's box keeps the 64 px slot the window
// geometry reserves for it, so the mini bar sits 8 px inside that slot.
const BAR = 48;
const SLOT = 64;
const foldIcons = { left: CaretLeft, right: CaretRight, top: CaretUp, bottom: CaretDown };
const dockOrder: Edge[] = ["left", "top", "right", "bottom"];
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
  const groceries = useGroceries(appearance.account?.name ?? null);
  const chat = usePreviewChat(library.tasks.items,appearance.account?.name ?? null);
  useExitGuard(() => {
    const count = (n: number, one: string) => n + " " + one + (n === 1 ? "" : "s");
    // Unsaved note and task edits are kept on this PC and come back under Unsaved changes, so they only count while that copy is not written yet.
    const kept = library.editsKept(), notes = kept ? 0 : library.notes.edits.size, tasks = kept ? 0 : library.tasks.edits.size, files = chat.attachments.items.length;
    return [library.saving && "A change that is still being saved", notes > 0 && count(notes, "note") + " with changes not kept yet",
      groceries.snapshot().unkept && groceries.unsent() > 0 && count(groceries.unsent(), "grocery change") + " not kept yet",
      tasks > 0 && count(tasks, "task") + " with changes not kept yet", files > 0 && count(files, "attachment") + " in Chat that " + (files === 1 ? "is" : "are") + " not sent"].filter(Boolean).join("\n");
  });
  const [fullApp, setFullApp] = useState(false);
  const [windowError, setWindowError] = useState("");
  const changingWindow = useRef(false);
  const changeWindowMode = useCallback(async (value: boolean) => {
    if (changingWindow.current) return;
    changingWindow.current = true;
    try {
      if (window.jarvisWindow) await window.jarvisWindow.setFullApp(value);
      setFullApp(value);
      if (window.jarvisWindow) rememberWindow(value ? { full: true } : { full: false, maximized: false });
      setWindowError("");
    } catch {
      setWindowError("Couldn’t change the window. Please try again.");
    } finally {
      changingWindow.current = false;
    }
  }, []);
  // Jarvis opens the way it was closed: straight into the full app when that is where it was left.
  useEffect(() => { if (window.jarvisWindow && windowMemory().full) void changeWindowMode(true); }, [changeWindowMode]);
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
  // Motion in Appearance: reduced stops animation like the system setting does; calm is drawn by the style sheets.
  const motionChoice = appearance.profile?.effective.motion;
  const reduced = forceReduced || device.reduceMotion || Boolean(systemReduced) || motionChoice === "reduced";
  const rawWidth = useMotionValue(64);
  const surfaceHeight = useMotionValue(64);
  const surfaceY = useMotionValue(0);
  const [dragging, setDragging] = useState(false);
  const stage = useRef<HTMLDivElement>(null);
  const widget = useRef<HTMLDivElement>(null);
  const orb = useRef<HTMLButtonElement>(null);
  const nav = useRef<HTMLDivElement>(null);
  const settingsMenu = useRef<HTMLDivElement>(null);
  const barField = useRef<HTMLTextAreaElement>(null);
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
    document.documentElement.dataset.motion = reduced ? "reduced" : motionChoice === "calm" ? "calm" : "full";
    document.documentElement.dataset.transparency = solid ? "solid" : "glass";
  }, [reduced, motionChoice, solid]);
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
      const target = event.target as Element;
      if (widget.current && !widget.current.contains(target)) {
        orb.current?.blur();
      }
      if (stateRef.current.more && !settingsMenu.current?.contains(target) && !target.closest?.(".jv-wg__more"))
        dispatch({ type: "more" });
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
  const translatedY = useTransform(() =>
    verticalDock
      ? actualEdge === "top"
        ? anchor.y - 32
        : anchor.y + 32 - surfaceHeight.get()
      : surfaceY.get(),
  );
  const widgetLeft = useTransform(() =>
    verticalDock
      ? anchor.x - surfaceWidth.get() / 2
      : side === "left"
        ? anchor.x - 32
        : anchor.x + 32 - surfaceWidth.get(),
  );
  // The mark sits at the start of the bar: large at rest, smaller in the mini bar and in the open widget's top bar.
  const orbSize = mode === "rest" ? 56 : mode === "open" ? 36 : 40;
  const orbLeft = mode === "open" ? 6 : 4;
  const slotTop = (height: number) => (actualEdge === "bottom" ? height - SLOT : 0);
  const barTop = useTransform(surfaceHeight, (height) =>
    mode === "open"
      ? actualEdge === "bottom" ? height - BAR : 0
      : slotTop(height) + (SLOT - BAR) / 2,
  );
  const orbTop = useTransform(surfaceHeight, (height) =>
    mode === "open"
      ? (actualEdge === "bottom" ? height - BAR : 0) + (BAR - orbSize) / 2
      : slotTop(height) + (SLOT - orbSize) / 2,
  );
  const bodyHeight = useTransform(surfaceHeight, (height) => Math.max(0, height - BAR));
  const previousMode=useRef(mode);
  useLayoutEffect(()=>{
    const wasOpen=previousMode.current==="open";
    previousMode.current=mode;
    const element=widget.current;
    if(!element||!panelOpen||wasOpen||reduced||resizing||dragging)return;
    // Commit the final layout once. Chromium can reveal it on the compositor while
    // React activates the conversation, without resizing text and glass every frame.
    const oldWidth=surfaceWidth.get(),oldHeight=surfaceHeight.get();
    const oldCenterX=widgetLeft.get()+oldWidth/2;
    const oldCenterY=translatedY.get()+slotTop(oldHeight)+32;
    const w=layout.width,h=layout.height, bottom=actualEdge==="bottom";
    const finalX=verticalDock?anchor.x:side==="left"?anchor.x-32+w/2:anchor.x+32-w/2;
    const finalY=verticalDock?anchor.y:layout.y+32;
    const insetX=Math.max(0,(w-oldWidth)/2),insetY=Math.max(0,h-oldHeight);
    const start={translate:(oldCenterX-finalX)+"px "+(oldCenterY-finalY)+"px",
      clipPath:`inset(${bottom?insetY:0}px ${insetX}px ${bottom?0:insetY}px ${insetX}px round 24px)`};
    const reveal=element.animate([start,{translate:"0px 0px",clipPath:"inset(0px 0px 0px 0px round 18px)"}],
      {duration:360,easing:"cubic-bezier(.18,.84,.24,1)"});
    return ()=>reveal.cancel();
  },[mode,panelOpen,reduced,resizing,dragging,actualEdge,verticalDock,side,anchor.x,anchor.y,layout.width,layout.height,layout.y,
    surfaceWidth,surfaceHeight,widgetLeft,translatedY]);
  useLayoutEffect(() => {
    const transition = reduced || resizing || panelOpen ? { duration: 0 } : spring;
    const position = animateValue(surfaceY, layout.y, transition);
    return () => position.stop();
  }, [layout.y, panelOpen, reduced, resizing, surfaceY]);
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
  const menuWidth = Math.min(236, viewport.width - 16);
  const menuHeight = modeSaveError ? 296 : 260;
  const menuX = clamp(
    layout.width - menuWidth - 8,
    8 - layout.x,
    viewport.width - menuWidth - 8 - layout.x,
  );
  const menuTop = useTransform(() => {
    const headerY = translatedY.get() + barTop.get();
    const below = headerY + BAR + 6;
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
  // Voice has no room in the mini bar: the widget opens and its body becomes the voice stage.
  const voiceFromBar = () => {
    openChat();
    chat.dispatch({ type: "voice", active: true });
    if (!chat.busy) chat.dispatch({ type: "capture", input: "voice" });
  };
  // The bar of a call in the mini bar opens the widget on Chat, where the call has its voice screen.
  const openVoice = () => {
    select("chat");
    openChat();
  };
  const dockTo = (value: Edge) => {
    if (window.jarvisWindow) window.jarvisWindow.dockTo?.(value);
    else {
      setEdge(value);
      setRatio(0.5);
    }
  };
  const today = localDate();
  const dueToday = library.tasks.items.filter((task) => !task.done && task.due === today).length;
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
  const dragStart = (event: React.PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    orbPressOpen.current = stateRef.current.mode !== "open";
    drag.current = { x: event.clientX, y: event.clientY, moved: false };
    suppressClick.current = false;
    event.currentTarget.setPointerCapture(event.pointerId);
    window.jarvisWindow?.beginDrag();
  };
  const dragMove = (event: React.PointerEvent<HTMLElement>) => {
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
  const dragEnd = (event: React.PointerEvent<HTMLElement>) => {
    suppressClick.current = drag.current?.moved ?? false;
    drag.current = null;
    setDragging(false);
    window.jarvisWindow?.endDrag();
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
  };
  // The empty part of the open widget's top bar moves the widget as the orb does. It has no click of its own to guard.
  const barDragEnd = (event: React.PointerEvent<HTMLElement>) => {
    dragEnd(event);
    suppressClick.current = false;
    orbPressOpen.current = null;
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
  const FoldIcon = foldIcons[actualEdge];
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
  const workspace = useWorkspaceDisplay(account, fullApp ? desktopPage ?? section : "widget", openDestination, chat.state.voice,
    () => library.saving || !!document.querySelector("[data-layout-draft=true], .jv-setrow.is-dirty") || [library.notes, library.tasks].some(({draft,anchor,edits},index) =>
      !!draft && !!document.querySelector(index===0?".jv-note-sheet":".jv-tasks-page .jv-lib-detail") &&
      (!anchor || edits.has(draft.id) || Object.entries(draft).some(([key,value])=>Reflect.get(anchor,key)!==value))), !!reduced);
  const attention = useActivity(account, workspace.focus, item=>{
    const {draft,anchor}=library.tasks;
    if(library.saving||draft&&(!anchor||JSON.stringify(anchor)!==JSON.stringify(draft)))return false;
    const scope=item.suggestionScope==="work"?"Work":"Personal";
    library.setScope(scope);
    const {due,time}=suggestionDeadline(item.dueAt);
    library.suggestTask(item.title,due,scope,time);
    openDestination("tasks");
    return true;
  },()=>openDestination("factory"),()=>{if(fullApp)openDestination("chat");else openChat();});
  // One owner across page changes, Voice and the widget. A composer can remount during a call.
  useFailureNotice("chat", chat.error, chat.retrySync);
  useFailureNotice("attachments", chat.attachments.error);
  const panelTabs = usePanelTabs(workspace, account);
  useNoteRecents(workspace.control, library, openDestination);
  useScreenControls(workspace.control, account, fullApp ? desktopPage ?? section : "widget");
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
  const latestReply=useRef({account,owner:chat.state.owner,messages:chat.state.messages,open:openDestination});
  latestReply.current={account,owner:chat.state.owner,messages:chat.state.messages,open:openDestination};
  // A toast outlives the render that created it, so read the current state on click. Only target a reply that is still shown.
  function openReply(id:string,toastAccount:string){
    const now=latestReply.current;
    const action=replyToastAction({toastAccount,account:now.account,owner:now.owner,messages:now.messages,id});
    if(!action)return;
    now.open("chat");
    setReplyTarget(action.target);
  }
  const seenActivity=useRef<string|null>(null);
  useEffect(()=>{window.jarvisWindow?.backgroundAlerts?.(!!account&&device.notifications);},[account,device.notifications]);
  const approval=attention.pending.at(-1);
  useEffect(()=>{
    const api=window.jarvisWindow;
    if(!api||!account||chat.state.owner!==account)return;
    let delivered=false;
    for(const message of chat.state.messages){
      if(message.role!=="assistant"||message.historical!==false||deliveredReplies.current.has(message.id))continue;
      deliveredReplies.current.add(message.id);
      delivered=true;
      if(fullApp&&document.hasFocus()&&!document.querySelector(".jv-chatscroll, .jv-ic-compact"))notifyReply("New reply in Chat",{source:"reply",open:()=>openReply(message.id,account)});
      api.notify("reply",message.id,!fullApp&&mode!=="open");
    }
    if(delivered&&fullApp)chat.dispatch({type:"dismiss-reply",request:chat.state.request});
  },[chat.state.messages,chat.state.owner,account,fullApp,mode]);
  useEffect(()=>{
    if(account&&device.notifications&&approval)window.jarvisWindow?.notify("approval",approval.id,false,device.approvalButtons?approval.summary:undefined);
    return ()=>window.jarvisWindow?.notify("approval");
  },[approval?.id,approval?.summary,device.notifications,device.approvalButtons,account]);
  useEffect(()=>{seenActivity.current=null;},[account,device.notifications]);
  useEffect(()=>{
    if(!account||!device.notifications||!attention.data)return;
    const previous=seenActivity.current;
    const newest=attention.data.items.reduce((max,item)=>
      /^[1-9]\d{0,18}$/.test(item.id)&&BigInt(item.id)>BigInt(max)?item.id:max,previous??"0");
    seenActivity.current=newest;
    if(previous!==null&&previous!==newest)window.jarvisWindow?.notify("activity",newest);
  },[account,device.notifications,attention.data]);
  const latestActivity=useRef(attention);
  latestActivity.current=attention;
  useEffect(()=>window.jarvisWindow?.onNotificationOpen(({kind,id,decision,summary})=>{
    if(!account)return;
    if(kind==="approval"&&decision&&device.notifications&&device.approvalButtons&&
      (decision==="approve"||decision==="reject")&&latestActivity.current.pending.some(c=>c.id===id&&summary===c.summary&&Date.parse(c.expiresAt)>Date.now())){
      void latestActivity.current.decide(id,decision);return;
    }
    if(kind==="activity"||kind==="reminder"){
      if(!fullApp)openChat();
      attention.setTarget(kind+":"+id);return;
    }
    if(fullApp)openDestination("chat");else openChat();
    if(kind==="approval")attention.setTarget(id);
    else setReplyTarget(id);
  }),[account,fullApp,section,device.notifications,device.approvalButtons]);
  function renderSection(full: boolean) {
    if(native && !appearance.account) return <AccountAccess controller={appearance}/>;
    if (section === "notes") return <NotesView library={library} full={full} />;
    if (section === "tasks")
      return (
        <TasksView
          full={full}
          library={library}
          groceries={groceries}
          showSource={(id) => {
            library.openSource(id);
            select("notes");
          }}
        />
      );
    return <ChatView replyTarget={replyTarget} clearTarget={setReplyTarget} jump={setReplyTarget} account={account} openResult={workspace.openView}
      openReminder={id=>attention.setTarget("reminder:"+id)}
      onNote={(path,directory)=>{library.setFolder(directory);void library.notes.open(path);select("notes");}}
      onExpand={full?undefined:()=>void changeWindowMode(true)}
      panelTabs={full?panelTabs:undefined}
      workspace={full?workspace:undefined}
      chat={chat} reduced={reduced} backgroundMotion={appearance.profile?.effective["background-motion"] !== false} full={full} />;
  }
  return (
    <ControlScope.Provider value={workspace.control}>
    <EventDraft owner={account}>
    <MapDrafts owner={appearance.account?.name??null}>
    <VisualShareProvider chat={chat}>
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
              className={"widget jv jv-wg" + (dragging ? " is-dragging" : "")}
              data-mode={mode}
              data-display-mode={state.displayMode}
              data-edge={actualEdge}
              data-side={side}
              data-vertical={verticalDock}
              data-compact={rowWidth < (panelOpen ? 400 : 340)}
              data-panel-open={panelOpen}
              data-resizing={resizing}
              data-more={state.more && mode !== "rest"}
              data-warm={chat.busy || attention.pending.length > 0}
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
                y: translatedY,
              }}
              onPointerEnter={() => window.jarvisWindow?.setInteractive(true)}
              onFocusCapture={() => window.jarvisWindow?.setInteractive(true)}
            >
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
                data-interactive
                aria-label={mode === "open" ? "Close Jarvis" : "Open Chat"}
                aria-description={attention.pending.length > 0 ? attention.pending.length + (attention.pending.length === 1 ? " request needs you" : " requests need you") : undefined}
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
                <WidgetMark
                  still={reduced || (appearance.profile?.effective["background-motion"] === false && chat.orbState === "idle")}
                  activity={chat.orbState}
                />
                {attention.pending.length > 0 && mode !== "open" && <span className="jv-wg__n" aria-hidden="true">{attention.pending.length}</span>}
              </motion.button>
              <div className="jv-wg__surface">
                <motion.div
                  ref={nav}
                  className={panelOpen ? "jv-wg__head" : "jv-wbar"}
                  data-interactive
                  role="toolbar"
                  aria-label="Widget controls"
                  aria-hidden={mode === "rest"}
                  inert={mode === "rest"}
                  style={{ top: barTop }}
                  onKeyDown={(event) => {
                    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                    const items = Array.from(nav.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
                    const index = items.indexOf(document.activeElement as HTMLButtonElement);
                    // The arrow keys belong to the ask field while the caret is in it.
                    if (index < 0) return;
                    event.preventDefault();
                    const next =
                      event.key === "Home"
                        ? 0
                        : event.key === "End"
                          ? items.length - 1
                          : (index + (event.key === "ArrowRight" ? 1 : -1) + items.length) % items.length;
                    items[next]?.focus();
                  }}
                >
                  <span className="jv-wg__orbroom" aria-hidden="true" />
                  {panelOpen ? <>
                    <div className="jv-wg__tabs" role="tablist" aria-label="Jarvis views">
                      {sections.map(({ id, label, Icon }) => (
                        <button
                          key={id}
                          type="button"
                          role="tab"
                          id={"tab-" + id}
                          aria-label={label}
                          title={id === "tasks" && dueToday ? dueToday + " due today" : label}
                          aria-controls={"panel-" + id}
                          aria-selected={state.section === id}
                          className="jv-wg__tab"
                          onClick={() => select(id)}
                        >
                          <Icon size={16} aria-hidden="true" />
                          <span className="jv-wg__tabname">{label}</span>
                          {id === "tasks" && dueToday > 0 && <em>{dueToday}</em>}
                        </button>
                      ))}
                    </div>
                    <span
                      className="jv-wg__grab"
                      onPointerDown={dragStart}
                      onPointerMove={dragMove}
                      onPointerUp={barDragEnd}
                      onPointerCancel={barDragEnd}
                    />
                  </> : native && !appearance.account ? (
                    <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost jv-grow" onClick={openChat}>Sign in to ask Jarvis</button>
                  ) : (
                    <ChatComposer bar chat={chat} reduced={reduced} full={false} composer={barField} onVoice={voiceFromBar} onOpenVoice={openVoice} />
                  )}
                  {!panelOpen && <>
                    <u aria-hidden="true" />
                    <button type="button" className="jv-icon-btn" aria-label="Notes" title="Notes" onClick={() => select("notes")}><Book size={17} aria-hidden="true" /></button>
                    <button type="button" className={"jv-icon-btn" + (dueToday ? " is-n" : "")} aria-label="Tasks" title={dueToday ? "Tasks · " + dueToday + " due today" : "Tasks"} onClick={() => select("tasks")}><CheckCircle size={17} aria-hidden="true" /></button>
                  </>}
                  <button
                    type="button"
                    className={"jv-icon-btn jv-wg__more" + (state.more ? " is-on" : "")}
                    aria-label="More options"
                    title="More"
                    aria-expanded={state.more}
                    aria-haspopup="menu"
                    onClick={() => dispatch({ type: "more" })}
                  >
                    <DotsThree size={18} weight="bold" aria-hidden="true" />
                  </button>
                  {panelOpen && <>
                    <button type="button" className="jv-icon-btn" aria-label="Expand to full app" title="Open in Jarvis" onClick={() => void changeWindowMode(true)}>
                      <ArrowSquareOut size={16} aria-hidden="true" />
                    </button>
                    <button type="button" className="jv-icon-btn" aria-label="Return to orb or mini bar" title="Fold to the edge" onClick={minimizeChat}>
                      <FoldIcon size={16} aria-hidden="true" />
                    </button>
                  </>}
                </motion.div>
                <motion.div
                  className="jv-wg__body"
                  data-interactive
                  style={{ top: actualEdge === "bottom" ? 0 : BAR, height: bodyHeight }}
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
                        className="panel-shell jv-wg__panel"
                        style={{width:layout.width,height:Math.max(0,layout.height-BAR),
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
                          {/* Notes and Tasks have no voice screen: a running call keeps its bar under them, as in the desktop window. */}
                          {desktopCallBar({voice:chat.state.voice,page:state.section,beside:false})&&<DesktopCallBar chat={chat} onOpen={openVoice}/>}
                        </>
                      </motion.section>
                    </AnimatePresence>
                  </ActivityBoundary>
                </motion.div>
              </div>
              <AnimatePresence>
                {state.more && mode !== "rest" && (
                  <motion.div
                    ref={settingsMenu}
                    className="jv-float jv-menu jv-wmenu"
                    role="menu"
                    aria-label="Widget options"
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
                      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
                      event.preventDefault();
                      const items = Array.from(settingsMenu.current?.querySelectorAll<HTMLButtonElement>("button") ?? []);
                      const current = items.indexOf(document.activeElement as HTMLButtonElement);
                      const next =
                        event.key === "Home"
                          ? 0
                          : event.key === "End"
                            ? items.length - 1
                            : (current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
                      items[next]?.focus();
                    }}
                  >
                    <div className="jv-menu-head">When folded</div>
                    {displayModes.map(({ id, label, Icon }) => (
                      <button
                        type="button"
                        className="jv-menu-row"
                        role="menuitemradio"
                        aria-checked={state.displayMode === id}
                        onClick={() => setDisplayMode(id)}
                        key={id}
                      >
                        <Icon size={16} aria-hidden="true" />
                        <span className="jv-grow">{label}</span>
                        {state.displayMode === id && <Check size={14} weight="bold" aria-hidden="true" />}
                      </button>
                    ))}
                    {modeSaveError && (
                      <p className="jv-wmenu__note" role="status">
                        Mode applies until the app closes.
                      </p>
                    )}
                    <hr />
                    <div className="jv-menu-head" id="widget-dock-to">Dock to</div>
                    <div className="jv-wdock" role="group" aria-labelledby="widget-dock-to">
                      {dockOrder.map((value) => (
                        <button
                          type="button"
                          key={value}
                          data-to={value}
                          aria-label={"Dock to the " + value + " edge"}
                          title={value[0].toUpperCase() + value.slice(1)}
                          aria-pressed={actualEdge === value}
                          onClick={() => dockTo(value)}
                        >
                          <i />
                        </button>
                      ))}
                    </div>
                    <hr />
                    <button type="button" className="jv-menu-row" role="menuitem" onClick={() => { dispatch({ type: "more" }); void changeWindowMode(true); }}>
                      <ArrowSquareOut size={16} aria-hidden="true" />Open in Jarvis
                    </button>
                    <button type="button" className="jv-menu-row" role="menuitem" onClick={() => { dispatch({ type: "more" }); openDestination("settings"); }}>
                      <GearSix size={16} aria-hidden="true" />Settings
                    </button>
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
                  bar={mode === "hover"}
                  onOpen={id=>{setReplyTarget(id??null);openChat();}}
                />
              )}
            </AnimatePresence>
          </>
        )}
        {fullApp && (
          <FullChatApp
            discussAlert={id=>{
              const now=latestReply.current;
              if(!account||now.account!==account)return;
              const target=id?replyToastAction({toastAccount:account,account:now.account,owner:now.owner,messages:now.messages,id})?.target:null;
              now.open("chat");
              setReplyTarget(target??null);
              if(id&&!target)notifyReply("Alert selected for Chat and Voice. The original is outside loaded history.");
            }}
            appearance={appearance}
            chat={chat}
            library={library}
            groceries={groceries}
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
        {!fullApp && <Feedback feed={attention} alerts={{...attention.alerts, popups:attention.alerts.popups.filter(p=>p.tag==="chat"||p.tag==="attachments"||p.tag==="visual-share")}} key={account} library={library}/>}
        {library.error && <div className="jv window-error" role="alert"><WarningCircle size={16} aria-hidden="true" /><span>{library.error}</span><button type="button" className="jv-btn jv-btn--sm" onClick={library.refresh}>Refresh library</button></div>}
        {windowError && (
          <div className="jv window-error" role="alert">
            <WarningCircle size={16} aria-hidden="true" /><span>{windowError}</span>
            <button type="button" className="jv-icon-btn jv-icon-btn--sm" onClick={() => setWindowError("")} aria-label="Dismiss window error"><X size={16} /></button>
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
    </VisualShareProvider>
    </MapDrafts>
    </EventDraft>
    </ControlScope.Provider>
  );
}
