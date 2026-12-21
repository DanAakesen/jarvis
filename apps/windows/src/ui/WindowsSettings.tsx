import { useEffect, useState } from "react";
import { WarningCircle } from "@phosphor-icons/react";
import { Pane, Row, Section, Toggle } from "../settings/parts";
import { setDevicePreferences, useDevicePreferences } from "./device-preferences";

export function WindowsSettings(){
  const settings=useDevicePreferences();
  const [devices,setDevices]=useState<MediaDeviceInfo[]>([]);
  const [languages,setLanguages]=useState<string[]>([]);
  const [error,setError]=useState("");
  const [pc,setPc]=useState<PcHostState|null>(null);
  useEffect(()=>{
    const api=window.jarvisWindow;
    if(!api?.pcSettings)return;
    let active=true;
    void api.pcSettings().then(value=>{if(active)setPc(value);}).catch(()=>{});
    const off=api.onPcState(value=>setPc(value));
    return ()=>{active=false;off();};
  },[]);
  const changePc=(patch:Parameters<NonNullable<typeof window.jarvisWindow>["changePcSettings"]>[0])=>{
    void window.jarvisWindow?.changePcSettings(patch).then(setPc).catch(()=>setError("Windows could not remember this preference."));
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
  const toggles=[
    ["solid","Reduce transparency","Solid surfaces, no glass or frost."],
    ["reduceMotion","Reduce motion","No background motion or travelling lights."],
    ["notifications","Keep Jarvis in the system tray for alerts when I close the window",undefined],
    ["approvalButtons","Show approval details and buttons in Windows notifications","Requires tray alerts. Request text may appear on the lock screen. Jarvis pop-ups always include both buttons."],
  ] as const;
  return <Pane footer={<span className="jv-sub">Saved on this PC as you change it.</span>}>
    {error&&<p className="jv-setalert" role="alert"><WarningCircle/>{error}</p>}
    <fieldset className="jv-setfields settings-fields">
      <Section>{toggles.map(([key,label,help])=>
        <Row key={key} label={label} help={help}><Toggle checked={settings[key]} onChange={e=>change({[key]:e.target.checked})}/></Row>)}
      </Section>
      <Section title="Voice and camera" note="Changes apply the next time you start Voice or open the camera.">
        {([["microphone","audioinput","Microphone"],["speaker","audiooutput","Speaker"],["camera","videoinput","Camera"]] as const).map(([key,kind,label])=>{
          const available=devices.filter(d=>d.kind===kind&&d.deviceId&&d.deviceId!=="default");
          const missing=!!settings[key]&&!available.some(d=>d.deviceId===settings[key]);
          return <Row key={key} label={label} help={missing?"The saved device is not connected.":undefined}>
            <select className="jv-select" value={settings[key]} onChange={e=>change({[key]:e.target.value})}>
              <option value="">Windows default</option>
              {missing&&<option value={settings[key]}>Saved device</option>}
              {available.map((d,i)=><option key={d.deviceId} value={d.deviceId}>{d.label||label+" "+(i+1)}</option>)}
            </select></Row>;
        })}
      </Section>
      <Section title="Dictation" note={<>Windows Speech uses the system’s default microphone and installed speech languages.
        {languages.includes("mul")&&" Handy recognises the language on this PC. Stop dictation to transcribe up to one minute. Audio stays in memory."}</>}>
        <Row label="Recognition language">
          <select className="jv-select" value={settings.language} onChange={e=>change({language:e.target.value})}>
            <option value="">{languages.includes("mul")?"Automatic · Handy on this PC":"Windows default"}</option>
            {languages.map(code=><option key={code} value={code}>{code==="mul"?"Handy · Danish, English and more":names.of(code)??code}</option>)}
          </select></Row>
      </Section>
      <Section title="Jarvis on this PC" note={pc?(!pc.installed?"The PC helper is not part of this build."
          :!pc.running?"The PC helper is not running."
          :!pc.connected?"Waiting for the Jarvis service to accept this app as the PC host."
          :"Jarvis can act on this PC while the app is running, also from the iPhone.")+(pc.running?(pc.extension?" Chrome extension connected.":" Chrome extension not connected: pages open in Chrome, but Jarvis cannot read or act in them."):""):"Reading the PC helper…"}>
        <Row label="Pause Jarvis control" help="Jarvis can still look, but opens, clicks and types nothing."><Toggle checked={pc?.controlPaused??false} disabled={!pc} onChange={e=>changePc({controlPaused:e.target.checked})}/></Row>
        <Row label="Act in Chrome" help="Read and act in your Chrome tabs through the Jarvis extension."><Toggle checked={pc?.chrome??false} disabled={!pc} onChange={e=>changePc({chrome:e.target.checked})}/></Row>
        <Row label="Wake word" help={pc&&!pc.wakeWordModelPath?"No keyword model is set up on this PC.":pc?.listening?"Listening for “Wake up Jarvis”. Audio stays on this PC until the phrase is heard.":"Say “Wake up Jarvis” to start Voice. Keeps the microphone open, which lowers music quality on a Bluetooth headset."}>
          <Toggle checked={pc?.wakeWord??false} disabled={!pc?.wakeWordModelPath} onChange={e=>changePc({wakeWord:e.target.checked})}/></Row>
      </Section>
    </fieldset>
  </Pane>;
}
