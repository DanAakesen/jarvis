import { useMemo, useState } from "react";
import { ArrowUpRight, MagnifyingGlass } from "@phosphor-icons/react";
import { Button, SelectField } from "../ui/Controls";
import { useWorkspaceRead } from "../ui/useWorkspaceRead";
import { FactoryReadStatus as ReadStatus } from "./FactoryReadStatus";
import "./desktop-results.css";

type Node={id:string;title:string;path:string;folder:string;directory:string;degree:number;openTaskCount?:number};
type Graph={nodes:Node[];edges:{source:string;target:string;type:string}[];updatedAt:string;taskCountsPartial?:boolean};
const valid=(g:Graph)=>Array.isArray(g?.nodes)&&Array.isArray(g?.edges)&&g.nodes.every(n=>n.id&&typeof n.title==="string"&&n.path&&typeof n.directory==="string");
function preview():Graph {
  return {updatedAt:new Date().toISOString(),nodes:[["release","Release review","Work/Projects"],["move","Moving checklist","Personal/Home"],["desk","Desk setup",""]].map(([id,title,folder],i)=>({id,path:id,title,directory:folder,folder:folder.split("/")[0],degree:i===1?2:1,openTaskCount:i===0?1:0})),edges:[{source:"move",target:"desk",type:"link"},{source:"move",target:"release",type:"similar"}]};
}
export function DesktopGraph({account,onNote,initial="",highlight=[]}:{account:string|null;onNote:(path:string,directory:string)=>void;initial?:string;highlight?:string[]}) {
  const read=useWorkspaceRead(account,"graph",{},preview,valid);
  const [query,setQuery]=useState(initial),[folder,setFolder]=useState(""),[selected,setSelected]=useState(""),[limit,setLimit]=useState(60);
  const g=read.data;
  const nodes=useMemo(()=>g?.nodes.filter(n=>(!folder||n.folder===folder)&&(!query||[n.title,n.path].some(s=>s.toLowerCase().includes(query.toLowerCase())))).sort((a,b)=>b.degree-a.degree||a.title.localeCompare(b.title))??[],[g,query,folder]);
  const top=nodes.slice(0,limit),chosen=nodes.find(n=>n.id===selected);
  const points=useMemo(()=>{
    const list=nodes.slice(0,60);
    const folders=[...new Set(list.map(n=>n.folder))].sort();
    const positions=new Map<string,{x:number;y:number}>();
    folders.forEach((f,i)=>{
      const part=list.filter(n=>n.folder===f),angle=i*2*Math.PI/folders.length-Math.PI/2;
      const cx=320+(folders.length>1?160*Math.cos(angle):0),cy=173+(folders.length>1?75*Math.sin(angle):0);
      part.forEach((n,j)=>{const a=j*2.39996;const radius=part.length===1?0:Math.sqrt((j+.25)/part.length)*Math.min(82,20+part.length*6);positions.set(n.id,{x:cx+Math.cos(a)*radius,y:cy+Math.sin(a)*radius});});
    });
    return positions;
  },[nodes]);
  return <div className="graph-page"><div className="graph-tools"><label className="ui-search"><MagnifyingGlass size={18}/><input aria-label="Find notes in graph" placeholder="Find notes" type="search" value={query} onChange={e=>{setQuery(e.target.value);setLimit(60);}}/></label>
    <SelectField label="Folder" value={folder} onChange={v=>{setFolder(v);setLimit(60);}}><option value="">All folders</option>{[...new Set(g?.nodes.map(n=>n.folder).filter(Boolean))].sort().map(f=><option key={f}>{f}</option>)}</SelectField></div>
    <ReadStatus read={read}/>{g&&<><div className="graph-stage"><svg viewBox="0 0 640 340" role="img" aria-label={"Connections between "+points.size+" notes"}>
      {g.edges.filter(e=>points.has(e.source)&&points.has(e.target)).map((e,i)=><line key={i} x1={points.get(e.source)!.x} y1={points.get(e.source)!.y} x2={points.get(e.target)!.x} y2={points.get(e.target)!.y} strokeDasharray={e.type==="similar"?"4 3":undefined}/>)}
      {[...points].map(([id,p])=>{const n=nodes.find(n=>n.id===id)!;return <g key={id} onClick={()=>setSelected(id)} className="graph-node" data-current={selected===id||highlight.includes(n.path)}><title>{n.title}</title><circle cx={p.x} cy={p.y} r={Math.min(10,4+Math.sqrt(n.degree))}/>{(points.size<=12||selected===id)&&<text x={p.x} y={p.y+21} textAnchor="middle">{n.title.length>28?n.title.slice(0,27)+"…":n.title}</text>}</g>;})}
    </svg></div><div className="graph-summary"><span>{nodes.length} {nodes.length===1?"note":"notes"}{nodes.length>60?" · 60 most connected shown":""}</span>{chosen&&<Button variant="quiet" onClick={()=>onNote(chosen.path,chosen.directory)}>Open {chosen.title}<ArrowUpRight/></Button>}</div>
    <div className="graph-list">{top.map(n=><button key={n.id} onClick={()=>onNote(n.path,n.directory)}><span>{n.title}<small>{n.directory||"Vault"}</small></span><small>{n.degree} links</small><ArrowUpRight size={15}/></button>)}</div>{!nodes.length&&<p>No matching notes.</p>}{nodes.length>limit&&<Button onClick={()=>setLimit(n=>n+60)}>Show more notes</Button>}</>}</div>;
}
