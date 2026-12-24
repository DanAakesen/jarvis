import {createHash} from "node:crypto";
import {join} from "node:path";
import {mkdir,readFile,writeFile,rename,rm} from "node:fs/promises";

const hash=value=>createHash("sha256").update(value).digest("hex");
export const cachedReads=new Set(["notes","note","noteTree","tasks","folderOrder","preferences","calendar","history","draft","homeBrief","graph","workoutLog","trainingTargets","nutritionTargets","healthProgress","healthWeekly","sleepTarget"]);
export function offlineStore(userData,crypto,session) {
  const dir=join(userData,"offline");
  const saved=new Map();
  let tail=Promise.resolve();
  function order(run){
    const next=tail.then(run);
    tail=next.catch(()=>{});
    return next;
  }
  function key(token,id){
    if(!token||token!==session()?.token||!crypto.isEncryptionAvailable())throw Error("Local storage is unavailable.");
    return join(dir,hash((session().ownerKey||token)+"\n"+id)+".dat");
  }
  return {
    load:(token,id)=>order(async()=>{
      const path=key(token,id);
      try{
        const bytes=await readFile(path);
        key(token,id);
        return JSON.parse(crypto.decryptString(bytes));
      }catch(e){if(e.code==="ENOENT")return null;throw e;}
    }),
    save:(token,id,data)=>order(async()=>{
      const path=key(token,id);
      const text=JSON.stringify(data);
      if(text.length>16*1024*1024)throw Error("The local copy is too large.");
      const checksum=hash(text);
      if(saved.get(path)===checksum)return;
      const bytes=crypto.encryptString(text);
      await mkdir(dir,{recursive:true});
      await writeFile(path+".pending",bytes,{mode:0o600,flush:true});
      await rename(path+".pending",path);
      saved.set(path,checksum);
    }),
    // The remembered checksum goes too, or saving the same copy again later would be skipped as already written.
    remove:(token,id)=>order(async()=>{
      const path=key(token,id);
      saved.delete(path);
      await rm(path,{force:true});
      await rm(path+".pending",{force:true});
    }),
    clear:()=>order(async()=>{saved.clear();await rm(dir,{recursive:true,force:true});})
  };
}
