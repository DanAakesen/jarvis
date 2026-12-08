import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  Plus, Camera,
  Microphone,
  Waveform,
  PaperPlaneTilt,
  Stop,
  StopCircle,
  X,
  Image,
  File,
} from "@phosphor-icons/react";
import { ComposerDock } from "./ComposerDock";
import { useVisualFeed } from "./useVisualFeed";
import { ComposerGlass } from "./ComposerGlass";
import { CameraCapture } from "./CameraCapture";
import { fileTypes, photoTypes } from "../../shared/attachments.mjs";
import { Button, IconButton } from "../ui/Controls";
import type { PreviewChat } from "./usePreviewChat";

// Matches the shared iOS JarvisComposerBar: text, then + / dictation / one trailing slot.
export function ChatComposer({
  chat,
  reduced,
  full,
  composer,
  onVoice,
  onSend,
  dock,
}: {
  chat: PreviewChat;
  reduced: boolean;
  full: boolean;
  composer: RefObject<HTMLTextAreaElement | null>;
  onVoice: () => void;
  onSend?: () => void;
  /** The one-row floating composer of the Jarvis design system (Home). Same behaviour, different layout. */
  dock?: boolean;
}) {
  const { state, dispatch, busy } = chat;
  const [more, setMore] = useState(false);
  const visual=useVisualFeed();
  const [camera,setCamera]=useState(false);
  const picker=useRef<HTMLInputElement>(null);
  function pick(photos:boolean){
    const input=picker.current;if(!input)return;
    input.accept=Object.keys(photos?photoTypes:fileTypes).map(key=>"."+key).join(",");setMore(false);input.click();
  }
  const menu = useRef<HTMLDivElement>(null);
  const plus = useRef<HTMLButtonElement>(null);
  const dictating = state.input === "dictation";
  const text=dictating?chat.dictationText:state.draft;
  const wasDictating=useRef(false);
  useEffect(()=>{
    const finished=wasDictating.current&&!dictating;
    wasDictating.current=dictating;
    const el=composer.current,result=chat.dictationResult.current;
    if(!finished||!el||!result||el.value!==result.text)return;
    el.focus({preventScroll:true});
    el.setSelectionRange(result.start,result.end);
  },[dictating,composer,chat.dictationResult]);
  const sendLabel = busy && chat.live ? "Steer reply" : "Send message";
  const slot = busy && !(chat.live && text.trim()) ? "stop" : text.trim() ? "send" : "voice";
  const focusComposer = useCallback(
    (element: HTMLTextAreaElement | null) => {
      composer.current = element;
      element?.focus({ preventScroll: true });
    },
    [composer],
  );
  useEffect(() => {
    if (!more) return;
    menu.current?.focus();
    const outside = (event: PointerEvent) => {
      if (
        !menu.current?.contains(event.target as Node) &&
        !plus.current?.contains(event.target as Node)
      )
        setMore(false);
    };
    window.addEventListener("pointerdown", outside);
    return () => window.removeEventListener("pointerdown", outside);
  }, [more]);
  const send = () => {
    if(dictating){dispatch({type:"finish-dictation"});return;}
    if ((busy && !chat.live) || !text.trim()) return;
    if(visual.starting)return;
    try{
      const frame=visual.sample();
      visual.setError("");
      dispatch({type:"send",text,visual:frame});
    }catch(error){
      visual.setError(error instanceof Error?error.message:"Preview unavailable.");
      return;
    }
    onSend?.();
  };
  const menuItems=[{ label: "Photos", Icon: Image },{ label: "Camera", Icon: Camera },{ label: "Files", Icon: File },...visual.actions];
  function choose(label:string){
    setMore(false);
    const action=visual.actions.find(a=>a.label===label);
    if(action)void action.run();
    else if(label==="Camera"){visual.stop();setCamera(true);}
    else pick(label==="Photos");
  }
  const toggleDictation=()=>dispatch(dictating?{ type: "finish-dictation" }:{ type:"capture", input:"dictation",selection:composer.current?{
    original:state.draft,start:composer.current.selectionStart,end:composer.current.selectionEnd
  }:undefined });
  const picked=<input hidden ref={picker} type="file" multiple onChange={event=>{chat.attachments.add(Array.from(event.currentTarget.files??[]));event.currentTarget.value="";}}/>;
  const notices=<>
      {!!chat.attachments.items.length&&<div className="composer-files" aria-label="Files to send">{chat.attachments.items.map(item=><span key={item.key}><File size={14}/>{item.file.name}<IconButton disabled={chat.attachments.uploading} label={"Remove "+item.file.name} onClick={()=>chat.attachments.clear([item.key])}><X size={12}/></IconButton></span>)}</div>}
      {chat.attachments.error&&<p role="alert">{chat.attachments.error}</p>}
      {chat.attachments.uploading&&<span role="status" className={dock?"jv-wait":undefined}>Attaching files…</span>}
      {chat.conflict && <div role="alert">Your draft changed on another device. <Button type="button" onClick={()=>chat.chooseDraft(false)}>Use other draft</Button><Button type="button" onClick={()=>chat.chooseDraft(true)}>Keep mine</Button><details><summary>Compare</summary><p>{chat.conflict.text}</p></details></div>}
      {chat.error && <div className="composer-sync" role="status"><span>{chat.error}</span>
        {chat.retrySync&&<Button type="button" variant="quiet" onClick={chat.retrySync}>Reconnect</Button>}
      </div>}
  </>;
  if(camera)return <CameraCapture onClose={()=>setCamera(false)} onPhoto={file=>chat.attachments.add([file])}/>;
  if(dock)return <ComposerDock field={composer} bind={focusComposer} text={text} busy={busy} live={chat.live} dictating={dictating} slot={slot} sendLabel={sendLabel}
    more={more} setMore={setMore} plus={plus} menu={menu} menuItems={menuItems} choose={choose} menuDisabled={chat.attachments.items.length>=5||chat.attachments.uploading}
    send={send} stop={()=>dispatch({type:"stop"})} voice={onVoice} toggleDictation={toggleDictation} cancelDictation={()=>dispatch({type:"cancel-capture"})}
    draft={value=>dispatch({type:"draft",text:value})} paste={files=>chat.attachments.add(files)} reduced={reduced}>{visual.controls}{picked}{notices}</ComposerDock>;
  return (
    <form
      className={`chat-composer ${dictating ? "is-dictating" : ""}`}
      data-busy={busy}
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && more) {
          event.preventDefault();
          event.stopPropagation();
          setMore(false);
          plus.current?.focus();
        }
      }}
    >
      <label
        className="sr-only"
        htmlFor={full ? "full-message" : "widget-message"}
      >
        Ask Jarvis
      </label>
      <textarea
        onPaste={e=>{const files=Array.from(e.clipboardData.files);if(files.length){e.preventDefault();chat.attachments.add(files);}}}
        ref={focusComposer}
        id={full ? "full-message" : "widget-message"}
        value={text}
        maxLength={chat.live ? 20000 : 4000}
        placeholder={busy && chat.live ? "Steer this reply" : "Ask Jarvis"}
        readOnly={dictating}
        rows={1}
        onChange={(event) =>
          dispatch({ type: "draft", text: event.target.value })
        }
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            !event.shiftKey &&
            !event.nativeEvent.isComposing
          ) {
            event.preventDefault();
            send();
          }
        }}
      />
      {visual.controls}
      {picked}
      <ComposerGlass/>
      {notices}
      <div className="composer-actions">
        <div className="composer-plus-anchor">
          <IconButton
            ref={plus}
            className="composer-plus"
            type="button"
            label="Add to conversation"
            aria-haspopup="menu"
            aria-expanded={more}
            disabled={busy || dictating}
            onClick={() => setMore(!more)}
          >
            <span
              className="action-icon composer-icon composer-icon-plus"
              aria-hidden="true"
            >
              <Plus size={25} />
            </span>
          </IconButton>
          <AnimatePresence>
            {more && (
              <motion.div
                ref={menu}
                className="composer-menu"
                role="menu"
                aria-label="Add to conversation"
                tabIndex={-1}
                initial={{ opacity: 0, y: reduced ? 0 : 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0 }}
                transition={{ duration: reduced ? 0 : 0.16 }}
              >
                {menuItems.map(({ label, Icon }) => (
                  <Button
                    variant="quiet"
                    key={label}
                    type="button"
                    role="menuitem"
                    disabled={chat.attachments.items.length>=5 || chat.attachments.uploading}
                    onClick={()=>choose(label)}
                  >
                    <Icon size={18} />
                    {label}
                  </Button>
                ))}
              </motion.div>
            )}
          </AnimatePresence>
        </div>
        {dictating && (
          <div className="composer-listening">
            <span
              className="voice-wave is-active"
              aria-label="Dictation"
            >
              {Array.from({ length: 11 }, (_, i) => (
                <i
                  key={i}
                  style={
                    {
                      "--bar": `${9 + ((i * 7) % 18)}px`,
                      "--delay": `${i * -0.11}s`,
                    } as React.CSSProperties
                  }
                />
              ))}
            </span>
            <IconButton
              label="Cancel dictation"
              onClick={() => dispatch({ type: "cancel-capture" })}
            >
              <span className="action-icon composer-icon" aria-hidden="true">
                <X size={16} />
              </span>
            </IconButton>
          </div>
        )}
        <div className="composer-trailing">
          <IconButton
            className="composer-dictation"
            label={dictating ? "Use dictation text" : chat.live ? "Start dictation" : "Start dictation preview"}
            disabled={busy}
            title={
              busy
                ? "Stop the reply before dictating"
                : dictating
                  ? "Finish dictation"
                  : chat.live ? "Dictate a message" : "Dictate a message · preview"
            }
            aria-pressed={dictating}
            onClick={toggleDictation}
          >
            <span
              className={`action-icon composer-icon ${dictating ? "" : "composer-icon-mic"}`}
              aria-hidden="true"
            >
              {dictating ? <StopCircle size={24} /> : <Microphone size={24} />}
            </span>
          </IconButton>
          <IconButton
            type={slot === "send" ? "submit" : "button"}
            className="composer-primary"
            label={
              slot === "stop"
                ? "Stop reply"
                : slot === "send"
                  ? sendLabel
                  : "Voice"
            }
            title={
              slot === "stop"
                ? "Stop reply"
                : slot === "send"
                  ? sendLabel
                  : (chat.live ? "Start voice" : "Start voice preview")
            }
            disabled={dictating && slot !== "stop"}
            onClick={
              slot === "stop"
                ? () => dispatch({ type: "stop" })
                : slot === "voice"
                  ? onVoice
                  : undefined
            }
          >
            <AnimatePresence initial={false} mode="popLayout">
              <motion.span
                key={slot}
                initial={{
                  opacity: 0,
                  scale: reduced ? 1 : 0.7,
                  rotate: reduced ? 0 : -12,
                }}
                animate={{ opacity: 1, scale: 1, rotate: 0 }}
                exit={{ opacity: 0, scale: reduced ? 1 : 0.7 }}
                transition={{
                  duration: reduced ? 0 : 0.16,
                  ease: [0.16, 1, 0.3, 1],
                }}
              >
                <span
                  className={`action-icon composer-icon composer-icon-${slot}`}
                  aria-hidden="true"
                >
                  {slot === "stop" ? (
                    <Stop size={20} weight="fill" />
                  ) : slot === "send" ? (
                    <PaperPlaneTilt size={23} weight="fill" />
                  ) : (
                    <Waveform size={25} />
                  )}
                </span>
              </motion.span>
            </AnimatePresence>
          </IconButton>
        </div>
      </div>
    </form>
  );
}
