import test from "node:test";
import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {offlineStore} from "../electron/offline-store.mjs";
import {gymSession,readLifts} from "../src/library/gym-note.ts";
import {mapLink} from "../shared/map-link.mjs";

test("local writes survive restart, remain ordered and require the same account",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"offline-test-"));
  let owner={ownerKey:"one",token:"a"};
  const store=()=>offlineStore(dir,{isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()},()=>owner);
  try{
    const s=store();
    await Promise.all([s.save("a","draft","first"),s.save("a","draft","second")]);
    owner.token="b";
    await assert.rejects(s.load("a","draft"));
    assert.equal(await store().load("b","draft"),"second");
    owner={ownerKey:"two",token:"c"};
    assert.equal(await store().load("c","draft"),null);
    await s.clear();
    owner={ownerKey:"one",token:"d"};
    assert.equal(await store().load("d","draft"),null);
  }finally{await rm(dir,{recursive:true,force:true});}
});
test("editing one of several lifts and moving a session keeps other text",()=>{
  const note={id:"Personal/Health/Gym log/2026-12-02-0730-back.md",parts:{head:"type: gym-log\r\nsession: back\r\ndate: 2026-12-02\r\ntime: 07:30\r\n"},body:"- Lift: Row · 45 kg × 8 × 3\r\nNotes\r\n- Lift: Pull · 40 kg × 6 × 2"};
  assert.equal(readLifts(note)[1].change("weight","42"),note.body.replace("40 kg","42 kg"));
  assert.equal(gymSession(note).change("legs","2026-12-02","07:30").head,note.parts.head.replace("back","legs"));
});
test("Apple links preserve exact selected places and reject other origins",()=>{
  const link="https://maps.apple.com/place?coordinate=55,12&place-id=123";
  assert.equal(mapLink("search",link,""),link);
  assert.equal(mapLink("search","https://maps.apple.com.example.org/",""),null);
  assert.equal(new URL(mapLink("search","coffee","55,12")).searchParams.get("center"),"55,12");
});

test("a late sleep read cannot overwrite the saved goal used on the next offline visit",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"sleep-goal-"));
  const ipc=globalThis.__sleepIpc={handlers:new Map(),online:true};
  const hook=registerHooks({resolve(name,context,next){
    if(name!=="electron")return next(name,context);
    const source="const ipc=globalThis.__sleepIpc;export const ipcMain={handle:(n,f)=>ipc.handlers.set(n,f),on(){},removeHandler(){}};export const net={isOnline:()=>ipc.online};"
      +"export const safeStorage={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>Buffer.from(b).toString()};export const desktopCapturer={};export const dialog={};";
    return {url:"data:text/javascript,"+encodeURIComponent(source),shortCircuit:true};
  }});
  const realFetch=globalThis.fetch;
  try{
    await writeFile(join(dir,"owner-session.dat"),JSON.stringify({name:"fixture",token:"test-owner"}));
    const {registerOwnerService}=await import("../electron/owner-service.mjs");
    registerOwnerService({owns:()=>true,userData:dir,send(){},artifacts:{clear(){}}});
    const workspace=(op,input={})=>ipc.handlers.get("owner:workspace")({},op,input);
    const goal=sleepHours=>({targets:{sleepHours}});
    const started=Promise.withResolvers(),old=Promise.withResolvers();
    globalThis.fetch=async(_,init)=>{
      if(init.method==="PATCH")return Response.json(goal(9));
      started.resolve();
      return old.promise;
    };
    const focus=workspace("sleepTarget");
    await started.promise;
    assert.deepEqual(await workspace("saveSleepTarget",{sleepHours:9}),goal(9));
    old.resolve(Response.json(goal(7)));
    await focus;
    ipc.online=false;
    assert.deepEqual(await workspace("sleepTarget"),goal(9));
    ipc.online=true;
    globalThis.fetch=async()=>Response.json(goal(8));
    await workspace("sleepTarget");
    ipc.online=false;
    assert.deepEqual(await workspace("sleepTarget"),goal(8));
  }finally{
    globalThis.fetch=realFetch;
    hook.deregister();
    delete globalThis.__sleepIpc;
    await rm(dir,{recursive:true,force:true});
  }
});
