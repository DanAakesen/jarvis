import { settingsDraft } from "./settingsDraft";
import type { Scalar } from "./settings-fields";
import { useExitGuard } from "./useExitGuard";
import { useMemo, useCallback, useEffect, useRef, useState } from "react";

const material = {type:"integer", minimum:0, maximum:100};
const color = {type:["string","null"],pattern:"^#[0-9a-fA-F]{6}$"};
const surfaces = ["page","card","control","selected","field","next","activity","schedule","training","steps","sleep","nutrition","calendar","agenda"];
const preview: AppearanceProfile = {
  appearance:{theme:"dark"},
  effective:{ theme:"dark", accent:"#FFB45C", "accent-secondary":"#52DCFA", gradient:50, frost:20, glass:65, "app-icon":"orange","card-glow":"primary","card-glow-color":"#FFB45C","background-motion":true,"opening-screen":true },
  options:{ orbPresets:[["orange","Orange","#FFB45C"],["red","Red","#FF0000"],["teal","Teal","#14CBA5"],["violet","Violet","#AA65F4"]].map(([id,label,primary])=>({id,label,primary})),
    fields:{ theme:{type:"string",enum:["light","dark","system"]},accent:color,"accent-secondary":color,"card-glow":{type:"string",enum:["primary","secondary","custom"]},"card-glow-color":color,
      gradient:material,frost:material,glass:material,"opening-screen":{type:"boolean"},"background-motion":{type:"boolean"},...Object.fromEntries(surfaces.map(role=>["surface-"+role,color])) }}
};
const native = window.jarvisWindow;
const normalized=(value:AppearanceValue|undefined)=>
  typeof value==="string"&&/^#[a-f0-9]{6}$/i.test(value)?value.toUpperCase():value??null;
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
  /** Saves and verifies the changes. With `showNow` the page takes the new values at once and the save follows; a save that fails puts the old values back. */
  async function save(changes:AppearanceValues,showNow=false) {
    const before=profile;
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
          setProfile(keep?withShown(result.data):result.data);etag.current=result.etag??undefined;setError("");
          return result.data.appearance;
        };
        const current=await read(true);
        if(conflicts(changes,baseline,current).length)throw Error("Choose which changes to keep.");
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
        for(const [key,value] of Object.entries(changes)) { if(value===null) delete saved[key]; else saved[key]=value; }
        setProfile({...preview,appearance:saved,effective:{...preview.effective,...saved}});
      }
    } catch(e) {if(shown&&before)setProfile(before);throw e;}
    finally {writing.current=false;setSaving(false);}
  }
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
export function useTheme(profile:AppearanceProfile | null) {
  useEffect(()=>{
    if(!profile) return;
    const v=profile.effective, root=document.documentElement;
    const system=matchMedia("(prefers-color-scheme: light)");
    const mode=()=>{root.dataset.theme=String(v.theme==="system"?(system.matches?"light":"dark"):v.theme);};
    root.dataset.orb = String(v["app-icon"] ?? "orange");
    root.dataset.backgroundMotion = String(v["background-motion"] !== false);
    mode();system.addEventListener("change",mode);
    const props: Record<string,string>={};
    for(const [key,token] of Object.entries({accent:"--amber","accent-secondary":"--secondary","surface-page":"--page","surface-card":"--surface","surface-control":"--control-fill","surface-selected":"--control-selected","surface-field":"--field-fill"})){
      const value=v[key]; if(typeof value==="string" && /^#[a-f0-9]{6}$/i.test(value)) props[token]=value;
    }
    for (const role of surfaces) {
      const color=v["surface-"+role];
      if (typeof color==="string" && /^#[a-f0-9]{6}$/i.test(color)) props["--surface-"+role]=color;
    }
    const glow=v["card-glow"]==="custom"?v["card-glow-color"]:v["card-glow"]==="secondary"?v["accent-secondary"]:v.accent;
    if(typeof glow==="string" && /^#[a-f0-9]{6}$/i.test(glow)) props["--card-glow"]=glow;
    if(props["--amber"]) props["--focus"]=props["--amber"];
    for(const key of ["glass","gradient","frost"]) if(typeof v[key]==="number") props["--finish-"+key]=String(Number(v[key])/100);
    for(const [key,value] of Object.entries(props)) root.style.setProperty(key,value);
    return ()=>{delete root.dataset.theme;delete root.dataset.orb;delete root.dataset.backgroundMotion;system.removeEventListener("change",mode);Object.keys(props).forEach(key=>root.style.removeProperty(key));};
  },[profile]);
}
