const {execFileSync}=require("node:child_process");

function windowsArchitecture(){
  let name=process.env.JARVIS_WINDOWS_ARCH;
  if(!name && process.platform==="win32"){
    // An emulated Node process reports AMD64 on a Snapdragon PC.
    const value=execFileSync("reg.exe",["query",
      "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
      "/v","PROCESSOR_ARCHITECTURE"],{encoding:"utf8",windowsHide:true});
    name=value.match(/PROCESSOR_ARCHITECTURE\s+REG_SZ\s+(\S+)/i)?.[1];
  }
  const target=(name??"x64").toLowerCase();
  if(target==="amd64"||target==="x64")return "x64";
  if(target==="arm64")return target;
  throw Error("Unsupported Windows package architecture: "+target);
}
module.exports=windowsArchitecture;
if(require.main===module)console.log(windowsArchitecture());
