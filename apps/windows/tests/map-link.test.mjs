import test from "node:test";
import assert from "node:assert/strict";
import {mapLink} from "../shared/map-link.mjs";
test("Maps keeps explicit route mode, addresses and search area",()=>{
  const url=new URL(mapLink("walking","A & B #2","København"));
  assert.equal(url.origin,"https://maps.apple.com");
  assert.equal(url.pathname,"/directions");
  assert.deepEqual(Object.fromEntries(url.searchParams),{source:"København",destination:"A & B #2",mode:"walking"});
  assert.equal(mapLink("walking","Cafe",""),null);
  assert.equal(mapLink("search","  ",""),null);
  assert.equal(new URL(mapLink("search","Coffee","Vejle")).searchParams.get("query"),"Coffee near Vejle");
});
