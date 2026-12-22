import {foundryRoles,type SettingsReport} from "./settings-fields";
import {notify} from "../design/Feedback";
import {DeploymentForm} from "./DeploymentForm";
import {validOptions,removalRequest,checkRemovalReceipt,type DeploymentTarget,type Options} from "./deployment-options";
import { Loading } from "../design/Loading";
import { useEffect, useState } from "react";
import { isModelCatalogue, type ModelCatalogue } from "@jarvis/contracts";
import { ArrowClockwise, HardDrives, Plus, WarningCircle } from "@phosphor-icons/react";
import { Pane, Row, Section } from "../settings/parts";
import { useWorkspaceRead } from "./useWorkspaceRead";

const unavailable=():Options=>{throw Error("Sign in to discover models.");};
const preview=():ModelCatalogue=>({source:"fallback",deployments:[],reason:"Sign in to view available models."});

export function ModelDeployments({account,onRefresh,report}:{account:string|null;onRefresh:()=>void;report:SettingsReport}) {
  const list=useWorkspaceRead(account,"models",{},preview,isModelCatalogue);
  const options=useWorkspaceRead(account,"deploymentOptions",{},unavailable,validOptions,!!account);
  const catalog=options.error?undefined:options.data;
  const [editing,setEditing]=useState("");
  const existing=catalog?.deployments.find(d=>d.name===editing);
  const [adding,setAdding]=useState(false);
  const [removing,setRemoving]=useState<DeploymentTarget|null>(null);
  const [busy,setBusy]=useState(false);
  const [pendingName,setPendingName]=useState("");
  const deployments=list.data?.deployments??[];
  const entries=[...(catalog?.deployments??[]),...deployments.filter(d=>!catalog?.deployments.some(item=>item.name===d.name))];
  const [filter,setFilter]=useState(""),[open,setOpen]=useState("");
  const matches=entries.filter(d=>[d.name,d.model,d.version,d.sku,...("provisioningState" in d?[...d.activeRoles??[],...d.capabilities??[]]:[]),...deployments.find(m=>m.name===d.name)?.capabilities??[]].some(v=>v.toLowerCase().includes(filter.trim().toLowerCase())));
  const refreshList=()=>{setRemoving(null);list.refresh();options.refresh();};
  const refresh=()=>{refreshList();onRefresh();};
  const writable=list.data?.source==="arm"&&!list.error&&!list.loading&&!options.loading&&!busy;
  useEffect(()=>{
    const closed=(e:Event)=>{if(e.target instanceof HTMLElement&&e.target.matches("dialog.attention-sheet"))refreshList();};
    document.addEventListener("close",closed,true);
    const off=window.jarvisWindow?.onWorkspaceEvent(e=>{if(e.type==="settings_changed")refreshList();else if(pendingName&&e.type==="now")refresh();});
    return ()=>{off?.();document.removeEventListener("close",closed,true);};
  },[pendingName]);
  async function request(operation:string,body:Record<string,unknown>){
    if(!writable||!window.jarvisWindow)return;
    setBusy(true);
    setPendingName("");
    try{
      if(operation==="deleteDeployment"){
        if(!removing||removing.name!==body.name)throw Error("Select the deployment again.");
        body=removalRequest(removing,entries,deployments);
        setRemoving(null);
      }
      const result=await window.jarvisWindow.workspace<{name:string;status:string}>(operation,body);
      if(result.status!=="running"||!result.name)throw Error("Refresh to check the deployment.");
      if(operation==="deleteDeployment")checkRemovalReceipt(String(body.name),result.name);
      setPendingName(result.name);
      notify(operation==="deleteDeployment"?"Removal requested for "+result.name+". Only approve if the deployment name matches.":"Request submitted for "+result.name+". Review it in Activity.");
      setAdding(false);setEditing("");
      setRemoving(null);
    }catch(e){notify(e instanceof Error?e.message:"Request failed.",{error:true});}
    finally{setBusy(false);}
  }
  return <Pane>
    <div className="jv-setbar">
      <span className="jv-sub jv-grow">{list.data?.reason??(list.loading&&!list.data?"":(catalog?.region?catalog.region+" · ":"")+entries.length+(entries.length===1?" deployment":" deployments"))}</span>
      <button type="button" className="jv-icon-btn jv-icon-btn--fill" aria-label="Refresh deployments" title="Refresh deployments" onClick={refresh}><ArrowClockwise/></button>
      <button type="button" className="jv-btn" disabled={!writable} onClick={()=>{setRemoving(null);setPendingName("");setEditing("");setAdding(!adding);}}>{!adding&&<Plus/>}{adding?"Cancel":"New deployment"}</button>
    </div>
    {list.error&&<p className="jv-setalert" role="alert"><WarningCircle/>{list.error}</p>}
    {list.loading&&!list.data&&<Loading rows={4} bare/>}
    {options.error&&account&&<p className="jv-setalert" role="alert">Foundry options unavailable. Only manual requests for existing models are supported. {options.error}</p>}
    {adding&&<DeploymentForm key={catalog?"catalog":"manual"} account={account} catalog={catalog} busy={!writable} legacy={!catalog} request={request}/>}
    {existing&&<DeploymentForm key={JSON.stringify(existing)} existing={existing} account={account} catalog={catalog} busy={!writable} legacy={false} request={request}/>}
    {!!entries.length&&<label className="jv-field"><input type="search" aria-label="Filter deployments" placeholder="Find a deployment, model or capability" value={filter} onChange={e=>{setRemoving(null);setFilter(e.target.value);}}/></label>}
    {matches.length?<Section title="Deployments">{matches.map(d=>{
      const details=deployments.find(v=>v.name===d.name);
      const state="provisioningState" in d?d:undefined;
      const roles=state?.provisioningState==="Succeeded"?foundryRoles(report,d.name):{active:[],compatible:[]};
      const active=state?.activeRoles??roles.active;
      const compatible=roles.compatible.filter(role=>!active.includes(role));
      const protectedModel=!!state?.inUse||!!active.length;
      const capabilities=state?.capabilities??details?.capabilities;
      const expanded=open===d.name;
      const usage=active.length?"In use · "+active.join(", "):protectedModel?"In use":"";
      const facts=[d.model,d.capacity+" units",state?.provisioningState].filter(Boolean).join(" · ");
      const more=[["Version",d.version],["SKU",d.sku],["Upgrade",state?.versionUpgradeOption],["Content filter",state?.raiPolicyName],
        ["Capabilities",capabilities?.join(" · ")],["Reasoning",details?.reasoningEfforts.some(level=>level!=="none")?details.reasoningEfforts.join(" · "):undefined],
        ["Can serve",compatible.join(", ")]].filter((item):item is [string,string]=>!!item[1]);
      return <Row plain key={d.name} label={d.name}
        help={<>{facts}
          {expanded&&<dl className="jv-setdetails" data-deployment-details={d.name}>{more.map(([key,value])=><div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>}
          {removing?.name===d.name&&<><br/><strong>Remove deployment “{removing.name}” from Azure?</strong><br/>Model {removing.model} · {removing.version} · {removing.sku} · {removing.capacity} units.<br/> Approve the request in Activity. Deployments assigned to active roles are protected. Reassign those roles before removal.</>}</>}>
        {removing?.name===d.name?<><button type="button" className="jv-btn jv-btn--sm" disabled={busy} onClick={()=>setRemoving(null)}>Cancel</button>
          <button type="button" className="jv-btn jv-btn--sm jv-btn--danger" disabled={!writable||protectedModel} onClick={()=>void request("deleteDeployment",{name:removing.name})}>Request removal of {removing.name}</button></>
          :<>
            {usage&&<span className="jv-status"><i className="jv-dot"/>{usage}</span>}
            {!!more.length&&<button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" aria-expanded={expanded} aria-label={"Details for "+d.name} onClick={()=>setOpen(expanded?"":d.name)}>{expanded?"Hide":"Details"}</button>}
            {state?.editableFields.some(k=>["capacity","version","versionUpgradeOption","raiPolicyName"].includes(k))&&<button type="button" className="jv-btn jv-btn--sm" disabled={!writable}
              onClick={()=>{setAdding(false);setEditing(editing===d.name?"":d.name);setRemoving(null);setPendingName("");document.querySelector(".jv-settings__body")?.scrollTo(0,0);}}>{editing===d.name?"Cancel":"Edit"}</button>}
            {details&&<button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" aria-label={"Remove "+d.name} disabled={!writable||protectedModel||!!removing}
              onClick={()=>{setAdding(false);setEditing("");setRemoving({...d});}}>Remove…</button>}
          </>}
      </Row>;
    })}</Section>:!list.loading&&!list.error&&<div className="jv-empty" role="status"><HardDrives/>{entries.length?"No matching deployments.":"No deployments to show."}</div>}
  </Pane>;
}
