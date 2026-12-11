import { useSyncExternalStore, useState, type CSSProperties } from "react";
import { densities, readDensity, setDensity, watchDensity } from "../design/density.mjs";
import { Check, ArrowCounterClockwise, ArrowsClockwise, WarningCircle } from "@phosphor-icons/react";
import type { AppearanceController } from "./useAppearance";
import { Range, Row, Section, Toggle } from "../settings/parts";
import { JarvisOrb } from "../orb/JarvisOrb";
import "../design/settings.css";

const labels:Record<string,string>={accent:"Primary colour","accent-secondary":"Secondary colour", theme:"Display mode","card-glow":"Card glow","card-glow-color":"Custom glow colour","surface-page":"Page backdrop","surface-card":"Cards and sections","surface-control":"Buttons and toggles","surface-selected":"Selected controls","surface-field":"Input fields","opening-screen":"Opening screen","background-motion":"Background motion","app-icon":"Orb theme"};
const human=(key:string)=>labels[key] || key.replace(/^surface-/,"").replace(/-/g," ").replace(/^./,x=>x.toUpperCase());
// One line saying what a setting changes, so nobody has to guess.
const what:Record<string,string>={
  gradient:"Strength of chart fades, the primary button and the card glow.",
  glass:"How see-through menus, table headers and bars are.",
  frost:"Blur behind those same layers.",
  "card-glow":"A small light at the top-left corner of each panel.",
  "background-motion":"A fine dot grid drifting slowly behind the panels.",
  "opening-screen":"Show the opening screen when Jarvis starts.",
};
const shared=["surface-page","surface-card","surface-control","surface-selected","surface-field","surface-tint"];
/** The app icon in a theme's colour: the orb at rest, drawn by the same code as the live orb, on the dark tile of the icon. */
function ThemeIcon({colour, size}: {colour: unknown; size: number}) {
  return <span className="jv-themeicon" style={{width:size,height:size,...(isHex(colour)?{"--accent":colour}:{})} as CSSProperties} aria-hidden="true"><JarvisOrb reduced activity="idle"/></span>;
}
const isHex=(value:unknown):value is string=>typeof value==="string"&&/^#[a-f0-9]{6}$/i.test(value);

/** A panel, a button and a floating layer drawn with the values being edited, before they are saved. */
function FinishPreview({values}: {values: AppearanceValues}) {
  const glow = values["card-glow"] === "custom" ? values["card-glow-color"]
    : values["card-glow"] === "secondary" ? values["accent-secondary"] : values.accent;
  const style = {
    "--jv-gradient": Number(values.gradient ?? 50) / 100,
    "--jv-frost": Number(values.frost ?? 20) / 100,
    "--jv-glass": Number(values.glass ?? 65) / 100,
    ...(isHex(glow) ? {"--jv-glow": glow} : {}),
  } as CSSProperties;
  return <div className="jv-finish" style={style} aria-hidden="true">
    <section className="jv-panel">
      <header className="jv-panel__head"><h3>Preview</h3><span className="jv-grow"/><span className="jv-btn jv-btn--sm jv-btn--primary">Primary</span></header>
      <div className="jv-panel__body"><ThemeIcon colour={values.accent} size={56}/><span className="jv-float">Menu over content</span></div>
    </section>
  </div>;
}

export function AppearanceView({controller:c}:{controller:AppearanceController}) {
  const draft=c.drafts.appearance;
  const changes=useSyncExternalStore(draft.subscribe,draft.get), setChanges=draft.set;
  const [message,setMessage]=useState("");
  const density=useSyncExternalStore(watchDensity,readDensity);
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
    const schema=fields[key], value=values[key], label=human(key), dirty=key in changes;
    if(!schema) return null;
    if(schema.enum) return <Row key={key} className="appearance-field" label={label} help={what[key]} dirty={dirty}>
      <select className="jv-select" value={String(value??"")} onChange={e=>edit({[key]:e.target.value})}>{schema.enum.map(option=><option key={option} value={option}>{human(option)}</option>)}</select></Row>;
    if(schema.type==="boolean") return <Row key={key} className="appearance-field" label={label} help={what[key]} dirty={dirty}>
      <Toggle checked={value===true} onChange={e=>edit({[key]:e.target.checked})}/></Row>;
    if(schema.minimum!=null && schema.maximum!=null) return <Row key={key} className="appearance-field" label={label} help={what[key]} dirty={dirty}>
      <Range min={schema.minimum} max={schema.maximum} step={schema.type==="integer" || schema.maximum>1 ? 1:0.01} value={Number(value??schema.minimum)}
        suffix={["gradient","frost","glass"].includes(key)?"%":""} onChange={e=>edit({[key]:e.target.valueAsNumber})}/></Row>;
    if(!schema.pattern) return null;
    const hex=isHex(value)?value:document.documentElement.dataset.theme==="light"?"#f0f0ef":"#202225";
    return <Row plain key={key} className="appearance-field" label={label} dirty={dirty}>
      <span className={"jv-sub"+(isHex(value)?" jv-mono":"")}>{isHex(value)?value.toUpperCase():"Default"}</span>
      <span className={"jv-colour"+(isHex(value)?"":" is-default")} style={{"--swatch":hex} as CSSProperties}><input aria-label={label} type="color" value={hex} onChange={e=>edit({[key]:e.target.value.toUpperCase()})}/></span>
      <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label={"Reset "+label} title={"Reset "+label} onClick={()=>edit({[key]:null})}><ArrowCounterClockwise/></button></Row>;
  }
  const mainKeys=["theme","accent","accent-secondary"];
  const finish=["card-glow","card-glow-color","gradient","frost","glass"];
  const extra=Object.keys(fields).filter(key=>!key.startsWith("surface-") && ![...mainKeys,...finish,"app-icon"].includes(key));
  const count=Object.keys(changes).length;
  const shown=(v:AppearanceValue)=><>{isHex(v)&&<i style={{backgroundColor:v}}/>}{v===null?"Default":String(v)}</>;
  return <div className="jv jv-page jv-settings-page jv-appearance-page">
    <header className="jv-pagehead"><h1>Appearance</h1>{profile&&(window.jarvisWindow?<span className="jv-fresh">Synced</span>:<span className="jv-fresh is-stale">Sample data</span>)}</header>
    <div className="jv-settings"><div className="jv-settings__pane"><div className="jv-settings__form">
      <div className="jv-settings__body appearance-page">
        {c.error && <p className="jv-setalert" role="alert"><WarningCircle/>{c.error} <button type="button" className="jv-btn jv-btn--sm" onClick={()=>void c.refresh()}>Retry</button></p>}
        {clashes.map(key=>{
          const remote=profile?.appearance[key]??null;
          const choice=(useShared:boolean)=>{
            const next={...changes};
            if(useShared)delete next[key];
            c.baseline[key]=remote;setChanges(next);setMessage("");
          };
          return <section key={key} className="jv-conflict appearance-clashes" aria-label={human(key)+" conflict"}>
            <ArrowsClockwise/>
            <span className="jv-grow"><b>{human(key)} changed on another device</b></span>
            <button type="button" className="jv-btn jv-btn--sm" aria-label={"Use shared "+human(key)} onClick={()=>choice(true)}>Use shared {shown(remote)}</button>
            <button type="button" className="jv-btn jv-btn--sm jv-btn--primary" aria-label={"Keep my "+human(key)} onClick={()=>choice(false)}>Keep mine {shown(changes[key])}</button>
          </section>;
        })}
        {window.jarvisWindow && <Section><Row plain label={c.account?.name ?? "Connect your Jarvis account"} help={c.account?"Appearance is saved to this account and follows you to your other devices.":"Sign in to change Appearance."}>
          <button type="button" className="jv-btn jv-btn--sm" disabled={c.saving} onClick={()=>{setChanges({});void c.changeAccount();}}>{c.accountActionLabel}</button></Row></Section>}
        {profile && <fieldset className="jv-setfields jv-setcols" disabled={c.saving}>
          <div>
            <Section title="Theme">
              <div className="appearance-presets" role="group" aria-label="Orb theme">{profile.options.orbPresets.map(p=><button type="button" key={p.id} aria-pressed={p.id===values["app-icon"]} onClick={()=>edit({"app-icon":p.id,accent:p.primary})}>
                <ThemeIcon colour={p.primary} size={48}/><span>{p.id===values["app-icon"]&&<Check/>}{p.label}</span></button>)}</div>
              {mainKeys.map(field)}
            </Section>
            <Section title="Surface finish">
              <FinishPreview values={values}/>
              {finish.filter(k=>k!=="card-glow-color"||values["card-glow"]==="custom").map(field)}
              <Row plain label="Default finish" help="Gradient 50%, frost 20%, glass 65%."><button type="button" className="jv-btn jv-btn--sm" onClick={()=>edit({gradient:50,frost:20,glass:65})}>Restore default finish</button></Row>
            </Section>
            <Section title="Density" note="Kept on this PC and applied at once.">
              <Row plain label="Rows and padding" help="How tall table rows are and how much room panels leave around their content.">
                <div className="jv-seg" role="group" aria-label="Density">{densities.map(([id,name])=><button type="button" key={id} aria-pressed={density===id} onClick={()=>setDensity(id)}>{name}</button>)}</div></Row>
            </Section>
          </div>
          <div>
            <Section title="Background colours" note="These colour the pages that have not moved to the new design yet.">
              {shared.map(field)}
              <details><summary>Individual cards</summary>{Object.keys(fields).filter(k=>k.startsWith("surface-")&&!shared.includes(k)).map(field)}</details>
            </Section>
            {extra.length>0&&<Section title="Presentation">{extra.map(field)}</Section>}
          </div>
        </fieldset>}
      </div>
      <footer className={"jv-settings__save"+(message||count?" appearance-save":"")}>
        {count?<span className="jv-status jv-status--caution"><i className="jv-dot"/>{count} unsaved {count===1?"change":"changes"}</span>
          :<span className="jv-status"><i className="jv-dot"/>No unsaved changes</span>}
        <span className="jv-sub jv-trunc" role="status">{message||(count?Object.keys(changes).map(human).join(" · ")+(clashes.length?" · choose which changes to keep first":""):"")}</span>
        <span className="jv-grow"/>
        <button type="button" className="jv-btn" disabled={!count} onClick={()=>{setChanges({});setMessage("");}}>Discard changes</button>
        <button type="button" className="jv-btn jv-btn--primary" disabled={!!clashes.length||!count||c.saving} onClick={()=>void save()}><Check/>Save</button>
      </footer>
    </div></div></div>
  </div>;
}
