import {useEffect,useState} from "react";
import { Row, Section } from "../settings/parts";
import {useWorkspaceRead} from "./useWorkspaceRead";
import {ModelPicker} from "./ModelPicker";
import {creationChoices,capacityInfo,changesFor,validOptions,type Deployment,type Options} from "./deployment-options";

const offline=():Options=>{throw Error("Sign in to discover models.");};
type Props={account:string|null;catalog?:Options;existing?:Deployment;busy:boolean;legacy:boolean;
  request:(operation:string,body:Record<string,unknown>)=>void};

export function DeploymentForm({account,catalog,existing,busy,legacy,request}:Props){
  const [name,setName]=useState(existing?.model??"");
  const model=name.trim();
  const [lookup,setLookup]=useState("");
  useEffect(()=>{const t=setTimeout(()=>setLookup(model),350);return ()=>clearTimeout(t);},[model]);
  const [manual,setManual]=useState(false);

  const [version,setVersion]=useState(existing?.version??"");
  const [sku,setSku]=useState(existing?.sku??"");
  const [capacity,setCapacity]=useState<string|undefined>(existing?String(existing.capacity):undefined);
  const [upgrade,setUpgrade]=useState("");
  const [policy,setPolicy]=useState("");
  const enabled=!!catalog&&!!lookup&&lookup===model;
  const result=useWorkspaceRead(account,"deploymentOptions",{model:lookup},offline,validOptions,enabled);
  const data=enabled&&!result.error?result.data:undefined;
  const models=data?.models.filter(m=>m.model===model)??[];
  const {preferred,needsDetails}=creationChoices(models);
  const detailed=manual||legacy||!!existing||needsDetails;
  const selectedVersion=version||preferred?.version||"";
  const item=models.find(m=>m.version===selectedVersion);
  const selectedSku=sku||(item?.skus.length===1&&["Standard","GlobalStandard","DataZoneStandard"].includes(item.skus[0].sku)?item.skus[0].sku:"");
  const defaultUnits=item?.skus.find(s=>s.sku===selectedSku)?.defaultCapacity;
  const units=capacity??String(defaultUnits??"");
  const type=item?.skus.find(s=>s.sku===selectedSku);
  const filters=type?.supportsContentFilter?(data?.contentFilters??catalog?.contentFilters):undefined;
  const editable=(key:string)=>!existing||existing.editableFields.includes(key);
  const reset=()=>{setUpgrade("");setPolicy("");setCapacity(existing?String(existing.capacity):undefined);};
  const fields={version:selectedVersion,sku:selectedSku,capacity:Number(units),...(upgrade?{versionUpgradeOption:upgrade}:{}),...(policy?{raiPolicyName:policy}:{})};
  const changes=existing?changesFor(existing,fields):{};
  const ready=!!model&&(legacy||!!data&&models.length>0&&(!detailed||!!type&&type.availableCapacity!==0&&type.quotaRemaining!==0&&Number(units)>0))&&(!existing||!!Object.keys(changes).length);
  return <form className="deployment-form" onSubmit={e=>{
    e.preventDefault();
    if(!ready||busy)return;
    if(existing)request("updateDeployment",{name:existing.name,...changes});
    else request("createDeployment",detailed?{model,...fields}:{model});
  }}>
    <fieldset className="jv-setfields" disabled={busy}>
      <Section title={existing?"Edit "+existing.name:"New deployment"}>
        {existing?<Row plain label={model} help={existing.version+" · "+sku+" · "+existing.capacity+" units"}/>:
          <Row plain label="Model name" help={legacy?"This server requires a model already deployed in Foundry.":"Type a Foundry model ID or choose a suggestion."}>
            <ModelPicker value={name} options={[...new Set(catalog?.models.map(m=>m.model))]} change={value=>{setName(value);setVersion("");setSku("");reset();}}/>
          </Row>}
        {catalog&&model&&<Row plain label={data?.region??catalog.region??"Region unknown"} help={result.error||(!data?"Checking availability…":!models.length?"No matching model in this resource.":models.map(m=>m.format+" "+m.version+(m.isDefaultVersion?" (default)":"")).join(" · "))}>
          {!existing&&!needsDetails&&<button type="button" className="jv-btn jv-btn--sm" aria-expanded={manual} onClick={()=>setManual(!manual)}>{manual?"Use defaults":"Configure"}</button>}
        </Row>}
        {detailed&&<>
          {editable("version")&&<Row label="Version">{legacy?<span className="jv-field"><input value={version} onChange={e=>setVersion(e.target.value)} required/></span>:
            <select className="jv-select" required value={selectedVersion} onChange={e=>{setVersion(e.target.value);if(!existing)setSku("");reset();}}>
              <option value="">Choose version</option>{models.filter(m=>!existing||m.skus.some(s=>s.sku===sku)).map(m=><option key={m.version} value={m.version}>{m.version}{m.isDefaultVersion?" (default)":""}</option>)}
            </select>}</Row>}
          {!existing&&<Row plain label="Deployment type" help={type?<>{type.sku==="GlobalStandard"?"Global processing":type.sku==="DataZoneStandard"?"Processing within the resource’s data zone":"Deployment resource"} · {data?.region??catalog?.region??"Region unknown"}
            {!!type.regions?.length&&<details><summary>View availability in {type.regions.length} regions</summary>{type.regions.join(" · ")}</details>}</>:"Choose how Azure will host and bill this model."}>{legacy?<span className="jv-field"><input value={sku} onChange={e=>setSku(e.target.value)} required/></span>:
            <select className="jv-select" aria-label="Deployment type" required value={selectedSku} onChange={e=>{setSku(e.target.value);reset();setCapacity(String(item?.skus.find(s=>s.sku===e.target.value)?.defaultCapacity??""));}}>
              <option value="">Choose type</option>{item?.skus.map(s=><option key={s.sku} value={s.sku} disabled={s.availableCapacity===0||s.quotaRemaining===0}>{s.sku}{s.availableCapacity===0||s.quotaRemaining===0?" (unavailable)":""}</option>)}
            </select>}</Row>}
          {editable("capacity")&&<Row label="Capacity" help={[type&&["GlobalStandard","DataZoneStandard","Standard"].includes(type.sku)?"Units set request and token limits per minute. Rates vary by model.":null,capacityInfo(type)].filter(Boolean).join(" ")}><span className="jv-field"><input type="number" value={units}
            onChange={e=>setCapacity(e.target.value)} min={type?.minCapacity??1} max={type?.maxCapacity??100000} step={type?.capacityStep??1} required/></span><span className="jv-unit2">units</span></Row>}
          {editable("versionUpgradeOption")&&!!type?.versionUpgradeOptions?.length&&<Row label="Version upgrades"><select className="jv-select" value={upgrade} onChange={e=>setUpgrade(e.target.value)}>
            <option value="">{existing?.versionUpgradeOption??"Default"}</option>{type.versionUpgradeOptions.map(v=><option key={v}>{v}</option>)}</select></Row>}
          {editable("raiPolicyName")&&!!filters?.length&&<Row label="Content filter"><select className="jv-select" value={policy} onChange={e=>setPolicy(e.target.value)}>
            <option value="">{existing?.raiPolicyName??"Default"}</option>{filters.map(v=><option key={v}>{v}</option>)}</select></Row>}
        </>}
        <Row plain label="Review in Activity" help="Azure changes require approval."><button type="submit" disabled={!ready} className="jv-btn jv-btn--primary">{existing?"Request update":"Request deployment"}</button></Row>
      </Section>
    </fieldset>
  </form>;
}
