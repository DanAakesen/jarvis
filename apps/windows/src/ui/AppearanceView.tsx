import { useSyncExternalStore, useState, type CSSProperties } from "react";
import { Check, ArrowCounterClockwise, CalendarBlank } from "@phosphor-icons/react";
import { Button, IconButton, SelectField } from "./Controls";
import type { AppearanceController } from "./useAppearance";

const labels:Record<string,string>={accent:"Primary colour","accent-secondary":"Secondary colour", theme:"Display mode","card-glow":"Card glow","card-glow-color":"Custom glow colour","surface-page":"Page backdrop","surface-card":"Cards and sections","surface-control":"Buttons and toggles","surface-selected":"Selected controls","surface-field":"Input fields","opening-screen":"Opening screen","background-motion":"Background motion","app-icon":"Orb theme"};
const human=(key:string)=>labels[key] || key.replace(/^surface-/,"").replace(/-/g," ").replace(/^./,x=>x.toUpperCase());
const shared=["surface-page","surface-card","surface-control","surface-selected","surface-field","surface-tint"];
const knownOrbs = new Set(["orange", "red", "teal", "violet"]);
function orbImage(preset: string) {
  return "./orb-" + (knownOrbs.has(preset) ? preset : "orange") + ".png";
}

function FinishPreview({values}: {values: AppearanceValues}) {
  const glow = values["card-glow"] === "custom" ? values["card-glow-color"]
    : values["card-glow"] === "secondary" ? values["accent-secondary"] : values.accent;
  const style = {
    "--finish-gradient": Number(values.gradient ?? 50) / 100,
    "--finish-frost": Number(values.frost ?? 20) / 100,
    "--finish-glass": Number(values.glass ?? 65) / 100,
    "--sample-glow": glow || "var(--amber)",
    "--sample-fill": values["surface-next"] || values["surface-card"] || "var(--surface-raised)",
  } as CSSProperties;
  return <div className="finish-preview" style={style}>
    <img alt="" src={orbImage(String(values["app-icon"]))} />
    <div className="material-sample"><span>Up Next</span><CalendarBlank size={18}/></div>
  </div>;
}

export function AppearanceView({controller:c}:{controller:AppearanceController}) {
  const draft=c.drafts.appearance;
  const changes=useSyncExternalStore(draft.subscribe,draft.get), setChanges=draft.set;
  const [message,setMessage]=useState("");
  const profile=c.profile;

  const clashes=c.conflicts(changes,c.baseline,profile?.appearance??{});
  const values={...profile?.effective,...changes};
  const fields=profile?.options.fields ?? {};
  function edit(changed:AppearanceValues) {
    setMessage("");
    setChanges(before=>{
      const next={...before};
      for(const [key,value] of Object.entries(changed)){
        if(!(key in before))c.baseline[key]=profile?.appearance[key]??null;
        if(value===(profile?.appearance[key] ?? null)) delete next[key];
        else next[key]=value;
      }
      return next;
    });
  }
  async function save(){
    try {await c.save(changes);draft.saved(changes);setMessage("Appearance saved.");}
    catch(e){setMessage(e instanceof Error?e.message:"Could not save Appearance.");}
  }
  function field(key:string) {
    const schema=fields[key], value=values[key], label=human(key);
    if(!schema) return null;
    if(schema.enum) return <div key={key} className="appearance-field"><SelectField label={label} value={String(value??"")} onChange={v=>edit({[key]:v})}>{schema.enum.map(option=><option key={option} value={option}>{human(option)}</option>)}</SelectField></div>;
    if(schema.type==="boolean") return <label className="appearance-field" key={key}>{label}<input type="checkbox" checked={value===true} onChange={e=>edit({[key]:e.target.checked})}/></label>;
    if(schema.minimum!=null && schema.maximum!=null) return <label className="appearance-field slider" key={key}>{label}<output>{String(value??schema.minimum)}{["gradient","frost","glass"].includes(key)?"%":""}</output><input type="range" min={schema.minimum} max={schema.maximum} step={schema.type==="integer" || schema.maximum>1 ? 1:0.01} value={Number(value??schema.minimum)} onChange={e=>edit({[key]:e.target.valueAsNumber})}/></label>;
    if(!schema.pattern) return null;
    const fallback=key==="surface-page"?"var(--page)":key==="surface-field"?"var(--field-fill,var(--surface-raised))":key==="surface-selected"?"var(--control-selected)":key==="surface-control"?"var(--control-fill)":"var(--surface-card,var(--surface))";
    const swatch=typeof value==="string"?value:fallback;
    const hex=typeof value==="string" && /^#[a-f0-9]{6}$/i.test(value)?value:document.documentElement.dataset.theme==="light"?"#f0f0ef":"#202225";
    return <div className="appearance-field" key={key}><label>{label}<span className="appearance-swatch" style={{"--swatch":swatch} as CSSProperties}><input aria-label={label} type="color" value={hex} onChange={e=>edit({[key]:e.target.value.toUpperCase()})}/></span></label><IconButton label={"Reset "+label} onClick={()=>edit({[key]:null})}><ArrowCounterClockwise size={16}/></IconButton></div>;
  }
  const mainKeys=["theme","accent","accent-secondary"];
  const finish=["card-glow","card-glow-color","gradient","frost","glass"];
  const extra=Object.keys(fields).filter(key=>!key.startsWith("surface-") && ![...mainKeys,...finish,"app-icon"].includes(key));
  return <div className="appearance-page">
    {window.jarvisWindow && <div className="appearance-account"><span>{c.account?.name ?? "Connect your Jarvis account"}</span><Button disabled={c.saving} onClick={()=>{setChanges({});void c.changeAccount();}}>{c.accountActionLabel}</Button></div>}
    {c.error && <div role="alert">{c.error} <Button variant="quiet" onClick={()=>void c.refresh()}>Retry</Button></div>}
    {profile && <fieldset disabled={c.saving}><div className="appearance-columns"><section><h2>Orb theme</h2><div className="appearance-presets">{profile.options.orbPresets.map(p=><Button key={p.id} aria-pressed={p.id===values["app-icon"]} onClick={()=>edit({"app-icon":p.id,accent:p.primary})}><img alt="" width={42} height={42} src={orbImage(p.id)}/><span>{p.id===values["app-icon"]&&<Check size={12}/>} {p.label}</span></Button>)}</div>
    <div className="appearance-group">{mainKeys.map(field)}</div><h2>Surface appearance</h2><div className="appearance-group"><FinishPreview values={values}/>{finish.filter(k=>k!=="card-glow-color"||values["card-glow"]==="custom").map(field)}
    <Button variant="quiet" onClick={()=>edit({gradient:50,frost:20,glass:65})}>Restore default finish</Button></div></section>
    <section><h2>Background colours</h2><div className="appearance-group">{shared.map(field)}<details><summary>Individual cards</summary>{Object.keys(fields).filter(k=>k.startsWith("surface-")&&!shared.includes(k)).map(field)}</details></div>
    {extra.length>0&&<><h2>Presentation</h2><div className="appearance-group">{extra.map(field)}</div></>}</section></div>
    {(message || Object.keys(changes).length>0) && <div className="appearance-save">
      {clashes.length>0&&<div className="appearance-clashes">
        <strong>Changed on another device</strong>
        {clashes.map(key=>{
          const shared=profile?.appearance[key]??null;
          const choice=(useShared:boolean)=>{
            const next={...changes};
            if(useShared)delete next[key];
            c.baseline[key]=shared;setChanges(next);setMessage("");
          };
          const value=(v:AppearanceValue)=><>{typeof v==="string"&&/^#[a-f0-9]{6}$/i.test(v)&&<i style={{backgroundColor:v}}/>}{v===null?"Default":String(v)}</>;
          return <div key={key}><b>{human(key)}</b>
            <Button variant="quiet" aria-label={"Use shared "+human(key)} onClick={()=>choice(true)}>Use shared {value(shared)}</Button>
            <Button variant="quiet" aria-label={"Keep my "+human(key)} onClick={()=>choice(false)}>Keep mine {value(changes[key])}</Button>
          </div>;
        })}
      </div>}
      <span role="status">{message}</span><Button disabled={!Object.keys(changes).length} onClick={()=>{setChanges({});setMessage("");}}>Discard changes</Button><Button variant="primary" disabled={!!clashes.length||!Object.keys(changes).length} onClick={()=>void save()}><Check size={17}/>Save</Button></div>}</fieldset>}
  </div>;
}
