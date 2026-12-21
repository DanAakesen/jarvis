import test from "node:test";
import assert from "node:assert/strict";
import { externalWebUrl, resolveNoteLink, wikiLinks } from "../shared/markdown-links.mjs";

const notes = ["Work/Plan.md","Personal/Plan.md","Personal/Home/Café.md"].map(id=>({id,title:id.split("/").at(-1).slice(0,-3)}));
test("note links resolve by relative path, vault path or unique name",()=>{
  assert.equal(resolveNoteLink("Plan#Today","Work/Meeting.md",notes),"Work/Plan.md");
  assert.equal(resolveNoteLink("../Home/Caf%C3%A9.md","Personal/Notes/Meeting.md",notes),"Personal/Home/Café.md");
  assert.equal(resolveNoteLink("/Work/Plan","Personal/Plan.md",notes),"Work/Plan.md");
  assert.equal(resolveNoteLink("Plan","General/Meeting.md",notes),null);
  for (const raw of ["../../Plan","//outside.invalid/a","https://example.com","%","file:Plan"]) assert.equal(resolveNoteLink(raw,"Log.md",notes),null);
});
test("Markdown transforms wiki text and aliases without touching code or existing links",()=>{
  const text=value=>({type:"text",value});
  const tree={type:"root",children:[text("See [[Work/Plan|the plan]] today."),{type:"inlineCode",value:"[[Ignore]]"},{type:"link",url:"https://example.com",children:[text("[[Ignore]]")]}]};
  wikiLinks()(tree);
  assert.deepEqual(tree.children[1],{type:"link",url:"jarvis-note:Work%2FPlan",children:[text("the plan")]});
  assert.equal(tree.children[3].type,"inlineCode");
  assert.equal(tree.children[4].children[0].value,"[[Ignore]]");
});
test("desktop link activation only opens explicit web destinations",()=>{
  assert.equal(externalWebUrl("https://example.com/release"),"https://example.com/release");
  for (const raw of ["foo","javascript:alert(1)","file:///c:/foo","https://name:pass@example.com","//example.com",null]) assert.equal(externalWebUrl(raw),null);
});
test("note embeds render inline while ordinary wiki links, code and remote images stay separate",()=>{
  const text=value=>({type:"text",value});
  const tree={type:"root",children:[text("Photo: ![[Photos/Test 1.jpg|Alt]] [[Test.jpg]]"),{type:"inlineCode",value:"![[Test.jpg]]"}]};
  wikiLinks()(tree);
  assert.equal(tree.children[0].value,"Photo: ");
  assert.deepEqual(tree.children[1],{type:"image",url:"jarvis-note:Photos%2FTest%201.jpg",alt:"Alt"});
  assert.equal(tree.children[3].type,"link");
  assert.equal(tree.children[4].type,"inlineCode");
});
test("note images use a temporary image URL and reject non-image responses",async()=>{
  const {createArtifactStore}=await import("../electron/artifact-store.mjs");
  const store=createArtifactStore();
  const response=(type,size=3)=>new Response(new Uint8Array([1,2,3]),{headers:{"Content-Type":type,"Content-Length":String(size)}});
  for(const item of [response("text/html"),response("application/pdf"),response("image/jpeg",15*1024*1024)])await assert.rejects(store.readImage(item));
  const {bytes,type}=await store.readImage(response("image/jpeg"));
  const url=store.image(bytes,type);
  const req={method:"GET",url};
  assert.equal(store.serve(req).headers.get("Content-Type"),"image/jpeg");
  store.release(url);
  assert.equal(store.serve(req).status,404);
});
