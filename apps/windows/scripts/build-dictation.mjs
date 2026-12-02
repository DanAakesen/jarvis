import { spawnSync } from "node:child_process";
import { mkdirSync,statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname,join } from "node:path";
if(process.platform==="win32"){
  const root=fileURLToPath(new URL("../",import.meta.url)), system=process.env.SystemRoot;
  const source=join(root,"electron","Dictation.cs"),target=join(root,"dist","native","Jarvis.Dictation.exe");
  const compiler=join(system,"Microsoft.NET","Framework64","v4.0.30319","csc.exe");
  const speech=join(system,"Microsoft.NET","assembly","GAC_MSIL","System.Speech","v4.0_4.0.0.0__31bf3856ad364e35","System.Speech.dll");
  if((statSync(target,{throwIfNoEntry:false})?.mtimeMs??0)<statSync(source).mtimeMs){
    mkdirSync(dirname(target),{recursive:true});
    const result=spawnSync(compiler,["/nologo","/optimize+","/target:exe","/reference:"+speech,"/out:"+target,source],{stdio:"inherit",windowsHide:true});
    if(result.error)throw result.error;
    if(result.status!==0)process.exit(result.status??1);
  }
}
