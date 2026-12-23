import test from "node:test";
import assert from "node:assert/strict";
import { attachmentForm, attachmentType, backdropForm, validAttachmentId } from "../shared/attachments.mjs";
import { workspaceRequest } from "../electron/workspace-request.mjs";

test("a backdrop picture is a typed, named one-part upload with the server's limits",async()=>{
  const parts=[...backdropForm("Wall.JPG",new Uint8Array([1,2,3]))];
  assert.equal(parts.length,1);
  const [field,file]=parts[0];
  assert.equal(field,"file");assert.equal(file.name,"Wall.JPG");assert.equal(file.type,"image/jpeg");
  // An animation, a document and a path are no backdrop; neither is an empty or too large picture.
  for(const name of ["wall.gif","wall.pdf","wall","folder/wall.png","wall.png\u0000"])assert.throws(()=>backdropForm(name,new Uint8Array(4)));
  assert.throws(()=>backdropForm("wall.png",new Uint8Array(0)));
  assert.throws(()=>backdropForm("wall.png",new Uint8Array(10*1024*1024+1)));
  assert.equal([...backdropForm("wall.webp",new Uint8Array(10*1024*1024))].length,1);
  assert.throws(()=>backdropForm("wall.png",[1,2,3]));
});

test("files stay typed and named in a one-part owner upload",async()=>{
  const bytes=new TextEncoder().encode("test note");
  const parts=[...attachmentForm("Review.MD",bytes)];
  assert.equal(parts.length,1);
  const [field,file]=parts[0];
  assert.equal(field,"file");assert.equal(file.name,"Review.MD");
  assert.equal(file.type,"text/markdown");assert.equal(await file.text(),"test note");
});
test("image and document size limits follow the phone contract",()=>{
  assert.equal(attachmentType("Photo.png",10*1024*1024),"image/png");
  assert.throws(()=>attachmentType("Photo.png",10*1024*1024+1));
  assert.equal(attachmentType("Report.pdf",20*1024*1024),"application/pdf");
  for(const name of ["folder/review.txt","folder\\review.txt","test.exe","test.svg","toString"])assert.throws(()=>attachmentType(name,5));
  assert.throws(()=>attachmentType("empty.md",0));
  assert.equal(validAttachmentId("00000000-0000-4000-8000-000000000001"),true);
  assert.equal(validAttachmentId("00000000-0000-4000-8000-000000000001/../new"),false);
});
test("health requests select the contracted route and keep retry keys intact",()=>{
  const body={idempotencyKey:"00000000-0000-4000-8000-000000000001",energyKcal:200,proteinGrams:0,occurredAt:"2026-12-01T10:00:00Z"};
  assert.deepEqual(workspaceRequest("logMeal",body),{method:"POST",path:"/health/meals",body});
  assert.equal(workspaceRequest("healthCapabilities").headers.Accept,"application/json;version=6");
  assert.throws(()=>workspaceRequest("logMeal",{...body,idempotencyKey:"!"}));
  assert.throws(()=>workspaceRequest("healthHistory",{metric:"../settings"}));
});
