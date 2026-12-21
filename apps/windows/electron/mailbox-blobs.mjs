import {createCipheriv,createDecipheriv,createHash,randomBytes,randomUUID} from "node:crypto";
import {join} from "node:path";
import {mkdir,readFile,writeFile,rename,rm,readdir,stat,utimes} from "node:fs/promises";

/**
 * The durable Mail store of the owner service: encrypted blobs under `userData/mailbox/<owner>/<account>/`.
 * Only the owner service reads or writes the files; the page holds a lease it got from `begin` while signed in.
 * - Every blob is AES-256-GCM with the owner's data key, and the key is sealed by Windows (safeStorage). The tag covers the owner, the account and the name, so a file copied to another place or account does not open.
 * - A lease belongs to the session that was current when it was issued. After a sign-out, a session change or a 401 it fails, so a late answer of the old owner cannot write or read anything.
 * - Another owner's folders are deleted the next time someone begins; sign-out deletes the whole store.
 * Names are lowercase and short (`t.3f`, `d.<hash>`, `a.<hash>`); attachment bytes (`a.` names) are kept within a budget, least recently used first.
 */
export const mailboxLimits={item:33*1024*1024,attachments:512*1024*1024,name:120};
const hash=value=>createHash("sha256").update(value).digest("hex");
const namePattern=/^[a-z][a-z0-9.-]{0,119}$/;
const stale=()=>Error("The Mail store is not available for this sign-in.");

export function mailboxStore(userData,crypto,session,limits=mailboxLimits){
  const root=join(userData,"mailbox");
  const leases=new Map();
  const keys=new Map();
  let tail=Promise.resolve();
  function order(run){
    const next=tail.then(run);
    tail=next.catch(()=>{});
    return next;
  }
  const ownerOf=owner=>hash("mailbox-owner\n"+(owner.ownerKey||owner.token)).slice(0,32);
  function lease(id){
    const owner=leases.get(id);
    if(!owner||owner!==session()||!crypto.isEncryptionAvailable())throw stale();
    return {owner:ownerOf(owner),id};
  }
  function place(id,account,name){
    const {owner}=lease(id);
    if(typeof account!=="string"||!account||account.length>200)throw Error("Unknown Mail account.");
    if(name!==undefined&&!namePattern.test(name))throw Error("Unknown Mail item.");
    const folder=join(root,owner,hash("mailbox-account\n"+account).slice(0,32));
    return {owner,folder,accountKey:hash("mailbox-account\n"+account).slice(0,32),file:name===undefined?undefined:join(folder,"f-"+name+".bin")};
  }
  async function dataKey(owner){
    if(keys.has(owner))return keys.get(owner);
    const file=join(root,owner,"key.dat");
    let key;
    try{key=Buffer.from(crypto.decryptString(await readFile(file)),"base64");if(key.length!==32)key=undefined;}
    catch{key=undefined;}
    if(!key){
      // A missing or unreadable key means nothing under it can be opened, so it is started again from empty.
      await rm(join(root,owner),{recursive:true,force:true});
      key=randomBytes(32);
      await mkdir(join(root,owner),{recursive:true});
      await writeFile(file+".tmp",crypto.encryptString(key.toString("base64")),{mode:0o600,flush:true});
      await rename(file+".tmp",file);
    }
    keys.set(owner,key);
    return key;
  }
  const aad=(owner,accountKey,name)=>Buffer.from("jarvis-mail:1\n"+owner+"\n"+accountKey+"\n"+name);
  async function budget(folder){
    const files=[];
    let total=0;
    for(const entry of await readdir(folder).catch(()=>[])){
      if(!entry.startsWith("f-a.")||!entry.endsWith(".bin"))continue;
      const info=await stat(join(folder,entry)).catch(()=>null);
      if(info){files.push({entry,size:info.size,at:info.mtimeMs});total+=info.size;}
    }
    files.sort((a,b)=>a.at-b.at);
    for(const old of files){
      if(total<=limits.attachments)break;
      await rm(join(folder,old.entry),{force:true});
      total-=old.size;
    }
  }
  return {
    begin:()=>order(async()=>{
      const owner=session();
      if(!owner||!crypto.isEncryptionAvailable())throw stale();
      const id=ownerOf(owner);
      for(const entry of await readdir(root).catch(()=>[]))if(entry!==id)await rm(join(root,entry),{recursive:true,force:true});
      for(const key of [...keys.keys()])if(key!==id)keys.delete(key);
      await dataKey(id);
      const value=randomUUID();
      leases.set(value,owner);
      // Few windows ever ask; the oldest lease goes first.
      while(leases.size>8)leases.delete(leases.keys().next().value);
      return {lease:value,owner:id};
    }),
    read:(id,account,name)=>order(async()=>{
      const {owner,accountKey,file}=place(id,account,name);
      let bytes;
      try{bytes=await readFile(file);}catch(error){if(error.code==="ENOENT")return null;throw error;}
      lease(id);
      try{
        const key=await dataKey(owner);
        if(bytes[0]!==1||bytes.length<29)throw Error("bad");
        const decipher=createDecipheriv("aes-256-gcm",key,bytes.subarray(1,13));
        decipher.setAAD(aad(owner,accountKey,name));
        decipher.setAuthTag(bytes.subarray(13,29));
        const plain=Buffer.concat([decipher.update(bytes.subarray(29)),decipher.final()]);
        if(name.startsWith("a."))await utimes(file,new Date(),new Date()).catch(()=>{});
        return new Uint8Array(plain);
      }catch(error){
        if(error.message==="The Mail store is not available for this sign-in.")throw error;
        // A file that does not open (cut, changed or from another place) is a miss, and is removed so it is fetched again.
        await rm(file,{force:true});
        return null;
      }
    }),
    write:(id,account,name,data)=>order(async()=>{
      const {owner,folder,accountKey,file}=place(id,account,name);
      if(!(data instanceof Uint8Array))throw Error("Unknown Mail item.");
      if(data.length>limits.item)throw Error("That is too large to keep.");
      const key=await dataKey(owner);
      lease(id);
      const iv=randomBytes(12);
      const cipher=createCipheriv("aes-256-gcm",key,iv);
      cipher.setAAD(aad(owner,accountKey,name));
      const body=Buffer.concat([cipher.update(data),cipher.final()]);
      await mkdir(folder,{recursive:true});
      await writeFile(file+".tmp",Buffer.concat([Buffer.from([1]),iv,cipher.getAuthTag(),body]),{mode:0o600,flush:true});
      // The session may have ended while the bytes were being sealed.
      try{lease(id);}catch(error){await rm(file+".tmp",{force:true});throw error;}
      await rename(file+".tmp",file);
      if(name.startsWith("a."))await budget(folder);
    }),
    remove:(id,account,name)=>order(async()=>{
      const {file}=place(id,account,name);
      await rm(file,{force:true});
    }),
    list:(id,account,prefix="")=>order(async()=>{
      const {folder}=place(id,account);
      const found=[];
      for(const entry of await readdir(folder).catch(()=>[])){
        if(!entry.startsWith("f-")||!entry.endsWith(".bin"))continue;
        const name=entry.slice(2,-4);
        if(!name.startsWith(prefix))continue;
        const info=await stat(join(folder,entry)).catch(()=>null);
        if(info)found.push({name,size:info.size});
      }
      return found;
    }),
    purge:(id,account)=>order(async()=>{
      const {folder}=place(id,account);
      await rm(folder,{recursive:true,force:true});
    }),
    clear:()=>order(async()=>{
      leases.clear();
      keys.clear();
      await rm(root,{recursive:true,force:true});
    }),
  };
}
