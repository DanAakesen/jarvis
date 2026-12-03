import { useLayoutEffect, useEffect, useRef, useState } from "react";
import type { WorkspaceDisplay } from "./useWorkspaceDisplay";
import { externalWebUrl } from "../../shared/markdown-links.mjs";

type WebTab={chrome?:boolean;id:string;title:string;url:string;back:boolean;forward:boolean;loading:boolean;shared?:boolean;error?:string};
type Selection={first:string|null;second:string|null;active:0|1;split:boolean};
const single=():Selection=>({first:null,second:null,active:0,split:false});
const key=(id:string)=>"result:"+id;
export function usePanelTabs(workspace:WorkspaceDisplay,account:string|null) {
  const [orientation,setOrientation]=useState<"stack"|"columns">("stack");
  const [width,setWidth]=useState(40);
  const [proportions,setProportions]=useState({stack:50,columns:50});
  const [web,setWeb]=useState<WebTab[]>([]);
  const [selection,setSelection]=useState<Selection>(single);
  const own=useRef(new Set<string>());
  const api=window.jarvisWindow;
  function select(id:string){
    setSelection(s=>{
      if(!s.split)return {...s,first:id,active:0};
      if(s.first===id)return {...s,active:0};
      if(s.second===id)return {...s,active:1};
      return s.active?{...s,second:id}:{...s,first:id};
    });
  }
  function newTab(url?:string,isolated=false){
    const id="web-"+crypto.randomUUID();
    if(own.current.size>=16||own.current.size+workspace.display.windows.length>=32)return null;
    own.current.add(id);
    const item={id,title:"New tab",url:"",back:false,forward:false,loading:false};
    setWeb(v=>[...v,item]);select(id);
    if(url && api && !isolated){
      void api.panelBrowser(id,"chrome",url).catch(()=>{
        setWeb(rows=>rows.map(r=>r.id===id?{...r,error:"Could not open your Dan profile."}:r));
      });
    }else if(url)void navigate(id,url);
    else void api?.panelBrowser(id,"register").catch(()=>{});
    return id;
  }
  async function navigate(id:string,raw:string){
    const text=raw.trim();
    const url=externalWebUrl(/^[a-z][a-z0-9+.-]*:/i.test(text)?text:"https://"+text);
    const error=(msg:string)=>setWeb(rows=>rows.map(r=>r.id===id?{...r,error:msg}:r));
    if(!url){error("Enter a web address.");return;}
    if(!api){error("Live browsing is available in the Windows app.");return;}
    setWeb(rows=>rows.map(r=>r.id===id?{...r,url,loading:true,error:""}:r));
    try{await api.panelBrowser(id,"navigate",url);}catch(e){if(own.current.has(id))error(e instanceof Error?e.message:"Could not open this page.");}
  }
  useEffect(()=>{
    const ids=own.current;
    setWeb([]);setSelection(single());
    const unsubscribe=api?.onPanelBrowser(event=>{
      if(event.openUrl && externalWebUrl(event.openUrl) && !ids.has(event.id) && ids.size<16){
        ids.add(event.id);
        setWeb(rows=>[...rows,{id:event.id,title:"Opening page",url:event.openUrl!,back:false,forward:false,loading:true}]);
        select(event.id);workspace.showBrowser();return;
      }
      if(!ids.has(event.id))return;
      if(event.closed){ids.delete(event.id);setWeb(rows=>rows.filter(r=>r.id!==event.id));return;}
      if(event.focused){select(event.id);return;}
      if(event.popup){newTab(event.popup,true);return;}
      setWeb(rows=>rows.map(r=>r.id===event.id?{...r,...event,...(event.chrome?{error:""}:{}),title:event.title||(externalWebUrl(event.url)?new URL(event.url!).hostname:r.title)}:r));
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
    const controller={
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
    const signature=JSON.stringify([controller.windows,controller.active,first,second]);
    if(lastSignature.current!==signature){lastSignature.current=signature;workspace.publishPanel();}
    return ()=>{workspace.panel.current=null;};
  });
  return {items,first,second,selection,width,setWidth,proportions,setProportions,orientation,setOrientation,newTab,select,close,split,navigate,setActive:(active:0|1)=>setSelection(s=>s.active===active?s:{...s,active})};
}
export type PanelTabs=ReturnType<typeof usePanelTabs>;
export type BrowserTab=WebTab;
