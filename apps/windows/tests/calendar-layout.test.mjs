import {test} from "node:test";
import assert from "node:assert/strict";
process.env.TZ="Europe/Copenhagen";
const {lanes,moved,isoWeek,changed}=await import("../src/calendar/calendar-layout.mjs");

test("overlapping entries share columns; entries that only touch do not",()=>{
  const placed=lanes([{id:"a",from:9,to:11},{id:"b",from:10,to:12},{id:"c",from:11,to:12},{id:"d",from:12,to:13}]);
  assert.deepEqual(placed.get("a"),{lane:0,lanes:2});
  assert.deepEqual(placed.get("b"),{lane:1,lanes:2});
  assert.deepEqual(placed.get("c"),{lane:0,lanes:2});
  assert.deepEqual(placed.get("d"),{lane:0,lanes:1});
});
test("a drop keeps the length: whole days across a clock change, or a new start time on the grid",()=>{
  const timed={allDay:false,start:"2026-10-24T08:30:00Z",end:"2026-10-24T09:15:00Z"};
  assert.deepEqual(moved(timed,"2026-10-24","2026-10-26"),{start:"2026-10-26T10:30",end:"2026-10-26T11:15"});
  assert.deepEqual(moved(timed,"2026-10-24","2026-10-27",23*60+30),{start:"2026-10-27T23:30",end:"2026-10-28T00:15"});
  assert.deepEqual(moved({allDay:true,start:"2026-12-30",end:"2027-01-02"},"2026-12-30","2027-01-01"),{start:"2027-01-01",end:"2027-01-04"});
});
test("week numbers follow ISO 8601 at the turn of the year",()=>{
  assert.deepEqual(["2026-12-07","2026-12-31","2027-01-03","2027-01-04"].map(isoWeek),[50,53,53,1]);
});

test("turning the work calendar switch is a change to save", () => {
  const event={subject:"Review",start:"2026-01-05T09:00",end:"2026-01-05T10:00",allDay:false,workMirror:true};
  assert.equal(changed({...event,workMirror:false},event),1);
  assert.equal(changed(event,event),0);
});
