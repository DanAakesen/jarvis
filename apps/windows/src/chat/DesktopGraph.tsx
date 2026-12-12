import { useLayoutEffect, useMemo, useState } from "react";
import { ArrowUpRight, MagnifyingGlass } from "@phosphor-icons/react";
import { Button, SelectField } from "../design/Buttons";
import { useWorkspaceRead } from "../ui/useWorkspaceRead";
import { FactoryReadStatus as ReadStatus } from "./FactoryReadStatus";
import "./desktop-results.css";
import { NoteCloud } from "./NoteCloud";

type Node={id:string;title:string;path:string;folder:string;directory:string;degree:number;openTaskCount?:number};
export type Graph={nodes:Node[];edges:{source:string;target:string;type:string}[];updatedAt:string;taskCountsPartial?:boolean};
const empty:string[]=[];
export const validGraph=(g:Graph)=>Array.isArray(g?.nodes)&&Array.isArray(g?.edges)&&g.nodes.every(n=>n.id&&typeof n.title==="string"&&n.path&&typeof n.directory==="string");
export function previewGraph():Graph {
  return {updatedAt:new Date().toISOString(),nodes:[["release","Release review","Work/Projects"],["move","Moving checklist","Personal/Home"],["desk","Desk setup",""]].map(([id,title,folder],i)=>({id,path:id,title,directory:folder,folder:folder.split("/")[0],degree:i===1?2:1,openTaskCount:i===0?1:0})),edges:[{source:"move",target:"desk",type:"link"},{source:"move",target:"release",type:"similar"}]};
}
export function DesktopGraph({account,onNote,initial="",highlight=empty,search,onFolder,searchField}:{searchField?:React.ReactNode;search?:string;onFolder?:(folder:string)=>void;account:string|null;onNote:(path:string,directory:string)=>void;initial?:string;highlight?:string[]}) {
  const read=useWorkspaceRead(account,"graph",{},previewGraph,validGraph);
  const [query,setQuery]=useState(initial),[folder,setFolder]=useState(""),[selected,setSelected]=useState(""),[limit,setLimit]=useState(60);
  useLayoutEffect(()=>{setSelected("");setLimit(60);},[search]);
  const [browse,setBrowse]=useState(false);
  const showList=!search&&(search===undefined||browse);
  const g=read.data;
  const nodes=useMemo(()=>g?.nodes.filter(n=>(!folder||n.folder===folder)&&(!query||[n.title,n.path].some(s=>s.toLowerCase().includes(query.toLowerCase())))).sort((a,b)=>b.degree-a.degree||a.title.localeCompare(b.title))??[],[g,query,folder]);
  const matched=useMemo(()=>{
    const paths=new Set(highlight);
    return nodes.filter(n=>paths.has(n.path)).length;
  },[highlight,nodes]);
  const top=nodes.slice(0,limit),chosen=nodes.find(n=>n.id===selected);
  const neighbours=useMemo(()=>{
    const linked=new Set<string>();
    for(const edge of g?.edges ?? []){
      if(edge.source===selected)linked.add(edge.target);
      if(edge.target===selected)linked.add(edge.source);
    }
    return nodes.filter(n=>linked.has(n.id));
  },[g,nodes,selected]);
  return <div className="graph-page" data-browsing={!!searchField&&showList}><div className="graph-tools">{searchField}{search===undefined&&<label className="jv-field"><MagnifyingGlass size={18}/><input aria-label="Find notes in graph" placeholder="Find notes" type="search" value={query} onChange={e=>{setQuery(e.target.value);setLimit(60);setSelected("");}}/></label>}
    <SelectField label="Folder" value={folder} onChange={v=>{setFolder(v);onFolder?.(v);setLimit(60);setSelected("");}}><option value="">All folders</option>{[...new Set(g?.nodes.map(n=>n.folder).filter(Boolean))].sort().map(f=><option key={f}>{f}</option>)}</SelectField></div>
    <ReadStatus read={read}/>{g&&<>{nodes.length>0&&<NoteCloud onOpen={searchField?id=>{
      const node=nodes.find(n=>n.id===id);
      if(node)onNote(node.path,node.directory);
    }:undefined} search={search} nodes={nodes} edges={g.edges} selected={selected} highlight={highlight} onSelect={setSelected}/>}
    <div className="graph-summary" aria-live="polite">{searchField&&!search&&<Button variant="quiet" aria-expanded={browse} onClick={()=>setBrowse(!browse)}>{browse?"Hide list":"Browse notes"}</Button>}<span>{search?matched+" of ":""}{nodes.length} {nodes.length===1?"note":"notes"}</span>{chosen&&<Button variant="quiet" onClick={()=>onNote(chosen.path,chosen.directory)}>Open {chosen.title}<ArrowUpRight/></Button>}</div>
    {chosen&&neighbours.length>0&&<div className="note-neighbours" aria-label="Connected notes"><small>Connected</small>{neighbours.map(n=><Button key={n.id} variant="quiet" onClick={()=>setSelected(n.id)}>{n.title}</Button>)}</div>}
    {showList&&<div className="graph-list">{top.map(n=><button key={n.id} onClick={()=>onNote(n.path,n.directory)}><span>{n.title}<small>{n.directory||"Vault"}</small></span><small>{n.degree} links</small><ArrowUpRight size={15}/></button>)}{nodes.length>limit&&<Button onClick={()=>setLimit(n=>n+60)}>Show more notes</Button>}</div>}{!nodes.length&&<p>No matching notes.</p>}</>}</div>;
}
