import { useEffect, useRef, useState, type ComponentType, type ReactNode, type RefObject } from "react";
import { Microphone, PaperPlaneTilt, Plus, Stop, StopCircle, Waveform, X } from "@phosphor-icons/react";

type Props = {
  field: RefObject<HTMLTextAreaElement | null>; bind: (element: HTMLTextAreaElement | null) => void;
  text: string; busy: boolean; live: boolean; dictating: boolean; slot: "stop" | "send" | "voice"; sendLabel: string;
  more: boolean; setMore: (open: boolean) => void; plus: RefObject<HTMLButtonElement | null>; menu: RefObject<HTMLDivElement | null>;
  menuItems: { label: string; Icon: ComponentType<{ size?: number }> }[]; choose: (label: string) => void; menuDisabled: boolean;
  send: () => void; stop: () => void; voice: () => void; toggleDictation: () => void; cancelDictation: () => void;
  draft: (text: string) => void; paste: (files: File[]) => void; reduced: boolean; children: ReactNode;
};

/** The floating composer of the Jarvis design system: plus, the text, dictation and one trailing button, in one row.
 *  ChatComposer owns the behaviour; this is only the layout and the light that follows the caret. */
export function ComposerDock(p: Props) {
  const form = useRef<HTMLFormElement>(null);
  const [focused, setFocused] = useState(false), [light, setLight] = useState(50);
  // The light sits under the caret while there is text in the focused field.
  useEffect(() => {
    const field = p.field.current, host = form.current;
    if (!focused || !field || !host) return;
    const style = getComputedStyle(field), context = document.createElement("canvas").getContext("2d");
    if (!context) return;
    context.font = style.font;
    const before = field.value.slice(0, field.selectionStart ?? field.value.length).split("\n").at(-1) ?? "";
    const x = field.offsetLeft + parseFloat(style.paddingLeft) + Math.min(context.measureText(before).width, field.clientWidth - 8);
    setLight(Math.max(4, Math.min(96, 100 * x / host.clientWidth)));
  }, [focused, p.text, p.field]);
  useEffect(() => {
    const field = p.field.current;
    if (!field) return;
    field.style.height = "auto";
    field.style.height = Math.min(field.scrollHeight, 132) + "px";
  }, [p.text, p.field]);
  const label = p.slot === "stop" ? "Stop reply" : p.slot === "send" ? p.sendLabel : "Voice";
  return <form ref={form} aria-label="Chat with Jarvis" data-busy={p.busy}
    className={"jv-float jv-dock" + (focused ? " is-focus" : "") + (p.busy ? " is-busy" : "") + (p.more ? " is-open" : "") + (p.text.trim() ? " has-text" : "")}
    style={focused && !p.busy && p.text.trim() ? { "--jv-lx": light + "%" } as React.CSSProperties : undefined}
    onFocus={() => setFocused(true)} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}
    onSubmit={event => { event.preventDefault(); p.send(); }}
    onKeyDown={event => { if (event.key === "Escape" && p.more) { event.preventDefault(); event.stopPropagation(); p.setMore(false); p.plus.current?.focus(); } }}>
    <div className="jv-dock__extras">{p.children}</div>
    {p.more && <div ref={p.menu} className="jv-float jv-menu jv-dock__menu" role="menu" aria-label="Add to conversation" tabIndex={-1}>
      {p.menuItems.map(({ label, Icon }) => <button type="button" key={label} className="jv-menu-row" role="menuitem" disabled={p.menuDisabled} onClick={() => p.choose(label)}><Icon size={16} />{label}</button>)}
    </div>}
    <div className="jv-dock__row">
      <button ref={p.plus} type="button" className="jv-icon-btn jv-dock__plus" aria-label="Add to conversation" aria-haspopup="menu" aria-expanded={p.more}
        disabled={p.busy || p.dictating} onClick={() => p.setMore(!p.more)}><Plus size={18} aria-hidden="true" /></button>
      <label className="jv-sr" htmlFor="home-message">Ask Jarvis</label>
      <textarea id="home-message" ref={p.bind} rows={1} value={p.text} maxLength={p.live ? 20000 : 4000} readOnly={p.dictating}
        placeholder={p.dictating ? "Listening…" : p.busy && p.live ? "Steer this reply" : "Ask Jarvis"}
        onPaste={event => { const files = Array.from(event.clipboardData.files); if (files.length) { event.preventDefault(); p.paste(files); } }}
        onChange={event => p.draft(event.target.value)}
        onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); p.send(); } }} />
      {p.dictating && <button type="button" className="jv-icon-btn" aria-label="Cancel dictation" title="Cancel dictation" onClick={p.cancelDictation}><X size={16} aria-hidden="true" /></button>}
      <button type="button" className={"jv-icon-btn" + (p.dictating ? " is-on" : "")} aria-pressed={p.dictating} disabled={p.busy}
        aria-label={p.dictating ? "Use dictation text" : p.live ? "Start dictation" : "Start dictation preview"}
        title={p.busy ? "Stop the reply before dictating" : p.dictating ? "Finish dictation" : "Dictate a message"} onClick={p.toggleDictation}>
        {p.dictating ? <StopCircle size={18} aria-hidden="true" /> : <Microphone size={18} aria-hidden="true" />}</button>
      <button type={p.slot === "send" ? "submit" : "button"} className="jv-icon-btn jv-icon-btn--primary jv-dock__go" aria-label={label} title={p.slot === "voice" ? (p.live ? "Start voice" : "Start voice preview") : label}
        disabled={p.dictating && p.slot !== "stop"} onClick={p.slot === "stop" ? p.stop : p.slot === "voice" ? p.voice : undefined}>
        {p.slot === "stop" ? <Stop size={15} weight="fill" aria-hidden="true" /> : p.slot === "send" ? <PaperPlaneTilt size={17} weight="fill" aria-hidden="true" /> : <Waveform size={18} aria-hidden="true" />}</button>
    </div>
  </form>;
}
