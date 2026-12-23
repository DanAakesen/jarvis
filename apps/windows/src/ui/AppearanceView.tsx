import { useSyncExternalStore, useState, type CSSProperties } from "react";
import { chooseDensity, densities, readDensity, watchDensity } from "../design/density.mjs";
import { useThemes } from "../design/useThemes";
import { cleanThemes, lookKeys, lookOf, sameLook, themeChange, themeId, themeInUse, themeList, withTheme, withoutTheme, type Theme } from "../design/themes.mjs";
import { Check, ArrowCounterClockwise, ArrowsClockwise, Plus, WarningCircle } from "@phosphor-icons/react";
import type { AppearanceController } from "./useAppearance";
import { BackdropSettings, BackdropUnavailable } from "./BackdropSettings";
import { Range, Row, Section, Toggle } from "../settings/parts";
import { FactoryColours } from "./FactoryColours";
import { ColourPicker, type DrawnColour } from "./ColourPicker";
import { accentFill, designed } from "../design/own-theme.mjs";
import { nearestTheme, sameColour } from "../design/theme.mjs";
import { JarvisOrb } from "../orb/JarvisOrb";
import "../design/settings.css";

const labels:Record<string,string>={accent:"Primary colour","accent-secondary":"Secondary colour", theme:"Display mode","card-glow":"Card glow","card-glow-color":"Custom glow colour",
  "opening-screen":"Opening screen","background-motion":"Background motion",radius:"Corner radius","theme-id":"Theme",
  backdrop:"Backdrop","backdrop-color":"Backdrop colour","backdrop-image":"Backdrop picture"};
const human=(key:string)=>labels[key] || key.replace(/-/g," ").replace(/^./,x=>x.toUpperCase());
// One line saying what a setting changes, so nobody has to guess.
const what:Record<string,string>={
  gradient:"Strength of chart fades, the primary button and the card glow.",
  glass:"How see-through menus, table headers and bars are.",
  frost:"Blur behind those same layers.",
  glow:"How strong the light at a panel's corner, under the pointer and behind the page is.",
  radius:"How round panels, buttons and fields are. 24 is the design's own.",
  "card-glow":"A small light at the top-left corner of each panel.",
  background:"Living aurora: the two theme colours drift behind the panels. Daylight studio: an even backdrop without them.",
  motion:"Full: as designed. Calm: slower, and nothing drifts or slides in. Reduced: no animation.",
  "background-motion":"A fine dot grid drifting slowly behind the panels.",
  "opening-screen":"Open Jarvis with the orb before the first page.",
  backdrop:"Dots is the designed page. A colour or a picture follows you to your other devices.",
};
/** The app icon in a theme's colour: the orb at rest, drawn by the same code as the live orb, on the dark tile of the icon. */
function ThemeIcon({colour, size}: {colour: unknown; size: number}) {
  return <span className="jv-themeicon" style={{width:size,height:size,...(isHex(colour)?{"--accent":colour}:{})} as CSSProperties} aria-hidden="true"><JarvisOrb reduced activity="idle"/></span>;
}
const isHex=(value:unknown):value is string=>typeof value==="string"&&/^#[a-f0-9]{6}$/i.test(value);
const same=(a:AppearanceValue|undefined,b:AppearanceValue|undefined)=>(isHex(a)?a.toUpperCase():a??null)===(isHex(b)?b.toUpperCase():b??null);
/** The four designed themes as they are before any edit. */
const originals=themeList(cleanThemes(null));

/** A panel, a button and a floating layer drawn with the values being edited, before they are saved. */
function FinishPreview({values}: {values: AppearanceValues}) {
  const glow = values["card-glow"] === "custom" ? values["card-glow-color"]
    : values["card-glow"] === "secondary" ? values["accent-secondary"] : values.accent;
  const style = {
    "--jv-gradient": Number(values.gradient ?? 85) / 100,
    "--jv-frost": Number(values.frost ?? 60) / 100,
    "--jv-glass": Number(values.glass ?? 48) / 100,
    "--jv-glowness": Number(values.glow ?? 1),
    "--jv-radius": Number(values.radius ?? 24) / 24,
    ...(isHex(glow) ? {"--jv-glow": glow} : {}),
  } as CSSProperties;
  return <div className="jv-finish" style={style} aria-hidden="true">
    <section className="jv-panel">
      <header className="jv-panel__head"><h3>Preview</h3><span className="jv-grow"/><span className="jv-btn jv-btn--sm jv-btn--primary">Primary</span></header>
      <div className="jv-panel__body"><ThemeIcon colour={values.accent} size={56}/><span className="jv-float">Menu over content</span></div>
    </section>
  </div>;
}

export function AppearanceView({controller:c,embedded=false}:{controller:AppearanceController;embedded?:boolean}) {
  const draft=c.drafts.appearance;
  const changes=useSyncExternalStore(draft.subscribe,draft.get), setChanges=draft.set;
  const [message,setMessage]=useState("");
  const [naming,setNaming]=useState<{rename:boolean;text:string}|null>(null);
  const density=useSyncExternalStore(watchDensity,readDensity);
  const {saved,store}=useThemes(c), themes=themeList(saved);
  const profile=c.profile;

  const clashes=c.conflicts(changes,c.baseline,profile?.appearance??{});
  const values={...profile?.effective,...changes};
  const fields=profile?.options.fields ?? {};
  // A server that does not list the three Backdrop fields would refuse them as unknown settings. Its Backdrop controls are shown unavailable, nothing is sent for them and the page stays dots.
  const backdropOffered=!!(fields.backdrop&&fields["backdrop-color"]&&fields["backdrop-image"]);
  // The theme in use: the one just picked, the one chosen before, or the designed theme whose colour is in use.
  const picked=changes["theme-id"];
  const activeId=typeof picked==="string"?picked:themeInUse(saved,profile?.effective.accent);
  const active=themes.find(theme=>theme.id===activeId)??null;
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
  /** Puts a theme's look in the changes to save. Edits to anything that is not part of a theme stay. */
  function pick(theme:Theme) {
    setMessage("");setNaming(null);
    const look=themeChange(theme.values,fields);
    setChanges(before=>{
      const next:AppearanceValues={};
      for(const [key,value] of Object.entries(before)) if(!lookKeys.includes(key)&&key!=="theme-id") next[key]=value;
      for(const [key,value] of Object.entries(look)){
        if(!(key in before))c.baseline[key]=profile?.appearance[key]??null;
        if(value===null?profile?.appearance[key]!=null:!same(value,profile?.effective[key])) next[key]=value;
      }
      // The theme in use is merged with the account's at save time, so it is compared with the account as it is now.
      c.baseline["theme-id"]=profile?.appearance["theme-id"]??null;
      if(theme.id!==saved["theme-id"]) next["theme-id"]=theme.id;
      return next;
    });
  }
  /** The look that would be saved now: what the account holds with the changes on top. */
  const lookNow=(flat:AppearanceValues)=>lookOf({accent:profile?.effective.accent,"app-icon":profile?.effective["app-icon"],...profile?.appearance,...flat});
  async function save(){
    const {"theme-id":_theme,...flat}=changes;
    try {
      // The theme in use takes the look just saved: that is how a theme is edited. A designed theme back at its own values drops the edit.
      let next={...saved,"theme-id":activeId};
      if(active&&(typeof picked==="string"||Object.keys(flat).some(key=>lookKeys.includes(key)))){
        const look=lookNow(flat), original=originals.find(theme=>theme.id===active.id);
        if(original&&sameLook(original.values,look)) next=withoutTheme(next,active.id);
        else if(!sameLook(active.values,look)) next=withTheme(next,{id:active.id,name:active.name,values:look})??next;
      }
      // The look, the list and the theme in use go to the account in one save.
      await store(next,flat);
      draft.saved(changes);setMessage("Appearance saved.");
    }
    catch(e){setMessage(e instanceof Error?e.message:"Could not save Appearance.");}
  }
  const keep=(next:ReturnType<typeof cleanThemes>)=>store(next).catch(e=>setMessage(e instanceof Error?e.message:"Could not save the themes."));
  function nameTheme(){
    const name=naming?.text.trim().slice(0,40);
    if(!naming||!name) return;
    if(naming.rename&&active) void keep(withTheme(saved,{id:active.id,name,values:active.values})??saved);
    else {
      const id=themeId(saved.themes.map(theme=>theme.id)), next=withTheme({...saved,"theme-id":id},{id,name,values:lookNow(changes)});
      if(!next){setMessage("There is room for 24 themes. Delete one first.");return;}
      void keep(next);
      setChanges(before=>{const {"theme-id":_theme,...rest}=before;return rest;});
    }
    setNaming(null);
  }
  function remove(theme:Theme&{builtIn:boolean}){
    void keep(withoutTheme(saved,theme.id));
    const original=originals.find(item=>item.id===theme.id);
    if(original) pick(original);
    else setChanges(before=>{const {"theme-id":_theme,...rest}=before;return before["theme-id"]===theme.id?rest:before;});
  }
  function field(key:string) {
    const schema=fields[key], value=values[key], label=human(key), dirty=key in changes;
    if(!schema) return null;
    if(schema.enum) return <Row key={key} className="appearance-field" label={label} help={what[key]} dirty={dirty}>
      <select className="jv-select" value={String(value??"")} onChange={e=>edit({[key]:e.target.value})}>{schema.enum.map(option=><option key={option} value={option}>{human(option)}</option>)}</select></Row>;
    if(schema.type==="boolean") return <Row key={key} className="appearance-field" label={label} help={what[key]} dirty={dirty}>
      <Toggle checked={value===true} onChange={e=>edit({[key]:e.target.checked})}/></Row>;
    if(key==="glow") return <Row key={key} className="appearance-field" label={label} help={what[key]} dirty={dirty}>
      <Range min={0} max={100} step={5} value={Math.round(Number(value??1)*100)} suffix="%" onChange={e=>edit({glow:e.target.valueAsNumber/100})}/></Row>;
    if(schema.minimum!=null && schema.maximum!=null) return <Row key={key} className="appearance-field" label={label} help={what[key]} dirty={dirty}>
      <Range min={schema.minimum} max={schema.maximum} step={1} value={Number(value??schema.minimum)}
        suffix={["gradient","frost","glass"].includes(key)?"%":""} onChange={e=>edit({[key]:e.target.valueAsNumber})}/></Row>;
    if(!schema.pattern) return null;
    const set=isHex(value), fallback=document.documentElement.dataset.theme==="light"?"#F0F0EF":"#202225";
    return <ColourPicker key={key} className="appearance-field" label={label} name={label} value={set?value:fallback} unset={!set} dirty={dirty}
      drawn={set&&key!=="card-glow-color"?drawnAccent(key):undefined} onPick={hex=>edit({[key]:hex})}>
      <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label={"Reset "+label} title={"Reset "+label} onClick={()=>edit({[key]:null})}><ArrowCounterClockwise/></button></ColourPicker>;
  }
  /** A designed theme's own two colours are drawn by the theme itself; any other is fitted to each display mode. */
  const drawnAccent=(key:string)=>(hex:string):DrawnColour[]=>{
    const own=key==="accent"?designed[nearestTheme(hex)][0]:designed[nearestTheme(String(values.accent??"#FFB45C"))][1];
    return sameColour(hex,own)?[]:(["Dark","Light"] as const).map(mode=>({mode,hex:accentFill(hex,mode==="Dark"?"dark":"light").toUpperCase()}));
  };
  const count=Object.keys(changes).length;
  const shown=(v:AppearanceValue)=><>{isHex(v)&&<i style={{backgroundColor:v}}/>}{v===null?"Default":/^[a-f0-9]{32}$/.test(String(v))?"Picture":String(v)}</>;
  const content=<div className="jv-settings__form jv-appearance-page">
      <div className="jv-settings__body appearance-page">
        {embedded&&<div className="jv-sethead"><h2>Appearance</h2></div>}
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
            <button type="button" className="jv-btn jv-btn--sm jv-btn--primary" aria-label={"Keep my "+human(key)} onClick={()=>choice(false)}>Keep mine {shown(changes[key] ?? null)}</button>
          </section>;
        })}
        {window.jarvisWindow && <Section><Row plain label={c.account?.name ?? "Connect your Jarvis account"} help={c.account?"Appearance is saved to this account and follows you to your other devices.":"Sign in to change Appearance."}>
          <button type="button" className="jv-btn jv-btn--sm" disabled={c.saving} onClick={()=>{setChanges({});void c.changeAccount();}}>{c.accountActionLabel}</button></Row></Section>}
        {profile && <fieldset className="jv-setfields jv-setcols" disabled={c.saving}>
          <div>
            <Section title="Theme" note="A theme is the two colours and the surface finish. The list of themes is kept on this PC for now.">
              <div className="appearance-presets" role="group" aria-label="Theme">
                {themes.map(theme=><button type="button" key={theme.id} aria-pressed={theme.id===activeId} title={theme.name} onClick={()=>pick(theme)}>
                  <ThemeIcon colour={theme.values.accent} size={48}/><span>{theme.id===activeId&&<Check/>}<span className="jv-trunc">{theme.name}</span></span></button>)}
                <button type="button" className="appearance-new" onClick={()=>setNaming({rename:false,text:""})}><span className="jv-themeicon is-new" aria-hidden="true"><Plus/></span><span>New theme</span></button>
              </div>
              {naming?<Row plain label={naming.rename?"Rename theme":"New theme"} help={naming.rename?"Up to 40 characters.":"Saves the colours and finish shown now under a name of your own."}>
                <span className="jv-field appearance-name"><input autoFocus maxLength={40} aria-label="Theme name" placeholder="Name" value={naming.text} onChange={e=>setNaming({...naming,text:e.target.value})}
                  onKeyDown={e=>{if(e.key==="Enter"){e.preventDefault();nameTheme();}else if(e.key==="Escape"){e.stopPropagation();setNaming(null);}}}/></span>
                <button type="button" className="jv-btn jv-btn--sm jv-btn--primary" disabled={!naming.text.trim()} onClick={nameTheme}>{naming.rename?"Rename":"Create theme"}</button>
                <button type="button" className="jv-btn jv-btn--sm" onClick={()=>setNaming(null)}>Cancel</button></Row>
              :active?<Row plain label={active.name} help={active.builtIn?active.edited?"A designed theme with your changes.":"A designed theme. Change its colours or finish and save, and it keeps them."
                  :"Your theme. What you change and save here is saved to it."}>
                {active.builtIn?active.edited&&<button type="button" className="jv-btn jv-btn--sm" onClick={()=>remove(active)}>Restore original</button>
                  :<><button type="button" className="jv-btn jv-btn--sm" onClick={()=>setNaming({rename:true,text:active.name})}>Rename</button>
                    <button type="button" className="jv-btn jv-btn--sm" onClick={()=>remove(active)}>Delete theme</button></>}</Row>
              :<Row plain label="No theme chosen" help="These colours are not saved as a theme. New theme keeps them under a name."/>}
              {["theme","accent","accent-secondary"].map(field)}
            </Section>
            <Section title="Presentation">{["background","motion","background-motion","opening-screen"].map(field)}</Section>
            {backdropOffered?<BackdropSettings values={{...values,theme:profile.effective.theme}} saved={profile.appearance} changes={changes} edit={edit}/>:<BackdropUnavailable/>}
            <Section title="Density" note={fields.density?"Applied at once. Compact or comfortable follows you to your other devices; the finer step is kept on this PC.":"Kept on this PC and applied at once."}>
              <Row plain label="Rows and padding" help="How tall table rows are and how much room panels leave around their content.">
                <div className="jv-seg" role="group" aria-label="Density">{densities.map(([id,name])=><button type="button" key={id} aria-pressed={density===id} onClick={()=>void chooseDensity(id)}>{name}</button>)}</div></Row>
            </Section>
          </div>
          <div>
            <Section title="Surface finish">
              <FinishPreview values={values}/>
              {["card-glow","card-glow-color","gradient","frost","glass","glow","radius"].filter(k=>k!=="card-glow-color"||values["card-glow"]==="custom").map(field)}
              <Row plain label="Default finish" help="Gradient 85%, frost 60%, glass 48%, glow 100%, corners 24."><button type="button" className="jv-btn jv-btn--sm" onClick={()=>edit(themeChange({gradient:85,frost:60,glass:48,glow:1,radius:24},Object.fromEntries(["gradient","frost","glass","glow","radius"].filter(key=>fields[key]).map(key=>[key,fields[key]!]))))}>Restore default finish</button></Row>
            </Section>
            <FactoryColours controller={c}/>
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
    </div>;
  if(embedded)return content;
  return <div className="jv jv-page jv-settings-page jv-appearance-page">
    <header className="jv-pagehead"><h1>Appearance</h1>{profile&&(window.jarvisWindow?<span className="jv-fresh">Synced</span>:<span className="jv-fresh is-stale">Sample data</span>)}</header>
    <div className="jv-settings"><div className="jv-settings__pane">{content}</div></div>
  </div>;
}
