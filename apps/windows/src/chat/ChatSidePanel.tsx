import { PaneResizer } from "./PaneResizer";
import { type CSSProperties } from "react";
import { motion } from "motion/react";
import { Stack, X, Globe, Plus, Columns, Rows, RowsPlusBottom, Square } from "@phosphor-icons/react";
import { IconButton } from "../design/Buttons";
import { GeneratedResult } from "./GeneratedResult";
import { BrowserPane } from "./BrowserPane";
import type { PanelTabs } from "./usePanelTabs";
import type { WorkspaceDisplay } from "./useWorkspaceDisplay";
import "./chat-side-panel.css";

export function ChatSidePanel({tabs,workspace,account,onNote,reduced}:{tabs:PanelTabs;workspace:WorkspaceDisplay;account:string|null;onNote:(path:string,directory:string)=>void;reduced:boolean}) {
  const {orientation,setOrientation,width,setWidth,proportions,setProportions}=tabs;
  const progress=workspace.display.windows.find(w=>w.id===workspace.display.progressId&&!w.minimised&&
    tabs.first!=="result:"+w.id&&tabs.second!=="result:"+w.id);
  const ratio = proportions[orientation];
  const resizeSplit = (value:number) => {
    const next = Math.max(20, Math.min(80, Math.round(value)));
    setProportions(previous => previous[orientation] === next ? previous : {...previous, [orientation]:next});
  };
  const columns = orientation === "columns";
  function tile(id:string|null,index:0|1){
    const item=tabs.items.find(t=>t.id===id);
    return <section className="context-tile" key={index} data-visible-tab={id??undefined} aria-label={index===0?"First pane":"Second pane"} data-current={tabs.selection.active===index}
      onFocusCapture={()=>tabs.setActive(index)} onPointerDownCapture={()=>tabs.setActive(index)}>
      {item?("web" in item?<BrowserPane key={item.id} tab={item.web} navigate={tabs.navigate}/>:<GeneratedResult key={item.id} account={account} onNote={onNote} result={item.result}/>):<div className="side-empty"><Stack size={28} weight="light"/><p>Jarvis results appear here.</p>{!window.jarvisWindow&&<button type="button" onClick={()=>workspace.openView("sample-brief",{version:1,title:"Release review",source:{id:"research",status:"complete",updatedAt:new Date().toISOString()},renderer:"html-app",data:{artifactId:"01000000-0000-4000-8000-000000000001"}})}>Open sample report</button>}<button type="button" onClick={()=>tabs.newTab()}>Open a browser tab</button></div>}
    </section>;
  }
  return <motion.aside id="chat-side-panel" aria-label="Chat side panel" className="jv jv-ctx chat-side-panel" style={{width:width+"%"}}
    initial={reduced?false:{opacity:0,x:12}} animate={{opacity:1,x:0}} transition={{duration:reduced?0:.24,ease:[.16,1,.3,1]}}>
    <PaneResizer width={width} setWidth={setWidth} label="Resize chat side panel"/>
    {/* One row, as in the design: the tabs with new tab right after the last one, as in Chrome, then split and close. */}
    <div className="jv-ctx__head">
      {tabs.items.length?<div className="jv-tabs" role="tablist" aria-label="Panel tabs">{tabs.items.map(t=>{
        const selected=t.id===(tabs.selection.active===1?tabs.second:tabs.first);
        return <span key={t.id} data-selected={selected}>
          <button type="button" role="tab" aria-selected={selected} onClick={()=>tabs.select(t.id)}>{"web" in t?<Globe size={14} aria-hidden="true"/>:<Stack size={14} aria-hidden="true"/>}<span>{t.title}</span></button>
          <button type="button" className="jv-ctx__x" aria-label={"Close tab "+t.title} onClick={()=>tabs.close(t.id)}><X size={12} aria-hidden="true"/></button></span>;
      })}</div>:<span className="jv-ctx__title">Context</span>}
      <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="New browser tab" title="New browser tab" disabled={tabs.items.filter(t=>"web" in t).length>=16} onClick={()=>tabs.newTab()}><Plus size={16} aria-hidden="true"/></button>
      <span className="jv-grow"/>
      <button type="button" className={"jv-icon-btn jv-icon-btn--sm"+(tabs.selection.split?" is-on":"")} aria-label={tabs.selection.split?"Use one pane":"Split panel"} title={tabs.selection.split?"Use one pane":"Split panel"} aria-pressed={tabs.selection.split} onClick={tabs.split}>{tabs.selection.split?<Square size={16} aria-hidden="true"/>:<RowsPlusBottom size={16} aria-hidden="true"/>}</button>
      {tabs.selection.split&&<button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label={orientation==="stack"?"Arrange side by side":"Stack panes"} title={orientation==="stack"?"Arrange side by side":"Stack panes"} onClick={()=>setOrientation(orientation==="stack"?"columns":"stack")}>{columns?<Rows size={16} aria-hidden="true"/>:<Columns size={16} aria-hidden="true"/>}</button>}
      <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Close side panel" title="Close side panel" onClick={()=>workspace.setPanel(false)}><X size={16} aria-hidden="true"/></button>
    </div>
    <div className="context-tiles" data-layout={tabs.selection.split?orientation:"single"} style={{"--first-pane":ratio+"fr","--second-pane":(100-ratio)+"fr"} as CSSProperties}>
      {tile(tabs.first,0)}
      {tabs.selection.split&&<>
        <div role="separator" aria-label="Resize split panes" tabIndex={0}
          className="split-divider" aria-orientation={columns?"vertical":"horizontal"}
          aria-valuenow={ratio} aria-valuemin={20} aria-valuemax={80} aria-valuetext={ratio+" percent for the first pane"}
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
            else if(event.key==="Home"||event.key==="End"){event.preventDefault();resizeSplit(event.key==="Home"?20:80);}
          }}/>
        {tile(tabs.second,1)}
      </>}
    </div>
    {progress?.view.renderer==="text"&&<div className="browser-progress" data-result-id={progress.id} data-render-status="ready" aria-live="polite">
      <Globe size={17}/><span>{progress.view.data.content}</span>
      <IconButton label="Close browser progress" onClick={()=>workspace.close(progress.id)}><X size={15}/></IconButton>
    </div>}
  </motion.aside>;
}
