import test from "node:test";
import assert from "node:assert/strict";
import {linkedFeedbackRefusal,checkNowRefusal,workspaceRequest} from "../electron/workspace-request.mjs";
import {suggestionDeadline,stamp,inboxRows,validItem,validDetail,budgetMax,inboxKey,ambiguousIds,confirmsClose} from "../src/ui/proactive-data.ts";
import {describeWake,groupByDay} from "../src/ui/proactive-activity.ts";
import {counts,rowsFor,confirmsRating,withRow,overlay,noteProblem,reasonFor,deliveryOf,noteView,createDraftStore,isLinkedPartial,retryDecision,linkedDecision,findingDecision,findingStateOf,linkedRow,linkedStateOf,noteForVote,savedRow,isWriteUnavailable,ratingChanged,revisionOf,pendingKind,lostRevision,agreementOf,agreementText,linkView,guardOf,linkedMessageOf,isRatingConflict} from "../src/ui/proactive-outreach.ts";
import {judge,followDelay,createFollower} from "../src/ui/proactive-follow.ts";
import {rebase,resetField,scheduleProblem,nextDigestTime,cancelConfirmed,parseInboxStatus,moneyText,localTime,checkNowState,checkRefusalText,isCheckLimit,checkLimitText,checkRefusalFallback} from "../src/ui/proactive-owner.ts";
import {parseWatches,watchNotices,derivedLines,standingLines,stoppedLine,incomplete,parseBrain,diagnosticFacts} from "../src/ui/proactive-watches.ts";

test("task suggestions retain Copenhagen date and time without inventing a deadline",()=>{
  assert.deepEqual(suggestionDeadline(null),{due:"",time:""});
  assert.deepEqual(suggestionDeadline("2026-01-05"),{due:"2026-01-05",time:""});
  assert.deepEqual(suggestionDeadline("2026-01-05T13:05:00Z"),{due:"2026-01-05",time:"14:05"});
  assert.deepEqual(suggestionDeadline("2026-07-01T22:15:00Z"),{due:"2026-07-02",time:"00:15"});
});
const id="abcde123",expectedSha="a".repeat(40);
const note={id,title:"Test",path:"Inbox/Test.md",excerpt:"Meeting",closed:false,date:"2026-12-16"};
test("duplicate IDs stay ambiguous when search hides a sibling, but selection follows the path",()=>{
  const other={...note,path:"Inbox/Other.md",title:"Other"};
  const items=[other,note];
  assert.notEqual(inboxKey(other),inboxKey(note));
  assert.equal(inboxKey({...note,title:"Renamed"}),inboxKey(note));
  assert.equal(inboxRows(items,false,"Test").length,1);
  assert.deepEqual([...ambiguousIds(items)],[id]);
  assert.equal(ambiguousIds([note]).size,0);
});
test("close verifies identity, state and exact original stem with optional collision number",()=>{
  const row={...note,path:"Inbox/Plan [2].v1.md"};
  const moved={...row,closed:true,path:"Inbox/Closed/Plan [2].v1.md"};
  for(const suffix of [""," 2"," 9"," 10"," 102"])
    assert(confirmsClose(row,{...moved,path:"Inbox/Closed/Plan [2].v1"+suffix+".md"}));
  for(const suffix of [" 0"," 1"," 02"," 2a","/part","2"," 2.5"," copy"])
    assert(!confirmsClose(row,{...moved,path:"Inbox/Closed/Plan [2].v1"+suffix+".md"}));
  for(const change of [{closed:false},{closed:"true"},{id:"abcdef01"},{path:row.path},{path:"Inbox/Closed/Test.md"},{path:null}])
    assert(!confirmsClose(row,{...moved,...change}));
  assert(!confirmsClose(row,undefined));
});
test("Inbox actions bind to the exact ID and saved blob, independent of PI suggestion IDs",()=>{
  assert.equal(workspaceRequest("proactiveWakes").path,"/proactive/wakes?limit=50");
  assert.equal(workspaceRequest("inboxItems",{includeClosed:true}).path,"/inbox/items?includeClosed=true&limit=200");
  assert.deepEqual(workspaceRequest("inboxItem",{id}),{method:"GET",path:"/inbox/items/"+id});
  assert.deepEqual(workspaceRequest("closeInboxItem",{id,expectedSha}),{method:"POST",path:"/inbox/items/"+id+"/close",body:{expectedSha}});
  assert.deepEqual(workspaceRequest("rateInboxItem",{id,expectedSha,rating:"down",extra:"ignored"}),{method:"POST",path:"/inbox/items/"+id+"/feedback",body:{expectedSha,rating:"down"}});
  for(const bad of [{id:"../test"},{id:"abcdef1"},{expectedSha:""},{rating:"dismiss"}])
    assert.throws(()=>workspaceRequest("rateInboxItem",{id,expectedSha,rating:"up",...bad}));
  assert.throws(()=>workspaceRequest("findingFeedback",{id,action:"wrong"}));
});
test("notes preserve missing times, valid details, scopes and closed state",()=>{
  assert(validItem(note));
  assert(validDetail({item:{...note,sha:expectedSha,content:"text"}}));
  assert(!validItem({...note,path:"Inbox/../Test.md"}));
  assert(!validDetail({item:note}));
  assert.equal(stamp("missing"),"");
  assert.equal(stamp(note.date),new Date(2026,11,16).toLocaleDateString(undefined,{dateStyle:"medium"}));
  const later={...note,id:"abcde222",createdAt:"2026-12-16T22:00:00Z"};
  const closed={...note,closed:true,path:"Inbox/Closed/Test.md"};
  assert.deepEqual(inboxRows([note,closed,later],false,"meet"),[later,note]);
  assert.deepEqual(inboxRows([note,closed],true,""),[closed]);
});
test("budget ceiling follows advertised policy only",()=>{
  assert.equal(budgetMax(),100);
  assert.equal(budgetMax(1000),1000);
  assert.equal(budgetMax(-1),100);
});

test("outreach uses a separate receipt with bounded optional feedback",()=>{
  const id="deadbeef-0000-4000-8000-0123456789ab",expectedRevision="a1".repeat(32);
  assert.deepEqual(workspaceRequest("rateOutreach",{id,rating:"up",note:"Time sensitive",expectedRevision}),
    {method:"POST",path:"/proactive/outreach/"+id+"/feedback",body:{rating:"up",note:"Time sensitive",expectedRevision}});
  for(const note of ["x".repeat(401),"a\nb"])assert.throws(()=>workspaceRequest("rateOutreach",{id,rating:"down",note,expectedRevision}));
});
test("a note is omitted or an empty string and never JSON null",()=>{
  const id="deadbeef-0000-4000-8000-0123456789ab",expectedRevision="a1".repeat(32);
  assert.deepEqual(workspaceRequest("rateOutreach",{id,rating:"up",expectedRevision}).body,{rating:"up",expectedRevision});
  assert.deepEqual(workspaceRequest("rateOutreach",{id,rating:"up",note:"",expectedRevision}).body,{rating:"up",note:"",expectedRevision});
  for(const note of [null,5,{}])assert.throws(()=>workspaceRequest("rateOutreach",{id,rating:"up",note,expectedRevision}));
});
test("the two linked thumbs always echo an outreach revision, never a legacy body, and read the refusals",()=>{
  const id="deadbeef-0000-4000-8000-0123456789ab",item="0badf00d-0000-4000-8000-0123456789ab",revision="a1".repeat(32);
  assert.deepEqual(workspaceRequest("rateOutreach",{id,rating:"up",note:"n",expectedRevision:revision}).body,{rating:"up",note:"n",expectedRevision:revision});
  assert.throws(()=>workspaceRequest("rateOutreach",{id,rating:"up"}),"a message vote without a revision is never sent");
  assert.deepEqual(workspaceRequest("findingFeedback",{id:item,action:"useful",expectedRevision:revision}),{method:"POST",path:"/proactive/items/"+item+"/feedback",body:{action:"useful",expectedRevision:revision}});
  for(const action of ["useful","wrong"])assert.throws(()=>workspaceRequest("findingFeedback",{id:item,action}),"a suggestion thumb without a guard is never sent");
  assert.throws(()=>workspaceRequest("findingFeedback",{id:item,action:"wrong",expectedRevision:undefined}));
  assert.deepEqual(workspaceRequest("findingFeedback",{id:item,action:"dismiss"}).body,{action:"dismiss"});
  for(const bad of ["A1".repeat(32),"a1".repeat(31),"",5,null])assert.throws(()=>workspaceRequest("rateOutreach",{id,rating:"up",expectedRevision:bad}));
  for(const bad of ["A1".repeat(32),"abc",5,""])assert.throws(()=>workspaceRequest("findingFeedback",{id:item,action:"useful",expectedRevision:bad}));
  assert.deepEqual(workspaceRequest("findingFeedback",{id:item,action:"wrong",expectedRevision:null}).body,{action:"wrong",expectedRevision:null},"a literal null says no message was linked");
  assert.throws(()=>workspaceRequest("findingFeedback",{id:item,action:"snooze",expectedRevision:null}),"only a thumb carries it");
  assert.throws(()=>workspaceRequest("rateOutreach",{id,rating:"up",expectedRevision:null}),"a message always has its own revision");
  assert.throws(()=>workspaceRequest("findingFeedback",{id:item,action:"dismiss",expectedRevision:revision}),"only a thumb carries a revision");
  const current={id,itemId:item,title:"T",delivery:[],rating:"down",ratingNote:"From the phone",revision};
  assert.deepEqual(linkedFeedbackRefusal("rateOutreach",409,{error:"outreach_rating_changed",current},id),{refused:{status:409,message:"outreach_rating_changed",current}});
  assert.deepEqual(linkedFeedbackRefusal("findingFeedback",409,{error:"outreach_rating_changed",current},item),{refused:{status:409,message:"outreach_rating_changed",current}});
  assert.equal(linkedFeedbackRefusal("rateOutreach",409,{error:"outreach_rating_changed",current},"other-id"),null,"another message is not this conflict");
  assert.equal(linkedFeedbackRefusal("findingFeedback",409,{error:"outreach_rating_changed",current},"other-id"),null);
  assert.equal(linkedFeedbackRefusal("rateOutreach",409,{error:"outreach_rating_changed"},id),null,"no current row");
  assert.deepEqual(linkedFeedbackRefusal("findingFeedback",409,{error:"outreach_rating_changed"},item),{refused:{status:409,message:"outreach_rating_changed"}},"a suggestion whose link disappeared is refused without a current row");
  assert.deepEqual(linkedFeedbackRefusal("findingFeedback",409,{error:"outreach_rating_changed",current:null},item),{refused:{status:409,message:"outreach_rating_changed"}});
  assert.equal(linkedFeedbackRefusal("findingFeedback",409,{error:"outreach_rating_changed",current:{...current,revision:"x"}},item),null,"a current row that is present but unreadable is no answer");
  assert.equal(linkedFeedbackRefusal("findingFeedback",409,{error:"other"},item),null);
  assert.equal(linkedFeedbackRefusal("findingFeedback",500,{error:"outreach_rating_changed"},item),null);
  assert.equal(linkedFeedbackRefusal("rateOutreach",409,{error:"outreach_rating_changed",current:{...current,revision:"x"}},id),null,"unreadable revision");
  assert.equal(linkedFeedbackRefusal("rateOutreach",409,{error:"outreach_rating_changed",current:{...current,rating:"sideways"}},id),null);
  assert.equal(linkedFeedbackRefusal("rateOutreach",409,{error:"other",current},id),null);
  for(const operation of ["rateOutreach","findingFeedback"])assert.deepEqual(linkedFeedbackRefusal(operation,503,{error:"feedback_write_unavailable"},id),{refused:{status:503,message:"feedback_write_unavailable"}});
  assert.equal(linkedFeedbackRefusal("rateInboxItem",409,{error:"outreach_rating_changed",current},id),null);
  assert.equal(linkedFeedbackRefusal("rateInboxItem",503,{error:"feedback_write_unavailable"},id),null);
});
test("a suggestion's guard is the displayed row, else one exact read, and an unclear lookup never becomes an unguarded send",()=>{
  const id="0badf00d-0000-4000-8000-0123456789ab",revision="c3".repeat(32),other="d4".repeat(32);
  const row=(extra={})=>({id:"m1",itemId:id,title:"T",delivery:[],rating:null,ratingNote:null,revision,...extra});
  const rows=[row()];
  // The displayed row wins and needs no read.
  assert.deepEqual(linkView(rows,undefined,id),{state:"row",row:rows[0]});
  assert.deepEqual(guardOf(linkView(rows,{id,outreachRevision:other},id)),{revision,linked:{vote:null,at:null}},"a newer exact read never replaces the displayed revision");
  // Not in the list (older than 90 days, beyond 50, or never loaded): only the exact read can say linked or not.
  assert.deepEqual(guardOf(linkView([],{id,outreachRevision:revision},id)),{revision});
  assert.deepEqual(guardOf(linkView(undefined,{id,outreachRevision:revision},id)),{revision});
  assert.deepEqual(guardOf(linkView([],{id,outreachRevision:null},id)),{revision:null},"confirmed unlinked guards with a literal null");
  assert.equal(linkedMessageOf(linkView([],{id,outreachRevision:null},id)),null);
  // Nothing definite: hold, and say nothing about the link.
  const hold=[undefined,null,"x",{},{id},{id:"other",outreachRevision:revision},{id:"other",outreachRevision:null},{id,outreachRevisionUnavailable:true},{id,outreachRevision:revision,outreachRevisionUnavailable:true},{id,outreachRevision:"X".repeat(64)},{id,outreachRevision:5}];
  for(const record of hold){
    assert.deepEqual(guardOf(linkView([],record,id)),{hold:true},JSON.stringify(record));
    assert.equal(linkedMessageOf(linkView([],record,id)),undefined);
  }
  // A missing revision, on the row and on the exact read, is never proof of an older server: the contract has no such signal, so every case holds.
  assert.deepEqual(guardOf(linkView([row({itemId:"other"})],{id,outreachRevision:undefined},id)),{hold:true});
  const stripped=[row({revision:undefined})];
  assert.deepEqual(guardOf(linkView(stripped,{id},id)),{hold:true},"a stripped list and a stripped item");
  assert.deepEqual(guardOf(linkView([row({itemId:"other",revision:undefined})],{id},id)),{hold:true},"no row for it and nothing on either side");
  assert.deepEqual(guardOf(linkView([],{id},id)),{hold:true});
  assert.deepEqual(guardOf(linkView(undefined,{id},id)),{hold:true});
  assert.deepEqual(guardOf(linkView(stripped,undefined,id)),{hold:true},"a stripped row alone, with no exact read");
  assert.equal(linkedMessageOf(linkView(stripped,{id},id)),undefined);
  // Mixed versions: the list is old and the exact read is new, so the exact read guards; it never reads as unlinked while a row shows the message.
  assert.deepEqual(guardOf(linkView(stripped,{id,outreachRevision:other},id)),{revision:other});
  assert.deepEqual(guardOf(linkView(stripped,{id,outreachRevision:null},id)),{hold:true},"an explicit null contradicts a displayed row");
  assert.deepEqual(guardOf(linkView(stripped,{id,outreachRevisionUnavailable:true},id)),{hold:true});
  for(const bad of [null,"x"])assert.deepEqual(guardOf(linkView([row({revision:bad})],{id,outreachRevision:other},id)),{hold:true},"a displayed revision that is present but unreadable holds");
  // A conflict is a conflict with or without the linked message.
  assert(isRatingConflict({refused:{status:409,message:"outreach_rating_changed"}}));
  assert(isRatingConflict({refused:{status:409,message:"outreach_rating_changed",current:row()}}));
  for(const no of [undefined,null,{},{refused:{status:503,message:"outreach_rating_changed"}},{refused:{status:409,message:"other"}}])assert(!isRatingConflict(no));
  assert(!lostRevision({},{vote:"useful",note:"",revision:null,base:{vote:null,note:""}}),"a null guard has no server revision to lose");
});
test("a nothing-saved 503 is never a partial save, a conflict needs a readable current row, and a revision is read only when valid",()=>{
  const revision="b2".repeat(32);
  const refused=(status,message,extra={})=>({refused:{status,message,...extra}});
  assert(isWriteUnavailable(refused(503,"feedback_write_unavailable")));
  assert(!isLinkedPartial(refused(503,"feedback_write_unavailable")));
  assert(!isWriteUnavailable(refused(503,"linked_feedback_unavailable")));
  const current={id:"m",title:"T",delivery:[],rating:"up",ratingNote:null,revision};
  assert.equal(ratingChanged(refused(409,"outreach_rating_changed",{current})),current);
  for(const bad of [undefined,null,{},refused(409,"outreach_rating_changed"),refused(409,"outreach_rating_changed",{current:{id:"m"}}),refused(503,"outreach_rating_changed",{current})])assert.equal(ratingChanged(bad),undefined);
  assert.equal(revisionOf({revision}),revision);
  for(const bad of [undefined,null,{},{revision:null},{revision:"B2".repeat(32)},{revision:"b2"}])assert.equal(revisionOf(bad),undefined);
  assert.equal(pendingKind({vote:"up",note:"",base:{vote:null,note:""}}),"partial","a pending kept before kinds existed is a partial save");
  assert(lostRevision({revision:undefined},{vote:"up",note:"",revision,base:{vote:null,note:""}}),"a protected vote whose server stopped sending revisions is unverified");
  assert(!lostRevision({revision},{vote:"up",note:"",revision,base:{vote:null,note:""}}));
  assert(!lostRevision({},{vote:"up",note:"",base:{vote:null,note:""}}),"a legacy vote has nothing to verify");
});
test("a message and its suggestion agree, disagree or are unknown, and nothing is claimed when one side could not be read",()=>{
  assert.equal(agreementOf({rating:"up"},{vote:"useful"}),"agree");
  assert.equal(agreementOf({rating:"down"},{vote:"wrong"}),"agree");
  assert.equal(agreementOf({rating:null},{vote:null}),"agree");
  assert.equal(agreementOf({rating:"up"},{vote:"wrong"}),"disagree");
  assert.equal(agreementOf({rating:"up"},{vote:null}),"disagree","saved on one side only");
  assert.equal(agreementOf({rating:null},{vote:"wrong"}),"disagree");
  assert.equal(agreementOf(null,{vote:"wrong"}),"agree","no linked message");
  assert.equal(agreementOf({rating:"up"},null),"agree","no suggestion");
  assert.equal(agreementOf(undefined,{vote:"useful"}),"unavailable");
  assert.equal(agreementOf({rating:"up"},undefined),"unavailable");
  assert.match(agreementText("disagree",{rating:"up"},{vote:"wrong"}),/Useful.*Not useful.*Nothing was sent/s);
  assert.match(agreementText("unavailable",undefined,undefined),/Nothing was sent/);
  assert.equal(agreementText("agree",{rating:"up"},{vote:"useful"}),"");
});
test("only a 503 linked_feedback_unavailable on the two linked thumbs is a retryable partial save",()=>{
  const said={error:"linked_feedback_unavailable"};
  const partial={refused:{status:503,message:"linked_feedback_unavailable"}};
  for(const operation of ["rateOutreach","findingFeedback"])assert.deepEqual(linkedFeedbackRefusal(operation,503,said),partial);
  assert.equal(linkedFeedbackRefusal("rateOutreach",503,{error:"other"}),null);
  assert.equal(linkedFeedbackRefusal("rateOutreach",503,null),null);
  assert.equal(linkedFeedbackRefusal("rateOutreach",500,said),null);
  assert.equal(linkedFeedbackRefusal("rateInboxItem",503,said),null);
  assert(isLinkedPartial(partial));
  for(const other of [undefined,null,{},{refused:{status:409,message:"linked_feedback_unavailable"}},{refused:{status:503,message:"x"}}])assert(!isLinkedPartial(other));
});
test("a retry replays only when a fresh read still shows the intended vote and note, never the state from before",()=>{
  const pending={vote:"up",note:"Pay Friday",base:{vote:null,note:""}};
  assert.equal(retryDecision({vote:"up",note:"Pay Friday"},pending),"replay");
  assert.equal(retryDecision({vote:null,note:""},pending),"newer");
  assert.equal(retryDecision(pending.base,pending),"newer");
  assert.equal(retryDecision({vote:"down",note:""},pending),"newer");
  assert.equal(retryDecision({vote:"up",note:"From the phone"},pending),"newer");
  assert.equal(retryDecision({vote:"up",note:"From the phone"},pending,false),"replay");
  assert.equal(retryDecision({vote:"down",note:"Pay Friday"},pending,false),"newer");
  assert.equal(retryDecision(null,pending),"missing");
});
test("the linked message of a finding thumb is judged against its own earlier state, not the finding's earlier vote",()=>{
  const at1="2026-12-20T10:00:00Z",at2="2026-12-20T11:00:00Z";
  // Finding was never rated, the linked message already held "useful": the thumb "wrong" failed on the linked side.
  const pending={vote:"wrong",note:"",base:{vote:null,note:"",linked:{vote:"useful",at:at1}}};
  assert.equal(linkedDecision({vote:"useful",at:at1},pending),"replay","unchanged since the tap");
  assert.equal(linkedDecision({vote:"wrong",at:at2},pending),"replay","already holds the intended vote");
  assert.equal(linkedDecision({vote:null,at:null},pending),"replay","cleared elsewhere, nothing to overwrite");
  assert.equal(linkedDecision(null,pending),"replay","no linked message");
  assert.equal(linkedDecision({vote:"useful",at:at2},pending),"newer","a later vote with the same rating is another device's change");
  // Proxy case: the finding's earlier vote equals the linked message's current vote, but the linked message never held it before the tap.
  const diverged={vote:"useful",note:"",base:{vote:"wrong",note:"",linked:{vote:null,at:null}}};
  assert.equal(linkedDecision({vote:"wrong",at:at1},diverged),"newer");
  assert.equal(linkedDecision({vote:null,at:null},diverged),"replay");
  // The earlier state could not be read: any other rating is kept, and an empty or matching one is not a conflict.
  const unknown={vote:"useful",note:"",base:{vote:"wrong",note:""}};
  assert.equal(linkedDecision({vote:"wrong",at:at1},unknown),"newer");
  assert.equal(linkedDecision({vote:"useful",at:at1},unknown),"replay");
  assert.equal(linkedDecision({vote:null,at:null},unknown),"replay");
});
test("the linked suggestion of a message thumb is judged against what it held at the tap, so a newer suggestion vote is never overwritten",()=>{
  // Message rated up (intended "useful"); the suggestion held "wrong" at the tap, so its vote differs from the message's earlier state.
  const pending={vote:"up",note:"",base:{vote:null,note:"",linked:{vote:"wrong",at:null}}};
  assert.equal(findingDecision({vote:"wrong",at:null},pending),"replay","unchanged since the tap: one repair");
  assert.equal(findingDecision({vote:"useful",at:null},pending),"replay","already holds the vote meant");
  assert.equal(findingDecision({vote:null,at:null},pending),"replay","never voted, nothing to overwrite");
  // The suggestion held "useful" at the tap and was then voted "wrong" by another device (its own mirror onto the message failed).
  const moved={vote:"down",note:"",base:{vote:null,note:"",linked:{vote:"useful",at:null}}};
  assert.equal(findingDecision({vote:"wrong",at:null},moved),"replay");
  assert.equal(findingDecision({vote:"useful",at:null},moved),"replay");
  const newer={vote:"up",note:"",base:{vote:"up",note:"",linked:{vote:null,at:null}}};
  assert.equal(findingDecision({vote:"wrong",at:null},newer),"newer","voted after the tap");
  // The earlier suggestion state could not be read: a different vote is kept, never overwritten.
  const unknown={vote:"up",note:"",base:{vote:null,note:""}};
  assert.equal(findingDecision({vote:"wrong",at:null},unknown),"newer");
  assert.equal(findingDecision({vote:"useful",at:null},unknown),"replay");
  assert.equal(findingDecision({vote:null,at:null},unknown),"replay");
});
test("a finding read counts only for the exact id and a plain vote",()=>{
  assert.deepEqual(findingStateOf({id:"AB-1",feedback:"wrong"},"ab-1"),{vote:"wrong",at:null});
  assert.deepEqual(findingStateOf({id:"ab-1"},"ab-1"),{vote:null,at:null});
  assert.deepEqual(findingStateOf({id:"ab-1",feedback:null},"ab-1"),{vote:null,at:null});
  assert.equal(findingStateOf({id:"ab-2",feedback:null},"ab-1"),undefined,"another finding is ambiguous");
  assert.equal(findingStateOf({refused:{status:404}},"ab-1"),undefined);
  assert.equal(findingStateOf(null,"ab-1"),undefined);
  assert.equal(findingStateOf({id:"ab-1",feedback:{vote:"wrong"}},"ab-1"),undefined,"an unreadable vote is not unchanged");
});
test("Check now is allowed, green and shows a next time only when the background, budget and sources let a check run",()=>{
  const ready={paused:false,nextSlotAt:"2026-12-21T09:00:00Z",background:{available:true,enabled:true,paused:false},budget:{state:"ok",monthlyLimitDkk:100},sources:[{state:"on"}],lastRun:{status:"succeeded"}};
  const ok=checkNowState(ready);
  assert.deepEqual([ok.kind,ok.allowed,ok.next,ok.tone],["ready",true,true,"ok"]);
  assert.equal(checkNowState({...ready,nextSlotAt:null}).next,false);
  const blocked=(change,kind)=>{
    const state=checkNowState({...ready,...change});
    assert.deepEqual([state.kind,state.allowed,state.next],[kind,false,false],kind);
    assert.notEqual(state.tone,"ok");
    return state;
  };
  blocked({paused:true},"paused");
  blocked({background:null},"unavailable");
  blocked({background:undefined},"unavailable");
  blocked({background:{available:false,enabled:true,paused:false}},"unavailable");
  blocked({background:{available:true,enabled:false,paused:false}},"off");
  blocked({background:{available:true,enabled:true,paused:true}},"background-paused");
  blocked({background:{available:true,enabled:"yes",paused:false}},"unknown");
  blocked({background:{}},"unknown");
  blocked({sources:[{state:"disabled"},{state:"disabled"}]},"no-sources");
  blocked({budget:{state:"exhausted",monthlyLimitDkk:100}},"budget");
  blocked({budget:{state:"ok",monthlyLimitDkk:0}},"budget");
  blocked({lastRun:{status:"running"}},"running");
  assert.equal(checkNowState(ready,true).kind,"running");
  assert.equal(checkNowState({...ready,sources:[{state:"disabled"},{state:"on"}]}).allowed,true);
  assert.equal(checkNowState({...ready,sources:[]}).allowed,true,"no source list is the server's call");
  assert.equal(checkNowState(undefined).allowed,false);
  assert.equal(checkNowState({...ready,paused:true,lastRun:{status:"running"}}).kind,"paused","the server decides paused before running");
});
test("a refused Check now names its reason in plain words and never shows a status code",()=>{
  for(const [status,code] of [[409,"background_off"],[409,"paused"],[409,"no_sources"],[409,"budget_exhausted"],[409,"already_running"],[503,"not_available"],[503,"pricing_unavailable"]]){
    const refusal=checkNowRefusal("runProactive",status,{error:code});
    assert.deepEqual(refusal,{refused:{status,message:code}});
    const text=checkRefusalText(refusal.refused);
    assert(text.length>10&&!/\d{3}|HTTP|_/.test(text),code+": "+text);
  }
  assert.deepEqual(checkNowRefusal("runProactive",409,{error:"already_running",run:{id:"run-1",status:"running",extra:1}}),{refused:{status:409,message:"already_running",run:{id:"run-1"}}});
  assert.deepEqual(checkNowRefusal("runProactive",409,{error:"something_new"}),{refused:{status:409,message:""}});
  assert.equal(checkRefusalText({status:409,message:""}),checkRefusalFallback);
  assert.equal(checkRefusalText({status:409,message:"constructor"}),checkRefusalFallback);
  assert.equal(checkRefusalText(undefined),checkRefusalFallback);
  for(const [operation,status] of [["proactiveStatus",409],["runProactive",429],["runProactive",500],["runProactive",404],["rateOutreach",409]])
    assert.equal(checkNowRefusal(operation,status,{error:"paused"}),null);
  assert(isCheckLimit("Jarvis is limiting requests. Please retry shortly."));
  assert(isCheckLimit("Jarvis returned HTTP 429."));
  assert(!isCheckLimit("Jarvis returned HTTP 500."));
  assert(checkLimitText.length>10);
});
test("a linked message is found by finding id and read as a vote with its time",()=>{
  const rows=[{itemId:"A1",rating:"up",ratedAt:"2026-12-20T10:00:00Z"},{itemId:null,rating:"down"}];
  assert.equal(linkedRow(rows,"a1"),rows[0]);
  assert.equal(linkedRow(rows,"b2"),undefined);
  assert.deepEqual(linkedStateOf(rows[0]),{vote:"useful",at:"2026-12-20T10:00:00Z"});
  assert.deepEqual(linkedStateOf({rating:null}),{vote:null,at:null});
  assert.equal(linkedStateOf(undefined),null);
});
test("a thumb that changes the verdict clears the saved note unless a note was typed since",()=>{
  const row={rating:"up",ratingNote:"Helpful"};
  assert.deepEqual(noteForVote(row,"down",undefined,false),{note:"",keepServer:false});
  assert.deepEqual(noteForVote(row,"down",{text:"Helpful",base:"Helpful"},false),{note:"",keepServer:false},"an unedited draft is the old note");
  assert.deepEqual(noteForVote(row,"down",{text:"Wrong city",base:"Helpful"},false),{note:"Wrong city",keepServer:false},"a note typed since goes with it");
  assert.deepEqual(noteForVote(row,"down",{text:"",base:"Helpful"},false),{note:"",keepServer:false});
  assert.deepEqual(noteForVote({rating:null,ratingNote:null},"up",{text:"Good",base:""},false),{note:"Good",keepServer:false});
  assert.deepEqual(noteForVote({rating:null,ratingNote:null},"up",undefined,false),{note:"",keepServer:false});
  // The same verdict is a note edit: the saved note stays unless it is edited, and one changed on another device is never replaced.
  assert.deepEqual(noteForVote(row,"up",undefined,true),{note:"Helpful",keepServer:false});
  assert.deepEqual(noteForVote(row,"up",{text:"Mine",base:"Older"},false),{note:"Helpful",keepServer:true});
  assert.deepEqual(noteForVote(row,"up",{text:"Mine",base:"Older"},true),{note:"Mine",keepServer:false});
  // A changed verdict over a note that changed on another device sends nothing.
  assert("blocked" in noteForVote(row,"down",{text:"Mine",base:"Older"},false));
});
test("a 503 leaves the message as saved on its own side with no invented time",()=>{
  const row={id:"o1",createdAt:"2026-12-20T08:00:00Z",title:"Flight",body:"",why:"",category:"",tier:"",delivery:[],rating:"up",ratingNote:"Helpful",ratedAt:"2026-12-20T09:00:00Z",itemId:"i1"};
  const saved=savedRow(row,"down","");
  assert.equal(saved.rating,"down");
  assert.equal(saved.ratingNote,null);
  assert.equal(saved.ratedAt,null);
  assert.equal(saved.itemId,"i1");
  assert.equal(savedRow(row,"up","New note").ratingNote,"New note");
});


const wakeAt=(day,hour,minute=0)=>new Date(2026,11,day,hour,minute).toISOString();
const wake=(over)=>({id:"w1",at:wakeAt(19,9),trigger:"morning",eventCount:3,outcomes:[],messages:[],...over});
test("a wake leads with its most important outcome and names every other one once",()=>{
  const view=describeWake(wake({outcomes:[
    {code:"note",line:"Updated a PI document.",count:3},
    {code:"failed",line:"The check did not finish. The model timed out.",count:1,reason:"model_timeout"},
    {code:"sent",line:"Sent a Chat message.",count:1},
  ],messages:[{id:"m1",text:"Your   flight\nmoved."}],deliveryConfirmed:true}));
  assert.equal(view.tone,"fail");
  assert.equal(view.title,"The check did not finish");
  assert.deepEqual(view.meta,["Morning check","3 events","The model timed out.","Also sent a Chat message, updated 3 PI documents"]);
  assert.equal(view.excerpt,"Your flight moved.");
  assert.doesNotMatch(JSON.stringify(view.meta),/\+\d/);
});
test("quiet, missing and old payloads are told apart and never read as a sent message",()=>{
  const quiet=describeWake(wake({outcomes:[{code:"quiet",line:"Stayed quiet. Nothing had changed.",count:1,reason:"unchanged"}],quietReason:"no_new_evidence"}));
  assert.equal(quiet.tone,"quiet");assert.equal(quiet.note,"");assert.equal(quiet.meta.filter(part=>part==="Nothing had changed.").length,1);
  const missing=describeWake(wake({outcomes:[],quietReason:"missing_source",trigger:"mixed"}));
  assert.equal(missing.tone,"missing");assert.equal(missing.note,"A source was missing");assert.equal(missing.source,"Multiple sources");
  const old=describeWake(wake({outcomes:[{line:"Could not confirm a change.",count:1}]}));
  assert.equal(old.tone,"warn");
  const lost=describeWake(wake({outcomes:[{code:"sent",line:"Sent a Chat message.",count:2}],messages:[],deliveryConfirmed:true}));
  assert.equal(lost.title,"Sent 2 Chat messages");assert.equal(lost.lostMessages,2);
});
test("wakes group by the local day, newest first, and keep every check",()=>{
  const now=new Date(2026,11,19,15);
  const views=[wake({id:"a",at:wakeAt(18,22)}),wake({id:"b",at:wakeAt(19,8)}),wake({id:"c",at:wakeAt(19,13)}),wake({id:"d",at:wakeAt(10,7)}),wake({id:"e",at:"bad"})].map(describeWake);
  const groups=groupByDay(views,now);
  assert.deepEqual(groups.map(g=>[g.label,g.rows.map(r=>r.id)]),[["Today",["c","b"]],["Yesterday",["a"]],["",["d"]],["",["e"]]]);
  assert.equal(groups[3].date,"Undated");
});

const message=(over)=>({id:"o1",createdAt:wakeAt(19,9),pushedAt:wakeAt(19,9,1),category:"travel",tier:"high",title:"Gate changed",body:"Gate B4.",why:"",
  delivery:[{channel:"push",status:"sent",reason:null}],rating:null,ratingNote:null,ratedAt:null,...over});
test("only a confirmed matching rating moves a message to Reviewed, and a stale read cannot undo it",()=>{
  const open=message(),other=message({id:"o2",createdAt:wakeAt(18,9)});
  assert.deepEqual(counts([open,other]),{review:2,reviewed:0});
  assert.equal(confirmsRating(open,"up",undefined),false);
  assert.equal(confirmsRating(open,"up",message({rating:"down"})),false);
  assert.equal(confirmsRating(open,"up",message({id:"o2",rating:"up"})),false);
  const saved=message({rating:"up",ratingNote:"Good",ratedAt:wakeAt(19,10)});
  assert.equal(confirmsRating(open,"up",saved),true);
  const rows=withRow([open,other],saved);
  assert.deepEqual(rowsFor(rows,"review").map(r=>r.id),["o2"]);
  assert.deepEqual(rowsFor(rows,"reviewed").map(r=>r.id),["o1"]);
  assert.deepEqual(counts(rows),{review:1,reviewed:1});
  const stale=overlay([open,other],new Map([["o1",saved]]));
  assert.equal(stale[0].rating,"up");assert.equal(stale[0].ratingNote,"Good");
});
test("notes, rationale and delivery say each thing once and keep failures",()=>{
  assert.equal(noteProblem("x".repeat(400)),"");
  assert.match(noteProblem("x".repeat(401)),/400/);
  assert.match(noteProblem("a\u200Bb"),/hidden/);
  assert.equal(reasonFor({title:"Gate changed",body:"Gate B4.",why:"Sent by PI after its own review of what matters now."}),"");
  assert.equal(reasonFor({title:"Gate changed",body:"Gate B4.",why:"Gate changed"}),"");
  assert.equal(reasonFor({title:"Gate changed",body:"Gate B4.",why:"Your flight leaves in 2 hours."}),"Your flight leaves in 2 hours.");
  const sent=deliveryOf(message());
  assert.equal(sent.state,"sent");assert.equal((sent.text.match(/sent/gi)||[]).length,1);
  const failed=deliveryOf(message({pushedAt:null,delivery:[{channel:"push",status:"failed",reason:"device_unregistered"}]}));
  assert.deepEqual([failed.state,failed.text],["failed","Push failed: device unregistered"]);
  assert.equal(deliveryOf(message({pushedAt:null,delivery:[]})).state,"none");
});
test("a note being typed is kept per owner and message, and shows when the saved note moved on elsewhere",()=>{
  const store=createDraftStore(),row={ratingNote:"Pay Friday"};
  assert.deepEqual(noteView(row),{text:"Pay Friday",dirty:false,changedElsewhere:false});
  store.set("a","o1",{text:"Pay Monday",base:"Pay Friday"});
  store.set("b","o1",{text:"Other",base:""});
  assert.equal(store.get("a","o1").text,"Pay Monday");
  assert.deepEqual(noteView(row,store.get("a","o1")),{text:"Pay Monday",dirty:true,changedElsewhere:false});
  assert.equal(noteView({ratingNote:"Pay Tuesday"},store.get("a","o1")).changedElsewhere,true);
  assert.equal(noteView({ratingNote:"Pay Monday"},store.get("a","o1")).dirty,false);
  store.keepOnly("b");
  assert.equal(store.get("a","o1"),undefined);
  assert.equal(store.get("b","o1").text,"Other");
  const open=message(),saved=message({rating:"up",ratingNote:"Good"});
  assert.equal(confirmsRating(open,"up",saved,"Good"),true);
  assert.equal(confirmsRating(open,"up",saved,"Better"),false);
  assert.equal(confirmsRating(open,"up",message({rating:"up",ratingNote:null}),""),true);
});
test("settings edited here rebase onto what another device saved: own edits stay, the same field asks, nothing is guessed",()=>{
  const settings=over=>({dailyOutreachLimit:4,dailyXWatchChecksLimit:12,repositoryEvents:false,
    schedule:{briefingTimes:{morning:"07:00",evening:"18:00"},digestTimes:["09:00","13:00"]},...over});
  const base=settings(),mine=settings({dailyXWatchChecksLimit:20});
  const elsewhere=settings({dailyOutreachLimit:6});
  const merged=rebase(base,elsewhere,mine);
  assert.deepEqual(merged.conflicts,[]);
  assert.deepEqual(merged.changes,{dailyXWatchChecksLimit:20});
  const clash=rebase(base,settings({dailyXWatchChecksLimit:22}),mine);
  assert.deepEqual(clash.conflicts,[{id:"dailyXWatchChecksLimit",mine:"20",latest:"22"}]);
  assert.equal(resetField(settings({dailyXWatchChecksLimit:22}),mine,"dailyXWatchChecksLimit").dailyXWatchChecksLimit,22);
  const evening=settings({schedule:{briefingTimes:{morning:"07:00",evening:"19:00"},digestTimes:["09:00","13:00"]}});
  const mixed=rebase(base,settings({schedule:{briefingTimes:{morning:"06:30",evening:"18:00"},digestTimes:["09:00","13:00"]}}),evening);
  assert.deepEqual(mixed.changes.schedule,{briefingTimes:{morning:"06:30",evening:"19:00"},digestTimes:["09:00","13:00"]});
  assert.equal(scheduleProblem(base.schedule),"");
  assert.match(scheduleProblem({briefingTimes:{morning:"19:00",evening:"18:00"},digestTimes:["09:00"]}),/earlier/);
  assert.match(scheduleProblem({briefingTimes:base.schedule.briefingTimes,digestTimes:["13:00","09:00"]}),/earliest to latest/);
  assert.equal(nextDigestTime(["22:30"]),"23:30");
  assert.equal(nextDigestTime(["23:30"]),"23:59");
});
test("Windows sends only the owner controls the server documents, and reads a missing figure as not reported",()=>{
  const reminder="12345678-1234-4234-8234-123456789abc",revision="a".repeat(64);
  assert.deepEqual(workspaceRequest("cancelReminder",{id:reminder,expectedRevision:revision,scope:"series",confirmSeries:true}),
    {method:"POST",path:"/proactive/reminders/"+reminder+"/cancel",body:{expectedRevision:revision,scope:"series",confirmSeries:true}});
  assert.throws(()=>workspaceRequest("cancelReminder",{id:"../x",expectedRevision:revision}));
  assert.throws(()=>workspaceRequest("cancelReminder",{id:reminder,expectedRevision:revision,scope:"all"}));
  assert.deepEqual(workspaceRequest("saveXAllowance",{xDailyPostCap:300,expectedXDailyPostCap:200}).body,{xDailyPostCap:300,expectedXDailyPostCap:200});
  assert.throws(()=>workspaceRequest("saveXAllowance",{xDailyPostCap:1.5,expectedXDailyPostCap:200}));
  assert.throws(()=>workspaceRequest("saveXAllowance",{xDailyPostCap:300,expectedXDailyPostCap:200,expectedRevision:revision}));
  assert.equal(workspaceRequest("saveProactive",{expectedRevision:revision,dailyOutreachLimit:5,repositoryEvents:true}).method,"PATCH");
  assert.throws(()=>workspaceRequest("saveProactive",{expectedRevision:revision,dailyOutreachLimit:-1}));
  assert.throws(()=>workspaceRequest("saveProactive",{expectedRevision:revision,repositoryEvents:"yes"}));
  assert.throws(()=>workspaceRequest("saveProactive",{expectedRevision:revision,schedule:{briefingTimes:{morning:"07:00",evening:"18:00"}}}));
  assert.equal(cancelConfirmed(reminder,{cancelled:true,reminder:{id:reminder}}),true);
  assert.equal(cancelConfirmed(reminder,{cancelled:true,reminder:{id:"other"}}),false);
  assert.equal(cancelConfirmed(reminder,{cancelled:false}),false);
  assert.equal(parseInboxStatus({spend:{}}).ceiling,null);
  assert.equal(moneyText(null,"DKK"),"Not reported");
});

// A fake clock and scheduler: nothing here waits for real time.
function clock({visible=true}={}){
  const state={t:0,timers:new Map(),next:1,asks:0,done:[],visible};
  const timers={set:(run,ms)=>{const h=state.next++;state.timers.set(h,{at:state.t+ms,run});return h;},clear:h=>{state.timers.delete(h);}};
  const advance=ms=>{
    const end=state.t+ms;
    for(;;){
      const due=[...state.timers.entries()].filter(([,x])=>x.at<=end).sort((a,b)=>a[1].at-b[1].at)[0];
      if(!due)break;
      state.t=due[1].at;state.timers.delete(due[0]);due[1].run();
    }
    state.t=end;
  };
  const follower=createFollower({ask:()=>{state.asks+=1;},done:v=>state.done.push(v),visible:()=>state.visible,timers,now:()=>state.t});
  return {state,advance,follower};
}
const running=[{id:"r1",status:"running"}],ended=[{id:"r1",status:"done"}];

test("a check is followed past eighteen reads until it ends, then finishes exactly once",()=>{
  const {state,advance,follower}=clock();
  assert.equal(follower.begin({id:"r1",seen:false,absent:0}),true);
  assert.equal(follower.begin({id:"r2",seen:false,absent:0}),false,"a second begin changes nothing");
  assert.equal(state.asks,0,"beginning reads nothing");
  for(let i=1;i<=30;i++){advance(10000);assert.equal(state.asks,i);follower.settled({runs:running});}
  assert.deepEqual(state.done,[]);
  advance(10000);follower.settled({runs:ended});
  assert.deepEqual(state.done,["finished"]);
  const asked=state.asks;
  advance(300000);follower.settled({runs:ended});
  assert.equal(state.asks,asked,"nothing is asked after the end");
  assert.deepEqual(state.done,["finished"],"the end is reported once");
});

test("a hidden window pauses the reads and the return asks once, immediately",()=>{
  const {state,advance,follower}=clock();
  follower.begin({id:"r1",seen:true,absent:0});
  advance(10000);follower.settled({runs:running});
  state.visible=false;
  advance(10000);
  const asked=state.asks;
  advance(600000);
  assert.equal(state.asks,asked,"no read while hidden");
  state.visible=true;follower.show();follower.show();
  assert.equal(state.asks,asked+1,"one read on return, however many signals");
  follower.settled({runs:ended});
  assert.deepEqual(state.done,["finished"]);
});

test("a slow read is waited for, a failed read backs off and a good read resets the pace",()=>{
  const {state,advance,follower}=clock();
  follower.begin({id:"r1",seen:true,absent:0});
  advance(10000);assert.equal(state.asks,1);
  advance(10000);assert.equal(state.asks,1,"the unanswered read is not repeated");
  follower.settled({failed:true});
  advance(19999);assert.equal(state.asks,1);
  advance(1);assert.equal(state.asks,2);
  follower.settled({failed:true});
  advance(39999);assert.equal(state.asks,2);
  advance(1);assert.equal(state.asks,3);
  assert.deepEqual([0,1,2,3,4,5,9].map(n=>followDelay(n)),[10000,20000,40000,60000,60000,60000,60000]);
  follower.settled({runs:running});
  advance(10000);assert.equal(state.asks,4,"back to the base pace");
  assert.deepEqual(state.done,[]);
});

test("a run the list never shows is given up after three reads; one that finished before the first read is finished",()=>{
  assert.equal(judge({id:"r9",seen:false,absent:0},[]).verdict,"wait");
  assert.equal(judge({id:"r9",seen:false,absent:2},[]).verdict,"gone");
  assert.equal(judge({id:"r9",seen:false,absent:0},[{id:"r9",status:"done"}]).verdict,"finished");
  assert.equal(judge({id:"r9",seen:true,absent:0},[]).verdict,"finished");
  assert.equal(judge({id:null,seen:false,absent:0},running).verdict,"wait");
  const {state,advance,follower}=clock();
  follower.begin({id:"r9",seen:false,absent:0});
  for(let i=0;i<3;i++){advance(10000);follower.settled({runs:[]});}
  assert.deepEqual(state.done,["gone"]);
  const asked=state.asks;advance(600000);assert.equal(state.asks,asked);
});

test("an instant is shown in the device's own zone with its name; DST and another zone move the hour, not the instant",()=>{
  const at=(value,timeZone)=>localTime(value,{timeZone,locale:"en-GB"});
  // The server's next slot is 09:00 in Copenhagen. A device in New York reads the same instant as 03:00 and says which zone.
  assert.equal(at("2026-12-21T08:00:00Z","Europe/Copenhagen"),"Mon 21 Dec, 09:00 CET");
  assert.equal(at("2026-12-21T08:00:00Z","America/New_York"),"Mon 21 Dec, 03:00 GMT-5");
  assert.equal(at("2026-07-01T07:00:00Z","Europe/Copenhagen"),"Wed 1 Jul, 09:00 CEST");
  assert.equal(at("2026-07-01T07:00:00Z","America/New_York"),"Wed 1 Jul, 03:00 GMT-4");
  // Across Europe's spring change the offset steps by one hour in the middle of one minute; the two zones change on different days.
  assert.equal(at("2026-03-29T00:59:00Z","Europe/Copenhagen"),"Sun 29 Mar, 01:59 CET");
  assert.equal(at("2026-03-29T01:00:00Z","Europe/Copenhagen"),"Sun 29 Mar, 03:00 CEST");
  assert.equal(at("2026-03-29T08:00:00Z","America/New_York"),"Sun 29 Mar, 04:00 GMT-4");
  assert.equal(localTime("nope"),"");assert.equal(localTime(null),"");assert.equal(localTime(""),"");
});

const iphoneWatches={
  asOf:"2026-12-21T08:00:00Z",paused:false,priorityCoverageStatus:"partial",pictureUnavailable:false,standingUnavailable:false,prioritiesUnavailable:false,
  derived:[
    {id:"w1",title:"Flight to Oslo",why:"A flight is booked.",coverage:{url:"https://x.test/f",verified:"2026-12-21T07:00:00Z"},lastTold:{at:"2026-12-20T09:00:00Z",kind:"chat",messageId:"m1"},nextCheckAt:"2026-12-21T12:00:00Z",checkedAt:"2026-12-21T07:00:00Z"},
    {id:"w2",title:"Boiler service",why:"Due this month.",coverage:{url:"https://x.test/b",verified:"2026-12-21T07:00:00Z",gap:"The portal needs a login."},lastTold:null},
    {id:"w3",title:"Parcel",coverage:"Tracking page"},
    {id:"w4",title:"No coverage field"},
    {title:"Dropped: no id"}
  ],
  standing:[{name:"market",title:"Market summary",excerpt:"Weekly look.",nextLook:"2026-12-22T08:00:00Z",lastLook:"2026-12-15T08:00:00Z"},{title:"Dropped: no name"}],
  stopped:[{id:"s1",title:"Old flight",closedAt:"2026-12-01T10:00:00Z",reason:"Trip is over.",byOwner:false},{id:"s2",title:"Gym",byOwner:true},{id:"s3",title:"Other"}],
  priorities:[{text:"Health",coverageStatus:"covered"},{text:"Money",coverageStatus:"uncovered"},{text:"Family",coverageStatus:"unknown"},{text:"Work",covered:false}]
};
test("the watches view reads the iPhone's report: coverage, last told, stopped, and a gap that always wins",()=>{
  const watches=parseWatches(iphoneWatches);
  assert.deepEqual(watches.derived.map(w=>w.id),["w1","w2","w3","w4"]);
  assert.deepEqual(watches.standing.map(w=>w.name),["market"]);
  const [w1,w2,w3,w4]=watches.derived.map(w=>derivedLines(w).map(l=>l.text));
  assert.match(w1.join("|"),/Picture checked .*Last told you .* \(chat\)\|Next check /);
  assert.deepEqual(w2.filter(t=>/Coverage|Picture/.test(t)),["Coverage gap: The portal needs a login."]);
  assert.ok(w2.includes("No message from this watch on record"));
  assert.ok(w3.includes("Coverage not confirmed"),"a coverage given only as text is not a confirmation");
  assert.ok(w4.includes("Coverage not reported"));
  assert.match(standingLines(watches.standing[0]).map(l=>l.text).join("|"),/^Weekly look\.\|Last look .*\|Next look /);
  assert.match(stoppedLine(watches.stopped[0]),/^Trip is over\. · /);
  assert.deepEqual(watches.stopped.slice(1).map(stoppedLine),["Stopped by you","Stopped"]);
});
test("unknown and uncovered priorities are counted apart, and unavailable priorities say nothing about coverage",()=>{
  const notices=watches=>watchNotices(parseWatches(watches)).map(n=>n.text);
  assert.deepEqual(notices(iphoneWatches),["1 priority has no watch.","2 priorities could not be checked yet. That is not the same as uncovered."]);
  assert.deepEqual(notices({...iphoneWatches,prioritiesUnavailable:true}),["Coverage of your priorities could not be read."]);
  assert.deepEqual(notices({...iphoneWatches,paused:true,pictureUnavailable:true,priorities:[]}),["Proactive is paused, so no watch is being checked.","Some of the watch picture could not be read. What is shown may be incomplete."]);
  assert.equal(incomplete(parseWatches({derived:[],standing:[],standingUnavailable:true})),true);
  assert.equal(parseWatches([]),null);assert.equal(parseWatches(null),null);
  assert.deepEqual(parseWatches({derived:"x",standing:7}).derived,[]);
});
test("the quiet diagnostic says delivered only when the server confirmed it, and lists unhealthy sources and the urgent bypass",()=>{
  const facts=diagnostic=>diagnosticFacts(parseBrain({quietDiagnostic:diagnostic}).diagnostic);
  const result=diagnostic=>facts(diagnostic)[0].value;
  assert.equal(result({status:"delivered",deliveryConfirmed:true}),"Delivered");
  assert.equal(result({status:"delivered",deliveryConfirmed:false}),"Not confirmed as delivered");
  assert.equal(result({status:"delivered"}),"Not confirmed as delivered");
  assert.deepEqual(["quiet","delayed","blocked","failed","nonsense",undefined].map(status=>result({status})),["Quiet on purpose","Delayed","Blocked","Failed to deliver","Unknown","Unknown"]);
  const all=facts({status:"blocked",reason:"missing_source",summary:"",lastSuccessfulCheckAt:"2026-12-21T07:00:00Z",deliveryConfirmed:false,
    lastUrgentSpacingBypass:{at:"2026-12-20T20:00:00Z",reason:"urgent"},sourceHealth:{missing:["mail"],stale:["calendar","news"],failed:["x"],disabled:["health"]}});
  assert.deepEqual(all.map(f=>f.label),["Last result","Why","Last good check","Missing sources","Stale sources","Failed sources","Turned off","Urgent bypass"]);
  assert.equal(all[1].value,"missing source","a blank summary falls back to the reason");
  assert.equal(all[4].value,"calendar, news");
  assert.equal(facts({status:"quiet",summary:"Nothing new.",sourceHealth:{missing:"bad",stale:[1]}}).map(f=>f.label).join(),"Last result,Why");
  assert.equal(parseBrain({available:true}).diagnostic,null,"a server without the diagnostic shows nothing");
  assert.equal(parseBrain("x"),null);
});
