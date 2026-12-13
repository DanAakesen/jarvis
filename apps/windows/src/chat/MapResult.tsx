import {useContext,useEffect,useRef,useState} from "react";
import {ArrowUpRight,Car,MagnifyingGlass,PersonSimpleWalk} from "@phosphor-icons/react";
import type {AppleMapsViewData} from "@jarvis/contracts";
import {useMapDraft} from "../ui/MapDrafts";
import {Button} from "../design/Buttons";
import {OpenPanelLink} from "../ui/OpenPanelLink";
import {mapLink} from "../../shared/map-link.mjs";
import "./map-result.css";

type SharedPlace={name:string;address:string;latitude:number;longitude:number;straightLineMeters?:number;distanceMeters?:number;travelSeconds?:number};
type SharedMap={jpeg:string;places:SharedPlace[];expiresAt:number};
const modes=[["search","Search",MagnifyingGlass],["driving","Drive",Car],["walking","Walk",PersonSimpleWalk]] as const;
export function MapResult({data:{request:r,lookupId}}:{data:AppleMapsViewData}){
  const open=useContext(OpenPanelLink);
  const {fields:{mode,query,origin},edit}=useMapDraft(JSON.stringify([lookupId,r]),{
    mode:r?.searchOnly?"search":r?.mode??(r?.origin||r?.arriveBy?"driving":"search"),
    query:r?.query??"",origin:r?.origin??""
  });
  const [error,setError]=useState("");
  const [currentLookup,setCurrentLookup]=useState(lookupId);
  const [finding,setFinding]=useState(false);
  const card=useRef<HTMLFormElement>(null);
  const [shared,setShared]=useState<SharedMap|null>(null);
  const [selected,setSelected]=useState(0);
  const [lookup,setLookup]=useState(false);
  useEffect(()=>{
    const node=card.current, api=window.jarvisWindow;
    if(!node||!api||!currentLookup)return;
    let active=true,timer=0,visible=false,revision=0;
    async function read(){
      const version=++revision;
      try{
        const reply=await api!.workspace<SharedMap|null>("sharedMap",{id:currentLookup});
        if(!active||version!==revision)return;
        clearTimeout(timer);
        if(reply&&reply.expiresAt>Date.now()&&reply.places.length){
          setShared(reply);
          timer=window.setTimeout(()=>setShared(null),Math.min(300000,reply.expiresAt-Date.now()));
        }else setShared(null);
      }catch{/* Older servers still provide the original lookup in the card. */}
    }
    const observer=new IntersectionObserver(entries=>{
      visible=entries.some(entry=>entry.isIntersecting);
      if(visible)void read();
    });
    observer.observe(node);
    const off=api.onWorkspaceEvent?.(e=>{if(visible&&(e.type==="ready"||e.type==="map"&&e.id===currentLookup))void read();});
    return ()=>{active=false;off?.();observer.disconnect();clearTimeout(timer);};
  },[currentLookup]);
  const [locating,setLocating]=useState(false);
  const [fix,setFix]=useState<{point:string;accuracy:number|null}>();
  async function locate(){
    setLocating(true);setError("");
    try{
      const {lat,lon,accuracy}=await window.jarvisWindow!.workspace<{lat:number;lon:number;accuracy:number|null}>("locationOnce");
      const point=lat+","+lon;
      setFix({point,accuracy});edit({origin:point});
    }catch{setError("Windows could not locate this PC. Check Location services or enter an address.");}
    finally{setLocating(false);}
  }
  async function nearest(){
    setFinding(true);setError("");
    try{
      const result=await window.jarvisWindow!.workspace<{lookupId:string}>("nearestMap",{query,origin});
      setSelected(0);setShared(null);setCurrentLookup(result.lookupId);setLookup(false);
    }catch(reason){
      const message=reason instanceof Error?reason.message:"";
      setError(message.includes("422")?"No nearest match was confirmed.":"Open Jarvis on your iPhone and check Location access, then try again.");
    }finally{setFinding(false);}
  }
  const route=mode!=="search";
  const match=shared?.places[selected];
  const showing=!!match&&!lookup;
  const url=showing?"https://maps.apple.com/place?"+new URLSearchParams({coordinate:match.latitude+","+match.longitude,name:match.name}):mapLink(mode,query,origin);
  return <form ref={card} className="map-result" onSubmit={async e=>{
    e.preventDefault();
    if(!url)return;
    setError("");
    try{
      if(open){if(!open(url))setError("Close a panel tab to open Maps.");}
      else if(window.jarvisWindow)await window.jarvisWindow.openWebLink(url);
      else setError("Open the Windows app to browse Maps.");
    }catch{setError("Could not open Maps. Try again.");}
  }}>
    {showing&&shared&&<section className="map-card-preview">
      <img src={"data:image/jpeg;base64,"+shared.jpeg} alt={"Apple Maps · "+shared.places.map(p=>p.name).join(", ")}/>
      <ol>{shared.places.map((place,i)=><li key={i}><Button variant="quiet" aria-pressed={selected===i} onClick={()=>setSelected(i)}>
        <span>{i+1}</span><strong>{place.name}</strong></Button>
        {selected===i&&<div><small>{place.address}</small>
          <small>{[place.straightLineMeters===undefined?null:Math.round(place.straightLineMeters)+" m away",place.travelSeconds===undefined?null:Math.round(place.travelSeconds/60)+" min"].filter(Boolean).join(" · ")}</small></div>}
      </li>)}</ol>
      <Button variant="quiet" onClick={()=>setLookup(true)}>New lookup</Button>
    </section>}
    {!showing&&<><div role="group" aria-label="Map action">
      {modes.map(([key,label,Icon])=><Button variant="quiet" key={key} aria-pressed={mode===key}
        onClick={()=>{edit({mode:key});setError("");}}><Icon size={17}/>{label}</Button>)}
    </div>
    {!r&&<small>Paste the Apple Maps link from your iPhone to open the same place.</small>}
    {(r?.nearest||r?.nearby)&&<small>Use your location to search nearby. Maps may rank by relevance.</small>}
    <label>{route?"From":"Near"}<span className="jv-field"><input aria-label="Map origin" maxLength={300}
      placeholder={route?"Starting address":"City or area (optional)"} required={route}
      value={origin} onChange={e=>edit({origin:e.target.value})}/></span></label>
    {window.jarvisWindow&&<Button variant="quiet" disabled={locating} onClick={()=>void locate()}>{locating?"Locating…":"Use my location"}</Button>}
    {fix?.point===origin&&<small>Windows estimate{fix.accuracy!=null?" · ±"+fix.accuracy+" m":""}. Opening Maps shares these coordinates.</small>}
    <label>{route?"To":"Find"}<span className="jv-field"><input aria-label="Map destination" maxLength={2048}
      placeholder="Place, address or Apple Maps link" required value={query} onChange={e=>edit({query:e.target.value})}/></span></label>
    {!url&&/^https?:/i.test(query)&&<small>Use Search with a shared Apple Maps link, or enter an address for directions.</small>}
    {(r?.arriveBy||!!r?.bufferMinutes)&&<small>
      {r.arriveBy&&"Arrive by "+new Date(r.arriveBy).toLocaleString(undefined,{dateStyle:"medium",timeStyle:"short"})+". "}
      {!!r.bufferMinutes&&"Allow "+r.bufferMinutes+" extra min. "}Timing is not sent to Maps.
    </small>}
    {mode==="search"&&window.jarvisWindow&&<Button variant="quiet" disabled={finding||!query.trim()||query.length>200} onClick={()=>void nearest()}>{finding?"Finding nearest…":origin?"Find nearest to this origin":"Find nearest to iPhone"}</Button>}
    </>}
    <Button variant="quiet" type="submit" disabled={!url}>Open Apple Maps <ArrowUpRight size={16}/></Button>
    {error&&<small role="alert">{error}</small>}
  </form>;
}
