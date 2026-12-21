import { PaneResizer } from "./PaneResizer";
import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { motion, useIsPresent } from "motion/react";
import { Broadcast, SpinnerGap, Stack, X, Globe, Plus, Columns, Rows, RowsPlusBottom, Square } from "@phosphor-icons/react";
import { GeneratedResult } from "./GeneratedResult";
import { BrowserPane } from "./BrowserPane";
import type { PanelTabs } from "./usePanelTabs";
import type { WorkspaceDisplay } from "./useWorkspaceDisplay";
import "./chat-side-panel.css";

export function ChatSidePanel({tabs,workspace,account,onNote,reduced}:{tabs:PanelTabs;workspace:WorkspaceDisplay;account:string|null;onNote:(path:string,directory:string)=>void;reduced:boolean}) {
  const {setOrientation,width,setWidth,proportions,setProportions}=tabs;
  const panel=useRef<HTMLElement>(null),present=useIsPresent();
  const [space,setSpace]=useState({panel:0,window:0});
  const [dragging,setDragging]=useState(false);
  useLayoutEffect(()=>{
    const node=panel.current!,host=node.parentElement!;
    const watch=new ResizeObserver(()=>setSpace(previous=>previous.panel===node.clientWidth&&previous.window===host.clientWidth?previous:{panel:node.clientWidth,window:host.clientWidth}));
    watch.observe(node);watch.observe(host);
    return ()=>watch.disconnect();
  },[]);
  const active=tabs.selection.active===1?tabs.second:tabs.first;
  useLayoutEffect(()=>{
    panel.current?.querySelector('[role=tab][aria-selected=true]')?.scrollIntoView({block:"nearest",inline:"nearest"});
  },[active,tabs.items.length,space.panel]);
  // Use two columns only when each pane has room for a usable address field and sharing controls.
  const minPane=344, needed=2*minPane+10;
  const orientation=tabs.orientation==="columns"&&space.panel>=needed?"columns":"stack";
  const columns=orientation==="columns";
  const min=columns?Math.max(20,Math.ceil(100*minPane/(space.panel-8))):20;
  const canWiden=space.window*.65>=needed;
  function arrange(){
    if(columns){setOrientation("stack");return;}
    setOrientation("columns");
    setWidth(w=>Math.max(w,Math.min(65,Math.ceil((needed+2)/space.window*100))));
  }
  const ratio = Math.max(min, Math.min(100-min,proportions[orientation]));
  const resizeSplit = (value:number) => {
    const next = Math.max(min, Math.min(100-min, Math.round(value)));
    setProportions(previous => previous[orientation] === next ? previous : {...previous, [orientation]:next});
  };
  function tile(id:string|null,index:0|1){
    const item=tabs.items.find(t=>t.id===id);
    return <section className="context-tile" key={index} data-visible-tab={id??undefined} aria-label={index===0?"First pane":"Second pane"} data-current={tabs.selection.active===index}
      onFocusCapture={()=>tabs.setActive(index)} onPointerDownCapture={()=>tabs.setActive(index)}>
      {item?("web" in item?<BrowserPane key={item.id} tab={item.web} navigate={tabs.navigate} editAddress={tabs.editAddress} focusAddress={tabs.focusAddress}/>:<GeneratedResult key={item.id} account={account} onNote={onNote} result={item.result} onShown={workspace.reportShown}/>):<div className="side-empty"><Stack size={28} weight="light"/><p>Jarvis results appear here.</p>{!window.jarvisWindow&&<button type="button" onClick={()=>workspace.openView("sample-brief",{version:1,title:"Release review",source:{id:"research",status:"complete",updatedAt:new Date().toISOString()},renderer:"html-app",data:{artifactId:"01000000-0000-4000-8000-000000000001"}})}>Open sample report</button>}<button type="button" onClick={()=>tabs.newTab()}>Open a browser tab</button></div>}
    </section>;
  }
  return <motion.aside ref={panel} inert={!present} id="chat-side-panel" aria-label="Chat side panel" className="jv jv-ctx chat-side-panel" style={{minWidth:0}}
    initial={reduced?false:{opacity:0,width:"0%"}} animate={{opacity:1,width:width+"%"}} exit={{opacity:0,width:"0%"}}
    transition={{duration:reduced||dragging?0:.2,ease:[.16,1,.3,1]}}>
    <PaneResizer onDrag={setDragging} width={width} setWidth={setWidth} label="Resize chat side panel"/>
    {/* One row, as in the design: the tabs with new tab right after the last one, as in Chrome, then split and close. */}
    <div className="jv-ctx__head">
      {tabs.items.length?<div className="jv-tabs" role="tablist" aria-label="Panel tabs"
        onWheel={event=>{if(!event.deltaX&&!event.ctrlKey)event.currentTarget.scrollLeft+=event.deltaY;}}>
        {tabs.items.map((t,index)=>{
        const selected=t.id===active;
        const web="web" in t?t.web:undefined;
        const state=web?.operation?"Jarvis · "+web.operation:web?.loading&&!web.error?"Loading":web?.shared?"Shared with Jarvis":"";
        const title=[t.title,state].filter(Boolean).join(" · ");
        const icon=web?.operation||web?.loading&&!web.error?<SpinnerGap className="jv-browser-working" size={14} aria-hidden="true"/>:
          web?.shared?<Broadcast size={14} weight="fill" aria-hidden="true"/>:
          web?.favicon?<img src={"data:image/png;base64,"+web.favicon} width={15} height={15} alt=""/>:
          web?<Globe size={14} aria-hidden="true"/>:<Stack size={14} aria-hidden="true"/>;
        return <span key={t.id} data-selected={selected} data-shared={web?.shared||undefined} title={title}>
          <button type="button" role="tab" aria-selected={selected} aria-label={title} onClick={()=>tabs.select(t.id)}
            onAuxClick={event=>{if(event.button===1)tabs.close(t.id);}}
            onKeyDown={event=>{
              const count=tabs.items.length;
              const next=event.key==="ArrowRight"?(index+1)%count:event.key==="ArrowLeft"?(index+count-1)%count:
                event.key==="Home"?0:event.key==="End"?count-1:null;
              if(next===null)return;
              event.preventDefault();
              tabs.select(tabs.items[next].id);
              panel.current?.querySelectorAll<HTMLButtonElement>(".jv-tabs [role=tab]")[next]?.focus();
            }}>{icon}<span>{t.title}</span></button>
          <button type="button" className="jv-ctx__x" aria-label={"Close tab "+t.title} onClick={()=>tabs.close(t.id)}><X size={12} aria-hidden="true"/></button></span>;
      })}</div>:<span className="jv-ctx__title">Context</span>}
      <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="New browser tab" title="New browser tab" disabled={tabs.items.filter(t=>"web" in t).length>=16} onClick={()=>tabs.newTab()}><Plus size={16} aria-hidden="true"/></button>
      <span className="jv-grow"/>
      <button type="button" className={"jv-icon-btn jv-icon-btn--sm"+(tabs.selection.split?" is-on":"")} aria-label={tabs.selection.split?"Use one pane":"Split panel"} title={tabs.selection.split?"Use one pane":"Split panel"} aria-pressed={tabs.selection.split} onClick={tabs.split}>{tabs.selection.split?<Square size={16} aria-hidden="true"/>:<RowsPlusBottom size={16} aria-hidden="true"/>}</button>
      {tabs.selection.split&&<button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label={orientation==="stack"?"Arrange side by side":"Stack panes"} disabled={!columns&&!canWiden} title={columns?"Stack panes":canWiden?"Arrange side by side":"Widen the window to show panes side by side"} onClick={arrange}>{columns?<Rows size={16} aria-hidden="true"/>:<Columns size={16} aria-hidden="true"/>}</button>}
      <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Close side panel" title="Close side panel" onClick={()=>workspace.setPanel(false)}><X size={16} aria-hidden="true"/></button>
    </div>
    <div className="context-tiles" data-layout={tabs.selection.split?orientation:"single"} style={{"--first-pane":ratio+"fr","--second-pane":(100-ratio)+"fr"} as CSSProperties}>
      {tile(tabs.first,0)}
      {tabs.selection.split&&<>
        <div role="separator" aria-label="Resize split panes" tabIndex={0}
          className="split-divider" aria-orientation={columns?"vertical":"horizontal"}
          aria-valuenow={ratio} aria-valuemin={min} aria-valuemax={100-min} aria-valuetext={ratio+" percent for the first pane"}
          onPointerDown={event=>{event.preventDefault();event.currentTarget.setPointerCapture(event.pointerId);}}
          onPointerMove={event=>{
            if(!event.currentTarget.hasPointerCapture(event.pointerId))return;
            const rect=event.currentTarget.parentElement!.getBoundingClientRect();
            resizeSplit(100*(columns?(event.clientX-rect.left)/rect.width:(event.clientY-rect.top)/rect.height));
          }}
          onDoubleClick={()=>resizeSplit(50)}
          onKeyDown={event=>{
            const less=columns?"ArrowLeft":"ArrowUp", more=columns?"ArrowRight":"ArrowDown";
            if(event.key===less||event.key===more){event.preventDefault();resizeSplit(ratio+(event.key===less?-5:5));}
            else if(event.key==="Home"||event.key==="End"){event.preventDefault();resizeSplit(event.key==="Home"?min:100-min);}
          }}/>
        {tile(tabs.second,1)}
      </>}
    </div>
  </motion.aside>;
}
