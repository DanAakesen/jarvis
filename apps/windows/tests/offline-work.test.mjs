import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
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
