import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { Camera, X, Image, File } from "@phosphor-icons/react";
import { ComposerBar } from "./ComposerBar";
import { ComposerDock } from "./ComposerDock";
import { VoiceBar } from "./VoiceBar";
import { useVisualFeed } from "./useVisualFeed";
import { CameraCapture } from "./CameraCapture";
import { fileTypes, photoTypes } from "../../shared/attachments.mjs";
import { Button, IconButton } from "../design/Buttons";
import type { PreviewChat } from "./usePreviewChat";

// The behaviour of every composer: the draft, dictation, attachments, visual input, send, steer and stop.
// ComposerDock draws it for Home, Chat and the open widget; ComposerBar draws the one line of the widget's mini bar.
export function ChatComposer({
  chat,
  reduced,
  full,
  composer,
  onVoice,
  onSend,
  onOpenVoice,
  bar,
}: {
  chat: PreviewChat;
  reduced: boolean;
  full: boolean;
  composer: RefObject<HTMLTextAreaElement | null>;
  onVoice: () => void;
  onSend?: () => void;
  /** Shows the voice screen of the running call. Without it the bar of a minimised call cannot open voice. */
  onOpenVoice?: () => void;
  /** The ask field of the widget's mini bar: one line, no attachments. */
  bar?: boolean;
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
      {chat.attachments.uploading&&<span role="status" className="jv-wait">Attaching files…</span>}
      {chat.conflict && <div role="alert">Your draft changed on another device. <Button type="button" onClick={()=>chat.chooseDraft(false)}>Use other draft</Button><Button type="button" onClick={()=>chat.chooseDraft(true)}>Keep mine</Button><details><summary>Compare</summary><p>{chat.conflict.text}</p></details></div>}
      {chat.error && <div className="composer-sync" role="status"><span>{chat.error}</span>
        {chat.retrySync&&<Button type="button" variant="quiet" onClick={chat.retrySync}>Reconnect</Button>}
      </div>}
  </>;
  // A call away from its voice screen takes the composer's place until it ends: no typing during a call (#2335).
  // Ending it from the bar gives the keyboard back to the composer that returns.
  const ended=useRef(false);
  useEffect(()=>{
    if(state.voice||!ended.current)return;
    ended.current=false;
    composer.current?.focus({preventScroll:true});
  },[state.voice,composer]);
  if(state.voice)return <VoiceBar chat={chat} compact={bar} onOpen={onOpenVoice} onEnd={()=>{ended.current=true;dispatch({type:"voice",active:false});}}/>;
  if(camera)return <CameraCapture onClose={()=>setCamera(false)} onPhoto={file=>chat.attachments.add([file])}/>;
  if(bar)return <ComposerBar bind={element=>{composer.current=element;}} text={text} busy={busy} live={chat.live} dictating={dictating} slot={slot} sendLabel={sendLabel}
    send={send} stop={()=>dispatch({type:"stop"})} voice={onVoice} toggleDictation={toggleDictation} cancelDictation={()=>dispatch({type:"cancel-capture"})}
    draft={value=>dispatch({type:"draft",text:value})} problem={chat.error||chat.attachments.error||""}/>;
  return <ComposerDock id={full?"home-message":"widget-message"} field={composer} bind={focusComposer} text={text} busy={busy} live={chat.live} dictating={dictating} slot={slot} sendLabel={sendLabel}
    more={more} setMore={setMore} plus={plus} menu={menu} menuItems={menuItems} choose={choose} menuDisabled={chat.attachments.items.length>=5||chat.attachments.uploading}
    send={send} stop={()=>dispatch({type:"stop"})} voice={onVoice} toggleDictation={toggleDictation} cancelDictation={()=>dispatch({type:"cancel-capture"})}
    draft={value=>dispatch({type:"draft",text:value})} paste={files=>chat.attachments.add(files)} reduced={reduced}>{visual.controls}{picked}{notices}</ComposerDock>;
}
