import { useState } from "react";
import { ArrowClockwise, CheckCircle, WarningCircle, MinusCircle } from "@phosphor-icons/react";
import { Button, IconButton } from "../ui/Controls";
import { useWorkspaceRead } from "../ui/useWorkspaceRead";
import "./desktop-insights.css";

type Tone="down"|"degraded"|"unknown"|"ok";
type Check={id:string;status:Tone;checkedAt:string;details?:Record<string,unknown>;reason?:string};
type Mirror={state:string;lastSuccessAt?:string;lastRunAt?:string;reason?:string;guardReasons?:string[];counts?:Record<string,number>;conflictPaths?:string[]};
type Snapshot={checkedAt:string;entries:Check[];smoke?:{entries:Check[];checkedAt:string};vaultMirror?:Mirror};
const names:Record<string,string>={database:"Database","foundry.chat":"Chat","foundry.voice":"Voice","foundry.embeddings":"Embeddings",vault_index:"Vault index",github_app:"GitHub",google:"Google",desktop_app:"Desktop app",runner:"Runner",deployed_commit:"Deployed revision",last_error:"Last error"};
const ranks:Tone[]=["down","degraded","unknown","ok"];
const labels:Record<Tone,string>={ok:"Healthy",down:"Down",degraded:"Degraded",unknown:"Unconfirmed"};
const pretty=(s:string)=>s.replace(/([a-z])([A-Z])/g,"$1 $2").replace(/[._-]/g," ");
const when=(s:string)=>new Date(s).toLocaleString();
function valid(r:Snapshot) {const check=(e:Check)=>e && typeof e.id==="string" && ranks.includes(e.status) && Number.isFinite(Date.parse(e.checkedAt));return !!r && Number.isFinite(Date.parse(r.checkedAt)) && Array.isArray(r.entries) && r.entries.length>0 && r.entries.every(check) && (!r.smoke || Array.isArray(r.smoke.entries) && r.smoke.entries.every(check));}
function sample():Snapshot {
  const checkedAt=new Date().toISOString();
  return {checkedAt,entries:Object.keys(names).map(id=>({id,checkedAt,status:id==="desktop_app"?"degraded":"ok",details:id==="desktop_app"?{reason:"Waiting for the desktop app heartbeat"}:{}})),vaultMirror:{state:"healthy",lastSuccessAt:checkedAt,counts:{conflicts:0,pendingWriteBack:0}}};
}
function tone(e:Check):Tone {
  const d=e.details;
  if(d?.runtimeProbe==="runtime" && Date.parse(e.checkedAt)>Date.now()+30000)return "unknown";
  if(e.status!=="unknown" || !["foundry.chat","foundry.voice","foundry.embeddings","runner"].includes(e.id) || !d || d.configured===false)return e.status;
  if(d.runtimeProbe==="stale")return Date.parse(e.checkedAt)<=Date.now()+30000 && ranks.includes(d.lastRuntimeStatus as Tone)?d.lastRuntimeStatus as Tone:"unknown";
  if(d.configured===true && !d.reason && (d.runtimeProbe==="not_run" || d.healthProbe==="not_run" || d.catalogue==="live" && d.deploymentAvailable===true))return "ok";
  return e.status;
}
function ServiceRow({check}:{check:Check}){
  const value=tone(check),Icon=value==="ok"?CheckCircle:value==="unknown"?MinusCircle:WarningCircle;
  return <details className="service-row"><summary><Icon size={20} className={"tone-"+value}/><span>{names[check.id]??pretty(check.id)}</span><small>{labels[value]}</small></summary>
    <div><small>Checked {when(check.checkedAt)}</small>{check.reason&&<p>{pretty(check.reason)}</p>}
      {Object.entries(check.details??{}).filter(([,v])=>typeof v==="string" || typeof v==="number" || typeof v==="boolean").map(([k,v])=><div className="insight-pair" key={k}><span>{pretty(k)}</span><span>{typeof v==="boolean"?(v?"Yes":"No"):String(v)}</span></div>)}
    </div></details>;
}
export function DesktopStatus({account}:{account:string|null}) {
  const [issues,setIssues]=useState(false);
  const read=useWorkspaceRead(account,"status",{},sample,valid);
  const report=read.data, ordered=[...(report?.entries??[])].sort((a,b)=>ranks.indexOf(tone(a))-ranks.indexOf(tone(b)));
  const attention=ordered.filter(e=>tone(e)!=="ok"), m=report?.vaultMirror;
  return <div className="insights-page"><div className="insight-controls">
    <Button variant="pill" aria-pressed={!issues} onClick={()=>setIssues(false)}>All services</Button><Button variant="pill" aria-pressed={issues} onClick={()=>setIssues(true)}>Needs attention</Button><IconButton label="Refresh service status" onClick={read.refresh}><ArrowClockwise size={18}/></IconButton>
  </div>{read.loading&&<p role="status">Checking services…</p>}{read.error&&<p role="alert">{read.error}</p>}
  {report&&<><section className="insight-card"><h2>Service checks</h2><strong className="insight-total">{ordered.length-attention.length} / {ordered.length} healthy</strong><p>Checked {when(report.checkedAt)}</p>
    {(issues?attention:ordered).map(e=><ServiceRow key={e.id} check={e}/>)}{issues&&!attention.length&&<p>All services are healthy.</p>}</section>
    <div className="insight-grid">{m&&<section className="insight-card"><h2>Vault mirror</h2><strong>{pretty(m.state==="healthy" && m.lastSuccessAt && Date.now()-Date.parse(m.lastSuccessAt)>1800000?"stale":m.state)}</strong>
      {m.lastSuccessAt&&<p>Last successful sync · {when(m.lastSuccessAt)}</p>}{m.reason&&<p>{pretty(m.reason)}</p>}
      {m.guardReasons?.map(s=><p key={s}>{pretty(s)}</p>)}
      <details><summary>Sync details</summary>{Object.entries(m.counts??{}).map(([k,v])=><div className="insight-pair" key={k}><span>{pretty(k)}</span><span>{v}</span></div>)}{m.conflictPaths?.slice(0,10).map(p=><p key={p}>{p}</p>)}</details></section>}
      {report.smoke&&<section className="insight-card"><h2>Smoke checks</h2><p>{when(report.smoke.checkedAt)}</p>{report.smoke.entries.map(e=><ServiceRow key={e.id} check={e}/>)}</section>}
    </div></>}
  </div>;
}
