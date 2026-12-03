import {createHash,randomUUID} from "node:crypto";
import {readFile,writeFile,rename,rm} from "node:fs/promises";
import {join} from "node:path";

const limit=16*1024*1024;
function validate(data){
  if(data?.format!==1)throw Error("Unsupported recovery format.");
  for(const [type,keys] of [["notes",["body","folder"]],["tasks",["noteId","due","time","priority"]]]){
    const rows=data[type],seen=new Set();
    if(!Array.isArray(rows)||rows.length>1000)throw Error("Invalid recovery collection.");
    for(const {anchor,draft} of rows){
      if(!draft?.id||seen.has(draft.id))throw Error("Invalid draft identity.");
      seen.add(draft.id);
      for(const r of anchor===null?[draft]:[draft,anchor]){
        if(r?.id!==draft.id||!["id","title",...keys].every(k=>typeof r[k]==="string"))
          throw Error("Invalid recovery record.");
      }
      if(anchor&&!anchor[type==="notes"?"sha":"version"])throw Error("Missing original version.");
    }
  }
  return data;
}

export function libraryRecovery(directory,crypto,current){
  const file=join(directory,"library-drafts.dat");
  let tail=Promise.resolve(),lease,owner;
  const enqueue=job=>{
    const next=tail.then(job);
    tail=next.catch(()=>{});
    return next;
  };
  async function identity(){
    const session=await current();
    if(!session)throw Error("Sign in to recover edits.");
    return createHash("sha256").update(session.ownerKey||session.token).digest("hex");
  }
  const erase=async()=>{
    await rm(file,{force:true});
    await rm(file+".pending",{force:true});
  };
  return {
    clear:()=>enqueue(async()=>{lease=undefined;owner=undefined;await erase();}),
    load:()=>enqueue(async()=>{
      lease=undefined;
      owner=await identity();
      let bytes,data={format:1,notes:[],tasks:[]};
      try{bytes=await readFile(file);}catch(e){if(e.code!=="ENOENT")throw e;}
      if(bytes){
        const {result}=await crypto.decryptStringAsync(bytes);
        const saved=JSON.parse(result);
        if(saved.owner===owner)data=validate(saved.data);
        else await rename(file,file+"."+randomUUID()+".bak");
      }
      if(owner!==await identity())throw Error("Account changed.");
      lease=randomUUID();
      return {lease,data};
    }),
    store:(ticket,data)=>enqueue(async()=>{
      if(!lease||lease!==ticket||owner!==await identity())throw Error("Recovery session changed.");
      validate(data);
      if(!data.tasks.length&&!data.notes.length)return erase();
      const plain=JSON.stringify({owner,data});
      if(Buffer.byteLength(plain)>limit)throw Error("Drafts exceed recovery capacity.");
      if(!await crypto.isAsyncEncryptionAvailable())throw Error("Encrypted storage unavailable.");
      const bytes=await crypto.encryptStringAsync(plain);
      if(owner!==await identity())throw Error("Account changed.");
      await writeFile(file+".pending",bytes,{flush:true});
      await rename(file+".pending",file);
    })
  };
}
