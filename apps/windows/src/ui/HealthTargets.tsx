import { useCallback,useState } from "react";
import { Button } from "./Controls";
import { useWorkspaceRead } from "./useWorkspaceRead";
type Target={targets:Record<string,number|null>;bounds:Record<string,{label:string;min:number;max:number;unit:string}>};
const keys={training:["gymSessionsPerWeek","runSessionsPerWeek","dailySteps"],nutrition:["restingKcal","deficitKcal","proteinGrams"]};
const preview:Record<string,Target>={
  training:{targets:{gymSessionsPerWeek:3,runSessionsPerWeek:null,dailySteps:8000},bounds:{gymSessionsPerWeek:{label:"Gym sessions per week",min:0,max:14,unit:"sessions"},runSessionsPerWeek:{label:"Runs per week",min:0,max:14,unit:"runs"},dailySteps:{label:"Daily steps",min:0,max:100000,unit:"steps"}}},
  nutrition:{targets:{restingKcal:null,deficitKcal:null,proteinGrams:null},bounds:{restingKcal:{label:"Resting energy",min:0,max:10000,unit:"kcal"},deficitKcal:{label:"Energy deficit",min:0,max:5000,unit:"kcal"},proteinGrams:{label:"Daily protein",min:0,max:500,unit:"g"}}}
};
export function HealthTargets({account,training}:{account:string|null;training:boolean}){
  const kind=training?"training":"nutrition",list=keys[kind];
  const sample=useCallback(()=>preview[kind],[kind]);
  const validate=useCallback((r:Target)=>!!r?.targets&&!!r.bounds&&list.every(k=>Object.hasOwn(r.targets,k)&&typeof r.bounds[k]?.min==="number"&&typeof r.bounds[k]?.max==="number"),[list]);
  const read=useWorkspaceRead(account,kind+"Targets",{},sample,validate);
  const [edits,setEdits]=useState<Record<string,string>>({}),[saved,setSaved]=useState<Target|null>(null),[error,setError]=useState(""),[busy,setBusy]=useState(false);
  const report=saved??read.data;
  if(!report)return <p role="status">{read.error??"Loading targets…"}{read.error&&<Button onClick={read.refresh}>Retry</Button>}</p>;
  return <form onSubmit={async e=>{
    e.preventDefault();if(busy)return;setBusy(true);setError("");
    try{
      const values=Object.fromEntries(Object.entries(edits).map(([k,v])=>[k,v===""?null:Number(v)]));
      const result=window.jarvisWindow?await window.jarvisWindow.workspace<Target>(training?"saveTrainingTargets":"saveNutritionTargets",values):(preview[kind]={...report,targets:{...report.targets,...values}});
      if(!validate(result))throw new Error("Refresh to confirm the saved targets.");setSaved(result);setEdits({});
    }catch(e){setError(e instanceof Error?e.message:"Could not save targets.");}finally{setBusy(false);}
  }}><fieldset className="settings-fields" disabled={busy}>{list.map(k=><label key={k}><span>{report.bounds[k].label} · {report.bounds[k].unit}</span><input className="ui-field" type="number" step={1} min={report.bounds[k].min} max={report.bounds[k].max} placeholder="Unset" value={edits[k]??report.targets[k]??""} onChange={e=>{const value=e.target.value;setEdits(prev=>{const next={...prev,[k]:value};if(value===String(report.targets[k]??""))delete next[k];return next;});}}/></label>)}</fieldset>
    {error&&<p role="alert">{error}</p>}{!!Object.keys(edits).length&&<div className="settings-save"><Button onClick={()=>setEdits({})} disabled={busy}>Discard</Button><Button type="submit" variant="primary" disabled={busy}>Save targets</Button></div>}
  </form>;
}
