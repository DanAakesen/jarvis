import {test} from "node:test";
import assert from "node:assert/strict";
import {summarize,validCosts} from "../src/chat/usage-report.ts";
import {layoutFlow} from "../src/usage/flow.ts";

const cost=(period,dkk,estimatedEntries=0)=>({period,dkk,estimatedEntries});
const r={period:"last_month",from:"2024-02-01",to:"2024-02-29T23:59:59.999Z",
 entries:[{at:"2024-02-29",costDkk:2}],truncated:true,
 healthCostTotals:[cost("2024-02-01",9,1),cost("2024-02-29",4)],
 monthlyCostTotals:[cost("2024-02",13)]};
test("truncation does not hide costs or double count detail rows",()=>{
 assert(validCosts(r));
 const all=summarize(r,r.period,null);
 assert.equal(all.total,13);
 assert.equal(all.bars.length,29);
 assert.equal(all.bars[28][1],4);
 const first=summarize(r,r.period,Date.parse(r.from));
 assert.equal(first.total,9);
 assert(first.estimated);
 assert.equal(first.rows.length,0);
 assert(!summarize(r,r.period,Date.parse("2024-02-29")).estimated);
});
test("all time includes older months outside the daily report",()=>{
 const report={...r,period:"all",from:null,monthlyCostTotals:[cost("2023-12",7),...r.monthlyCostTotals]};
 assert(validCosts(report));
 assert.deepEqual(summarize(report,"all",null).bars.map(b=>b[1]),[7,0,13]);
});
test("missing aggregates use detail rows, missing prices count activity",()=>{
 const old={...r,healthCostTotals:[]};
 assert.equal(summarize(old,r.period,null).total,2);
 assert.equal(summarize({...old,entries:[{at:r.to,costDkk:2,costUsd:.5}]},r.period,null,"usd").total,.5);
 const free=summarize({...old,entries:[{at:r.to,costDkk:null}]},r.period,null);
 assert(!free.usesCost);
 assert.equal(free.total,1);
 for(const c of [cost("2024-02-30",1),cost("2024-01-31",1),cost("2024-02-15",NaN)])
   assert(!validCosts({...r,healthCostTotals:[c]}));
});
test("flow bands fill their nodes and small names fold into Other",()=>{
 const paths=Array.from({length:9},(_,i)=>({keys:["a","m"+i,"x"],value:i+1}));
 const {nodes,links,total}=layoutFlow(paths,90,0,4);
 assert.equal(total,45);
 const models=nodes.filter(n=>n.column===1);
 assert.deepEqual(models.map(n=>[n.name,n.height]),[["m8",18],["m7",16],["m6",14],["Other",42]]);
 const out=links.filter(l=>l.from.column===0);
 assert.equal(out.reduce((sum,l)=>sum+l.height,0),90);
 assert.deepEqual(out.map(l=>l.y0).sort((a,b)=>a-b),[0,18,34,48]);
});
