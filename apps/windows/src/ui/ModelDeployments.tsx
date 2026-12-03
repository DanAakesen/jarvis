import { useEffect, useState } from "react";
import { isModelCatalogue, type ModelCatalogue } from "@jarvis/contracts";
import { ArrowClockwise, Plus, Trash } from "@phosphor-icons/react";
import { Button, IconButton, SelectField } from "./Controls";
import { useWorkspaceRead } from "./useWorkspaceRead";

const preview=():ModelCatalogue=>({source:"fallback",deployments:[],reason:"Sign in to view available models."});

export function ModelDeployments({account}:{account:string|null}) {
  const list=useWorkspaceRead(account,"models",{},preview,isModelCatalogue);
  const [model,setModel]=useState("");
  const [adding,setAdding]=useState(false);
  const [removing,setRemoving]=useState("");
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState("");
  const deployments=list.data?.deployments??[];
  const template=deployments.find(d=>d.model===model)??deployments[0];
  const writable=list.data?.source==="arm"&&!busy;
  useEffect(()=>{
    if(!notice)return;
    return window.jarvisWindow?.onWorkspaceEvent(e=>{if(e.type==="now")list.refresh();});
  },[notice]);
  async function request(operation:string,body:Record<string,unknown>){
    if(!writable||!window.jarvisWindow)return;
    setBusy(true);
    setNotice("");
    try{
      const result=await window.jarvisWindow.workspace<{name:string;status:string}>(operation,body);
      if(result.status!=="running")throw Error("Refresh to check the deployment.");
      setNotice("Request submitted for "+result.name+". Review the approval in Activity, then refresh to verify the result.");
      setAdding(false);
      setRemoving("");
    }catch(e){setNotice(e instanceof Error?e.message:"Request failed.");}
    finally{setBusy(false);}
  }
  return <section className="saved-knowledge">
    <div className="settings-title">
      <span>{list.data?.reason??(list.loading?"Loading…":deployments.length+" deployments")}</span>
      <IconButton label="Refresh deployments" onClick={list.refresh}><ArrowClockwise size={18}/></IconButton>
      {template&&<Button disabled={!writable} onClick={()=>{setRemoving("");setAdding(!adding);}}><Plus size={16}/>{adding?"Cancel":"New deployment"}</Button>}
    </div>
    {list.error&&<p role="alert">{list.error}</p>}
    {notice&&<p role="status">{notice}</p>}
    {adding&&template&&<form className="deployment-form" onSubmit={e=>{
      e.preventDefault();
      const form=new FormData(e.currentTarget);
      void request("createDeployment",{model:template.model,version:form.get("version"),sku:form.get("sku"),capacity:Number(form.get("capacity"))});
    }}>
      <fieldset className="settings-fields" disabled={!writable}>
        <SelectField label="Model" value={template.model} onChange={setModel}>
          {[...new Set(deployments.map(d=>d.model))].map(m=><option key={m} value={m}>{m}</option>)}
        </SelectField>
        <label>Version<input className="ui-field" name="version" key={"version"+template.name} defaultValue={template.version} required/></label>
        <label>SKU<input className="ui-field" name="sku" key={"sku"+template.name} defaultValue={template.sku} required/></label>
        <label>Capacity<input className="ui-field" type="number" name="capacity" key={"capacity"+template.name} defaultValue={template.capacity} min={1} max={100000} required/></label>
        <Button type="submit" variant="primary">Request deployment</Button>
      </fieldset>
    </form>}
    {deployments.map(d=><article key={d.name}>
      <div className="insight-pair"><strong>{d.name}</strong><IconButton label={"Remove "+d.name} disabled={!writable} onClick={()=>{setAdding(false);setRemoving(d.name);}}><Trash size={16}/></IconButton></div>
      <p>{d.model} · {d.version} · {d.sku} · {d.capacity} units</p>
      <small>{d.capabilities.join(" · ")}</small>
      {removing===d.name&&<footer><Button disabled={busy} onClick={()=>setRemoving("")}>Cancel</Button><Button disabled={!writable} onClick={()=>void request("deleteDeployment",{name:d.name})}>Request removal</Button></footer>}
    </article>)}
  </section>;
}
