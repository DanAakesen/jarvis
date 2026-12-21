import { useEffect, useRef, useState, type ComponentType, type CSSProperties, type ReactNode, type RefObject } from "react";
import { ArrowUp, Microphone, Plus, Stop, StopCircle, X } from "@phosphor-icons/react";
import { edge, measure, rest, step, still } from "./composer-lights.mjs";
import { Button } from "../design/Buttons";

type Props = {
  id: string;
  field: RefObject<HTMLTextAreaElement | null>; bind: (element: HTMLTextAreaElement | null) => void;
  text: string; busy: boolean; live: boolean; dictating: boolean;
  /** During Ask Jarvis dictation the trailing button is Send: it finishes the dictation and sends the final text. */
  dictationSend?: boolean; slot: "stop" | "send" | "voice"; sendLabel: string;
  more: boolean; setMore: (open: boolean) => void; plus: RefObject<HTMLButtonElement | null>; menu: RefObject<HTMLDivElement | null>;
  menuItems: { label: string; Icon: ComponentType<{ size?: number }> }[]; choose: (label: string) => void; menuDisabled: boolean;
  send: () => void; stop: () => void; voice: () => void; toggleDictation: () => void; cancelDictation: () => void;
  draft: (text: string) => void; paste: (files: File[]) => void; reduced: boolean;
  /** The one-line reason Voice cannot take a typed message right now; the Send button is disabled while it is set. */
  sendBlocked?: string;
  inlineVoice?: ReactNode; voiceActive?: boolean; voiceBand?: ReactNode; placeholder?: string; children: ReactNode;
  /** The explicit Live start of the private preview. Given only where Live exists; it is offered beside Voice, never instead of it, and starts nothing by itself. */
  liveStart?: () => void;
};

// One light is six stacked dashes, long and faint to short and solid, so it fades out along the edge.
const light = [[1, .12], [.8, .16], [.6, .22], [.42, .32], [.26, .5], [.1, 1]];
const core = [[2, .3], [1, .6], [0, 1]];
// The waveform as five bars, so each can move: x, y, height, the scale it breathes to, seconds, delay.
const bars = [[40, 88, 80, 1.45, 2.3, -.4], [80, 24, 208, .62, 2.9, -1.6], [120, 56, 144, .7, 2.1, -.9], [160, 88, 80, 1.6, 2.6, -2.2], [200, 72, 112, .68, 3.2, -.2]];
const ease = "cubic-bezier(.2,.6,.3,1)";

/** The composer's voice mark: five bars that breathe at their own pace. The trailing button and the bar of a minimised
 *  call draw the same mark, so the two read as one control. */
export function WaveMark() {
  return <svg className="i-voice" width={16} height={16} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true" focusable="false">
    {bars.map(([x, y, height, to, seconds, delay]) => <rect key={x} x={x} y={y} width={16} height={height} rx={8} style={{ "--m": to, "--t": seconds + "s", "--dl": delay + "s" } as CSSProperties} />)}</svg>;
}

/** The trailing button of every composer (the dock and the widget's mini bar). Always an outlined ring, never filled:
 *  the accent for Voice and Send, the fixed stop red for Stop. The three icons share one cell. */
export function ComposerGo({ slot, label, title, disabled, onClick }: { slot: "stop" | "send" | "voice"; label: string; title: string; disabled?: boolean; onClick?: () => void }) {
  return <button type={slot === "send" ? "submit" : "button"} className="jv-icon-btn jv-dock__go" data-slot={slot} aria-label={label} title={title} disabled={disabled} onClick={onClick}>
    <span className="jv-dock__ic" aria-hidden="true"><WaveMark /><ArrowUp className="i-send" size={15} weight="bold" /><Stop className="i-stop" size={10} weight="fill" /></span></button>;
}

function Trace({ glow }: { glow?: boolean }) {
  const dashes = (list: number[][], name: string) => list.map(([k, op]) => <rect key={k} pathLength={100} style={{ [name]: k, "--op": op } as CSSProperties} />);
  return <svg className={"jv-dock__trace" + (glow ? " is-glow" : "")} focusable="false">
    <g className="jv-dock__la">{dashes(light, "--k")}</g><g className="jv-dock__lb">{dashes(light, "--k")}</g><g className="jv-dock__lm">{dashes(core, "--x")}</g>
  </svg>;
}

/** The floating composer of the Jarvis design system: plus, the text, dictation and one trailing button, in one row.
 *  ChatComposer owns the behaviour; this is the layout and the two lights on the edge, in the accent and the second
 *  accent of the theme. Idle they travel the whole edge; with the field in use they sit at the caret, answer each key
 *  and run back to the left with a new line; while Jarvis works they lap the edge as one band that splits and rejoins. */
export function ComposerDock(p: Props) {
  const form = useRef<HTMLFormElement>(null), fx = useRef<HTMLSpanElement>(null), ripples = useRef<HTMLSpanElement>(null);
  const [focused, setFocused] = useState(false), [sending, setSending] = useState(false);
  const has = !!p.text.trim();
  // What the frame loop reads. It is written while rendering so the loop never restarts.
  const now = useRef({ mode: "idle" as "idle" | "caret" | "working", reduced: p.reduced, focused, busy: p.busy });
  now.current = { mode: p.busy ? "working" : has || focused ? "caret" : "idle", reduced: p.reduced, focused, busy: p.busy };
  const lights = useRef({ e: rest(), geo: measure(0, 0, 0), width: 0, x: 48, line: 0, tempo: 0, last: 0, motion: 1, text: p.text });

  function paint(d: ReturnType<typeof step>) {
    const style = fx.current?.style;
    if (!style) return;
    style.setProperty("--pa", d.pa.toFixed(3)); style.setProperty("--pb", d.pb.toFixed(3)); style.setProperty("--la", d.la.toFixed(2)); style.setProperty("--lb", d.lb.toFixed(2));
    style.setProperty("--pm", d.pm.toFixed(3)); style.setProperty("--lm", d.lm.toFixed(2)); style.setProperty("--om", d.om.toFixed(2)); style.setProperty("--o", d.o.toFixed(3));
  }
  const moving = () => !now.current.reduced && document.documentElement.dataset.motion !== "reduced" && !matchMedia("(prefers-reduced-motion: reduce)").matches;
  const rests = () => { const l = lights.current; paint(still(l.e, now.current.mode, l.geo, l.width, l.x)); };
  /** A short line of light that runs along the top or bottom edge and fades. */
  function ripple(side: "b" | "t", from: number, by: number, ms: number, delay = 0, wide = false) {
    const host = ripples.current;
    if (!host) return;
    const el = document.createElement("i");
    el.className = "jv-dock__rp is-" + side + (wide ? " is-wide" : "");
    el.style.left = from + "px";
    host.appendChild(el);
    const run = el.animate([{ transform: "translateX(0)", opacity: 0 }, { opacity: .95, offset: .15 }, { transform: "translateX(" + by + "px)", opacity: 0 }], { duration: ms * lights.current.motion, delay, easing: ease });
    run.onfinish = run.oncancel = () => el.remove();
  }

  // The edge is measured again whenever the composer changes size, such as when the text takes another line.
  useEffect(() => {
    const host = form.current;
    if (!host) return;
    const read = () => {
      const l = lights.current, style = getComputedStyle(host);
      l.width = host.offsetWidth;
      l.geo = measure(host.offsetWidth, host.offsetHeight, parseFloat(style.borderTopLeftRadius) || 12);
      l.motion = Math.max(.05, parseFloat(style.getPropertyValue("--jv-motion")) || 1);
      if (!moving()) rests();
    };
    read();
    const watch = new ResizeObserver(read);
    watch.observe(host);
    return () => watch.disconnect();
  }, []);

  // The lights move in one frame loop, which rests while the window is hidden or the composer is not shown.
  useEffect(() => {
    let frame = 0, last = performance.now();
    const tick = (time: number) => {
      frame = requestAnimationFrame(tick);
      const dt = Math.min(.05, (time - last) / 1000), l = lights.current;
      last = time;
      if (dt <= 0 || document.hidden || !form.current?.offsetParent || !moving()) return;
      l.tempo = Math.max(0, l.tempo - dt / 3);
      paint(step(l.e, now.current.mode, edge(l.geo, l.x), l.tempo, dt, l.motion));
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, []);

  /** Where the caret is: its horizontal place on the composer and its line, counting lines that wrapped. */
  function place() {
    const field = p.field.current, host = form.current, l = lights.current;
    if (!field || !host) return;
    const style = getComputedStyle(field), mirror = document.createElement("div"), mark = document.createElement("span");
    mirror.style.cssText = "position:fixed;left:0;top:0;visibility:hidden;pointer-events:none;white-space:pre-wrap;overflow-wrap:break-word;box-sizing:border-box";
    mirror.style.font = style.font; mirror.style.lineHeight = style.lineHeight; mirror.style.padding = style.padding; mirror.style.width = field.clientWidth + "px";
    mirror.textContent = field.value.slice(0, field.selectionStart ?? field.value.length);
    mark.textContent = "​";
    mirror.appendChild(mark);
    host.appendChild(mirror);
    const x = Math.max(14, Math.min(host.clientWidth - 14, field.offsetLeft + Math.min(mark.offsetLeft, field.clientWidth - 4) + 1));
    const line = Math.round((mark.offsetTop - parseFloat(style.paddingTop)) / (parseFloat(style.lineHeight) || 20));
    mirror.remove();
    // A new line: the caret is the target of the lights, so they go back to the left by themselves; a ripple runs back with them.
    if (line > l.line && x < l.x - 24 && now.current.focused && !now.current.busy && moving()) { ripple("b", l.x, x - l.x, 460, 0, true); ripple("t", l.x, x - l.x, 460, 40, true); }
    l.x = x; l.line = line;
    if (!moving()) rests();
  }

  useEffect(() => {
    const field = p.field.current, l = lights.current;
    if (field) { field.style.height = "auto"; field.style.height = Math.min(field.scrollHeight, 132) + "px"; }
    const typed = p.text !== l.text && p.text.length > 0 && now.current.focused;
    l.text = p.text;
    place();
    if (!typed || !moving()) return;
    // A key raises the rhythm, which widens the lights, and sends four ripples out from the caret.
    const time = performance.now(), gap = time - l.last;
    l.last = time;
    l.tempo = Math.min(1, l.tempo + (gap < 200 ? .13 : gap < 500 ? .08 : .04));
    const reach = 46 + l.tempo * 90;
    ripple("b", l.x, -reach, 520); ripple("b", l.x, reach, 520); ripple("t", l.x, -reach * .8, 520); ripple("t", l.x, reach * .8, 520);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.text, p.field]);
  useEffect(() => { if (!moving()) rests(); });

  // The send moment: ripples run along both edges into the button and its ring gives one pulse.
  const wasBusy = useRef(p.busy);
  useEffect(() => {
    const started = p.busy && !wasBusy.current;
    wasBusy.current = p.busy;
    if (!started) return;
    setSending(true);
    const done = setTimeout(() => setSending(false), 700);
    if (moving()) for (let i = 0; i < 5; i++) { ripple("b", 0, lights.current.width, 480, i * 45); ripple("t", 0, lights.current.width, 480, i * 45 + 20); }
    return () => clearTimeout(done);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.busy]);

  const label = p.slot === "stop" ? "Stop reply" : p.slot === "send" ? p.sendLabel : "Voice";
  return <form ref={form} aria-label="Chat with Jarvis" data-busy={p.busy}
    className={"jv-float jv-dock" + (focused ? " is-focus" : "") + (p.busy ? " is-busy" : "") + (p.more ? " is-open" : "") + (has ? " has-text" : "") + (sending ? " is-sending" : "")}
    onFocus={() => setFocused(true)} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}
    onSubmit={event => { event.preventDefault(); p.send(); }}
    onKeyDown={event => { if (event.key === "Escape" && p.more) { event.preventDefault(); event.stopPropagation(); p.setMore(false); p.plus.current?.focus(); } }}>
    <span ref={fx} className="jv-dock__fx" aria-hidden="true"><Trace glow /><Trace /><span ref={ripples} className="jv-dock__rps" /></span>
    {p.voiceBand}
    <div className="jv-dock__extras">{p.children}</div>
    {p.more && <div ref={p.menu} className="jv-float jv-menu jv-dock__menu" role="menu" aria-label="Add to conversation" tabIndex={-1}>
      {p.menuItems.map(({ label, Icon }) => <button type="button" key={label} className="jv-menu-row" role="menuitem" disabled={p.menuDisabled} onClick={() => p.choose(label)}><Icon size={16} />{label}</button>)}
    </div>}
    <div className="jv-dock__row">
      <button ref={p.plus} type="button" className="jv-icon-btn jv-dock__plus" aria-label="Add to conversation" aria-haspopup="menu" aria-expanded={p.more}
        disabled={p.busy || p.dictating} onClick={() => p.setMore(!p.more)}><Plus size={18} aria-hidden="true" /></button>
      <label className="jv-sr" htmlFor={p.id}>Ask Jarvis</label>
      <textarea id={p.id} ref={p.bind} rows={1} value={p.text} maxLength={p.live ? 20000 : 4000} readOnly={p.dictating}
        placeholder={p.dictating ? "Listening…" : p.placeholder ?? (p.busy && p.live ? "A reply is running" : "Ask Jarvis")}
        onPaste={event => { const files = Array.from(event.clipboardData.files); if (files.length) { event.preventDefault(); p.paste(files); } }}
        onChange={event => p.draft(event.target.value)} onKeyUp={place} onClick={place} onSelect={place}
        onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); p.send(); } }} />
      {p.dictating && <button type="button" className="jv-icon-btn" aria-label="Cancel dictation" title="Cancel dictation" onClick={p.cancelDictation}><X size={16} aria-hidden="true" /></button>}
      {!p.inlineVoice && !p.voiceActive && <button type="button" className={"jv-icon-btn" + (p.dictating ? " is-on" : "")} aria-pressed={p.dictating} disabled={p.busy}
        aria-label={p.dictating ? "Use dictation text" : p.live ? "Start dictation" : "Start dictation preview"}
        title={p.busy ? "Stop the reply before dictating" : p.dictating ? "Stop dictation and review the text" : "Dictate a message"} onClick={p.toggleDictation}>
        {p.dictating ? <StopCircle size={18} aria-hidden="true" /> : <Microphone size={18} aria-hidden="true" />}</button>}
      {p.liveStart && !p.inlineVoice && !p.voiceActive && !p.dictating && p.slot === "voice" && <Button variant="quiet" className="jv-dock__live" aria-label="Start a Live call"
        title="Live call (private preview). Voice stays the standard call." onClick={p.liveStart}>Live</Button>}
      {((!p.inlineVoice && !p.voiceActive) || p.slot !== "voice") && <ComposerGo slot={p.slot} label={label} title={p.slot === "voice" ? (p.live ? "Start voice" : "Start voice preview") : p.slot === "send" && p.sendBlocked ? label + ": " + p.sendBlocked : p.dictationSend ? "Finish dictation and send" : label}
        disabled={(p.dictating && p.slot !== "stop" && !p.dictationSend) || (p.slot === "send" && !!p.sendBlocked)} onClick={p.slot === "stop" ? p.stop : p.slot === "voice" ? p.voice : undefined} />}
      {p.inlineVoice && <div className="jv-ic-voice-controls">{p.inlineVoice}</div>}
    </div>
  </form>;
}
