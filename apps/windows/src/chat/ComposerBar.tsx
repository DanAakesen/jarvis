import { ArrowUp, Microphone, Stop, StopCircle, WarningCircle, Waveform, X } from "@phosphor-icons/react";

type Props = {
  bind: (element: HTMLTextAreaElement | null) => void;
  text: string; busy: boolean; live: boolean; dictating: boolean; slot: "stop" | "send" | "voice"; sendLabel: string;
  send: () => void; stop: () => void; voice: () => void; toggleDictation: () => void; cancelDictation: () => void;
  draft: (text: string) => void; problem: string;
};

/** The ask field of the widget's mini bar: one line, dictation and one trailing button. ChatComposer owns the behaviour.
 *  The reply shows under the bar, so the bar itself never grows. */
export function ComposerBar(p: Props) {
  const label = p.slot === "stop" ? "Stop reply" : p.slot === "send" ? p.sendLabel : "Voice";
  return <form className="jv-wbar__ask" aria-label="Ask Jarvis" data-busy={p.busy} onSubmit={event => { event.preventDefault(); p.send(); }}>
    <label className="jv-sr" htmlFor="bar-message">Ask Jarvis</label>
    <textarea id="bar-message" ref={p.bind} rows={1} wrap="off" value={p.text} maxLength={p.live ? 20000 : 4000} readOnly={p.dictating}
      placeholder={p.dictating ? "Listening…" : p.busy && p.live ? "Steer this reply" : "Ask Jarvis"}
      onChange={event => p.draft(event.target.value.replace(/\n/g, " "))}
      onKeyDown={event => {
        if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); p.send(); }
        // Escape gives the field back before it folds the widget.
        else if (event.key === "Escape" && p.dictating) { event.preventDefault(); event.stopPropagation(); p.cancelDictation(); }
      }} />
    {p.problem && <span className="jv-wbar__bad" role="alert" title={p.problem}><WarningCircle size={16} aria-hidden="true" /><span className="jv-sr">{p.problem}</span></span>}
    {p.dictating && <button type="button" className="jv-icon-btn" aria-label="Cancel dictation" title="Cancel dictation" onClick={p.cancelDictation}><X size={15} aria-hidden="true" /></button>}
    <button type="button" className={"jv-icon-btn" + (p.dictating ? " is-on" : "")} aria-pressed={p.dictating} disabled={p.busy}
      aria-label={p.dictating ? "Use dictation text" : p.live ? "Start dictation" : "Start dictation preview"}
      title={p.busy ? "Stop the reply before dictating" : p.dictating ? "Finish dictation" : "Dictate a message"} onClick={p.toggleDictation}>
      {p.dictating ? <StopCircle size={17} aria-hidden="true" /> : <Microphone size={17} aria-hidden="true" />}</button>
    <button type={p.slot === "send" ? "submit" : "button"} className={"jv-icon-btn" + (p.slot === "voice" ? "" : " jv-icon-btn--primary")} aria-label={label}
      title={p.slot === "voice" ? (p.live ? "Start voice" : "Start voice preview") : label}
      disabled={p.dictating && p.slot !== "stop"} onClick={p.slot === "stop" ? p.stop : p.slot === "voice" ? p.voice : undefined}>
      {p.slot === "stop" ? <Stop size={14} weight="fill" aria-hidden="true" /> : p.slot === "send" ? <ArrowUp size={16} weight="bold" aria-hidden="true" /> : <Waveform size={17} aria-hidden="true" />}</button>
  </form>;
}
