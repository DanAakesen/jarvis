import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, ArrowClockwise, ArrowUpRight, Globe, Broadcast } from "@phosphor-icons/react";
import { IconButton } from "../ui/Controls";
import type { BrowserTab } from "./usePanelTabs";

export function BrowserPane({tab,navigate}:{tab:BrowserTab;navigate:(id:string,url:string)=>Promise<void>}) {
  const api=window.jarvisWindow,host=useRef<HTMLDivElement>(null),field=useRef<HTMLInputElement>(null);
  const [input,setInput]=useState(tab.url),[localError,setError]=useState("");
  useEffect(()=>{if(document.activeElement!==field.current)setInput(tab.url);},[tab.url]);
  useEffect(()=>{
    if(!api||(!tab.url&&!tab.chrome)||tab.error)return;
    const element = host.current;
    if (!element) return;
    let last="", frame=0, followUntil=0;
    function measure() {
      const r=element!.getBoundingClientRect();
      const rect={x:r.x,y:r.y,width:r.width,height:r.height};
      const value=JSON.stringify(rect);
      if(value!==last){last=value;void api!.panelBrowser(tab.id,"bounds",rect).catch(()=>{});}
      frame=performance.now()<followUntil?requestAnimationFrame(measure):0;
    }
    function followMotion(){
      followUntil=performance.now()+450;
      if(!frame)frame=requestAnimationFrame(measure);
    }
    const observer=new ResizeObserver(followMotion);
    observer.observe(element);
    window.addEventListener("resize",followMotion);
    document.addEventListener("scroll",followMotion,true);
    followMotion();
    return ()=>{
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize",followMotion);
      document.removeEventListener("scroll",followMotion,true);
      void api.panelBrowser(tab.id,"hide").catch(()=>{});
    };
  },[api,tab.id,tab.url,tab.error,tab.chrome]);
  async function act(action:"back"|"forward"|"reload"){try{setError("");await api?.panelBrowser(tab.id,action);}catch{setError("Browser action unavailable.");}}
  const [opening,setOpening]=useState(false);
  return <div className="browser-pane">
    {!tab.chrome&&<form className="browser-location" onSubmit={e=>{e.preventDefault();if(input.trim()){field.current?.blur();setError("");void navigate(tab.id,input);}}}>
      <IconButton label="Go back" disabled={!tab.back} onClick={()=>void act("back")}><ArrowLeft/></IconButton><IconButton label="Go forward" disabled={!tab.forward} onClick={()=>void act("forward")}><ArrowRight/></IconButton>
      <label><Globe size={14}/><input ref={field} aria-label="Website address" placeholder="Enter a web address" spellCheck={false} autoComplete="off" value={input} onChange={e=>setInput(e.target.value)}/></label>
      {input!==tab.url||!tab.url?<IconButton type="submit" label="Open address" disabled={!input.trim()}><ArrowUpRight/></IconButton>:<IconButton label="Reload page" onClick={()=>void act("reload")}><ArrowClockwise/></IconButton>}
      {api&&tab.url&&<IconButton label={tab.shared?"Stop sharing this tab with Jarvis":"Share this tab with Jarvis"} aria-pressed={!!tab.shared}
        onClick={()=>{void api.panelBrowser(tab.id,"share",!tab.shared).catch(()=>setError("Could not change tab sharing."));}}>
        <Broadcast size={16} color={tab.shared?"var(--amber)":undefined}/>
      </IconButton>}
    </form>}
    {(tab.error||localError)&&<p role="alert">{tab.error||localError}</p>}
    <div ref={host} className="browser-viewport">{!tab.url&&!tab.chrome&&<span><Globe size={30} weight="light"/>{api?<button className="secondary-button" disabled={opening} onClick={async()=>{
        setOpening(true);setError("");try{await api.panelBrowser(tab.id,"chrome",input.trim() ? (/^https?:\/\//i.test(input)?input:"https://"+input) : undefined);}catch{setError("Could not open your Dan profile in this pane. Check Chrome and try again.");}finally{setOpening(false);}
      }}>{opening?"Opening Chrome…":"Browse with Dan profile"}</button>:"New tab"}</span>}</div>
  </div>;
}
