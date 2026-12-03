import test from "node:test";
import assert from "node:assert/strict";
import {orbDrag} from "../electron/orb-drag.mjs";

test("click jitter does not reposition the window or write a preference",()=>{
  const drag=orbDrag({x:0,y:0},()=>assert.fail(),()=>assert.fail());
  drag.sample({x:3,y:4});drag.sample({x:6,y:0});drag.end();
});
test("dragging across screens repositions only on movement and saves once",()=>{
  const moves=[];let saves=0;
  const drag=orbDrag({x:0,y:0},p=>moves.push(p.x),()=>{assert.equal(drag.moved,false);saves++;});
  for(const x of [-8,-8,-9,0])drag.sample({x,y:0});
  drag.end();drag.end();drag.sample({x:40,y:0});
  assert.deepEqual(moves,[-8,-9,0]);
  assert.equal(saves,1);
});
