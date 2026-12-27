import test from "node:test";
import assert from "node:assert/strict";
import {nativeBinding,matchesTask,eventList,eventNames,writeAnswer} from "../src/chat/native-results.mjs";
import {mergeActivity,placeActivity} from "../src/chat/tool-activity.ts";
import {workspaceRequest} from "../electron/workspace-request.mjs";
const block={type:"voice-window",id:"bac741fd-f705-416e-8798-ea6072739274",data:{view:{renderer:"timeline"}}};
const base={version:1,blockId:block.id};
const task={...base,kind:"task",taskId:"a".repeat(64),taskVersion:"b".repeat(64),done:false};
const one=v=>nativeBinding([v],[block],block);
test("only one typed link on the same message and block can offer a native action",()=>{
  assert.equal(one(task),task);
  for(const v of [{...task,version:2},{...task,done:1},{...task,taskId:"1"},{...task,action:"complete"},{...task,blockId:"other"}])assert.equal(one(v),undefined);
  assert.equal(nativeBinding([task,task],[block],block),undefined);
  assert.equal(nativeBinding([task],[block,block],block),undefined);
  assert.equal(nativeBinding([task],[block],{...block,data:{view:{renderer:"html-app"}}}),undefined);
  assert.equal(nativeBinding(Array(8).fill({}).concat(task),[block],block),undefined);
});
test("task identity, state and version must all still match",()=>{
  const row={id:task.taskId,version:task.taskVersion,done:false};
  assert.ok(matchesTask(task,[row]));
  for(const items of [[],[row,row],[{...row,done:true}],[{...row,version:"old"}],[{...row,id:"new"}]])assert.ok(!matchesTask(task,items));
});
test("exact calendar identities, real training ranges and independent billing periods",()=>{
  const event={eventId:"1",calendarId:"other",readOnly:true};
  const link={...base,kind:"calendar",events:[event]};
  assert.equal(one(link),link);
  for(const events of [[],[event,event],[{...event,calendarId:""}],[{...event,readOnly:null}]])assert.equal(one({...link,events}),undefined);
  const training={...base,kind:"training",startDate:"2026-02-01",endDate:"2026-02-28"};
  assert.equal(one(training),training);
  assert.equal(one({...training,endDate:"2026-02-29"}),undefined);
  const cost={...base,kind:"cost",period:"all",source:"usage"};
  assert.equal(one(cost),cost);
  assert.ok(one({...cost,period:"today"}));
  assert.equal(one({...cost,source:"azure",period:"today"}),undefined);
  assert.equal(one({...cost,source:"azure"}),undefined);
  assert.throws(()=>workspaceRequest("azureBill",{period:"all",groupBy:"service"}));
  assert.equal(workspaceRequest("azureBill",{period:"30d",groupBy:"meter"}).path,"/usage/azure?period=30d&groupBy=meter");
  const github=workspaceRequest("githubUsage",{period:"30d",month:"2020-01",path:"/other"});
  assert.deepEqual([github.method,github.path,github.body],["GET","/usage/github",undefined]);
  assert.equal(workspaceRequest("resultTasks").method,"GET");
});

test("a server-built calendar schedule binds to one block, and viewId is carried only by the Voice window's copy", () => {
  const events = [{eventId:"e1",calendarId:"primary",readOnly:false,title:"Standup",allDay:false,start:"2026-12-21T08:00:00.000Z",end:"2026-12-21T08:30:00.000Z"}];
  const inline = {...base,kind:"calendar-schedule",timeZone:"Europe/Copenhagen",complete:true,range:{start:"2026-12-20T23:00:00.000Z",end:"2026-12-27T23:00:00.000Z"},events};
  const schedule = {...inline,viewId:"google-turn-1"};
  assert.equal(one(schedule),schedule);
  for (const bad of [inline,{...schedule,viewId:"1google"},{...schedule,viewId:"x".repeat(65)},{...schedule,viewId:7},{...schedule,timeZone:"Mars/Base"},{...schedule,events:[]},{...schedule,events:[{...events[0],end:"2026-12-21T07:00:00.000Z"}]},{...schedule,kind:"calendar"}]) assert.equal(one(bad),undefined);
  // An inline view block forbids the link; a chart block cannot hold a schedule at all.
  const view = {...block,type:"view"};
  assert.equal(nativeBinding([inline],[view],view),inline);
  assert.equal(nativeBinding([schedule],[view],view),undefined);
  const chart = {...block,type:"chart"};
  assert.equal(nativeBinding([schedule],[chart],chart),undefined);
  // A mixed reply keeps each kind separate: a competing entry for the same block drops it, another block's entry does not.
  assert.equal(nativeBinding([schedule,{...task,blockId:block.id}],[block],block),undefined);
  const other = {...block,id:"3f2b8c1e-5a7d-4e90-8b12-6c4d9e0a1f23"};
  assert.equal(nativeBinding([task,{...schedule,blockId:other.id}],[block,other],other).kind,"calendar-schedule");
});

test("the live schedule command is accepted by the shared validator only server-built, with its viewId equal to the command's", async () => {
  const {isWorkspaceCommand,isWorkspaceModelCommand}=await import("@jarvis/contracts");
  const data={timeZone:"Europe/Copenhagen",complete:true,range:{start:"2026-12-20T23:00:00.000Z",end:"2026-12-27T23:00:00.000Z"},
    events:[{eventId:"e1",calendarId:"primary",readOnly:false,title:"Standup",allDay:false,start:"2026-12-21T08:00:00.000Z",end:"2026-12-21T08:30:00.000Z"}]};
  const command=(d,operation="create")=>({commandId:"c1",operation,viewId:"google-turn-1",target:"desktop",
    view:{version:1,title:"Your week",renderer:"calendar-schedule",source:{id:"now",status:"complete"},data:d}});
  for(const operation of ["create","update"]){
    assert.equal(isWorkspaceCommand(command({...data,viewId:"google-turn-1"},operation)),true);
    assert.equal(isWorkspaceCommand(command(data,operation)),false);
    assert.equal(isWorkspaceCommand(command({...data,viewId:"google-turn-2"},operation)),false);
  }
  assert.equal(isWorkspaceModelCommand(command({...data,viewId:"google-turn-1"})),false);
});

test("only a words-only calendar list is a receipt, and only a finished answer with a confirmed write quiets it", () => {
  const items = [{title:"Trip",description:"2026-12-16 (all day)"}];
  const list = (data = {items}, view = {}, source = {}) => ({...block,type:"view",source:{label:"Calendar",...source},
    data:{view:{renderer:"list",source:{id:"now",status:"complete"},data,...view}}});
  const link = {...base,kind:"calendar",events:[{eventId:"e1",calendarId:"primary",readOnly:false}]};
  assert.deepEqual(eventList(link,list()),{items,complete:true});
  assert.equal(eventList(link,list(undefined,{},{status:"partial"})).complete,false);
  assert.equal(eventList(link,list(undefined,{source:{id:"now",status:"partial"}})).complete,false);
  for (const shown of [list({items:[...items,...items]}), list(undefined,{actions:[{type:"open-route",route:"/"}]}),
    list({items:[{...items[0],details:[{label:"Room",value:"4"}]}]}), list({items:[{...items[0],action:{type:"open-route",route:"/"}}]}), block])
    assert.equal(eventList(link,shown),undefined);
  assert.equal(eventList({...link,kind:"calendar-schedule"},list()),undefined);

  const reply = {id:"2",text:" Added the trip. "};
  const calls = (extra = {}) => [{id:"c1",tool:"calendar_create_event",outcome:"ok",...extra}];
  assert.equal(writeAnswer(reply,calls()),"Added the trip.");
  for (const [message,tools] of [[{...reply,id:"streaming"},calls()],[{...reply,interrupted:true},calls()],[{...reply,text:""},calls()],
    [reply,calls({tool:"calendar_list_events"})],[reply,calls({outcome:"unconfirmed"})],[reply,calls({outcome:"partial"})],[reply,undefined]])
    assert.equal(writeAnswer(message,tools),undefined);
});

test("one calendar write left in doubt keeps the saved lines, and reads do not count", () => {
  const messages = [{id:"1",role:"user",text:"Add both legs."},{id:"2",role:"assistant",text:"One leg saved, another pending.",replyToTurnId:"1"}];
  const step = (activityId, extra = {}, toolName = "calendar_create_event") =>
    ({type:"tool-call-finished",activityId,toolName,messageId:"1",outcome:"ok",...extra});
  const answer = second => writeAnswer(messages[1], placeActivity(messages, [step("a"), second].reduce(mergeActivity, []), false).groups.get("2")?.calls);
  for (const second of [step("b",{status:"partial"}), step("b",{status:"partial",outcomeUnknown:true}), step("b",{outcomeUnknown:true}),
    step("b",{outcome:"error",outcomeUnknown:true}), step("b",{type:"tool-call-started",outcome:undefined})])
    assert.equal(answer(second), undefined);
  for (const second of [step("b"), step("b",{outcome:"refused"}), step("b",{status:"partial"},"calendar_list_events")])
    assert.equal(answer(second), messages[1].text);
});

test("calendar buttons add the start only when titles repeat", () => {
  const entry = (title, description) => ({title,description});
  const lists = [
    {items:[entry("Trip","2026-12-16 (all day)"), entry("Travel","06 December 2026 at 08:00 – 06 December 2026 at 09:00 · Aarhus")]},
    undefined,
    {items:[entry("Travel","2026-12-07 – 2026-12-08 (all day)")]},
    {items:[entry("Travel","sometime")]},
  ];
  assert.deepEqual(eventNames(lists).map(items=>items?.map(item=>item.title)), [
    ["Trip","Travel · 6 December 2026 at 08:00"], undefined, ["Travel · 7 December 2026"], ["Travel"],
  ]);
});

test("server limits for block IDs, calendar identities and training dates", () => {
  for(const id of [block.id.toUpperCase(),block.id.replace("-416e","-116e"),block.id.replace("-8798","-7798")]){
    const other={...block,id};
    assert.equal(nativeBinding([{...task,blockId:id}],[other],other),undefined);
  }
  const event={eventId:"x".repeat(1024),calendarId:"y".repeat(512),readOnly:false};
  const events=Array.from({length:50},(_,i)=>({...event,eventId:i?String(i):event.eventId}));
  const calendar={...base,kind:"calendar",events};
  assert.equal(one(calendar),calendar);
  assert.equal(one({...calendar,events:[...events,{...event,eventId:"51"}]}),undefined);
  for(const bad of [{eventId:event.eventId+"x"},{calendarId:event.calendarId+"y"},{calendarId:" a"},{eventId:"b "},{eventId:"a\u0085b"}]){
    assert.equal(one({...calendar,events:[{...event,...bad}]}),undefined);
  }
  const range={...base,kind:"training",startDate:"2024-01-01",endDate:"2025-01-01"};
  assert.equal(one(range),range);
  assert.equal(one({...range,endDate:"2025-01-02"}),undefined);
});
