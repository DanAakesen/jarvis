import {useContext,useState} from "react";
import {ArrowUpRight,Car,MagnifyingGlass,PersonSimpleWalk} from "@phosphor-icons/react";
import type {AppleMapsViewData} from "@jarvis/contracts";
import {useMapDraft} from "../ui/MapDrafts";
import {Button} from "../ui/Controls";
import {OpenPanelLink} from "../ui/OpenPanelLink";
import {mapLink} from "../../shared/map-link.mjs";
import "./map-result.css";

const modes=[["search","Search",MagnifyingGlass],["driving","Drive",Car],["walking","Walk",PersonSimpleWalk]] as const;
export function MapResult({data:{request:r,lookupId}}:{data:AppleMapsViewData}){
  const open=useContext(OpenPanelLink);
  const {fields:{mode,query,origin},edit}=useMapDraft(JSON.stringify([lookupId,r]),{
    mode:r?.searchOnly?"search":r?.mode??(r?.origin||r?.arriveBy?"driving":"search"),
    query:r?.query??"",origin:r?.origin??""
  });
  const [error,setError]=useState("");
  const route=mode!=="search";
  const url=mapLink(mode,query,origin);
  return <form className="map-result" onSubmit={async e=>{
    e.preventDefault();
    if(!url)return;
    setError("");
    try{
      if(open){if(!open(url))setError("Close a panel tab to open Maps.");}
      else if(window.jarvisWindow)await window.jarvisWindow.openWebLink(url);
      else setError("Open the Windows app to browse Maps.");
    }catch{setError("Could not open Maps. Try again.");}
  }}>
    <div role="group" aria-label="Map action">
      {modes.map(([key,label,Icon])=><Button variant="quiet" key={key} aria-pressed={mode===key}
        onClick={()=>{edit({mode:key});setError("");}}><Icon size={17}/>{label}</Button>)}
    </div>
    {!r&&<small>The selected place was stored on iPhone. Enter a place to look it up again.</small>}
    {(r?.nearest||r?.nearby)&&<small>This opens a new lookup. Check iPhone for the {r.nearest?"closest match":"nearby results"}.</small>}
    <label>{route?"From":"Near"}<input className="ui-field" aria-label="Map origin" maxLength={300}
      placeholder={route?"Starting address":"City or area (optional)"} required={route}
      value={origin} onChange={e=>edit({origin:e.target.value})}/></label>
    <label>{route?"To":"Find"}<input className="ui-field" aria-label="Map destination" maxLength={300}
      placeholder="Place or address" required value={query} onChange={e=>edit({query:e.target.value})}/></label>
    {(r?.arriveBy||!!r?.bufferMinutes)&&<small>
      {r.arriveBy&&"Arrive by "+new Date(r.arriveBy).toLocaleString(undefined,{dateStyle:"medium",timeStyle:"short"})+". "}
      {!!r.bufferMinutes&&"Allow "+r.bufferMinutes+" extra min. "}Timing is not sent to Maps.
    </small>}
    <Button variant="quiet" type="submit" disabled={!url}>Open Apple Maps <ArrowUpRight size={16}/></Button>
    {error&&<small role="alert">{error}</small>}
  </form>;
}
