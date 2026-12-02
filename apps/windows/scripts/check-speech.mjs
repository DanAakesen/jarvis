// Local Windows integration check. The temporary executable has no microphone input.
import {readFileSync,writeFileSync,mkdtempSync,unlinkSync,rmdirSync} from "node:fs";
import {spawn,execFileSync} from "node:child_process";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import assert from "node:assert/strict";
import {createDictation} from "../electron/dictation.mjs";
const source=readFileSync(new URL("../electron/Dictation.cs",import.meta.url),"utf8");
const fixture=source.replace("engine.SetInputToDefaultAudioDevice();",[
  "var wave=new System.IO.MemoryStream();",
  "using(var voice=new System.Speech.Synthesis.SpeechSynthesizer()){",
  "voice.SelectVoice(voice.GetInstalledVoices(recognizer.Culture).First(v=>v.Enabled).VoiceInfo.Name);",
  "voice.SetOutputToWaveStream(wave);",
  'voice.Speak("Please remind me to buy milk tomorrow.");',
  "voice.SetOutputToNull();",
  "}",
  "wave.Position=0; engine.SetInputToWaveStream(wave);"
].join("\n"));
assert(fixture!==source&&!fixture.includes("DefaultAudioDevice"));
const temp=mkdtempSync(join(tmpdir(),"jarvis-speech-"));
const cs=join(temp,"Sample.cs"),exe=join(temp,"Sample.exe");
const root=process.env.SystemRoot;
const speech=join(root,"Microsoft.NET","assembly","GAC_MSIL","System.Speech","v4.0_4.0.0.0__31bf3856ad364e35","System.Speech.dll");
let child,closed,service;
try{
  writeFileSync(cs,fixture);
  execFileSync(join(root,"Microsoft.NET","Framework64","v4.0.30319","csc.exe"),
    ["/nologo","/reference:"+speech,"/out:"+exe,cs],{windowsHide:true});
  const events=[],id=randomUUID();
  await new Promise((resolve,reject)=>{
    let idle;
    service=createDictation(e=>{
      events.push(e);
      if(e.type==="error"){clearTimeout(idle);reject(Error(e.text));}
      if(e.type==="ready"||e.type==="partial"){
        clearTimeout(idle);
        idle=setTimeout(()=>service.stop(id,true),e.type==="ready"?8000:1800);
      }
      if(e.type==="final"){clearTimeout(idle);resolve();}
    },language=>{
      child=spawn(exe,[language],{windowsHide:true,stdio:["pipe","pipe","ignore"],timeout:30000});
      closed=new Promise(r=>child.once("close",r));
      return child;
    });
    service.start(id,"en-US");
  });
  assert(events.some(e=>e.type==="ready"));
  assert(events.some(e=>e.type==="partial"));
  const text=events.at(-1).text;
  console.log("Generated speech transcript:",text);
  assert(text.trim().length>0,"Recognizer returned no final text");
  console.log("Exact sentence:",text.toLowerCase().replace(/[.!?]$/,"")==="please remind me to buy milk tomorrow");
  if(process.env.JARVIS_SPEECH_EVENTS)writeFileSync(process.env.JARVIS_SPEECH_EVENTS,JSON.stringify(events));
}finally{
  service?.close();await closed;
  for(const file of [exe,cs])try{unlinkSync(file);}catch{}
  rmdirSync(temp);
}
