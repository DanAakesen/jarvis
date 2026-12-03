import {spawn,execFile} from "node:child_process";
import {createInterface} from "node:readline";
import {fileURLToPath} from "node:url";
const executable=fileURLToPath(new URL("../dist/native/Jarvis.Dictation.exe",import.meta.url)).replace(/\.asar([\\/])/,".asar.unpacked$1");
import {existsSync} from "node:fs";
import {join,dirname} from "node:path";
const parakeet=join(dirname(executable),"Jarvis.Parakeet.exe");
const model=join(process.env.APPDATA??"","com.pais.handy","models","parakeet-tdt-0.6b-v3-int8");
const installed=()=>existsSync(parakeet)&&["vocab.txt","nemo128.onnx","encoder-model.int8.onnx","decoder_joint-model.int8.onnx"].every(f=>existsSync(join(model,f)));
const languageCode=/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i;
export function locateDevice(){
  return new Promise((resolve,reject)=>execFile(executable,["--location"],{windowsHide:true,timeout:20000},(err,out)=>{
    const [lat,lon,accuracy]=out.trim().split(",").map(Number);
    if(err||!Number.isFinite(lat)||!Number.isFinite(lon)||Math.abs(lat)>90||Math.abs(lon)>180)
      reject(Error("Windows location unavailable."));
    else resolve({lat,lon,accuracy:Number.isFinite(accuracy)?accuracy:null});
  }));
}
export function dictationLanguages(){
  return new Promise((resolve,reject)=>{
    execFile(executable,["--check"],{windowsHide:true,timeout:8000},(error,stdout)=>{
      if(error&&error.code!==2){reject(Error("Could not load Windows speech languages."));return;}
      resolve([...(installed()?["mul"]:[]),...new Set(stdout.trim().split(/\s+/).filter(value=>languageCode.test(value)))]);
    });
  });
}
export function createDictation(emit,launch=language=>spawn(language==="mul"?parakeet:executable,language&&language!=="mul"?[language]:[],{windowsHide:true,stdio:["pipe","pipe","ignore"]})) {
  let active;
  function close(){
    if(!active)return;
    const run=active;active=null;clearTimeout(run.timer);run.lines.close();run.child.kill();
  }
  function start(id,language=""){
    if(language&&(typeof language!=="string"||!languageCode.test(language)))throw Error("Invalid speech language.");
    if(typeof id!=="string"||!/^[a-f0-9-]{36}$/i.test(id))throw new Error("Invalid dictation request.");
    if(active)throw new Error("Dictation is already running.");
    if(!language&&installed())language="mul";
    const child=launch(language),lines=createInterface({input:child.stdout});
    const run={id,child,lines,language,timer:null,finished:false};active=run;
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
    clearTimeout(run.timer);run.timer=setTimeout(()=>{if(active===run){emit({id,type:"error",text:"Dictation could not finish."});close();}},run.language==="mul"?90000:6500);
  }
  return {start,stop,close};
}
