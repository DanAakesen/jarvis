import { settingsDraft } from "./settingsDraft";
import type { Scalar } from "./settings-fields";
import type { PiSettingsDraft } from "./pi-settings";
import type { VoiceSettingsDraft } from "./voice-settings";
import { useExitGuard } from "./useExitGuard";
import { useMemo, useCallback, useEffect, useRef, useState } from "react";
import { chooseDensity, followShared, readDensity, sharedDensity, watchDensityChoice } from "../design/density.mjs";
import { themesText } from "../design/themes.mjs";
import { designed, isColour, ownTheme } from "../design/own-theme.mjs";
import { factoryColours, factoryTokens } from "../design/factory-colours.mjs";
import { nearestTheme, sameColour } from "../design/theme.mjs";

const material = {type:"integer", minimum:0, maximum:100};
const color = {type:["string","null"],pattern:"^#[0-9a-fA-F]{6}$"};
// The profile shown without an account, when the page runs outside the app.
const preview: AppearanceProfile = {
  appearance:{theme:"dark"},
  effective:{ theme:"dark", accent:"#FFB45C", "accent-secondary":"#5F9FF9", gradient:85, frost:60, glass:48, glow:1, radius:24, background:"living-aurora", backdrop:"dots", "backdrop-color":null, "backdrop-image":null, motion:"full", density:"cosy",
    "app-icon":"orange","card-glow":"primary","card-glow-color":"#FFB45C","background-motion":true,"opening-screen":true,themes:[],"theme-id":null },
  options:{ orbPresets:[["orange","Orange","#FFB45C"],["red","Red","#F66E5D"],["teal","Teal","#14CBA5"],["blue","Blue","#629DFD"]].map(([id,label,primary])=>({id,label,primary})),
    fields:{ theme:{type:"string",enum:["light","dark","system"]},"app-icon":{type:"string",enum:["orange","red","teal","blue"]},accent:color,"accent-secondary":color,
      "card-glow":{type:"string",enum:["primary","secondary","custom"]},"card-glow-color":color,gradient:material,frost:material,glass:material,
      glow:{type:"number",minimum:0,maximum:1},radius:{type:"integer",minimum:0,maximum:48},background:{type:"string",enum:["living-aurora","daylight-studio"]},
      backdrop:{type:"string",enum:["dots","color","image"]},"backdrop-color":color,"backdrop-image":{type:["string","null"],pattern:"^[0-9a-f]{32}$"},
      motion:{type:"string",enum:["full","calm","reduced"]},density:{type:"string",enum:["compact","cosy","standard","spacious"]},"opening-screen":{type:"boolean"},"background-motion":{type:"boolean"},
      themes:{type:"array"},"theme-id":{type:["string","null"]} }}
};
for (const {key,value} of factoryColours) { preview.effective[key]=value; preview.options.fields[key]=color; }
const native = window.jarvisWindow;
// The theme list is compared by what it holds, so the order of its keys or the case of a colour is no difference.
const normalized=(value:AppearanceValue|undefined)=>Array.isArray(value)?themesText(value):
  typeof value==="string"&&/^#[a-f0-9]{6}$/i.test(value)?value.toUpperCase():value??null;
export const conflictMessage="Choose which changes to keep.";
function conflicts(changes:AppearanceValues,base:AppearanceValues,remote:AppearanceValues){
  return Object.keys(changes).filter(k=>normalized(remote[k])!==normalized(base[k])&&
    normalized(remote[k])!==normalized(changes[k]));
}
export function useAppearance() {
  const [profile,setProfile]=useState<AppearanceProfile | null>(native ? null : preview);
  const [account,setAccount]=useState<{name:string}|null>(null);
  const [error,setError]=useState("");
  const [saving,setSaving]=useState(false);
  const drafts=useMemo(()=>({
    appearance: settingsDraft<AppearanceValues>({}),
    training: settingsDraft<Record<string,{base:number|null;text:string}>>({}),
    nutrition: settingsDraft<Record<string,{base:number|null;text:string}>>({}),
    settings: settingsDraft<Record<string,Scalar>>({}),
    pi: settingsDraft<PiSettingsDraft>({}),
    piBackground: settingsDraft<PiSettingsDraft>({}),
    voice: settingsDraft<VoiceSettingsDraft>({}),
  }),[account?.name]);
  useExitGuard(()=>Object.values(drafts).some(draft=>Object.keys(draft.get()).length>0)&&"Settings you changed but did not save");
  const [signInPending,setSignInPending]=useState(false);
  const [connecting,setConnecting]=useState(false);
  useEffect(()=>native?.onAuthStage(stage=>{
    setConnecting(stage==="exchanging"||stage==="session");
  }),[]);
  const settingsBaseline=useMemo<Record<string,unknown>>(()=>({}),[drafts]);
  const baseline=useMemo<AppearanceValues>(()=>({}),[drafts]);
  const writing=useRef(false);
  const etag=useRef<string|undefined>(undefined);
  const sequence=useRef(0);
  const refresh=useCallback(async () => {
    if (!native||writing.current) return;
    const run=++sequence.current;
    try {
      const owner=await native.account();
      if (run!==sequence.current) return;
      setAccount(owner);
      if (!owner) { setProfile(null); etag.current=undefined; return; }
      const result=await native.appearance(etag.current);
      if (run!==sequence.current) return;
      if ("data" in result) {
        if (!result.data?.options?.fields || !result.data?.effective || !Array.isArray(result.data.options.orbPresets)) throw new Error("The server returned an incomplete Appearance profile.");
        setProfile(result.data);
        etag.current=result.etag ?? undefined;
      }
      setError("");
    } catch (e) { if(run===sequence.current) setError(e instanceof Error ? e.message : "Could not load Appearance."); }
  },[]);
  useEffect(()=>{
    const visible=()=>{if(!document.hidden) void refresh();};
    visible();
    window.addEventListener("focus",visible);
    document.addEventListener("visibilitychange",visible);
    const timer=window.setInterval(visible,30000);
    return ()=>{++sequence.current;window.clearInterval(timer);window.removeEventListener("focus",visible);document.removeEventListener("visibilitychange",visible);};
  },[refresh]);
  /** Saves and verifies the changes. With `showNow` the page takes the new values at once and the save follows; a save that fails puts the old values back.
   *  `rebase` works out some values again from the account as it is right before the save (the theme list, which another
   *  device may have changed), so those are merged rather than refused as a clash. */
  async function save(changes:AppearanceValues,showNow=false,rebase?:(current:AppearanceValues)=>AppearanceValues) {
    const before=profile;
    // What the account is last known to hold. A failed save goes back to this, not to what was shown before the save.
    let shared=before;
    const shown=showNow?Object.fromEntries(Object.entries(changes).filter(([,v])=>v!==null)):null;
    const withShown=(data:AppearanceProfile)=>shown?{...data,effective:{...data.effective,...shown}}:data;
    if(writing.current)throw Error("Wait for the current save to finish.");
    writing.current=true;setSaving(true);if(shown&&before)setProfile(withShown(before));
    const run=++sequence.current;
    try {
      if(native) {
        const read=async(keep=false)=>{
          const result=await native.appearance();
          if(run!==sequence.current||!("data" in result)||!result.data?.appearance||
            !result.data.effective||!result.data.options?.fields||!Array.isArray(result.data.options.orbPresets))
            throw Error("Could not verify Appearance. Your edits are still here.");
          shared=result.data;
          setProfile(keep?withShown(result.data):result.data);etag.current=result.etag??undefined;setError("");
          return result.data.appearance;
        };
        const current=await read(true);
        if(rebase){const fresh=rebase(current);for(const k of Object.keys(fresh))baseline[k]=current[k]??null;changes={...changes,...fresh};}
        if(conflicts(changes,baseline,current).length)throw Error(conflictMessage);
        const patch=Object.fromEntries(Object.entries(changes).filter(([k,v])=>normalized(v)!==normalized(current[k])));
        if(Object.keys(patch).length){
          await native.saveAppearance(patch);
          let saved:AppearanceValues;
          try{saved=await read();}catch{throw Error("Could not verify the save. Your edits are still here.");}
          if(Object.keys(changes).some(k=>normalized(saved[k])!==normalized(changes[k])))
            throw Error("The shared values differ. Your edits are still here.");
        }
      }
      else {
        const saved={...profile?.appearance};
        if(rebase)changes={...changes,...rebase(saved)};
        for(const [key,value] of Object.entries(changes)) { if(value===null) delete saved[key]; else saved[key]=value; }
        setProfile({...preview,appearance:saved,effective:{...preview.effective,...saved}});
      }
    } catch(e) {if(shown&&shared)setProfile(shared);throw e;}
    finally {writing.current=false;setSaving(false);}
  }
  // A density picked anywhere (Appearance, a table's menu) is shown at once on this PC and saved to the account.
  const latest=useRef(profile), saving_=useRef(save); latest.current=profile; saving_.current=save;
  useEffect(()=>watchDensityChoice(step=>{
    const now=latest.current, field=now?.options.fields.density;
    if(!now||!field)return;
    const value=sharedDensity(step,field.enum);
    if(value===now.effective.density)return;
    if(!("density" in baseline))baseline.density=now.appearance.density??null;
    void saving_.current({density:value},true).then(()=>{delete baseline.density;}).catch(e=>setError(e instanceof Error?e.message:"Could not save the density."));
  }),[]);
  async function changeAccount(all=false) {
    if (!native) return;
    setError("");
    if(account)setSaving(true);else setSignInPending(true);
    try {
      if(account) await native.signOut(all); else setAccount(await native.signIn());
      etag.current=undefined;
      await refresh();
    } catch (e) {setError(e instanceof Error ? e.message : "Could not change account.");}
    finally {if(account)setSaving(false);else setSignInPending(false);}
  }
  const accountActionLabel=account?"Sign out":connecting?"Connecting account…":signInPending?"Reopen sign-in in Chrome":"Sign in";
  return {profile,account,drafts,settingsBaseline,baseline,conflicts,error,saving:saving||connecting,save,changeAccount,refresh,accountActionLabel};
}
export type AppearanceController=ReturnType<typeof useAppearance>;
/** Puts the saved Appearance on the page: display mode, the theme and its colours, and the presentation settings.
 *  An accent that is a designed theme's own takes that theme from tokens.css; any other colour gets the same tokens worked out from it. */
export function useTheme(profile:AppearanceProfile | null) {
  useEffect(()=>{
    if(!profile) return;
    const v=profile.effective, saved=profile.appearance, root=document.documentElement;
    const system=matchMedia("(prefers-color-scheme: light)");
    const accent=isColour(v.accent)?v.accent:"#FFB45C", theme=nearestTheme(accent), [own,second]=designed[theme];
    const chosen=saved["accent-secondary"];
    const colours={accent:sameColour(accent,own)?null:accent, second:isColour(chosen)&&!sameColour(chosen,second)?chosen:null};
    const sheet=document.createElement("style");
    sheet.dataset.jv="own-theme";document.head.append(sheet);
    const mode=()=>{
      const now=v.theme==="system"?(system.matches?"light":"dark"):v.theme==="light"?"light":"dark";
      root.dataset.theme=now;sheet.textContent=ownTheme({...colours,mode:now});
      for(const [key,value] of Object.entries(factoryTokens(v,now))) root.style.setProperty(key,value);
    };
    mode();system.addEventListener("change",mode);
    const data:Record<string,string>={jvTheme:theme, backgroundMotion:String(v["background-motion"] !== false), background:v.background==="daylight-studio"?"daylight-studio":"living-aurora"};
    for(const [key,value] of Object.entries(data)) root.dataset[key]=value;
    // An account that has never held a step takes the one this PC had, instead of this PC taking the default.
    const stored=profile?.appearance.density;
    if(stored==null&&profile?.options.fields.density?.enum?.includes("spacious")&&readDensity()!==v.density) chooseDensity(readDensity());
    else followShared(v.density);
    const props: Record<string,string>={"--amber":accent};
    if(isColour(v["accent-secondary"])) props["--secondary"]=v["accent-secondary"];
    const glow=v["card-glow"]==="custom"?v["card-glow-color"]:v["card-glow"]==="secondary"?v["accent-secondary"]:null;
    if(isColour(glow)) props["--card-glow"]=glow;
    for(const key of ["glass","gradient","frost"]) if(typeof v[key]==="number") props["--finish-"+key]=String(Number(v[key])/100);
    if(typeof v.glow==="number") props["--finish-glow"]=String(Math.min(1,Math.max(0,v.glow)));
    // 24 is the design's own corners. The corners follow the setting once it has been saved.
    if(typeof saved.radius==="number") props["--finish-radius"]=String(Math.min(48,Math.max(0,saved.radius))/24);
    for(const [key,value] of Object.entries(props)) root.style.setProperty(key,value);
    return ()=>{sheet.remove();delete root.dataset.theme;Object.keys(data).forEach(key=>{delete root.dataset[key];});system.removeEventListener("change",mode);Object.keys(props).forEach(key=>root.style.removeProperty(key));
      Object.keys(factoryTokens(v,"dark")).forEach(key=>root.style.removeProperty(key));};
  },[profile]);
}
