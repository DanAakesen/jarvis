import { useEffect, useState } from "react";
import { SelectField } from "./Controls";
import { setDevicePreferences, useDevicePreferences } from "./device-preferences";

export function WindowsSettings(){
  const settings=useDevicePreferences();
  const [devices,setDevices]=useState<MediaDeviceInfo[]>([]);
  const [languages,setLanguages]=useState<string[]>([]);
  const [error,setError]=useState("");
  useEffect(()=>{
    let active=true;
    const media=navigator.mediaDevices;
    const update=()=>{void media?.enumerateDevices().then(list=>{if(active)setDevices(list);}).catch(()=>setError("Could not read Windows devices."));};
    update();
    media?.addEventListener("devicechange",update);
    void window.jarvisWindow?.dictationLanguages().then(list=>{if(active)setLanguages(list);}).catch(()=>setError("Could not read installed dictation languages."));
    return ()=>{active=false;media?.removeEventListener("devicechange",update);};
  },[]);
  const change=(patch:Parameters<typeof setDevicePreferences>[0])=>{
    try{setDevicePreferences(patch);setError("");}
    catch{setError("Windows could not remember this preference.");}
  };
  const names=new Intl.DisplayNames(undefined,{type:"language"});
  return <div>
    {error&&<p role="alert">{error}</p>}
    <fieldset className="settings-fields">
      {([["solid","Reduce transparency"],["reduceMotion","Reduce motion"],["notifications","Keep Jarvis in the system tray for alerts when I close the window"]] as const).map(([key,label])=>
        <label className="settings-toggle" key={key}>{label}<input type="checkbox" checked={settings[key]} onChange={e=>change({[key]:e.target.checked})}/></label>)}
    </fieldset>
    <h3>Voice and camera</h3>
    <p>Changes apply the next time you start Voice or open the camera.</p>
    <fieldset className="settings-fields">
      {([["microphone","audioinput","Microphone"],["speaker","audiooutput","Speaker"],["camera","videoinput","Camera"]] as const).map(([key,kind,label])=>{
        const available=devices.filter(d=>d.kind===kind&&d.deviceId&&d.deviceId!=="default");
        return <SelectField key={key} label={label} value={settings[key]} onChange={v=>change({[key]:v})}>
          <option value="">Windows default</option>
          {settings[key]&&!available.some(d=>d.deviceId===settings[key])&&<option value={settings[key]}>Saved device</option>}
          {available.map((d,i)=><option key={d.deviceId} value={d.deviceId}>{d.label||label+" "+(i+1)}</option>)}
        </SelectField>;
      })}
    </fieldset>
    <h3>Dictation</h3>
    <p>Windows Speech uses the system’s default microphone and installed speech languages.</p>
    {languages.includes("mul")&&<p>Handy recognises the language on this PC. Stop dictation to transcribe up to one minute. Audio stays in memory.</p>}
    <SelectField label="Recognition language" value={settings.language} onChange={language=>change({language})}>
      <option value="">{languages.includes("mul")?"Automatic · Handy on this PC":"Windows default"}</option>
      {languages.map(code=><option key={code} value={code}>{code==="mul"?"Handy · Danish, English and more":names.of(code)??code}</option>)}
    </SelectField>
  </div>;
}
