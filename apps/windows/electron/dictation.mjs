import {spawn,execFile} from "node:child_process";
import {createInterface} from "node:readline";
import {fileURLToPath} from "node:url";
const executable=fileURLToPath(new URL("../dist/native/Jarvis.Dictation.exe",import.meta.url)).replace(/\.asar([\\/])/,".asar.unpacked$1");
const languageCode=/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i;
export function dictationLanguages(){
  return new Promise((resolve,reject)=>{
    execFile(executable,["--check"],{windowsHide:true,timeout:8000},(error,stdout)=>{
      if(error&&error.code!==2){reject(Error("Could not load Windows speech languages."));return;}
      resolve([...new Set(stdout.trim().split(/\s+/).filter(value=>languageCode.test(value)))]);
    });
  });
}
export function createDictation(emit,launch=language=>spawn(executable,language?[language]:[],{windowsHide:true,stdio:["pipe","pipe","ignore"]})) {
  let active;
  function close(){
    if(!active)return;
    const run=active;active=null;clearTimeout(run.timer);run.lines.close();run.child.kill();
  }
  function start(id,language=""){
    if(language&&(typeof language!=="string"||!languageCode.test(language)))throw Error("Invalid speech language.");
    if(typeof id!=="string"||!/^[a-f0-9-]{36}$/i.test(id))throw new Error("Invalid dictation request.");
    if(active)throw new Error("Dictation is already running.");
    const child=launch(language),lines=createInterface({input:child.stdout});
    const run={id,child,lines,timer:null,finished:false};active=run;
    const notify=(type,text="")=>{if(active===run)emit({id,type,text});};
    function failed(message){notify("error",message);if(active===run)close();}
    run.timer=setTimeout(()=>failed("Windows speech recognition did not start."),15000);
    lines.on("line",line=>{
      const [type,encoded]=line.split("\t");
      if(active!==run||encoded===undefined||encoded.length>32000||!["ready","partial","final","error"].includes(type))return;
      const text=Buffer.from(encoded,"base64").toString("utf8").slice(0,4000);
      if(type==="ready")clearTimeout(run.timer);
      if(type==="final"||type==="error")run.finished=true;
      notify(type,text);
    });
    child.once("error",()=>failed("Windows dictation could not start."));
    child.stdin.on("error",()=>{if(!run.finished)failed("Windows dictation stopped.");});
    child.once("close",()=>{if(active===run){if(!run.finished)notify("error","Windows dictation stopped.");active=null;clearTimeout(run.timer);lines.close();}});
  }
  function stop(id,accept){
    const run=active;if(!run||id!==run.id)return;
    if(!accept){close();return;}
    run.child.stdin.end("finish\n");
    clearTimeout(run.timer);run.timer=setTimeout(()=>{if(active===run){emit({id,type:"error",text:"Dictation could not finish."});close();}},6500);
  }
  return {start,stop,close};
}
