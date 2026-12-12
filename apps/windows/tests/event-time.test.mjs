import {test} from "node:test";
import assert from "node:assert/strict";
import {eventFields} from "../shared/event-time.mjs";
process.env.TZ="Europe/Copenhagen";
const base={subject:"Review",allDay:false};
test("title-only changes retain exact instants through the repeated Copenhagen hour",()=>{
  const original={start:"2026-10-25T00:55:12Z",end:"2026-10-25T01:05:45Z"};
  const fields=eventFields({...base,original,start:"2026-10-25T02:55",end:"2026-10-25T02:05"});
  for(const key of ["start","end"])assert.equal(Date.parse(fields[key]),Date.parse(original[key]));
});
test("spring gap is rejected; all-day ranges remain date-only with exclusive end",()=>{
  assert.throws(()=>eventFields({...base,start:"2026-03-29T02:15",end:"2026-03-29T04:00"}),/does not exist/);
  const day={...base,allDay:true,start:"2026-03-29",end:"2026-03-30"};
  assert.deepEqual(eventFields(day),day);
  assert.throws(()=>eventFields({...day,end:day.start}),/after/);
});
test("a timed event read without allDay is saved as timed, with allDay present",()=>{
  const {allDay:_left,...read}={...base,start:"2026-12-11T11:45",end:"2026-12-11T12:30"};
  const fields=eventFields(read);
  assert.equal(fields.allDay,false);
  assert.ok("allDay" in JSON.parse(JSON.stringify(fields)));
});
