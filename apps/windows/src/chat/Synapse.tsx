// The parts of the Synapse chat that sit around the conversation: the sources on the left, the two dividers and the orb.
import { useEffect, useLayoutEffect, useRef, useState, type ComponentType, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from "react";
import { Brain, CalendarBlank, Camera, CheckSquare, EnvelopeSimple, GithubLogo, Globe, Heartbeat, Microphone, Monitor, NoteBlank } from "@phosphor-icons/react";
import { JarvisOrb } from "../orb/JarvisOrb";
import { useVisualFeed } from "./useVisualFeed";
import type { PreviewChat } from "./usePreviewChat";
import { SOURCES, columnWidths, readShares, resizedShares, senseStatus, sourceUse, stepNote, widthRange, writeShares, type Columns, type Shares, type Side, type SourceKey, type Step } from "./synapse-model";

export type SynapseLayout = {
  width: number;
  height: number;
  columns: Columns;
  resize: (side: Side, width: number) => void;
  reset: (side: Side) => void;
};

/** The frame's size and the column widths that follow from it and from where Dan left the dividers. */
export function useSynapseLayout(root: RefObject<HTMLElement | null>, active: boolean): SynapseLayout {
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [shares, setShares] = useState<Shares>(() => readShares());
  useLayoutEffect(() => {
    const element = root.current;
    if (!active || !element) return;
    const measure = () => setSize(current => {
      const width = element.clientWidth, height = element.clientHeight;
      return current.width === width && current.height === height ? current : { width, height };
    });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [root, active]);
  const total = size.width || window.innerWidth;
  const change = (next: (current: Shares) => Shares) => setShares(current => { const value = next(current); writeShares(value); return value; });
  return {
    width: total,
    height: size.height || window.innerHeight,
    columns: columnWidths(total, shares),
    resize: (side, width) => change(current => resizedShares(current, side, width, total, columnWidths(total, current))),
    reset: side => change(current => { const { [side]: _, ...rest } = current; return rest; }),
  };
}

const ICONS: Record<SourceKey, ComponentType<{ size?: number; "aria-hidden"?: boolean }>> = {
  calendar: CalendarBlank, mail: EnvelopeSimple, notes: NoteBlank, memory: Brain, tasks: CheckSquare, health: Heartbeat,
  github: GithubLogo, web: Globe, camera: Camera, screen: Monitor, voice: Microphone,
};

type Row = { key: SourceKey; name: string; status: string; on: boolean; running: boolean; flow?: "live" | "per" | "voice"; body?: ReactNode; signature: string };

/** A row opens only when something really used it: a tool call, a shared picture or a call. */
export function SynapseSources({ chat, steps, drawer }: { chat: PreviewChat; steps: readonly Step[]; drawer?: boolean }) {
  const { feed, sent } = useVisualFeed();
  const { state } = chat;
  const used = sourceUse(steps, chat.items);
  const picture = feed?.kind === "camera" ? "camera" : feed ? "screen" : null;
  const flags = { inCall: state.voice, liveCall: !!state.liveCall, shared: sent === "Shared live with Jarvis" };
  const rows: Row[] = SOURCES.map(({ key, name }) => {
    if (key === "camera" || key === "screen") {
      const on = picture === key, status = senseStatus(on, flags);
      return { key, name, status, on, running: on && status === "Live", flow: on ? status === "Live" ? "live" : "per" : undefined,
        body: on && feed ? <><p>{feed.label}</p><p>{sent}</p></> : undefined, signature: on ? feed!.label + sent : "" };
    }
    if (key === "voice") {
      const status = chat.voiceStarting ? "Connecting" : !state.voice ? "Off" : state.muted ? "Muted" : "Live";
      return { key, name, status, on: state.voice, running: state.voice && status === "Live", flow: state.voice ? "voice" : undefined,
        body: state.voice && chat.status ? <p>{chat.status}</p> : undefined, signature: state.voice ? chat.status : "" };
    }
    const use = used.get(key);
    return { key, name, status: !use ? "" : use.running ? "Working" : stepNote(use) || "Done", on: !!use, running: !!use?.running,
      body: use && <>{use.items.map(item => <p key={item} className="jv-syn-item" title={item}>{item}</p>)}{use.tools.map(tool => <code key={tool}>{tool}</code>)}</>,
      signature: use ? use.tools.join() + use.items.join() : "" };
  });

  // When the open rows do not fit, finished ones fold to their header, from the bottom up.
  const list = useRef<HTMLElement>(null);
  const signature = rows.map(row => row.key + (row.on ? 1 : 0) + (row.running ? 1 : 0) + row.status + row.signature).join("|");
  useLayoutEffect(() => {
    const element = list.current;
    if (!element) return;
    const fit = () => {
      const nodes = [...element.querySelectorAll<HTMLElement>(":scope > [data-syn-row]")];
      for (const node of nodes) delete node.dataset.mini;
      for (let at = nodes.length - 1; at >= 0 && element.scrollHeight > element.clientHeight + 1; at--)
        if (nodes[at].dataset.on === "true" && nodes[at].dataset.run !== "true") nodes[at].dataset.mini = "true";
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(element);
    return () => observer.disconnect();
  }, [signature]);

  return <aside ref={list} className={"jv-syn-mods" + (drawer ? " jv-syn-drawer" : "")} aria-label="Sources">
    {rows.map(row => {
      const Icon = ICONS[row.key];
      return <section key={row.key} className="jv-syn-mod" data-syn-row data-source={row.key} data-on={row.on} data-run={row.running} data-flow={row.flow} aria-label={row.status ? row.name + ", " + row.status : row.name}>
        <header className="jv-syn-mod__head"><Icon size={15} aria-hidden /><b>{row.name}</b><span className="jv-syn-mod__status">{row.status}</span></header>
        {row.on && row.body && <div className="jv-syn-mod__body">{row.body}</div>}
      </section>;
    })}
  </aside>;
}

/** An invisible divider between two columns: drag, the arrow keys, Home and End, and a double click or Enter to reset. */
export function SynapseDivider({ side, layout }: { side: Side; layout: SynapseLayout }) {
  const node = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; value: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const value = side === "left" ? layout.columns.left : layout.columns.right;
  const { min, max } = widthRange(side, layout.width, layout.columns);
  // The line shows itself as the pointer comes near.
  useEffect(() => {
    const element = node.current, parent = element?.parentElement;
    if (!element || !parent) return;
    let shown = "";
    const set = (near: string) => { if (near !== shown) { shown = near; element.style.setProperty("--near", near); } };
    const move = (event: PointerEvent) => {
      const box = element.getBoundingClientRect();
      set(Math.max(0, 1 - Math.abs(event.clientX - box.left - box.width / 2) / 90).toFixed(1));
    };
    const leave = () => set("0");
    parent.addEventListener("pointermove", move);
    parent.addEventListener("pointerleave", leave);
    return () => { parent.removeEventListener("pointermove", move); parent.removeEventListener("pointerleave", leave); };
  }, []);
  const end = () => { drag.current = null; setDragging(false); };
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.focus({ preventScroll: true });
    drag.current = { x: event.clientX, value };
    setDragging(true);
  };
  const onPointerMove = (event: ReactPointerEvent) => {
    if (!drag.current) return;
    const delta = event.clientX - drag.current.x;
    layout.resize(side, drag.current.value + (side === "left" ? delta : -delta));
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const step = (event.shiftKey ? 40 : 10) * (side === "left" ? 1 : -1);
    const next = event.key === "ArrowRight" ? value + step : event.key === "ArrowLeft" ? value - step : event.key === "Home" ? min : event.key === "End" ? max : null;
    if (event.key === "Enter") { event.preventDefault(); layout.reset(side); return; }
    if (next === null) return;
    event.preventDefault();
    layout.resize(side, next);
  };
  return <div ref={node} className="jv-syn-divider" data-side={side} data-dragging={dragging || undefined} role="separator" tabIndex={0}
    aria-orientation="vertical" aria-label={side === "left" ? "Resize Sources" : "Resize Actions"} aria-valuemin={min} aria-valuemax={max} aria-valuenow={value} aria-valuetext={value + " pixels"}
    style={{ left: side === "left" ? value : layout.width - value }}
    onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end}
    onDoubleClick={() => layout.reset(side)} onKeyDown={onKeyDown} />;
}

/** The shipped orb, large, as the way in and out of a call. */
export function SynapseOrb({ chat, still, reading, onToggle }: { chat: PreviewChat; still: boolean; reading: boolean; onToggle: () => void }) {
  const label = chat.state.voice ? "End the call" : "Call Jarvis";
  return <div className="jv-syn-orb" data-activity={chat.orbState} data-voice={chat.state.voice || undefined} data-reading={reading || undefined}>
    <button type="button" className="jv-syn-orb__button" aria-label={label} title={label} disabled={chat.voiceStarting} onClick={onToggle}>
      <span className="jv-syn-orb__box"><JarvisOrb reduced={still} activity={chat.orbState} levels={chat.levels} /></span>
    </button>
  </div>;
}
