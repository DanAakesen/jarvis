import {packager} from "@electron/packager";
import {build} from "vite";
import {cp, mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import pkg from "../package.json" with {type:"json"};

// Bundle only main-process dependencies. The installed application never resolves
// packages through the development checkout or the shared contracts symlink.
const stage=await mkdtemp(join(tmpdir(),"jarvis-windows-"));
try{
  await build({
    configFile:false, publicDir:false,
    ssr:{noExternal:true,external:["electron"]},
    build:{ssr:"electron/main.mjs",target:"node22",outDir:join(stage,"electron"),
      rolldownOptions:{output:{entryFileNames:"main.mjs"}}}
  });
  await mkdir(join(stage,"public"));
  await cp("public/jarvis.ico",join(stage,"public/jarvis.ico"));
  await cp("electron/preload.cjs",join(stage,"electron/preload.cjs"));
  await cp("dist",join(stage,"dist"),{recursive:true});
  await writeFile(join(stage,"package.json"),JSON.stringify({
    name:pkg.name,productName:"Jarvis",version:pkg.version,type:"module",main:pkg.main
  }));
  const paths=await packager({
    dir:stage,out:resolve("release"),platform:"win32",arch:"x64",
    name:"Jarvis",electronVersion:pkg.devDependencies.electron,icon:resolve("public/jarvis.ico"),
    appVersion:pkg.version,asar:{unpack:"**/*.exe"},prune:false,overwrite:true,
    win32metadata:{CompanyName:"Jarvis",ProductName:"Jarvis",FileDescription:"Jarvis for Windows"}
  });
  console.log(paths.join("\n"));
}finally{
  await rm(stage,{recursive:true,force:true});
}
