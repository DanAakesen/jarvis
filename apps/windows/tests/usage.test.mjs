import {test} from "node:test";
import assert from "node:assert/strict";
import {existsSync,readFileSync} from "node:fs";
import {parseLiveUsage,providerFigure,callState,chargeAmount,durationText,liveRecentLimit} from "../src/usage/live-usage.ts";
import {summarize,validCosts,costState,costLead,isPriced,shareText,compactCount,rankByTokens,rankedTokens,hasRankedTokens} from "../src/chat/usage-report.ts";
import {layoutFlow} from "../src/usage/flow.ts";
import {parseAzure,validAzure,dayState,dayStats,comparison,billNotes,hasGroupComparison,sharePercent,credits,hasCredits,forecastNote,budgetAlertNote,budgetUsed,money} from "../src/usage/azure-bill.ts";
import {usagePeriod,setUsagePeriod,subscribeUsagePeriod} from "../src/usage/usage-period.ts";
import {staleParts,failureMessage,staleLine,announce,chipText,postingFlags,postingNote} from "../src/usage/azure-status.ts";
import {parseGitHubPart,present,GitHubUsageReader,readerFor,forgetGitHubUsage,monthKey,resetsOn,resetLabel,isOld,oldNote,usageViewForRoute,billable} from "../src/usage/github-usage.ts";

const cost=(period,dkk,estimatedEntries=0)=>({period,dkk,estimatedEntries});
const vouched={historicalEstimates:"none"};
const r={period:"last_month",from:"2024-02-01",to:"2024-02-29T23:59:59.999Z",pricing:vouched,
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

const azureBill=(over={})=>({status:"ok",fetchedAt:"2025-06-10T09:00:00.000Z",stale:false,currency:"DKK",from:"2025-06-01",to:"2025-06-10",days:10,billedThrough:"2025-06-09",total:30,
 previous:{from:"2025-05-22",to:"2025-05-31",total:20},groups:[{name:"Compute",cost:20,previousCost:15},{name:"Storage",cost:10,previousCost:5}],groupCount:2,series:["Compute","Storage"],
 daily:Array.from({length:10},(_,i)=>({date:"2025-06-"+String(i+1).padStart(2,"0"),complete:i<8,total:i<8?3.75:0,costs:i<8?[2.5,1.25]:[0,0]})),...over});
const azureBody=(bill=azureBill(),extra={})=>({period:"current_month",groupBy:"service",timeZone:"Europe/Copenhagen",today:"2025-06-10",bill,budget:{status:"not_connected",reason:"",checkedAt:""},...extra});
const breakdown=(categories,over={})=>({status:"ok",fetchedAt:"2025-06-10T09:00:00.000Z",stale:false,currency:"DKK",from:"2025-06-01",to:"2025-06-10",billedThrough:"2025-06-08",categories,...over});
test("an older server's Azure report shows the new parts as missing, never as zero",()=>{
 const view=parseAzure(azureBody());
 assert.equal(view.bill.total,30);
 assert.equal(view.bill.breakdown.state,"missing");
 assert.equal(view.subscription.state,"missing");
 assert.equal(view.bill.partial,null);
 assert.equal(validAzure(azureBody(),"current_month","service"),true);
 assert.equal(validAzure(azureBody(),"7d","service"),false);
 assert.equal(validAzure(azureBody(),"current_month","meter"),false);
 assert.equal(validAzure({...azureBody(),bill:{status:"ok"}},"current_month","service"),false);
});
test("the breakdown reconciles to the total, shows what is unclassified and is refused when it covers another range",()=>{
 const whole=[{key:"models",cost:12},{key:"infrastructure",cost:10},{key:"unclassified",cost:8}];
 const ok=parseAzure(azureBody(azureBill({breakdown:breakdown(whole)}))).bill.breakdown;
 assert.equal(ok.state,"ok");
 assert.deepEqual(ok.categories.map(c=>c.key),["infrastructure","models","unclassified"]);
 assert.equal(ok.reconciles,true);
 const gap=parseAzure(azureBody(azureBill({breakdown:breakdown(whole.slice(0,2))}))).bill.breakdown;
 assert.equal(gap.reconciles,false);
 assert.equal(gap.gap,8);
 assert.equal(parseAzure(azureBody(azureBill({breakdown:breakdown(whole,{to:"2025-06-09"})}))).bill.breakdown.state,"mismatch");
 assert.equal(parseAzure(azureBody(azureBill({breakdown:breakdown([{key:"models",cost:1},{key:"models",cost:2}])}))).bill.breakdown.state,"invalid");
 assert.equal(parseAzure(azureBody(azureBill({breakdown:{status:"unavailable",reason:"throttled",checkedAt:"2025-06-10T09:00:00.000Z"}}))).bill.breakdown.state,"unavailable");
});
test("days Azure has not posted are not counted, and the previous period is labelled with its own range",()=>{
 const {bill}=parseAzure(azureBody());
 assert.deepEqual(bill.daily.map(d=>dayState(bill,d)),[...Array(8).fill("posted"),"posting","pending"]);
 const stats=dayStats(bill);
 assert.equal(stats.posted,8);
 assert.equal(stats.average,3.75);
 assert.equal(comparison(bill).change,0.5);
 assert.match(comparison(bill).range,/22/);
 assert.equal(comparison(parseAzure(azureBody(azureBill({currency:null,total:0}))).bill),null);
 assert.deepEqual(staleParts(parseAzure(azureBody(azureBill({stale:true,refreshError:"429"})))).map(p=>[p.part,p.error]),[["bill","429"]]);
});
test("previousAvailable false drops every comparison, and an absent flag compares only with valid previous data",()=>{
 const off=parseAzure(azureBody(azureBill({previousAvailable:false,previous:null,groups:[{name:"Compute",cost:20,previousCost:0},{name:"Storage",cost:10,previousCost:9}]}))).bill;
 assert.equal(off.total,30);
 assert.equal(comparison(off),null);
 assert.equal(hasGroupComparison(off),false);
 assert.ok(off.groups.every(g=>g.previousCost===null));
 const stray=parseAzure(azureBody(azureBill({previousAvailable:false}))).bill;
 assert.equal(comparison(stray),null);
 assert.ok(stray.groups.every(g=>g.previousCost===null));
 const legacy=parseAzure(azureBody()).bill;
 assert.equal(hasGroupComparison(legacy),true);
 assert.equal(legacy.groups[0].previousCost,15);
 const none=parseAzure(azureBody(azureBill({previous:null}))).bill;
 assert.equal(comparison(none),null);
 assert.equal(hasGroupComparison(none),false);
});
test("the category split keeps its own freshness when the bill is fresh",()=>{
 const whole=[{key:"models",cost:30}];
 const azure=parseAzure(azureBody(azureBill({breakdown:breakdown(whole,{stale:true,fetchedAt:"2025-06-09T05:00:00.000Z",refreshError:"Azure is limiting queries"})})));
 const view=azure.bill;
 assert.equal(view.stale,false);
 assert.equal(view.breakdown.stale,true);
 assert.equal(view.breakdown.fetchedAt,"2025-06-09T05:00:00.000Z");
 assert.equal(view.breakdown.refreshError,"Azure is limiting queries");
 assert.deepEqual(staleParts(azure).map(p=>[p.part,p.error,p.readAt]),[["categories","Azure is limiting queries","2025-06-09T05:00:00.000Z"]]);
 assert.equal(parseAzure(azureBody(azureBill({breakdown:breakdown(whole)}))).bill.breakdown.stale,false);
});
test("credits keep their sign and shares are never invented for them",()=>{
 assert.equal(sharePercent(10,30),"33%");
 assert.equal(sharePercent(-60,46),"–");
 assert.equal(sharePercent(102,46),"–");
 assert.equal(sharePercent(5,0),"–");
 assert.equal(sharePercent(5,-10),"–");
 const credit=parseAzure(azureBody(azureBill({total:-12,groups:[{name:"Credit",cost:-12,previousCost:0}],series:["Credit"],daily:[{date:"2025-06-01",complete:true,total:-12,costs:[-12]}]}))).bill;
 assert.equal(credit.total,-12);
 assert.equal(credit.daily[0].costs[0],-12);
 assert.equal(credits(credit).days,1);
 assert.equal(hasCredits(credit),true);
 assert.equal(hasCredits(parseAzure(azureBody()).bill),false);
 assert.ok(billNotes(credit).some(n=>n.startsWith("Credits lower this total")));
});
test("an unavailable or not connected bill and subscription keep their reason and read time",()=>{
 const gone={status:"unavailable",reason:"Azure is throttling",checkedAt:"2025-06-10T09:00:00.000Z"};
 const view=parseAzure(azureBody(gone,{subscription:{...gone,status:"not_connected"}}));
 assert.deepEqual(view.bill,{state:"unavailable",reason:"Azure is throttling",checkedAt:gone.checkedAt});
 assert.equal(view.subscription.state,"not_connected");
});
test("the shared period starts at this month and one change reaches every listener",()=>{
 assert.equal(usagePeriod(),"current_month");
 let seen=0;
 const stop=subscribeUsagePeriod(()=>seen++);
 setUsagePeriod("7d");
 setUsagePeriod("7d");
 assert.equal(usagePeriod(),"7d");
 assert.equal(seen,1);
 stop();
 setUsagePeriod("current_month");
});

const mixed=pricing=>({period:"current_month",from:"2024-02-01",to:"2024-02-29T23:59:59.999Z",pricing,truncated:false,
 entries:[
  {at:"2024-02-10",source:"chat",model:"terra",metric:"input_tokens",quantity:1000,costDkk:699},
  {at:"2024-02-10",source:"chat",model:"terra",metric:"output_tokens",quantity:10,costDkk:2},
  {at:"2024-02-11",source:"voice",model:"transcribe",metric:"minutes",quantity:12,costDkk:3.17},
  {at:"2024-02-12",source:"vision",model:"terra",metric:"input_tokens",quantity:5,costDkk:.06},
  {at:"2024-02-13",source:"embeddings",model:"embed",metric:"input_tokens",quantity:0,costDkk:null}],
 healthCostTotals:[cost("2024-02-10",701),cost("2024-02-11",3.17),cost("2024-02-12",.06)],monthlyCostTotals:[]});
const bySource=report=>{
 const rows=new Map();
 for(const e of report.entries){
  const row=rows.get(e.source)??{name:e.source,tokens:0,hasTokens:false,entries:0};
  row.tokens+=rankedTokens(e);row.hasTokens||=hasRankedTokens(e);row.entries++;rows.set(e.source,row);
 }
 const ranked=rankByTokens([...rows.values()]),whole=ranked.reduce((n,x)=>n+x.tokens,0);
 return ranked.map(x=>[x.name,x.hasTokens?x.tokens:null,x.hasTokens?shareText(x.tokens/whole):null]);
};
test("spend the server does not vouch for is withheld everywhere and ranking uses reported tokens",()=>{
 const stale=mixed({basis:"estimate",historicalEstimates:"may_include_full_rate_cached_input"});
 const state=costState(stale,"current_month");
 assert.deepEqual([state.reported,state.usesCost,state.withheld,state.caveat],[true,false,true,"cached"]);
 const view=summarize(stale,"current_month",null,"usd");
 assert.equal(view.total,5);
 assert.equal(view.usesCost,false);
 assert.equal(view.withheld,true);
 assert.deepEqual(bySource(stale),[["chat",1010,">99%"],["vision",5,"<1%"],["embeddings",0,"0%"],["voice",null,null]]);
 for(const pricing of [undefined,null,{},"none",{historicalEstimates:"later"}])
  assert.equal(costState(mixed(pricing),"current_month").withheld,true);
 assert.equal(costState({...mixed(vouched),entries:[{...mixed(vouched).entries[4]}],healthCostTotals:[]},"current_month").withheld,false);
});
test("vouched costs add the raw amounts before rounding and keep tiny shares honest",()=>{
 const ok=mixed(vouched);
 const view=summarize(ok,"current_month",null);
 assert.equal(view.usesCost,true);
 assert.equal(view.withheld,false);
 assert.equal(Number(view.total.toFixed(2)),704.23);
 assert.equal(shareText(699/704.23),">99%");
 assert.equal(shareText(3.17/704.23),"<1%");
 assert.equal(shareText(.06/704.23),"<1%");
 assert.deepEqual([0,.004,.5,.9899,.99,1,1.2].map(shareText),["0%","<1%","50%","99%",">99%","100%","100%"]);
});
test("a vouched report with missing, unverified or malformed parts is partial or withheld, never missing-as-zero", () => {
 const ok = () => ({ ...mixed(vouched), healthCostTotals: [cost("2024-02-10", 701), cost("2024-02-11", 3.17)] });
 // One row with no price: the total counts the priced rows only and says so; the unpriced row adds nothing and is counted.
 const partial = ok();
 const state = costState(partial, "current_month");
 assert.deepEqual([state.usesCost, state.partial, state.unpriced], [true, true, 1]);
 assert.equal(costLead({ partial: true, estimated: false }), "Priced rows only, ");
 assert.equal(costLead({ partial: true, estimated: true }), "Priced rows only, estimated ");
 assert.equal(costLead({ partial: false, estimated: true }), "Estimated ");
 assert.equal(costLead({ partial: false, estimated: false }), "");
 // Every row priced: complete.
 const whole = { ...ok(), entries: ok().entries.slice(0, 4) };
 assert.equal(costState(whole, "current_month").partial, false);
 // An unverified row keeps its amount out, even where the server sent one, and the total is partial.
 const unverified = { ...whole, entries: [...whole.entries, { at: "2024-02-14", source: "vision", model: "terra", metric: "input_tokens", quantity: 3, costDkk: 50, costStatus: "unverified" }] };
 assert.equal(isPriced(unverified.entries[4]), false);
 assert.equal(summarize(unverified, "current_month", null).measure(unverified.entries[4]), 0);
 assert.equal(costState(unverified, "current_month").partial, true);
 // A bucket that says it holds unverified rows makes its total partial too.
 assert.equal(costState({ ...whole, healthCostTotals: [{ ...cost("2024-02-10", 701), unverifiedEntries: 2 }] }, "current_month").partial, true);
 // An unknown status, a negative amount or a malformed count is a report nobody can vouch for: withheld whatever the pricing block says.
 for (const bad of [{ costStatus: "surprise", costDkk: 1 }, { costDkk: -1 }, { costDkk: 1, costUsd: -2 }]) {
  const report = { ...whole, entries: [{ ...whole.entries[0], ...bad }, ...whole.entries.slice(1)] };
  const withheld = costState(report, "current_month");
  assert.deepEqual([withheld.usesCost, withheld.withheld], [false, true], JSON.stringify(bad));
 }
 for (const count of [-1, 1.5, "2", NaN]) assert.equal(costState({ ...whole, healthCostTotals: [{ ...cost("2024-02-10", 701), unverifiedEntries: count }] }, "current_month").withheld, true);
 // USD is offered only when every priced amount has it, and never read as zero.
 assert.equal(costState(whole, "current_month").usdComplete, false);
 const dollars = { ...whole, entries: whole.entries.map(e => ({ ...e, costUsd: e.costDkk / 7 })), healthCostTotals: whole.healthCostTotals.map(c => ({ ...c, usd: c.dkk / 7 })) };
 assert.equal(costState(dollars, "current_month").usdComplete, true);
 assert.equal(summarize(dollars, "current_month", null, "usd").currency, "usd");
 const mixedDollars = { ...dollars, entries: [{ ...dollars.entries[0], costUsd: undefined }, ...dollars.entries.slice(1)] };
 assert.equal(summarize(mixedDollars, "current_month", null, "usd").currency, "dkk");
 assert.equal(Number(summarize(mixedDollars, "current_month", null, "usd").total.toFixed(2)), 704.17);
 // Estimates keep their label in what Chat and Voice read, and a withheld report offers no amount at all.
 const estimates = { ...whole, entries: whole.entries.map(e => ({ ...e, costStatus: "estimated" })), healthCostTotals: whole.healthCostTotals.map(c => ({ ...c, estimatedEntries: 1 })) };
 const view = summarize(estimates, "current_month", null);
 assert.deepEqual([view.estimated, view.partial], [true, false]);
 assert.equal(costLead(view) + "704.17", "Estimated 704.17");
 const stale = summarize({ ...whole, pricing: { historicalEstimates: "may_include_full_rate_cached_input" } }, "current_month", null);
 assert.deepEqual([stale.usesCost, stale.withheld], [false, true]);
 // A period with no cost recorded stays "no cost", not a zero total.
 const none = { ...mixed(vouched), entries: [{ at: "2024-02-10", source: "voice", metric: "minutes", quantity: 3, costDkk: null }], healthCostTotals: [] };
 assert.deepEqual([costState(none, "current_month").reported, costState(none, "current_month").usesCost], [false, false]);
});
test("the overview's scopes stay separate: the budget is one month whatever period is picked, and an impossible subscription range is refused", () => {
 for (const period of ["7d", "30d", "current_month", "last_month"]) {
  const view = parseAzure(azureBody(azureBill({ period, total: 465.77, currency: "USD" }), { subscription: sub(), budget: budget() }));
  assert.deepEqual([view.budget.month, view.budget.amount, view.budget.spent], ["2025-06", 600, 465.77], period);
  assert.deepEqual([view.subscription.from, view.subscription.to], ["2025-06-01", "2025-06-10"], period);
 }
 assert.equal(parseAzure(azureBody(azureBill(), { subscription: sub({ from: "2025-06-10", to: "2025-06-01" }), budget: budget() })).subscription.state, "invalid");
 const noBudget = parseAzure(azureBody(azureBill({ total: 465.77 }), { subscription: sub(), budget: budget({ status: "unavailable", reason: "429" }) }));
 assert.equal(noBudget.budget.state, "unavailable");
 assert.equal(noBudget.bill.total, 465.77);
});
test("compact counts follow the rounded value and a missing token metric is not zero",()=>{
 assert.deepEqual([9999,10000,999960,1234567].map(compactCount),[new Intl.NumberFormat().format(9999),"10.0 k","1.0 M","1.2 M"]);
 assert.equal(hasRankedTokens({metric:"minutes"}),false);
 assert.equal(rankedTokens({metric:"input_tokens",quantity:0}),0);
 assert.equal(hasRankedTokens({metric:"input_tokens"}),true);
 const rows=rankByTokens([{name:"voice",tokens:0,hasTokens:false,entries:9},{name:"a",tokens:0,hasTokens:true,entries:1}]);
 assert.deepEqual(rows.map(x=>x.name),["a","voice"]);
});

const sub=over=>({status:"ok",fetchedAt:"2025-06-10T09:00:00.000Z",stale:false,from:"2025-06-01",to:"2025-06-10",currency:"USD",total:468.88,billedThrough:"2025-06-09",partial:false,delayed:false,...over});
const budget=over=>({status:"ok",fetchedAt:"2025-06-10T09:01:00.000Z",stale:false,month:"2025-06",currency:"USD",amount:600,spent:465.77,billedThrough:"2025-06-09",alertPercents:[80,100],alert:"none",forecast:{status:"ok",total:590,reachedOn:null},...over});
test("the overview keeps the budget, the subscription and rg-jarvis as three separate figures",()=>{
 const view=parseAzure(azureBody(azureBill({total:465.77,currency:"USD"}),{subscription:sub(),budget:budget()}));
 assert.deepEqual([view.bill.total,view.subscription.total,view.budget.spent,view.budget.amount],[465.77,468.88,465.77,600]);
 assert.equal(budgetUsed(view.budget),78);
 assert.equal(forecastNote(view.budget.forecast,"USD",600),"Forecast "+money.format(590)+" USD, within the budget");
 assert.equal(budgetAlertNote(view.budget),null);
 assert.match(budgetAlertNote({...view.budget,alert:"forecast_over"}),/forecasts the month to end over the budget \(alerts at 80%, 100%\)/);
 assert.equal(budgetUsed({...view.budget,spent:720}),120);
});
test("a missing forecast or a failed part leaves the other figures intact and never reads as zero",()=>{
 const gone={status:"unavailable",reason:"Azure is throttling",checkedAt:"2025-06-10T09:00:00.000Z"};
 const noForecast=parseAzure(azureBody(azureBill(),{subscription:sub(),budget:budget({forecast:{status:"unavailable",reason:"Azure has no forecast"}})}));
 assert.equal(noForecast.budget.state,"ok");
 assert.equal(noForecast.budget.spent,465.77);
 assert.equal(forecastNote(noForecast.budget.forecast,"USD",600),"No forecast: Azure has no forecast");
 assert.equal(forecastNote({state:"missing",reason:""},"USD",600),"No forecast yet");
 const part=parseAzure(azureBody(azureBill(),{subscription:gone,budget:budget({stale:true,refreshError:"429"})}));
 assert.equal(part.subscription.state,"unavailable");
 assert.deepEqual([part.budget.stale,part.budget.refreshError,part.budget.spent],[true,"429",465.77]);
 assert.equal(parseAzure(azureBody(azureBill(),{budget:budget({amount:0})})).budget.state,"invalid");
 assert.equal(parseAzure(azureBody(azureBill(),{budget:budget({month:"2025-6"})})).budget.state,"invalid");
 assert.equal(parseAzure(azureBody(azureBill(),{budget:budget({alert:"surprise"})})).budget.alert,null);
 assert.equal(parseAzure(azureBody(azureBill(),{budget:undefined})).budget.state,"missing");
});

test("failed refreshes become one notice, normal posting lag never does, and a part is told again only when it newly fails",()=>{
 const whole=[{key:"models",cost:30}];
 const view=over=>parseAzure(azureBody(azureBill(over.bill),{subscription:sub(over.sub),budget:budget(over.budget)}));
 const all=view({bill:{stale:true,refreshError:"429",breakdown:breakdown(whole,{stale:true,refreshError:"429"})},sub:{stale:true},budget:{stale:true}});
 assert.deepEqual(staleParts(all).map(p=>p.part),["bill","categories","subscription","budget"]);
 assert.equal(failureMessage(staleParts(all)),"The bill, the category split, the subscription total and the monthly budget could not refresh just now. Showing the last successful read.");
 const one=staleParts(view({budget:{stale:true,refreshError:"Azure is limiting queries"}}));
 assert.equal(failureMessage(one),"The monthly budget could not refresh just now. Showing the last successful read.");
 assert.equal(staleLine(one[0],()=>"11:10"),"The monthly budget could not refresh: Azure is limiting queries. Showing the read from 11:10.");
 const request=staleParts(view({}),"Request failed");
 assert.equal(request.length,1);
 assert.equal(failureMessage(request),"Azure could not refresh just now. Showing the last successful read.");
 assert.deepEqual(staleParts(undefined,"Request failed"),[]);
 const gone={status:"unavailable",reason:"Azure is throttling",checkedAt:"2025-06-10T09:00:00.000Z"};
 assert.deepEqual(staleParts(parseAzure(azureBody(azureBill(),{subscription:gone}))),[]);

 const lag=view({bill:{partial:true,delayed:true},sub:{partial:true}});
 assert.deepEqual(staleParts(lag),[]);
 assert.deepEqual(postingFlags(lag.bill),["partial","delayed"]);
 assert.deepEqual(postingFlags(lag.subscription),["partial"]);
 assert.deepEqual(postingFlags(view({}).bill),[]);
 assert.equal(announce(new Map(),"a",staleParts(lag)),"none");

 const told=new Map();
 assert.equal(announce(told,"a",staleParts(all)),"notify");
 assert.equal(announce(told,"a",staleParts(all)),"none");
 assert.equal(announce(told,"a",staleParts(all)),"none");
 assert.equal(announce(told,"a",one),"none");
 assert.equal(announce(told,"b",one),"notify");
 assert.equal(announce(told,"a",staleParts(all)),"notify");
 assert.equal(announce(told,"a",[]),"clear");
 assert.equal(announce(told,"a",[]),"none");
 assert.equal(announce(told,"a",one),"notify");
});

test("the header status puts the state before the read time and flags posting lag beside it",()=>{
 const bill=parseAzure(azureBody(azureBill({partial:true}))).bill;
 const time=()=>"11:10",day=()=>"9 Jun";
 assert.equal(chipText(bill,false,time,day),"Azure · partial · read 11:10 · billed through 9 Jun");
 assert.equal(chipText(bill,true,time,day),"Azure · stale · partial · read 11:10 · billed through 9 Jun");
 assert.equal(chipText(undefined,true,time,day),"Azure · stale");
 assert.match(postingNote.partial,/can still grow/);
});

const ghBody=(over={})=>({status:"ok",fetchedAt:"2026-05-14T10:00:00Z",stale:false,month:"2026-05",resetsOn:"2026-06-01",plan:"Pro",
 premiumRequests:{used:42,included:300,daily:[{date:"2026-05-13",count:0},{date:"2026-05-14",count:42}]},
 actionsMinutes:{used:812,byRunner:[{runner:"ubuntu",minutes:700},{runner:"windows",minutes:112}]},
 actionsCompute:{usedUsd:1211,included:50},storage:{averageGb:1.5,included:2},billedUsd:0,includedNote:"Included: $1,211 of $3,000",...over});
const ghTime=text=>Date.parse(text);
const ghReader=(answers,clock)=>new GitHubUsageReader(async()=>{const next=answers.shift();if(next instanceof Error)throw next;return next;},clock);

test("GitHub usage keeps the billable figure and drops gross dollars and allowances at the boundary",()=>{
 const part=parseGitHubPart(ghBody());
 assert.equal(part.state,"ok");
 assert.equal(part.usage.billedUsd,0);
 assert.equal(billable.format(part.usage.billedUsd),"$0.00");
 const text=JSON.stringify(part);
 for(const gross of ["1211","1,211","3,000","usedUsd","included","actionsCompute"])assert.equal(text.includes(gross),false,gross);
 assert.deepEqual([part.usage.premium.used,part.usage.actions.minutes,part.usage.storageGb],[42,812,1.5]);
 const reason=parseGitHubPart({status:"unavailable",reason:"Billing says $1,211.40 gross is pending",checkedAt:"2026-05-14T10:00:00Z"});
 assert.equal(reason.reason.includes("1,211"),false);
 assert.equal(parseGitHubPart(ghBody({plan:"Team $1211.00"})).usage.plan,"Team");
});

test("a missing, malformed or older GitHub payload is never drawn as zero or as a figure",()=>{
 const {billedUsd,...older}=ghBody();
 assert.equal(parseGitHubPart(older).usage.billedUsd,null);
 for(const bad of [-1,"0",NaN,null])assert.equal(parseGitHubPart(ghBody({billedUsd:bad})).usage.billedUsd,null,String(bad));
 const sparse=parseGitHubPart({status:"ok",month:"2026-05",billedUsd:3});
 assert.deepEqual([sparse.usage.premium,sparse.usage.actions,sparse.usage.storageGb,sparse.usage.fetchedAt],[null,null,null,""]);
 assert.equal(isOld(sparse.usage,ghTime("2026-05-14T10:00:00Z")),true);
 assert.equal(parseGitHubPart(ghBody({month:"2026-5"})).state,"invalid");
 assert.equal(parseGitHubPart({status:"future"}).state,"unknown");
 assert.equal(parseGitHubPart({refused:{status:404}}).state,"missing");
 assert.equal(parseGitHubPart({refused:{status:503}}).state,"invalid");
 assert.equal(parseGitHubPart([]).state,"invalid");
 assert.equal(parseGitHubPart({status:"not_connected",reason:"Billing is not set up on this server.",checkedAt:"x"}).state,"not_connected");
});

test("GitHub months follow UTC, whatever the clock of this PC is",()=>{
 assert.equal(monthKey(ghTime("2026-12-31T23:59:59Z")),"2026-12");
 assert.equal(monthKey(ghTime("2027-01-01T00:00:00Z")),"2027-01");
 assert.equal(resetsOn("2026-12"),"2027-01-01");
 assert.equal(resetLabel("2026-05"),"1 Jun");
 const part=parseGitHubPart(ghBody({stale:true,refreshError:"429"})).usage;
 assert.equal(oldNote(part,ghTime("2026-05-14T10:01:00Z")),"Old: the last refresh failed (429)");
 assert.equal(oldNote({...part,stale:false,refreshError:null},ghTime("2026-05-14T10:40:00Z")),"Old: may be out of date.");
 assert.equal(oldNote({...part,stale:false,refreshError:null},ghTime("2026-05-14T10:20:00Z")),null);
 assert.deepEqual([usageViewForRoute("usage/github"),usageViewForRoute("usage/azure"),usageViewForRoute("usage"),usageViewForRoute("home")],["github","azure",null,null]);
});

test("GitHub usage reads on demand, keeps the last good read as old, and never draws a finished month",async()=>{
 let now=ghTime("2026-05-14T10:05:00Z");
 const answers=[ghBody(),{status:"unavailable",reason:"GitHub is away",checkedAt:"2026-05-14T10:06:00Z"},ghBody({fetchedAt:"2026-05-14T10:09:00Z"}),{status:"unavailable",reason:"gone",checkedAt:"x"}];
 const calls=[];
 const reader=new GitHubUsageReader(async()=>{calls.push(now);return answers.shift();},()=>now);
 await reader.refresh();
 assert.equal(present(reader.get(),now).kind,"figure");
 await reader.refresh();
 assert.equal(calls.length,1,"a young read is used as it is");
 now+=60_000;
 await reader.refresh(true);
 const held=present(reader.get(),now);
 assert.deepEqual([held.kind,held.usage.stale,held.usage.refreshError,held.usage.fetchedAt],["figure",true,"GitHub is away","2026-05-14T10:00:00Z"]);
 now+=10_000;
 await reader.refresh();
 assert.equal(calls.length,2,"a failed read is not repeated within five minutes");
 now+=5*60_000;
 await reader.refresh();
 assert.equal(present(reader.get(),now).usage.stale,false);
 // UTC month turns over while the page is open: the old month is not drawn, the failure is shown, and the cooldown still holds.
 now=ghTime("2026-06-01T00:00:05Z");
 assert.equal(present(reader.get(),now).kind,"loading");
 await reader.refresh(true);
 assert.deepEqual([present(reader.get(),now).kind,present(reader.get(),now).part.state],["gone","unavailable"]);
 const before=calls.length;
 await reader.refresh();
 assert.equal(calls.length,before);
});

test("GitHub usage stores no answer for a finished month and ignores answers for a signed-out account",async()=>{
 const now=ghTime("2026-06-01T00:10:00Z");
 const stale=ghReader([ghBody(),ghBody()],()=>now);
 await stale.refresh();
 assert.deepEqual([present(stale.get(),now).kind,stale.get().held,stale.get().error],["error",null,"GitHub still answered with figures for another month."]);
 const fixed=ghReader([ghBody(),ghBody({month:"2026-06",fetchedAt:"2026-06-01T00:09:00Z"})],()=>now);
 await fixed.refresh();
 assert.equal(present(fixed.get(),now).usage.month,"2026-06");
 let release;
 const gate=new Promise(resolve=>{release=resolve;});
 const first=new Date().toISOString();
 const mine=readerFor("owner-a",async()=>{await gate;return ghBody({month:monthKey(Date.now()),fetchedAt:first,billedUsd:9});});
 const pending=mine.refresh();
 const next=readerFor("owner-b",async()=>ghBody({billedUsd:0}));
 assert.notEqual(next,mine);
 release();
 await pending;
 assert.equal(mine.get().held,null,"the late answer of the earlier account is dropped");
 assert.equal(readerFor(null,async()=>ghBody()),null);
 forgetGitHubUsage();
});

// Shared with iPhone and the backend: a copy of packages/contracts/src/live-usage.fixtures.json, compared below.
const liveFixture=JSON.parse(readFileSync(new URL("./fixtures/live-usage.fixtures.json",import.meta.url),"utf8")).cases;
const liveOf=name=>{const view=parseLiveUsage(liveFixture[name].liveUsage);assert.equal(view.state,"ok",name);return view;};
test("the Live fixture copy matches the contracts one when the contracts carry it",()=>{
 const shared=new URL("../../../packages/contracts/src/live-usage.fixtures.json",import.meta.url);
 if(existsSync(shared))assert.deepEqual(JSON.parse(readFileSync(shared,"utf8")).cases,liveFixture);
 assert.deepEqual(Object.keys(liveFixture),["olderBackend","unavailable","endedUnconfirmed","providerConfirmed","partlyReported","neverReported","orphanUnconfirmed","estimated"]);
});
test("a Live estimate and the Azure reading are read as sent, absent from older servers, null when unknown and never guessed",()=>{
 const view=liveOf("estimated");
 assert.deepEqual([view.estimate.dkk,view.estimate.lowDkk,view.estimate.pricedCalls,view.estimate.unpricedCalls],[1.26636125,0.5065445,2,1]);
 assert.deepEqual(view.recent.map(c=>c.estimate?.billedSeconds??null),[null,15,216]);
 assert.deepEqual([view.azure.total,view.azure.currency,view.azure.billedThrough],[1.19,"DKK","2026-12-25"]);
 assert.equal(liveOf("endedUnconfirmed").estimate,null);
 const older={...liveFixture.endedUnconfirmed.liveUsage};delete older.estimate;
 const before=parseLiveUsage(older);
 assert.deepEqual([before.estimate,before.azure],[undefined,undefined]);
 const raw=liveFixture.estimated.liveUsage;
 assert.equal(parseLiveUsage({...raw,azure:null}).azure,null);
 for(const bad of [{...raw,estimate:{...raw.estimate,dkk:null}},{...raw,estimate:{...raw.estimate,rate:null}},{...raw,estimate:5},{...raw,azure:{...raw.azure,total:"1"}},
   {...raw,recent:[{...raw.recent[2],estimate:{usd:1}},raw.recent[1],raw.recent[0]]}])
   assert.equal(parseLiveUsage(bad).state,"unreadable",JSON.stringify(bad).slice(0,60));
});
test("a failed Live read is unavailable, never absent, zero or no calls, and a flag beside figures is not believed",()=>{
 const {unavailable,olderBackend}=liveFixture;
 assert.equal(unavailable.liveUsageUnavailable,true);
 assert.deepEqual(parseLiveUsage(unavailable.liveUsage,unavailable.liveUsageUnavailable),{state:"unavailable"});
 assert.deepEqual(parseLiveUsage(olderBackend.liveUsage,olderBackend.liveUsageUnavailable),{state:"absent"});
 for(const flag of [false,"true",1,{}])assert.equal(parseLiveUsage(undefined,flag).state,"unreadable",String(flag));
 assert.equal(parseLiveUsage(liveFixture.endedUnconfirmed.liveUsage,true).state,"unreadable");
});
test("Live usage that is absent or not understood is never a zero figure and never touches the model figures",()=>{
 for(const raw of [liveFixture.olderBackend.liveUsage,undefined,null])assert.deepEqual(parseLiveUsage(raw),{state:"absent"});
 const good=liveFixture.endedUnconfirmed.liveUsage;
 for(const bad of [[],"x",{},{...good,calls:"2"},{...good,unreportedCalls:3},{...good,unconfirmedCalls:-1},{...good,providerSeconds:-1},{...good,providerSeconds:Infinity},
   {...good,mayStillBeCharging:"no"},{...good,cost:{status:"paid",usd:null,dkk:null}},{...good,cost:{status:"measured",usd:-1,dkk:null}},{...good,recent:null},
   {...good,calls:1},{...good,recent:[{...good.recent[0],closure:"closed"},good.recent[1]]},{...good,recent:[{...good.recent[0],startedAt:"yesterday"},good.recent[1]]}])
   assert.equal(parseLiveUsage(bad).state,"unreadable",JSON.stringify(bad).slice(0,60));
 const many=Array.from({length:liveRecentLimit+5},(_,i)=>({...good.recent[0],jarvisSessionId:"s"+i}));
 const long=parseLiveUsage({...good,calls:many.length,unconfirmedCalls:many.length,recent:many});
 assert.equal(long.recent.length,liveRecentLimit,"the totals count every call, the table shows the newest 20");
 assert.equal(long.calls,liveRecentLimit+5);
 const plain=liveFixture.endedUnconfirmed,withoutLive={...plain};delete withoutLive.liveUsage;
 const figures=report=>Object.entries(summarize(report,"30d",null)).filter(([,v])=>typeof v!=="function");
 for(const report of [plain,{...plain,liveUsage:{garbage:true}}])
   assert.deepEqual(figures(report),figures(withoutLive),"Live voice is never added to the model totals");
});
test("the Live panel says a missing report leaves usage unknown, keeps a reported zero and a failed read apart, and never shows a 1970 date",async()=>{
 const {createServer}=await import("vite"),{createElement}=await import("react"),{renderToStaticMarkup}=await import("react-dom/server"),{fileURLToPath}=await import("node:url");
 const {tmpdir}=await import("node:os"),{join}=await import("node:path");
 // Columns reads a per-PC table layout through browser-only hooks, and the icon package takes about a minute to load; the text is what is under test.
 const stubs={"../design/Columns":"export const Columns=({children})=>children;",
   "@phosphor-icons/react":"const Icon=()=>null;export{Icon as ArrowRight,Icon as CheckCircle,Icon as Waveform,Icon as WarningCircle};"};
 const vite=await createServer({configFile:false,envDir:false,logLevel:"silent",root:fileURLToPath(new URL("..",import.meta.url)),cacheDir:join(tmpdir(),"jarvis-usage-panel-test"),
   server:{middlewareMode:true,watch:null,hmr:false,ws:false},optimizeDeps:{noDiscovery:true,include:[]},ssr:{noExternal:["@phosphor-icons/react"]},
   plugins:[{name:"panel-stubs",enforce:"pre",resolveId:id=>id in stubs?"\0"+id:null,load:id=>id.startsWith("\0")?stubs[id.slice(1)]:null}]});
 try{
   const {LiveUsagePanel}=await vite.ssrLoadModule("/src/usage/LiveUsagePanel.tsx");
   const shown=(view,allTime=true)=>renderToStaticMarkup(createElement(LiveUsagePanel,{view,period:allTime?"All time":"7 days",allTime,currency:"dkk",wholePeriod:false,showAzure(){}})).replace(/<[^>]*>/g," ").replace(/\s+/g," ");
   const good=liveFixture.endedUnconfirmed.liveUsage;
   const missing=shown(parseLiveUsage(undefined));
   assert.match(missing,/The server reported no Live calls for this period\. Actual usage is unknown\./);
   assert.doesNotMatch(missing,/only in All time/,"All time has no other view to point to");
   assert.match(shown(parseLiveUsage(undefined),false),/Actual usage is unknown\. Older calls with no recorded date may appear only in All time\./);
   const whole=shown(parseLiveUsage(good),false);
   assert.match(whole,/Call times are local; the period is in UTC\./);
   assert.doesNotMatch(whole,/Elapsed in Jarvis, at least/);
   const partly=shown(parseLiveUsage({...good,recent:[good.recent[0],{...good.recent[1],elapsedSeconds:null}]}),false);
   assert.match(partly,/Elapsed in Jarvis, at least .*Some calls have no elapsed time, so a lower bound/);
   const zero=shown(parseLiveUsage({...good,calls:0,unconfirmedCalls:0,mayStillBeCharging:false,providerSeconds:null,elapsedSeconds:null,recent:[]}));
   assert.match(zero,/No Live calls in this period/);
   const failed=shown(parseLiveUsage(undefined,true));
   assert.match(failed,/Live usage unavailable/);
   for(const text of [zero,failed])assert.doesNotMatch(text,/Actual usage is unknown/);
   const misdated=["1970-01-01T00:02:00.000Z","1970-01-01T00:03:01.000Z"];
   const panel=shown(parseLiveUsage({...good,recent:[{...good.recent[0],startedAt:misdated[0],endedAt:misdated[1]},{...good.recent[1],startedAt:misdated[0]}]}));
   assert.equal(panel.split("Date not recorded").length-1,3,"each 1970 time is replaced on its own, a real end keeps its date");
   assert.doesNotMatch(panel,/1970/);
   for(const kept of [/1 min 1 s/,/3 min 50 s/,/46 s not final/,/Actual charge Not known/,/Estimated cost – No call has priced provider seconds/,/possibility, not a charge/])assert.match(panel,kept);
   const priced=shown(parseLiveUsage(liveFixture.estimated.liveUsage),false),amount=value=>new Intl.NumberFormat(undefined,{minimumFractionDigits:2,maximumFractionDigits:2}).format(value);
   assert(priced.includes("Estimated cost "+amount(1.26636125)+" DKK est. USD "+amount(0.1925)+" · DKK "+amount(0.5065445)+" if all standby · so far · 2 of 3 calls priced"),priced);
   assert(priced.includes("Actual charge "+amount(1.19)+" DKK rg-example Azure bill to 2026-12-25 · partial, about a day late"),priced);
   assert.match(priced,/USD 3\.00 per active hour \(1\.20 standby\), 15 s minimum per session, DKK at 6\.5785 per USD/);
   const billed=changes=>shown(parseLiveUsage({...liveFixture.estimated.liveUsage,azure:{...liveFixture.estimated.liveUsage.azure,...changes}}),false);
   assert.match(billed({total:null}),/Actual charge Not known No Live line on the rg-example Azure bill to 2026-12-25 · partial, about a day late/);
   assert.match(billed({scope:undefined,partial:undefined,delayed:undefined}),/Resource group Azure bill to 2026-12-25/);
   assert.match(billed({currency:null}),/Actual charge Not known/);
   assert(billed({total:-1.19,delayed:true,stale:true}).includes("Actual charge "+amount(-1.19)+" DKK rg-example Azure bill to 2026-12-25 · posting delayed · old reading"));
   assert(billed({standby:0.25}).includes("of which standby "+amount(0.25)+" DKK"),"standby keeps the bill's currency");
   const legacy={status:"estimated",usd:2,dkk:14.5};
   const old=shown(parseLiveUsage({...good,cost:legacy}),false);
   assert.match(old,/Actual charge Not known/);
   assert(old.includes("Estimated cost "+amount(14.5)+" DKK est."),old);
   const mixed=shown(parseLiveUsage({...liveFixture.estimated.liveUsage,cost:legacy}),false);
   assert(mixed.includes("Actual charge "+amount(1.19)+" DKK"),mixed);
   assert(mixed.includes("Estimated cost "+amount(1.26636125)+" DKK est."),mixed);
 }finally{await vite.close();}
});
test("Live provider time is no figure, a lower bound or exact, and says whether it is final, never billed",()=>{
 const never=providerFigure(liveOf("neverReported"));
 assert.deepEqual([never.kind,never.seconds,never.final],["none",null,"unknown"]);
 assert.equal(liveOf("neverReported").elapsedSeconds,null,"an elapsed time that is unknown stays unknown");
 const partly=providerFigure(liveOf("partlyReported"));
 assert.deepEqual([partly.kind,partly.seconds,partly.missing,partly.final],["atLeast",216,1,"notFinal"]);
 const pending=providerFigure(liveOf("endedUnconfirmed"));
 assert.deepEqual([pending.kind,pending.seconds,pending.final],["exact",262,"notFinal"]);
 const done=providerFigure(liveOf("providerConfirmed"));
 assert.deepEqual([done.kind,done.seconds,done.final],["exact",262,"final"]);
 const cut=liveOf("providerConfirmed");
 assert.equal(providerFigure({...cut,calls:30,recent:cut.recent}).final,"unknown","finality is not claimed for calls the list does not show");
 assert.deepEqual([262,216,46,240,0.4,0,3720,3599.6].map(durationText),["4 min 22 s","3 min 36 s","46 s","4 min","<1 s","0 s","1 h 02 min","1 h 00 min"]);
});
test("a call without a provider receipt may still be open: only the provider's receipt closes it and Jarvis's own end never does",()=>{
 const pending=liveOf("endedUnconfirmed");
 assert(pending.mayStillBeCharging);
 assert.deepEqual(pending.recent.map(c=>callState(c).key),["ended","ended"]);
 assert(pending.recent.every(c=>!callState(c).confirmed));
 const done=liveOf("providerConfirmed");
 assert(!done.mayStillBeCharging);
 assert.deepEqual(done.recent.map(c=>callState(c).key),["closed","closed"]);
 const cleared=parseLiveUsage({...liveFixture.endedUnconfirmed.liveUsage,mayStillBeCharging:false});
 assert(cleared.mayStillBeCharging,"a cleared flag is not believed while a call lacks a receipt");
 assert.equal(callState(liveOf("neverReported").recent[0]).key,"open");
 const orphan=callState(liveOf("orphanUnconfirmed").recent[0]);
 assert.deepEqual([orphan.key,orphan.confirmed],["orphan",false]);
 assert.doesNotMatch(Object.values(orphan).join(" "),/stopped|ended/i);
 assert.deepEqual(liveOf("partlyReported").recent.map(c=>callState(c).key),["ended","closed"]);
});
test("a Live charge is an amount only when the server verified or estimated one, in the picked currency, and is never derived",()=>{
 for(const name of Object.keys(liveFixture).filter(n=>n!=="olderBackend"&&n!=="unavailable"))assert.equal(chargeAmount(liveOf(name).cost,"dkk"),null,name);
 assert.equal(chargeAmount({status:"unverified",usd:1,dkk:7},"dkk"),null,"an unverified amount is unknown");
 assert.deepEqual(chargeAmount({status:"estimated",usd:.5,dkk:null},"dkk"),{value:.5,unit:"USD",estimated:true});
 assert.deepEqual(chargeAmount({status:"measured",usd:.5,dkk:3.4},"dkk"),{value:3.4,unit:"DKK",estimated:false});
 assert.equal(chargeAmount({status:"measured",usd:null,dkk:null},"usd"),null);
});
