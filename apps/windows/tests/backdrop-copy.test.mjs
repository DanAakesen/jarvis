import test from "node:test";
import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import {mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

// The sealed Backdrop picture on this PC, through the real owner service with a stubbed server and synthetic pictures only.
const A="a".repeat(32), B="b".repeat(32);
const picture=Buffer.from([0xff,0xd8,0xff,0xe0,1,2,3,4,0xff,0xd9]);
const newFields={theme:{type:"string"},backdrop:{type:"string"},"backdrop-color":{type:"string"},"backdrop-image":{type:["string","null"]}};
const oldFields={theme:{type:"string"}};

const ipc=globalThis.__backdropTestIpc={handlers:new Map(),online:true};
registerHooks({resolve(specifier,context,next){
  if(specifier!=="electron")return next(specifier,context);
  const source="const ipc=globalThis.__backdropTestIpc;export const ipcMain={handle:(n,f)=>ipc.handlers.set(n,f),on(){},removeHandler(){}};export const net={isOnline:()=>ipc.online};"
    +"export const safeStorage={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>Buffer.from(b).toString()};export const desktopCapturer={};export const dialog={};";
  return {url:"data:text/javascript,"+encodeURIComponent(source),shortCircuit:true};
}});
const {registerOwnerService}=await import("../electron/owner-service.mjs");

/** A server that keeps the saved Appearance values, the pictures it holds and a few ways to fail. */
function rig() {
  const dir=mkdtempSync(join(tmpdir(),"jarvis-backdrop-copy-"));
  writeFileSync(join(dir,"owner-session.dat"),JSON.stringify({token:"tok-1",name:"Dan"}));
  registerOwnerService({owns:()=>true,userData:dir,send(){},artifacts:{clear(){}}});
  const server={saved:{},fields:newFields,pictures:new Set([A,B]),version:1,failSave:false,down:false,statedWithoutPicture:false,fetched:[]};
  const profile=()=>{
    const effective={theme:"dark",...server.saved};
    if(server.fields["backdrop-image"]&&!server.statedWithoutPicture)effective["backdrop-image"]=server.saved["backdrop-image"]??null;
    return {appearance:{...server.saved},effective,options:{fields:server.fields,orbPresets:[]}};
  };
  const realFetch=globalThis.fetch;
  globalThis.fetch=async(url,init)=>{
    const {pathname}=new URL(url);
    if(server.down)return new Response("{}",{status:503});
    if(pathname==="/settings/appearance"){
      if(init.headers["If-None-Match"]===String(server.version))return new Response(null,{status:304});
      return new Response(JSON.stringify(profile()),{status:200,headers:{etag:String(server.version)}});
    }
    if(pathname==="/settings"&&init.method==="PATCH"){
      if(server.failSave)return new Response("{}",{status:503});
      for(const [key,value] of Object.entries(JSON.parse(init.body).settings.appearance)){
        if(value===null)delete server.saved[key];else server.saved[key]=value;
      }
      server.version++;
      return new Response("{}",{status:200});
    }
    const revision=pathname.match(/^\/settings\/appearance\/backdrop\/([0-9a-f]{32})$/)?.[1];
    if(revision){
      server.fetched.push(revision);
      return server.pictures.has(revision)?new Response(picture,{status:200}):new Response("{}",{status:404});
    }
    throw Error("Unexpected request "+pathname);
  };
  const call=(name,...args)=>ipc.handlers.get("owner:"+name)({},...args);
  return {
    server,
    read:tag=>call("appearance",tag),
    save:changes=>call("save-appearance",changes),
    show:(revision,keep)=>call("backdrop-image",revision,keep),
    // The picture is on this PC when it can be shown with no connection at all.
    async kept(revision){
      ipc.online=false;
      try{await call("backdrop-image",revision,false);return true;}catch{return false;}finally{ipc.online=true;}
    },
    done(){globalThis.fetch=realFetch;ipc.online=true;rmSync(dir,{recursive:true,force:true});}
  };
}
async function withKept(run) {
  const r=rig();
  try{
    r.server.saved={backdrop:"image","backdrop-image":A};
    await r.read();
    await r.show(A,true);
    assert.equal(await r.kept(A),true,"the saved picture is kept on this PC");
    await run(r);
  }finally{r.done();}
}

test("a removal saved from this PC deletes the kept picture, and choosing the same picture again keeps it again",()=>withKept(async r=>{
  await r.save({"backdrop-image":null,backdrop:null});
  assert.equal(await r.kept(A),false,"the removed picture is gone from this PC");
  r.server.saved={backdrop:"image","backdrop-image":A};
  await r.save({"backdrop-image":A,backdrop:"image"});
  r.server.fetched.length=0;
  await r.show(A,true);
  assert.deepEqual(r.server.fetched,[A],"the picture is downloaded again, not taken from a forgotten copy");
  assert.equal(await r.kept(A),true,"the same picture is kept again after it was removed");
}));

test("a picture removed or replaced on the iPhone is deleted from this PC by the next fresh read",()=>withKept(async r=>{
  r.server.saved={};
  r.server.version++;
  await r.read();
  assert.equal(await r.kept(A),false,"a deleted picture does not stay on this PC");
  r.server.saved={backdrop:"image","backdrop-image":A};
  r.server.version++;
  await r.read();
  await r.show(A,true);
  r.server.saved={backdrop:"image","backdrop-image":B};
  r.server.version++;
  await r.read();
  await r.show(B,true);
  assert.equal(await r.kept(A),false,"the replaced picture is gone");
  assert.equal(await r.kept(B),true,"the new saved picture is kept");
}));

test("the kept picture stays for dots, colour, a failed save, a failed read, the sealed profile, an unchanged answer and an older server",()=>withKept(async r=>{
  await r.save({backdrop:"dots"});
  await r.save({backdrop:"color","backdrop-color":"#336699"});
  assert.equal(await r.kept(A),true,"switching to dots or a colour keeps the picture");
  r.server.failSave=true;
  await assert.rejects(r.save({"backdrop-image":null,backdrop:"dots"}));
  r.server.failSave=false;
  assert.equal(await r.kept(A),true,"a removal the server did not confirm keeps the picture");
  r.server.down=true;
  await assert.rejects(r.read());
  r.server.down=false;
  ipc.online=false;
  assert.ok((await r.read()).data,"the sealed profile answers without a connection");
  ipc.online=true;
  assert.equal(await r.kept(A),true,"a failed read and the sealed profile keep the picture");
  assert.deepEqual(await r.read(String(r.server.version)),{unchanged:true});
  assert.equal(await r.kept(A),true,"an unchanged answer keeps the picture");
  r.server.statedWithoutPicture=true;
  await r.read();
  assert.equal(await r.kept(A),true,"a profile that does not state the picture says nothing about it");
  r.server.statedWithoutPicture=false;
  r.server.fields=oldFields;
  r.server.saved={};
  r.server.version++;
  await r.read();
  assert.equal(await r.kept(A),true,"an older server that does not offer the Backdrop keeps the picture");
  r.server.fields=newFields;
  r.server.saved={backdrop:"image","backdrop-image":A};
  r.server.version++;
  await r.read();
  assert.equal(await r.kept(A),true,"the picture is there again when the server offers the Backdrop and still names it");
}));
