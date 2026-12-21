import test from "node:test";
import assert from "node:assert/strict";
import { conversationRows, repeatsCardTitle } from "../src/chat/conversation-rows.mjs";
const title="Browser task";
const progress={type:"voice-window",title,data:{view:{renderer:"text",title,source:{id:"now"},data:{format:"plain",content:"Browser: internal browser\nStep 4\nAction: done\nResult: Opened but unverified"}}}};
const row={role:"assistant",text:title,blocks:[progress]};
const calendar={type:"voice-window",title:"Calendar",data:{view:{title:"Calendar",renderer:"list"}}};
test("omit automation progress only, retaining user words, actual responses and mixed results",()=>{
  const user={...row,role:"user"},warning={...row,text:"I could not verify the open."};
  const mixed={...row,blocks:[progress,calendar],nativeResults:[{kind:"calendar"}]};
  assert.deepEqual(conversationRows([user,row,warning,mixed]),[user,{...warning,blocks:[]},{...mixed,text:"",blocks:[calendar]}]);
  assert.equal(mixed.blocks.length,2);
  assert.deepEqual(conversationRows([{...row,blocks:[{...progress,type:"view"}]}]),[]);
  const ordinary={...row,blocks:[{...progress,data:{view:{...progress.data.view,data:{format:"plain",content:"My own notes"}}}}]};
  assert.deepEqual(conversationRows([ordinary]),[ordinary]);
});
test("show the archived heading once without hiding commentary or inferring calendar equivalence",()=>{
  const event={...row,text:"Calendar",blocks:[calendar]};
  assert.ok(repeatsCardTitle(event));
  assert.ok(!repeatsCardTitle({...event,text:"Calendar for tomorrow"}));
  assert.equal(conversationRows([event,event]).length,2);
});
test("recognise the same heading across block types, case and edge punctuation, and tolerate a reply without text",()=>{
  const chart={type:"chart",title:"Rain this week",data:{panels:[]}},forecast={type:"forecast",title:"Aarhus",data:{}};
  assert.ok(repeatsCardTitle({role:"assistant",text:"rain this week.",blocks:[chart]}));
  assert.ok(repeatsCardTitle({role:"assistant",text:" Aarhus ",blocks:[forecast]}));
  assert.ok(repeatsCardTitle({role:"assistant",text:"“Calendar”:",blocks:[calendar]}));
  assert.ok(!repeatsCardTitle({role:"assistant",text:"Rain this week, mostly west",blocks:[chart]}));
  assert.ok(!repeatsCardTitle({role:"assistant",text:"Calendar",blocks:[{...calendar,data:{view:{title:"Agenda"}}}]}));
  assert.ok(!repeatsCardTitle({role:"user",text:"Aarhus",blocks:[forecast]}));
  assert.ok(!repeatsCardTitle({role:"assistant",blocks:[chart]}));
  assert.deepEqual(conversationRows([{role:"assistant",blocks:[progress]}]),[]);
  assert.deepEqual(conversationRows([{...row,text:"browser TASK."}]),[]);
});
