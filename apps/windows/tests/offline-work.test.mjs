import test from "node:test";
import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {saveSleepGoal} from "../src/health/health-math.mjs";
import {saveTargets,targetFields} from "../shared/goal-reports.mjs";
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

test("verified goals survive late reads and offline visits",async t=>{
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
    const restart=()=>registerOwnerService({owns:()=>true,userData:dir,send(){},artifacts:{clear(){}}});
    restart();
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
    await t.test("one lost PATCH reply, verified once, stays saved offline and after restart",async()=>{
      ipc.online=true;
      let patches=0,reads=0;
      const slow=Promise.withResolvers(),started=Promise.withResolvers();
      globalThis.fetch=async(_,init)=>{
        if(init.method==="PATCH"){patches++;throw Error("lost receipt");}
        if(++reads===1){started.resolve();return slow.promise;}
        return Response.json(goal(9));
      };
      const prior=workspace("sleepTarget",{fresh:true});
      await started.promise;
      assert.deepEqual(await saveSleepGoal({workspace},9),{hours:9});
      slow.resolve(Response.json(goal(7)));await prior;
      assert.deepEqual([patches,reads],[1,2]);
      ipc.online=false;
      assert.deepEqual(await workspace("sleepTarget"),goal(9));
      restart();
      assert.deepEqual(await workspace("sleepTarget"),goal(9));
      await assert.rejects(workspace("sleepTarget",{fresh:true}));
    });
    await t.test("a stale or malformed readback cannot become the saved copy",async()=>{
      for(const report of [{...goal(8),stale:true},goal(26),goal("9"),{}]){
        ipc.online=true;
        globalThis.fetch=async()=>Response.json(report);
        await assert.rejects(workspace("sleepTarget",{fresh:true}),/incomplete/);
        ipc.online=false;
        assert.deepEqual(await workspace("sleepTarget"),goal(9));
      }
    });
    for(const kind of ["training","nutrition"])await t.test(kind+" preserves acknowledged and verified goals only",async()=>{
      const keys=targetFields[kind], field=keys[0];
      const bounds=Object.fromEntries(keys.map(k=>[k,{label:k,min:0,max:3000,unit:"unit"}]));
      const shared=value=>({targets:Object.fromEntries(keys.map(k=>[k,k===field?value:null])),bounds});
      const op=kind+"Targets",original=kind==="training"?2:1600;
      let confirmed=original,patches=0;
      ipc.online=true;
      globalThis.fetch=async(_,init)=>{
        if(init.method==="PATCH"){
          confirmed=JSON.parse(init.body)[field];
          if(++patches===2)throw Error("lost receipt");
        }
        return Response.json(shared(confirmed));
      };
      await workspace(op);
      for(const changed of [original+1,original+2]){
        ipc.online=true;
        assert.deepEqual(await saveTargets({workspace},kind,{[field]:changed},()=>true),shared(changed));
        ipc.online=false;
        restart();
        assert.deepEqual(await workspace(op),shared(changed));
      }
      assert.equal(patches,2);
      ipc.online=true;
      globalThis.fetch=async()=>Response.json({...shared(original),bounds:{}});
      await assert.rejects(workspace(op,{fresh:true}),/incomplete/);
      ipc.online=false;
      assert.deepEqual(await workspace(op),shared(original+2));
    });
    await t.test("only an acknowledged newer PATCH can supersede an earlier save",async()=>{
      for(const accepted of [true,false]){
        ipc.online=true;
        const delayed=Promise.withResolvers(),started=Promise.withResolvers();
        globalThis.fetch=async(_,init)=>{
          if(JSON.parse(init.body).sleepHours===9){started.resolve();return delayed.promise;}
          return Response.json(goal(accepted?8:7));
        };
        const earlier=workspace("saveSleepTarget",{sleepHours:9});
        await started.promise;
        await workspace("saveSleepTarget",{sleepHours:8});
        delayed.resolve(Response.json(goal(9)));
        await earlier;
        ipc.online=false;
        restart();
        assert.deepEqual(await workspace("sleepTarget"),goal(accepted?8:9));
      }
    });
    for(const early of [true,false])await t.test("older PATCH settles "+(early?"before":"after")+" a newer verified save",async()=>{
      ipc.online=true;
      const old=Promise.withResolvers(),verify=Promise.withResolvers(),started=Promise.withResolvers(),checking=Promise.withResolvers();
      globalThis.fetch=async(_,init)=>{
        if(init.method==="GET"){checking.resolve();return verify.promise;}
        if(JSON.parse(init.body).sleepHours===9){started.resolve();return old.promise;}
        throw Error("lost receipt");
      };
      const previous=workspace("saveSleepTarget",{sleepHours:9});
      await started.promise;
      const newer=saveSleepGoal({workspace},8);
      await checking.promise;
      const finishOld=async()=>{old.resolve(Response.json(goal(9)));await previous;};
      if(early)await finishOld();
      verify.resolve(Response.json(goal(8)));
      assert.deepEqual(await newer,{hours:8});
      if(!early)await finishOld();
      ipc.online=false;
      restart();
      assert.deepEqual(await workspace("sleepTarget"),goal(8));
    });
    for(const kind of ["sleep","training","nutrition"]){
      const sleep=kind==="sleep",op=sleep?"sleepTarget":kind+"Targets",original=sleep?7:kind==="training"?2:1600;
      const keys=sleep?["sleepHours"]:targetFields[kind],field=keys[0];
      const bounds=Object.fromEntries(keys.map(k=>[k,{label:k,min:0,max:3000,unit:"unit"}]));
      const report=sleep?goal:n=>({targets:Object.fromEntries(keys.map(k=>[k,k===field?n:null])),bounds});
      for(const check of ["failed","invalid","newer"])for(const first of [true,false]){
        await t.test(kind+" verification finishes "+(first?"before":"after")+" a competing read ("+check+")",async()=>{
          ipc.online=true;
          globalThis.fetch=async()=>Response.json(report(original));
          await workspace(op);
          const verify=Promise.withResolvers(),started=Promise.withResolvers(),other=Promise.withResolvers();
          let patches=0,reads=0;
          globalThis.fetch=async(_,init)=>{
            if(init.method==="PATCH"){patches++;throw Error("lost receipt");}
            if(++reads===1){started.resolve();return verify.promise;}
            return other.promise;
          };
          const saved=original+2;
          const save=sleep?saveSleepGoal({workspace},saved):saveTargets({workspace},kind,{[field]:saved},()=>true);
          await started.promise;
          const concurrent=workspace(op,{fresh:true});
          const finishSave=async()=>{
            verify.resolve(Response.json(report(saved)));
            assert.deepEqual(await save,sleep?{hours:saved}:report(saved));
          };
          const finishOther=async()=>{
            other.resolve(check==="failed"?new Response("{}",{status:503}):Response.json(check==="invalid"?{}:report(saved+1)));
            if(check==="newer")assert.deepEqual(await concurrent,report(saved+1));
            else await assert.rejects(concurrent);
          };
          if(first){await finishSave();await finishOther();}
          else{await finishOther();await finishSave();}
          assert.deepEqual([patches,reads],[1,2]);
          ipc.online=false;
          restart();
          assert.deepEqual(await workspace(op),report(check==="newer"?saved+1:saved));
        });
      }
    }
    await t.test("a fresh task read is never answered from the offline copy and still refreshes it",async()=>{
      const list=text=>({items:[{id:"T",text}]});
      ipc.online=true;
      globalThis.fetch=async()=>Response.json(list("before"));
      await workspace("tasks",{state:"all"});
      globalThis.fetch=async()=>Response.json(list("after"));
      assert.deepEqual(await workspace("tasks",{state:"all",fresh:true}),list("after"));
      ipc.online=false;
      await assert.rejects(workspace("tasks",{state:"all",fresh:true}),/could not reach/);
      assert.deepEqual(await workspace("tasks",{state:"all"}),list("after"));
    });
  }finally{
    globalThis.fetch=realFetch;
    hook.deregister();
    delete globalThis.__sleepIpc;
    await rm(dir,{recursive:true,force:true});
  }
});
