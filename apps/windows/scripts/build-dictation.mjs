import { spawnSync } from "node:child_process";
import { readdirSync,mkdirSync,statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname,join } from "node:path";
if(process.platform==="win32"){
  const root=fileURLToPath(new URL("../",import.meta.url)), system=process.env.SystemRoot;
  const source=join(root,"electron","Dictation.cs"),target=join(root,"dist","native","Jarvis.Dictation.exe");
  const compiler=join(system,"Microsoft.NET","Framework64","v4.0.30319","csc.exe");
  const kits=join(process.env["ProgramFiles(x86)"],"Windows Kits","10","UnionMetadata");
  const refs=join(process.env["ProgramFiles(x86)"],"Reference Assemblies","Microsoft","Framework",".NETFramework");
  const sdk=join(kits,readdirSync(kits).filter(d=>d.startsWith("10.")).sort().at(-1),"Windows.winmd");
  const rt=join(refs,readdirSync(refs).filter(d=>/^v4\.\d/.test(d)).sort().at(-1),"Facades","System.Runtime.dll");
  mkdirSync(dirname(target),{recursive:true});
  const host=spawnSync(compiler,["/nologo","/optimize+","/out:"+join(dirname(target),"Jarvis.ChromeHost.exe"),join(root,"electron","ChromeHost.cs")],{stdio:"inherit",windowsHide:true});
  if(host.status!==0)throw Error("Chrome host build failed.");
  const parakeet=spawnSync(compiler,["/nologo","/optimize+","/platform:x64","/r:System.Runtime.WindowsRuntime.dll",
    "/r:"+sdk,"/r:"+rt,"/out:"+join(dirname(target),"Jarvis.Parakeet.exe"),join(root,"electron","Parakeet.cs")],{stdio:"inherit",windowsHide:true});
  if(parakeet.status!==0)throw Error("Local dictation helper build failed.");
  const speech=join(system,"Microsoft.NET","assembly","GAC_MSIL","System.Speech","v4.0_4.0.0.0__31bf3856ad364e35","System.Speech.dll");
  if((statSync(target,{throwIfNoEntry:false})?.mtimeMs??0)<statSync(source).mtimeMs){
    mkdirSync(dirname(target),{recursive:true});
    const result=spawnSync(compiler,["/nologo","/optimize+","/target:exe","/reference:System.Device.dll","/reference:"+speech,"/out:"+target,source],{stdio:"inherit",windowsHide:true});
    if(result.error)throw result.error;
    if(result.status!==0)process.exit(result.status??1);
  }
}
