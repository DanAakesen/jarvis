import "./check-contracts.mjs";
import {packager} from "@electron/packager";
import {build} from "vite";
import {cp, mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import windowsArchitecture from "./windows-arch.cjs";
import pkg from "../package.json" with {type:"json"};

// Bundle only main-process dependencies. The installed application never resolves
// packages through the development checkout or the shared contracts symlink.
// --live-preview builds the private preview: it ships the optional Live trial's preload and the marker electron/live-preview.json that main.mjs reads, so Dan can start Live
// from the composer without an environment variable. A normal package carries neither and Realtime is the only call path.
const livePreview=process.argv.includes("--live-preview");
const arch=windowsArchitecture();
const output=await mkdtemp(join(tmpdir(),"jarvis-output-"));
const stage=await mkdtemp(join(tmpdir(),"jarvis-windows-"));
try{
  await build({
    configFile:false, publicDir:false,
    ssr:{noExternal:true,external:["electron"]},
    build:{ssr:"electron/main.mjs",target:"node22",outDir:join(stage,"electron"),
      rolldownOptions:{output:{entryFileNames:"main.mjs"}}}
  });
  await mkdir(join(stage,"public"));
  for(const icon of ["jarvis.ico","jarvis-tray-on-dark.ico","jarvis-tray-on-light.ico"])await cp("public/"+icon,join(stage,"public",icon));
  await cp("electron/preload.cjs",join(stage,"electron/preload.cjs"));
  if(livePreview){
    await cp("electron/live-trial-preload.cjs",join(stage,"electron/live-trial-preload.cjs"));
    await writeFile(join(stage,"electron/live-preview.json"),JSON.stringify({liveTrial:true}));
  }
  await cp("dist",join(stage,"dist"),{recursive:true});
  await writeFile(join(stage,"package.json"),JSON.stringify({
    name:pkg.name,productName:"Jarvis",version:pkg.version,type:"module",main:pkg.main
  }));
  const paths=await packager({
    tmpdir:false,dir:stage,out:output,platform:"win32",arch,
    name:"Jarvis",electronVersion:pkg.devDependencies.electron,icon:resolve("public/jarvis.ico"),
    appVersion:pkg.version,asar:{unpack:"{**/*.exe,**/native/pc-host/**,**/native/browser-host/**}"},prune:false,overwrite:true,
    win32metadata:{CompanyName:"Jarvis",ProductName:"Jarvis",FileDescription:"Jarvis for Windows"}
  });
  // Windows can hold the staged binary open across the final directory
  // rename into the checkout. Publish the completed bundle by copying.
  const dest=resolve(import.meta.dirname,`../release/Jarvis-win32-${arch}`);
  if(paths.length!==1)throw Error("Expected one Windows build.");
  await rm(dest,{recursive:true,force:true,maxRetries:5});
  await cp(paths[0],dest,{recursive:true});
  console.log(dest);
}finally{
  await rm(output,{recursive:true,force:true,maxRetries:5});
  await rm(stage,{recursive:true,force:true});
}
