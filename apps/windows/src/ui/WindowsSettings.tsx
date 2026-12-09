import { useEffect, useState } from "react";
import { SelectField } from "./Controls";
import { setDevicePreferences, useDevicePreferences } from "./device-preferences";

export function WindowsSettings(){
  const settings=useDevicePreferences();
  const [devices,setDevices]=useState<MediaDeviceInfo[]>([]);
  const [languages,setLanguages]=useState<string[]>([]);
  const [error,setError]=useState("");
  const [pc,setPc]=useState<PcHostState|null>(null);
  const [pcFailed,setPcFailed]=useState(false);
  useEffect(()=>{
    const api=window.jarvisWindow;
    if(!api?.pcSettings)return;
    let active=true;
    void api.pcSettings().then(value=>{if(active)setPc(value);}).catch(()=>{if(active)setPcFailed(true);});
    const off=api.onPcState(value=>{if(active)setPc(value);});
    return ()=>{active=false;off();};
  },[]);
  const changePc=(patch:Parameters<NonNullable<typeof window.jarvisWindow>["changePcSettings"]>[0])=>{
    void window.jarvisWindow?.changePcSettings(patch).then(value=>{setPc(value);setError("");}).catch(()=>setError("Could not save this PC helper setting."));
  };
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
  const pcNote=!pc?(pcFailed?"The PC helper settings could not be read.":"Reading the PC helper…")
    :(!pc.installed?"The PC helper is not part of this build."
      :!pc.running?"The PC helper is not running."
      :!pc.connected?"Waiting for the Jarvis service to accept this app as the PC host."
      :"Jarvis can act on this PC while the app is running, also from the iPhone.")
      +(pc.running?(pc.extension?" Chrome extension connected.":" Chrome extension not connected: pages open in Chrome, but Jarvis cannot read or act in them."):"");
  const wakeHelp=!pc?"":!pc.wakeWordModelPath?"No keyword model is set up. Place one at %APPDATA%\\@jarvis\\windows\\pc-host\\wake-word.table and restart Jarvis."
    :pc.listening?"Listening for “Wake up Jarvis”. Audio stays on this PC until the phrase is heard."
    :"Say “Wake up Jarvis” to start Voice. Keeps the microphone open, which lowers music quality on a Bluetooth headset.";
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
    {window.jarvisWindow?.pcSettings&&<>
      <h3>Jarvis on this PC</h3>
      <p aria-live="polite">{pcNote}</p>
      <fieldset className="settings-fields" disabled={!pc}>
        <PcToggle name="controlPaused" label="Pause Jarvis control" help="Jarvis can still read, but opens, clicks, types and captures nothing." checked={pc?.controlPaused??false} onChange={changePc}/>
        <PcToggle name="chrome" label="Act in Chrome" help="Read and act in your Chrome tabs through the Jarvis extension." checked={pc?.chrome??false} onChange={changePc}/>
        <PcToggle name="wakeWord" label="Wake word" help={wakeHelp} checked={pc?.wakeWord??false} disabled={!pc?.wakeWordModelPath} onChange={changePc}/>
      </fieldset>
    </>}
  </div>;
}

type PcChoice="controlPaused"|"chrome"|"wakeWord";
function PcToggle({name,label,help,checked,disabled,onChange}:{name:PcChoice;label:string;help:string;checked:boolean;disabled?:boolean;onChange:(patch:{[key in PcChoice]?:boolean})=>void}){
  const id="pc-help-"+name;
  return <label className="settings-toggle"><span>{label}{help&&<small id={id}>{help}</small>}</span>
    <input type="checkbox" aria-label={label} aria-describedby={help?id:undefined} checked={checked} disabled={disabled} onChange={e=>onChange({[name]:e.target.checked})}/></label>;
}
