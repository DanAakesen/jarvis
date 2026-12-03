import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { chromeProfileCommand } from "./sign-in-browser.mjs";

const helper=fileURLToPath(new URL("../dist/native/Jarvis.ChromeHost.exe",import.meta.url)).replace(/\.asar([\\/])/,".asar.unpacked$1");

// Chrome may reuse an existing process. Identify just our new window before
// navigating it, even when two profile windows already show the same site.
export async function openChromeHost(window, onExit, destination) {
  const {executable,directory}=await chromeProfileCommand();
  const nonce=randomUUID(), marker="Jarvis browser "+nonce;
  let attached=false;
  const landing=createServer((req,res)=>{
    if(req.url!=="/"+nonce){res.writeHead(404).end();return;}
    res.setHeader("Cache-Control","no-store");
    res.setHeader("Referrer-Policy","no-referrer");
    if(attached){
      res.writeHead(302,{Location:destination}).end();
      landing.close();
    }else{
      res.writeHead(200,{"Content-Type":"text/html; charset=utf-8","Refresh":"1"}).end(
        '<!doctype html><meta name="color-scheme" content="dark light"><title>'+marker+'</title>');
    }
  });
  await new Promise((resolve,reject)=>{landing.once("error",reject);landing.listen(0,"127.0.0.1",resolve);});
  const handle=window.getNativeWindowHandle();
  const host=spawn(helper,[(handle.length===8?handle.readBigUInt64LE():handle.readUInt32LE()).toString(),marker,executable],{windowsHide:true,stdio:["pipe","pipe","ignore"]});
  host.stdin.on("error",()=>{});
  const timeout=setTimeout(()=>landing.close(),30000);
  const cleanup=()=>{clearTimeout(timeout);landing.close();};
  const ready=new Promise((resolve,reject)=>{
    host.once("error",reject);
    host.once("exit",()=>{cleanup();reject(Error("Chrome could not attach to this pane."));onExit();});
    host.stdout.once("data",chunk=>chunk.toString().trim()==="ready"?resolve():reject(Error("Invalid Chrome host response.")));
  });
  try {
    const link="http://127.0.0.1:"+landing.address().port+"/"+nonce;
    const chrome=spawn(executable,["--profile-directory="+directory,"--new-window",link],{stdio:"ignore",detached:true});
    await Promise.all([ready,new Promise((resolve,reject)=>{chrome.once("error",reject);chrome.once("spawn",()=>{chrome.unref();resolve();});})]);
    attached=true;
    return {
      bounds:r=>host.stdin.write([r.x,r.y,r.width,r.height].join(" ")+"\n"),
      hide:()=>host.stdin.write("hide\n"),
      close:()=>host.stdin.end("close\n")
    };
  } catch(e){cleanup();host.stdin.end();throw e;}
}
