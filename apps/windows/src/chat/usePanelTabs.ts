import { useLayoutEffect, useEffect, useRef, useState } from "react";
import type { WorkspaceDisplay } from "./useWorkspaceDisplay";
import { externalWebUrl } from "../../shared/markdown-links.mjs";

const sizeKey="jarvis.windows.browser.size";
function savedSize(){
  let stored:Record<string,number>={};
  try { stored=JSON.parse(localStorage.getItem(sizeKey)??"{}")??{}; } catch { /* Start with the standard split. */ }
  const percent=(n:number,base:number,min:number,max:number)=>Number.isInteger(n)&&n>=min&&n<=max?n:base;
  return {width:percent(stored.width,40,28,65),stack:percent(stored.stack,50,20,80),columns:percent(stored.columns,50,20,80)};
}

type WebTab={id:string;favicon?:string;draft?:string;reveal?:string;operation?:"Reading"|"Interacting"|"Opening"|"";title:string;url:string;back:boolean;forward:boolean;loading:boolean;shared?:boolean;error?:string};
type Selection={first:string|null;second:string|null;active:0|1;split:boolean};
const single=():Selection=>({first:null,second:null,active:0,split:false});
const key=(id:string)=>"result:"+id;
export function usePanelTabs(workspace:WorkspaceDisplay,account:string|null) {
  const [size]=useState(savedSize);
  const [orientation,setOrientation]=useState<"stack"|"columns">("columns");
  const [width,setWidth]=useState(size.width);
  const [proportions,setProportions]=useState({stack:size.stack,columns:size.columns});
  useEffect(()=>{
    const timer=setTimeout(()=>{try{localStorage.setItem(sizeKey,JSON.stringify({width,...proportions}));}catch{/* Session only. */}},180);
    return ()=>clearTimeout(timer);
  },[width,proportions]);
  const focusAddress=useRef<string|null>(null);
  function editAddress(id:string,value?:string) {
    setWeb(rows=>rows.map(r=>r.id===id?{...r,draft:value}:r));
  }
  const [web,setWeb]=useState<WebTab[]>([]);
  const [selection,setSelection]=useState<Selection>(single);
  const own=useRef(new Set<string>());
  // Web tabs most recently selected first, so a link can go to the tab the owner last used even while a result is selected.
  const recentWeb=useRef<string[]>([]);
  const preferredWeb=()=>recentWeb.current.find(id=>own.current.has(id))??null;
  const api=window.jarvisWindow;
  function select(id:string){
    setSelection(s=>{
      if(!s.split)return {...s,first:id,active:0};
      if(s.first===id)return {...s,active:0};
      if(s.second===id)return {...s,active:1};
      return s.active?{...s,second:id}:{...s,first:id};
    });
  }
  function newTab(url?:string){
    const id="web-"+crypto.randomUUID();
    if(own.current.size>=16||own.current.size+workspace.display.windows.length>=32)return null;
    own.current.add(id);
    const item={id,title:"New tab",url:"",back:false,forward:false,loading:false};
    focusAddress.current=url?null:id;
    setWeb(v=>[...v,item]);select(id);
    if(url)void navigate(id,url);
    else void api?.panelBrowser(id,"register").catch(()=>{});
    return id;
  }
  /** A link opens in the active web tab or the one last selected, which keeps its history and sharing, else in a new tab. */
  function openWeb(url:string){
    const id=preferredWeb();
    if(!id)return newTab(url);
    if(focusAddress.current===id)focusAddress.current=null;
    select(id);void navigate(id,url);
    return id;
  }
  async function navigate(id:string,raw:string){
    const text=raw.trim();
    const url=externalWebUrl(/^[a-z][a-z0-9+.-]*:/i.test(text)?text:"https://"+text);
    const error=(msg:string)=>setWeb(rows=>rows.map(r=>r.id===id?{...r,loading:false,error:msg}:r));
    if(!url){error("Enter a web address.");return;}
    if(!api){error("Live browsing is available in the Windows app.");return;}
    setWeb(rows=>rows.map(r=>r.id===id?{...r,url,draft:undefined,loading:true,error:""}:r));
    try{await api.panelBrowser(id,"navigate",url);}catch(e){if(own.current.has(id))error(e instanceof Error?e.message:"Could not open this page.");}
  }
  useEffect(()=>{
    const ids=own.current;
    focusAddress.current=null;
    setWeb([]);setSelection(single());
    const unsubscribe=api?.onPanelBrowser(event=>{
      if(event.openUrl && externalWebUrl(event.openUrl) && !ids.has(event.id) && ids.size<16){
        ids.add(event.id);
        setWeb(rows=>[...rows,{id:event.id,title:"Opening page",url:event.openUrl!,back:false,forward:false,loading:true}]);
        select(event.id);workspace.showBrowser();return;
      }
      // No room for the tab Jarvis asked for: say so at once, so the command does not wait for a pane that never comes.
      if(event.openUrl && !ids.has(event.id)){void api.panelBrowser(event.id,"close").catch(()=>{});return;}
      if(!ids.has(event.id))return;
      // Jarvis opens an address in this existing tab: show it in the pane from any page, in place of a result, and drop
      // a draft or an old error. Main navigates once the pane has placed the tab, so nothing is loaded from here.
      if(event.reveal && event.revealUrl && externalWebUrl(event.revealUrl)){
        const {reveal,revealUrl}=event;
        if(focusAddress.current===event.id)focusAddress.current=null;
        setWeb(rows=>rows.map(r=>r.id===event.id?{...r,reveal,url:revealUrl,title:r.url?r.title:"Opening page",draft:undefined,error:"",loading:true}:r));
        select(event.id);workspace.showBrowser();return;
      }
      if(event.closed){ids.delete(event.id);setWeb(rows=>rows.filter(r=>r.id!==event.id));return;}
      if(event.operation!==undefined){setWeb(rows=>rows.map(r=>r.id===event.id?{...r,operation:event.operation}:r));return;}
      if(event.focused){select(event.id);return;}
      if(event.popup){newTab(event.popup);return;}
      setWeb(rows=>rows.map(r=>r.id===event.id?{...r,...event,title:event.title||(externalWebUrl(event.url)?new URL(event.url!).hostname:r.title)}:r));
    });
    return ()=>{unsubscribe?.();for(const id of ids)void api?.panelBrowser(id,"close").catch(()=>{});ids.clear();};
  },[api,account]);
  const {front,focusRevision}=workspace.display;
  useEffect(()=>{if(front)select(key(front));},[front,focusRevision]);
  const items=[...web.map(t=>({id:t.id,title:t.title,web:t})),...workspace.display.windows.filter(r=>!r.minimised).map(result=>({id:key(result.id),title:result.view.title,result}))];
  const exists=(id:string|null)=>items.some(t=>t.id===id);
  const first=exists(selection.first)?selection.first:items.find(t=>t.id!==selection.second)?.id??items[0]?.id??null;
  const second=selection.split?(exists(selection.second)&&selection.second!==first?selection.second:items.find(t=>t.id!==first)?.id??null):null;
  function split(){
    if(selection.split){setSelection({first:selection.active===1?second??first:first,second:null,active:0,split:false});return;}
    const left=first??newTab(),right=items.find(t=>t.id!==left)?.id??newTab();
    if(left&&right)setSelection({first:left,second:right,active:1,split:true});
  }
  function close(id:string){
    if(own.current.delete(id)){void api?.panelBrowser(id,"close").catch(()=>{});setWeb(rows=>rows.filter(r=>r.id!==id));}
    else if(id.startsWith("result:"))workspace.close(id.slice(7));
    setSelection(s=>{
      const other=id===first?second:first;
      if(s.split&&items.length<=2)return {first:other,second:null,active:0,split:false};
      return {...s,first:s.first===id?null:s.first,second:s.second===id?null:s.second};
    });
  }
  const lastSignature=useRef("");
  const active=selection.active===1?second:first;
  useLayoutEffect(()=>{
    if(active&&own.current.has(active))recentWeb.current=[active,...recentWeb.current.filter(id=>id!==active&&own.current.has(id))];
    const preferredWebId=preferredWeb();
    const controller={
      preferredWebId,
      windows:web.map(t=>({viewId:t.id,title:t.title.slice(0,200),placement:"auto" as const,state:"open" as const})),
      active:active?.replace(/^result:/,"")??null,
      focus:(id:string)=>{if(!own.current.has(id))return false;select(id);return true;},
      close,
      arrange:(split:boolean,requested?:string[])=>{
        const ids=requested?.map(id=>own.current.has(id)?id:key(id))??items.map(t=>t.id);
        if(!ids.length||requested&&ids.length>2||ids.some(id=>!exists(id))||split&&ids.length<2)return false;
        setOrientation("columns");
        setSelection({first:ids[0],second:split?ids[1]:null,active:0,split});return true;
      }
    };
    workspace.panel.current=controller;
    const signature=JSON.stringify([controller.windows,controller.active,preferredWebId,first,second]);
    if(lastSignature.current!==signature){lastSignature.current=signature;workspace.publishPanel();}
    return ()=>{workspace.panel.current=null;};
  });
  return {items,first,second,selection,width,setWidth,proportions,setProportions,orientation,setOrientation,newTab,openWeb,select,close,split,navigate,editAddress,focusAddress,setActive:(active:0|1)=>setSelection(s=>s.active===active?s:{...s,active})};
}
export type PanelTabs=ReturnType<typeof usePanelTabs>;
export type BrowserTab=WebTab;
