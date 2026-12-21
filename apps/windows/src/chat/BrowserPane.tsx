import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, ArrowClockwise, ArrowUpRight, Globe, Broadcast, Stop } from "@phosphor-icons/react";
import { IconButton } from "../design/Buttons";
import { BrowserBookmarks } from "./BrowserBookmarks";
import { useIsPresent } from "motion/react";
import type { BrowserTab, PanelTabs } from "./usePanelTabs";

export function BrowserPane({tab,navigate,editAddress,focusAddress,obscured=false}:{tab:BrowserTab;obscured?:boolean} & Pick<PanelTabs,"navigate"|"editAddress"|"focusAddress">) {
  const api=window.jarvisWindow,host=useRef<HTMLDivElement>(null),field=useRef<HTMLInputElement>(null);
  const input=tab.draft??tab.url, [localError,setError]=useState("");
  const present=useIsPresent();
  // The latest reveal goes with the pane's bounds, so main knows the tab was placed after Jarvis asked to show it.
  const reveal=useRef(tab.reveal),remeasure=useRef<()=>void>(()=>{});
  reveal.current=tab.reveal;
  useLayoutEffect(()=>{
    if(!present||focusAddress.current!==tab.id)return;
    const frame=requestAnimationFrame(()=>{
      if(focusAddress.current!==tab.id)return;
      field.current?.focus({preventScroll:true});
      focusAddress.current=null;
    });
    return ()=>cancelAnimationFrame(frame);
  },[focusAddress,tab.id,present]);
  // An address change in the same tab must not detach the native view. Voice
  // checks that attachment when the workspace publishes the new page title.
  const showHost=present&&!obscured&&!!tab.url&&!tab.error;
  useEffect(()=>{
    if(!showHost||!api)return;
    const element = host.current;
    if (!element) return;
    let last="", frame=0, followUntil=0;
    function measure() {
      const r=element!.getBoundingClientRect();
      const rect={x:r.x,y:r.y,width:r.width,height:r.height,...(reveal.current?{reveal:reveal.current}:{})};
      const value=JSON.stringify(rect);
      if(value!==last){last=value;void api!.panelBrowser(tab.id,"bounds",rect).catch(()=>{});}
      frame=performance.now()<followUntil?requestAnimationFrame(measure):0;
    }
    function followMotion(){
      followUntil=performance.now()+450;
      if(!frame)frame=requestAnimationFrame(measure);
    }
    function followScroll(event: Event){
      const target=event.target;
      if(target===document||target===window||(target instanceof Node&&target.contains(element)))followMotion();
    }
    const observer=new ResizeObserver(followMotion);
    observer.observe(element);
    window.addEventListener("resize",followMotion);
    document.addEventListener("scroll",followScroll,true);
    followMotion();
    remeasure.current=followMotion;
    return ()=>{
      remeasure.current=()=>{};
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize",followMotion);
      document.removeEventListener("scroll",followScroll,true);
      void api.panelBrowser(tab.id,"hide").catch(()=>{});
    };
  },[api,tab.id,showHost]);
  // A reveal of a tab already in view places it again at once, with the new token.
  useEffect(()=>{if(tab.reveal){setError("");remeasure.current();}},[tab.reveal]);
  async function act(action:"back"|"forward"|"reload"){try{setError("");editAddress(tab.id);await api?.panelBrowser(tab.id,action);}catch{setError("Browser action unavailable.");}}
  const activity=tab.operation?"Jarvis · "+tab.operation:tab.loading&&!tab.error?"Loading":"";
  const hostName=URL.canParse(tab.url)?new URL(tab.url).hostname:"";
  return <div className="browser-pane" aria-busy={!!activity}>
    <form className="browser-location" onSubmit={e=>{e.preventDefault();if(input.trim()){field.current?.blur();setError("");void navigate(tab.id,input);}}}>
      {/* As in Chrome: back, forward and reload sit before the address. */}
      <IconButton label="Go back" disabled={!tab.back} onClick={()=>void act("back")}><ArrowLeft/></IconButton><IconButton label="Go forward" disabled={!tab.forward} onClick={()=>void act("forward")}><ArrowRight/></IconButton>
      <IconButton label="Reload page" disabled={!tab.url} onClick={()=>void act("reload")}><ArrowClockwise/></IconButton>
      <label><Globe size={14}/><input ref={field} aria-label="Website address" placeholder="Enter a web address" spellCheck={false} autoComplete="off" value={input} onChange={e=>editAddress(tab.id,e.target.value)}
        onKeyDown={e=>{if(e.key==="Escape"){e.preventDefault();e.stopPropagation();editAddress(tab.id);setError("");}}}/>
        {activity&&tab.draft===undefined&&<span className="jv-wait" aria-hidden="true" style={{flex:"none",fontSize:12,lineHeight:1,whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis",maxWidth:"45%"}}>{activity}</span>}
      </label>
      {(input!==tab.url||!tab.url)&&<IconButton type="submit" label="Open address" disabled={!input.trim()}><ArrowUpRight/></IconButton>}
      {/* While a tab is shared the button says so and names what a press does; the page itself gets a frame (see .browser-frame). */}
      {api&&tab.url&&(tab.shared
        ?<button type="button" className="browser-sharing" aria-pressed="true" title="Stop sharing this tab with Jarvis" onClick={()=>{void api.panelBrowser(tab.id,"share",false).catch(()=>setError("Could not change tab sharing."));}}>
          <Broadcast size={15} weight="fill" aria-hidden="true"/>Sharing<Stop size={12} weight="fill" aria-hidden="true"/><span className="jv-sr">Stop sharing this tab with Jarvis</span></button>
        :<IconButton label="Share this tab with Jarvis" aria-pressed={false} onClick={()=>{void api.panelBrowser(tab.id,"share",true).catch(()=>setError("Could not change tab sharing."));}}><Broadcast size={16}/></IconButton>)}
    </form>
    {/* Status sits inside the fixed-height address field and tab strip so tool activity never shifts or resizes the native WebView2 viewport. */}
    <span className="jv-sr" role="status">{activity?hostName?activity+" · "+hostName:activity:""}</span>
    {api&&<BrowserBookmarks read={api.readBrowserBookmarks} onOpen={url=>{
      setError("");void navigate(tab.id,url);
    }}/>}
    {(tab.error||localError)&&<p role="alert">{tab.error||localError}</p>}
    <div className={"browser-frame"+(tab.shared?" is-shared":"")}><div ref={host} className="browser-viewport">{!tab.url&&<span><Globe size={30} weight="light"/>New tab</span>}</div></div>
  </div>;
}
