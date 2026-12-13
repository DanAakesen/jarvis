import { Loading } from "../design/Loading";
import { useEffect, useState } from "react";
import { isModelCatalogue, type ModelCatalogue } from "@jarvis/contracts";
import { ArrowClockwise, HardDrives, Plus, WarningCircle } from "@phosphor-icons/react";
import { Pane, Row, Section } from "../settings/parts";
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
  return <Pane footer={<span className="jv-sub">Changes are possible only when the model list comes from Azure. Requests wait in Activity for your approval.</span>}>
    <div className="jv-setbar">
      <span className="jv-sub jv-grow">{list.data?.reason??(list.loading&&!list.data?"":deployments.length+(deployments.length===1?" deployment":" deployments"))}</span>
      <button type="button" className="jv-icon-btn jv-icon-btn--fill" aria-label="Refresh deployments" title="Refresh deployments" onClick={list.refresh}><ArrowClockwise/></button>
      {template&&<button type="button" className="jv-btn" disabled={!writable} onClick={()=>{setRemoving("");setAdding(!adding);}}>{!adding&&<Plus/>}{adding?"Cancel":"New deployment"}</button>}
    </div>
    {list.error&&<p className="jv-setalert" role="alert"><WarningCircle/>{list.error}</p>}
    {notice&&<p className="jv-setnote" role="status">{notice}</p>}
    {list.loading&&!list.data&&<Loading rows={4} bare/>}
    {adding&&template&&<form className="deployment-form" onSubmit={e=>{
      e.preventDefault();
      const form=new FormData(e.currentTarget);
      void request("createDeployment",{model:template.model,version:form.get("version"),sku:form.get("sku"),capacity:Number(form.get("capacity"))});
    }}>
      <fieldset className="jv-setfields" disabled={!writable}>
        <Section title="New deployment">
          <Row label="Model"><select className="jv-select" value={template.model} onChange={e=>setModel(e.target.value)}>
            {[...new Set(deployments.map(d=>d.model))].map(m=><option key={m} value={m}>{m}</option>)}</select></Row>
          <Row label="Version" help="Required"><span className="jv-field is-text jv-mono"><input name="version" key={"version"+template.name} defaultValue={template.version} required/></span></Row>
          <Row label="SKU" help="Required"><span className="jv-field is-text jv-mono"><input name="sku" key={"sku"+template.name} defaultValue={template.sku} required/></span></Row>
          <Row label="Capacity" help="1 to 100,000"><span className="jv-field"><input type="number" name="capacity" key={"capacity"+template.name} defaultValue={template.capacity} min={1} max={100000} required/></span><span className="jv-unit2">units</span></Row>
          <Row plain label="Send the request" help="You approve it in Activity before anything happens in Azure."><button type="submit" className="jv-btn jv-btn--primary">Request deployment</button></Row>
        </Section>
      </fieldset>
    </form>}
    {deployments.length?<Section>{deployments.map(d=><Row plain key={d.name} label={d.name}
      help={<>{d.model} · {d.version} · {d.sku} · {d.capacity} units<br/>{d.capabilities.join(" · ")}</>}>
      {removing===d.name?<><button type="button" className="jv-btn jv-btn--sm" disabled={busy} onClick={()=>setRemoving("")}>Cancel</button>
        <button type="button" className="jv-btn jv-btn--sm jv-btn--danger" disabled={!writable} onClick={()=>void request("deleteDeployment",{name:d.name})}>Request removal</button></>
        :<button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" aria-label={"Remove "+d.name} disabled={!writable} onClick={()=>{setAdding(false);setRemoving(d.name);}}>Remove…</button>}
    </Row>)}</Section>
      :!list.loading&&!list.error&&<div className="jv-empty" role="status"><HardDrives/>No deployments to show.</div>}
  </Pane>;
}
