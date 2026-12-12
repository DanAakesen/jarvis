import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, ArrowClockwise, ArrowUpRight, Globe, Broadcast, Stop } from "@phosphor-icons/react";
import { IconButton } from "../design/Buttons";
import { BrowserBookmarks } from "./BrowserBookmarks";
import type { BrowserTab } from "./usePanelTabs";

export function BrowserPane({tab,navigate}:{tab:BrowserTab;navigate:(id:string,url:string)=>Promise<void>}) {
  const api=window.jarvisWindow,host=useRef<HTMLDivElement>(null),field=useRef<HTMLInputElement>(null);
  const [input,setInput]=useState(tab.url),[localError,setError]=useState("");
  useEffect(()=>{if(document.activeElement!==field.current)setInput(tab.url);},[tab.url]);
  useEffect(()=>{
    if(!api||!tab.url||tab.error)return;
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
  },[api,tab.id,tab.url,tab.error]);
  async function act(action:"back"|"forward"|"reload"){try{setError("");await api?.panelBrowser(tab.id,action);}catch{setError("Browser action unavailable.");}}
  return <div className="browser-pane">
    <form className="browser-location" onSubmit={e=>{e.preventDefault();if(input.trim()){field.current?.blur();setError("");void navigate(tab.id,input);}}}>
      {/* As in Chrome: back, forward and reload sit before the address. */}
      <IconButton label="Go back" disabled={!tab.back} onClick={()=>void act("back")}><ArrowLeft/></IconButton><IconButton label="Go forward" disabled={!tab.forward} onClick={()=>void act("forward")}><ArrowRight/></IconButton>
      <IconButton label="Reload page" disabled={!tab.url} onClick={()=>void act("reload")}><ArrowClockwise/></IconButton>
      <label><Globe size={14}/><input ref={field} aria-label="Website address" placeholder="Enter a web address" spellCheck={false} autoComplete="off" value={input} onChange={e=>setInput(e.target.value)}/></label>
      {(input!==tab.url||!tab.url)&&<IconButton type="submit" label="Open address" disabled={!input.trim()}><ArrowUpRight/></IconButton>}
      {/* While a tab is shared the button says so and names what a press does; the page itself gets a frame (see .browser-frame). */}
      {api&&tab.url&&(tab.shared
        ?<button type="button" className="browser-sharing" aria-pressed="true" title="Stop sharing this tab with Jarvis" onClick={()=>{void api.panelBrowser(tab.id,"share",false).catch(()=>setError("Could not change tab sharing."));}}>
          <Broadcast size={15} weight="fill" aria-hidden="true"/>Sharing<Stop size={12} weight="fill" aria-hidden="true"/><span className="jv-sr">Stop sharing this tab with Jarvis</span></button>
        :<IconButton label="Share this tab with Jarvis" aria-pressed={false} onClick={()=>{void api.panelBrowser(tab.id,"share",true).catch(()=>setError("Could not change tab sharing."));}}><Broadcast size={16}/></IconButton>)}
    </form>
    {api&&<BrowserBookmarks read={api.readBrowserBookmarks} onOpen={url=>{
      setError("");void navigate(tab.id,url);
    }}/>}
    {(tab.error||localError)&&<p role="alert">{tab.error||localError}</p>}
    <div className={"browser-frame"+(tab.shared?" is-shared":"")}><div ref={host} className="browser-viewport">{!tab.url&&<span><Globe size={30} weight="light"/>New tab</span>}</div></div>
  </div>;
}
