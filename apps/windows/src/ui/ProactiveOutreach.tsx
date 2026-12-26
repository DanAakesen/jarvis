import {useEffect,useMemo,useRef,useState,useSyncExternalStore} from "react";
import {ArrowClockwise,CaretRight,Check,NotePencil,ThumbsDown,ThumbsUp,WarningCircle} from "@phosphor-icons/react";
import {IconButton} from "../design/Buttons";
import {Loading,refreshDim,refreshLine} from "../design/Loading";
import {useWorkspaceRead} from "./useWorkspaceRead";
import {dayLabel,dayKey} from "./proactive-activity";
import {agreementOf,agreementText,counts,confirmsRating,deliveryOf,findingDecision,findingStateOf,isLinkedPartial,isRated,isWriteUnavailable,label,lostRevision,moment,noteDrafts,noteProblem,noteView,outreachPending,pendingKind,noteForVote,outreachState,overlay,ratingChanged,reasonFor,retryDecision,revisionOf,rowsFor,savedRow,serverNote,validOutreach,withRow,noteLimit,type Outreach,type PendingRating,type Rating,type Review} from "./proactive-outreach";
import {useEpochRefresh} from "./ProactiveOwner";
import {LinkedText} from "./LinkedText";
import "./proactive-activity.css";

const noOutreach=()=>({outreach:[] as Outreach[]});
const clock=(date:Date)=>date.toLocaleTimeString(undefined,{hour:"2-digit",minute:"2-digit"});
// "partial": saved on the message, not yet on the linked suggestion (an older server). "unsent": not confirmed saved anywhere. "newer": another device changed
// the message first, nothing was saved. "gone": it is no longer listed. "disagree" and "unavailable": the message and its suggestion were read again after Keep latest
// and do not match, or could not both be read. None of these sends anything by itself.
type Failure={message:string;kind?:"partial"|"unsent"|"newer"|"gone"|"disagree"|"unavailable"};
const partialFailure=(message?:string):Failure=>({kind:"partial",
  message:message??"Saved here, but not yet on the linked suggestion. Your vote and note are kept. Nothing is sent until you finish the save."});
const unsentFailure=(message?:string):Failure=>({kind:"unsent",
  message:message??"Not saved on the message or on the linked suggestion. Your vote and note are kept. Nothing is sent until you try again."});
const newerFailure=(pending:PendingRating,side:"message"|"linked"|"gone"|"unverified",extra=""):Failure=>{
  const vote="Your vote ("+(pending.vote==="up"?"Useful":"Not useful")+") and note are kept.";
  if(side==="gone")return {kind:"gone",message:"This message is no longer in the list. Nothing was sent. Your vote and note are kept."};
  if(side==="unverified")return {kind:"newer",message:"Jarvis can no longer confirm which version this vote was based on. Nothing was sent. "+vote};
  return {kind:"newer",message:(side==="linked"
    ?"The linked suggestion changed on another device before the save finished. Nothing was sent. "
    :"This message changed on another device before the save finished. Nothing was sent. ")+vote+(extra?" "+extra:"")};
};
const failureOf=(pending:PendingRating):Failure=>{
  const kind=pendingKind(pending);
  return kind==="partial"?partialFailure():kind==="changed"?newerFailure(pending,"message"):unsentFailure();
};

function dayGroups(rows:Outreach[]){
  const now=new Date();
  const groups:{key:string;label:string;date:string;rows:Outreach[]}[]=[];
  for(const row of rows){
    const at=new Date(row.createdAt);
    const key=Number.isFinite(at.getTime())?dayKey(at):"undated";
    let group=groups[groups.length-1];
    if(group?.key!==key){group={key,...(key==="undated"?{label:"",date:"Undated"}:dayLabel(at,now)),rows:[]};groups.push(group);}
    group.rows.push(row);
  }
  return groups;
}

type OutreachProps={account:string|null;discuss:(messageId?:string)=>void};
export function OutreachLog({account,discuss}:OutreachProps){
  // A new owner starts with a clean panel: no rows, drafts or answers from the last one.
  return <Panel key={account??""} account={account} discuss={discuss}/>;
}

function Panel({account,discuss}:OutreachProps){
  const read=useWorkspaceRead(account,"proactiveOutreach",{},noOutreach,validOutreach);
  const selection=useRef(0);
  const [selectionError,setSelectionError]=useState<string|null>(null);
  const [selecting,setSelecting]=useState<string|null>(null);
  async function select(row:Outreach){
    const token=++selection.current;
    setSelecting(row.id);setSelectionError(null);
    try{
      const api=window.jarvisWindow;
      if(!account||!api)throw Error("Unavailable");
      if(row.messageId){
        const result=await api.workspace<{messageId:string;sessionId:string}>("discussOutreach",{id:row.id,messageId:row.messageId});
        if(result?.messageId!==row.messageId||typeof result.sessionId!=="string"||!/^[1-9][0-9]{0,18}$/.test(result.sessionId))throw Error("Changed");
      }else if(row.itemId)await api.workspace("discussFinding",{id:row.itemId});
      else throw Error("Unavailable");
      if(alive.current&&token===selection.current)discuss(row.messageId??undefined);
    }catch{
      if(alive.current&&token===selection.current)setSelectionError(row.id);
    }finally{
      if(alive.current&&token===selection.current)setSelecting(null);
    }
  }
  const [rows,setRows]=useState<Outreach[]|null>(null);
  const [view,setView]=useState<Review>("review");
  const [open,setOpen]=useState<ReadonlySet<string>>(new Set());
  // A note with unsaved work opens again by itself, so leaving the page and coming back shows it where it was left.
  const [notes,setNotes]=useState<ReadonlySet<string>>(()=>new Set(account?noteDrafts.ids(account):[]));
  useSyncExternalStore(noteDrafts.subscribe,noteDrafts.version);
  useSyncExternalStore(outreachPending.subscribe,outreachPending.version);
  const [busy,setBusy]=useState<ReadonlySet<string>>(new Set());
  const [failures,setFailures]=useState<Readonly<Record<string,Failure>>>(()=>account?Object.fromEntries(outreachPending.ids(account).map(id=>[id,failureOf(outreachPending.get(account,id)!)])):{});
  const [announce,setAnnounce]=useState("");
  const [focus,setFocus]=useState<string|null>(null);
  const alive=useRef(true);
  const inflight=useRef(new Set<string>());
  const confirmed=useRef(new Map<string,Outreach>());
  const writes=useRef(0);
  const base=useRef(0);
  const root=useRef<HTMLElement>(null);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);

  // A read that started before a confirmed rating can come back without it. The confirmed rows stay on top of such a read.
  useEffect(()=>{
    if(!read.data)return;
    const fresh=read.data.outreach;
    if(writes.current>base.current)setRows(overlay(fresh,confirmed.current));
    else{confirmed.current.clear();setRows(fresh);}
    base.current=writes.current;
  },[read.data]);

  useEffect(()=>{if(account){noteDrafts.keepOnly(account);outreachPending.keepOnly(account);}},[account]);
  const refresh=()=>{base.current=writes.current;read.refresh();};
  useEpochRefresh(refresh);
  const all=rows??[];
  const total=counts(all);
  const visible=useMemo(()=>rowsFor(all,view),[all,view]);
  const groups=useMemo(()=>dayGroups(visible),[visible]);

  useEffect(()=>{
    if(!focus)return;
    const target=focus==="filter"?root.current?.querySelector<HTMLElement>("[data-filter='reviewed']"):root.current?.querySelector<HTMLElement>("[data-up='"+CSS.escape(focus)+"']");
    target?.focus();
    setFocus(null);
  },[focus]);

  const toggle=(set:ReadonlySet<string>,id:string)=>{const next=new Set(set);if(!next.delete(id))next.add(id);return next;};
  const draftFor=(row:Outreach)=>account?noteDrafts.get(account,row.id):undefined;
  // Saved on the message and waiting to reach the linked suggestion; false once the message shows anything else.
  const syncPending=(row:Outreach)=>{const pending=account?outreachPending.get(account,row.id):undefined;return !!pending&&pendingKind(pending)==="partial"&&row.rating===pending.vote;};
  const viewOf=(row:Outreach)=>noteView(row,draftFor(row));
  const setDraft=(row:Outreach,text:string)=>{
    if(!account)return;
    const previous=noteDrafts.get(account,row.id);
    noteDrafts.set(account,row.id,{text,base:previous?.base??serverNote(row)});
  };

  // Reads both sides again, sending nothing: the message list and, when the message has a suggestion, that suggestion for its exact id.
  // `latest` is undefined when the list could not be read and null when the message is not in it; `linked` is undefined when the suggestion
  // could not be read and null when there is none (a Chat-only message makes no second read).
  async function reread(row:Outreach){
    const api=window.jarvisWindow;
    const call=async<T,>(operation:string,input:Record<string,unknown>)=>api!.workspace<T>(operation,input);
    const [fresh,finding]=await Promise.all([
      call<{outreach:Outreach[]}>("proactiveOutreach",{}).then(value=>value,()=>undefined),
      row.itemId?call<unknown>("finding",{id:row.itemId}).then(value=>value,()=>undefined):Promise.resolve(null),
    ]);
    const latest=fresh&&validOutreach(fresh)?fresh.outreach.find(item=>item.id===row.id)??null:undefined;
    const linked=row.itemId?finding===undefined?undefined:findingStateOf(finding,row.itemId):null;
    return {latest,linked};
  }
  // Another device voted first: nothing was saved. The vote and note meant are kept as they were, together with the revision they were based on,
  // both sides are read again and the row shows what the server holds now. Sending anything again is the person's explicit choice.
  async function conflict(row:Outreach,pending:PendingRating,current:Outreach){
    const kept:PendingRating={...pending,kind:"changed"};
    if(account)outreachPending.set(account,row.id,kept);
    const read=await reread(row);
    if(!alive.current)return;
    const latest=read.latest??current;
    confirmed.current.set(row.id,latest);
    writes.current+=1;
    setRows(previous=>previous?withRow(previous,latest):previous);
    setView(isRated(latest)?"reviewed":"review");
    const state=agreementOf(read.latest===undefined?undefined:latest,read.linked);
    setFailures(previous=>({...previous,[row.id]:newerFailure(kept,"message",agreementText(state,latest,read.linked))}));
    setAnnounce("This message changed on another device. Nothing was sent.");
  }

  async function rate(row:Outreach,rating:Rating,saveNote=false,mine="",again?:PendingRating){
    const api=window.jarvisWindow;
    if(!api||inflight.current.has(row.id))return;
    // A retry sends the vote, note and revision of the first attempt unchanged. A new thumb that changes the verdict clears the saved note unless a note
    // was typed since; a note that changed on another device is never replaced by a vote.
    const chosen=again?{note:again.note,keepServer:false}:mine?{note:mine,keepServer:false}:noteForVote(row,rating,draftFor(row),saveNote);
    if("blocked" in chosen){setFailures(previous=>({...previous,[row.id]:{message:chosen.blocked}}));return;}
    const {note,keepServer}=chosen;
    const problem=noteProblem(note);
    if(problem){setFailures(previous=>({...previous,[row.id]:{message:problem}}));return;}
    inflight.current.add(row.id);
    setBusy(previous=>new Set(previous).add(row.id));
    setFailures(previous=>{const {[row.id]:_,...rest}=previous;return rest;});
    // A new vote replaces an earlier unfinished one for this message; a retry keeps it until the answer is known.
    if(account&&!again)outreachPending.clear(account,row.id);
    let revision:string|undefined=again?(typeof again.revision==="string"?again.revision:undefined):revisionOf(row);
    let base=again?again.base:outreachState(row);
    // A vote without a revision is never sent. Without one the pending vote carries `unconfirmed`, so a retry reads the list once more instead of replaying a guard.
    const unfinished=(kind:"partial"|"unsent"):PendingRating=>({vote:rating,note,kind,...(revision?{revision}:{unconfirmed:true as const}),base});
    const list=rowsFor(all,view);
    const at=list.findIndex(item=>item.id===row.id);
    try{
      if(revision===undefined){
        // The row shows no readable revision, and a missing revision is no proof of an older server, so nothing is sent from it. The first tap only keeps
        // the vote and note. Try again reads the message once more: the vote goes out only when that read shows a revision and the message still holds
        // exactly what it held at the tap; any other change is a newer change from another device and is never overwritten.
        if(!again||!again.unconfirmed){
          if(account)outreachPending.set(account,row.id,unfinished("unsent"));
          setFailures(previous=>({...previous,[row.id]:unsentFailure("This message came without a revision, so Jarvis cannot tell whether it changed on another device. Nothing was sent. Your vote and note are kept. Try again checks once more.")}));
          setAnnounce("Not sent. Your vote and note are kept.");
          return;
        }
        const fresh=await api.workspace<{outreach:Outreach[]}>("proactiveOutreach",{});
        if(!alive.current)return;
        if(!validOutreach(fresh))throw new Error("unreadable");
        const latest=fresh.outreach.find(item=>item.id===row.id)??null;
        if(latest){
          confirmed.current.delete(latest.id);
          setRows(previous=>previous?withRow(previous,latest):previous);
        }
        const same=!!latest&&outreachState(latest).vote===again.base.vote&&outreachState(latest).note===again.base.note;
        if(!latest||!same){
          if(account)outreachPending.set(account,row.id,{...again,kind:"changed"});
          setFailures(previous=>({...previous,[row.id]:newerFailure(again,latest?"message":"gone")}));
          if(latest)setView(isRated(latest)?"reviewed":"review");
          return;
        }
        revision=revisionOf(latest);
        if(revision===undefined){
          if(account)outreachPending.set(account,row.id,unfinished("unsent"));
          setFailures(previous=>({...previous,[row.id]:unsentFailure("This message still comes without a revision, so nothing was sent. Your vote and note are kept. Try again checks once more.")}));
          return;
        }
      }
      if((!again||again.unconfirmed)&&row.itemId){
        // The linked suggestion as it stands at the tap, read before anything is sent. A later retry compares against exactly this state and
        // never against anything read after a failure. A read that fails or answers for another suggestion leaves it unknown, and an unknown
        // state never allows a different vote to be overwritten. A Chat-only message has nothing to read.
        const linked=await api.workspace<unknown>("finding",{id:row.itemId}).then(found=>findingStateOf(found,row.itemId!),()=>undefined);
        if(!alive.current)return;
        if(linked)base={...base,linked};
      }
      const result=await api.workspace<Outreach>("rateOutreach",{id:row.id,rating,note,expectedRevision:revision});
      const partial=isLinkedPartial(result);
      const pending=unfinished("partial");
      // A save that ended while the page was away is still kept, so the next visit can finish it.
      if(partial&&account){
        outreachPending.set(account,row.id,pending);
        if(!keepServer&&noteDrafts.get(account,row.id)?.text.trim()===note)noteDrafts.clear(account,row.id);
      }
      if(isWriteUnavailable(result)){
        // The server rolled both sides back: nothing is saved anywhere, so the message does not move and nothing reads as Reviewed or as a partial save.
        if(account)outreachPending.set(account,row.id,unfinished("unsent"));
        if(!alive.current)return;
        setFailures(previous=>({...previous,[row.id]:unsentFailure()}));
        setAnnounce("Not saved. Your vote and note are kept.");
        return;
      }
      const current=ratingChanged(result);
      if(current){await conflict(row,pending,current);return;}
      if(!alive.current)return;
      if(partial){
        // The message's own side is saved: it reads as Reviewed with the sync pending, whatever the next read returns.
        const saved=savedRow(row,rating,note);
        confirmed.current.set(row.id,saved);
        writes.current+=1;
        setRows(previous=>previous?withRow(previous,saved):previous);
        setFailures(previous=>({...previous,[row.id]:partialFailure()}));
        setAnnounce("Saved here, but not yet on the linked suggestion.");
        if(view==="review")setFocus((list[at+1]??list[at-1])?.id??"filter");
        refresh();
        return;
      }
      if(!confirmsRating(row,rating,result,note))throw new Error("unconfirmed");
      confirmed.current.set(result.id,result);
      writes.current+=1;
      setRows(previous=>previous?withRow(previous,result):previous);
      if(account){outreachPending.clear(account,row.id);if(!keepServer)noteDrafts.clear(account,row.id);}
      if(view==="review"){
        const next=list[at+1]??list[at-1];
        setFocus(next?.id??"filter");
        setAnnounce("Moved to Reviewed. "+(row.title));
      }else setAnnounce(row.rating===rating?"Note saved.":"Rating changed.");
    }catch{
      if(!alive.current)return;
      // No confirmed save: the vote, note and revision are kept as they were, and a retry sends them again with the same revision.
      if(account)outreachPending.set(account,row.id,unfinished("unsent"));
      setFailures(previous=>({...previous,[row.id]:unsentFailure("Could not confirm the rating. Your vote and note are kept and the message stays where it is. Nothing is sent again without the same check.")}));
    }finally{
      inflight.current.delete(row.id);
      if(alive.current)setBusy(previous=>{const next=new Set(previous);next.delete(row.id);return next;});
    }
  }

  // Finishes a thumb that is saved on the message only. The canonical state is read first: the same write goes again only when
  // nothing newer arrived, so a change made on the other device in the meantime is never overwritten. This runs only when asked.
  async function finish(row:Outreach){
    const api=window.jarvisWindow;
    const pending=account?outreachPending.get(account,row.id):undefined;
    if(!api||!account||!pending||inflight.current.has(row.id))return;
    inflight.current.add(row.id);
    setBusy(previous=>new Set(previous).add(row.id));
    setFailures(previous=>{const {[row.id]:_,...rest}=previous;return rest;});
    try{
      const [fresh,finding]=await Promise.all([
        api.workspace<{outreach:Outreach[]}>("proactiveOutreach",{}),
        // Both sides are read before anything is sent. A Chat-only message has no suggestion, so it costs no second read.
        row.itemId?api.workspace<unknown>("finding",{id:row.itemId}):Promise.resolve(null),
      ]);
      if(!alive.current)return;
      if(!validOutreach(fresh))throw new Error("unreadable");
      const linked=row.itemId?findingStateOf(finding,row.itemId):null;
      if(linked===undefined)throw new Error("unreadable");
      const latest=fresh.outreach.find(item=>item.id===row.id)??null;
      if(latest){
        confirmed.current.delete(latest.id);
        setRows(previous=>previous?withRow(previous,latest):previous);
      }
      const decision=retryDecision(latest&&outreachState(latest),pending);
      const other=decision==="replay"&&linked?findingDecision(linked,pending):"replay";
      if(decision!=="replay"||other!=="replay"){
        setFailures(previous=>({...previous,[row.id]:newerFailure(pending,decision==="missing"?"gone":decision==="newer"?"message":"linked")}));
        if(latest)setView(isRated(latest)?"reviewed":"review");
        return;
      }
      if(!pending.revision){
        // A vote that was never based on a revision is never replayed.
        setFailures(previous=>({...previous,[row.id]:newerFailure(pending,"unverified")}));
        return;
      }
      if(lostRevision(latest,pending)){
        // The vote was based on a revision and the server no longer shows one (a rollback, or an answer from something else). Nothing is replayed without the guard.
        setFailures(previous=>({...previous,[row.id]:newerFailure(pending,"unverified")}));
        return;
      }
      const result=await api.workspace<Outreach>("rateOutreach",{id:row.id,rating:pending.vote as Rating,note:pending.note,expectedRevision:pending.revision});
      if(!alive.current)return;
      const current=ratingChanged(result);
      if(current){await conflict(row,pending,current);return;}
      if(isLinkedPartial(result)||isWriteUnavailable(result)){
        setFailures(previous=>({...previous,[row.id]:partialFailure(isWriteUnavailable(result)?"Not saved again. Your vote and note are kept, and nothing was changed.":undefined)}));
        setAnnounce("Still saved here only. Try again to finish.");
        return;
      }
      if(!confirmsRating(row,pending.vote as Rating,result,pending.note))throw new Error("unconfirmed");
      confirmed.current.set(result.id,result);
      writes.current+=1;
      setRows(previous=>previous?withRow(previous,result):previous);
      outreachPending.clear(account,row.id);
      if(noteDrafts.get(account,row.id)?.text.trim()===pending.note)noteDrafts.clear(account,row.id);
      setAnnounce("Saved here and on the linked suggestion.");
    }catch{
      if(!alive.current)return;
      setFailures(previous=>({...previous,[row.id]:partialFailure("Could not finish the save. Your vote and note are kept, and nothing was changed.")}));
    }finally{
      inflight.current.delete(row.id);
      if(alive.current)setBusy(previous=>{const next=new Set(previous);next.delete(row.id);return next;});
    }
  }
  const dropPending=(row:Outreach)=>{
    if(account)outreachPending.clear(account,row.id);
    setFailures(previous=>{const {[row.id]:_,...rest}=previous;return rest;});
  };
  // Reads both sides again and says what they show. It sends nothing and repairs nothing: when the message and its suggestion still differ,
  // or one of them could not be read, that is shown as it is.
  async function recheck(row:Outreach){
    const api=window.jarvisWindow;
    if(!api||inflight.current.has(row.id))return;
    inflight.current.add(row.id);
    setBusy(previous=>new Set(previous).add(row.id));
    setFailures(previous=>{const {[row.id]:_,...rest}=previous;return rest;});
    try{
      const read=await reread(row);
      if(!alive.current)return;
      if(read.latest){
        confirmed.current.delete(row.id);
        const latest=read.latest;
        setRows(previous=>previous?withRow(previous,latest):previous);
      }
      const state=agreementOf(read.latest??undefined,read.linked);
      if(state==="agree"){setAnnounce(row.itemId?"Showing the latest. The message and its suggestion match.":"Showing the latest.");return;}
      setFailures(previous=>({...previous,[row.id]:{kind:state,message:agreementText(state,read.latest,read.linked)}}));
      setAnnounce(state==="disagree"?"The message and its suggestion do not match.":"Could not check both sides.");
    }finally{
      inflight.current.delete(row.id);
      if(alive.current)setBusy(previous=>{const next=new Set(previous);next.delete(row.id);return next;});
    }
  }
  // Keep what the server holds: the pending vote is dropped, and with it the note only when that note was already saved on the message. A note that
  // was never saved stays as an unsent draft. Both sides are then read again; nothing is sent.
  const keepLatest=(row:Outreach)=>{
    const pending=account?outreachPending.get(account,row.id):undefined;
    if(account&&pending&&pendingKind(pending)==="partial"&&noteDrafts.get(account,row.id)?.text.trim()===pending.note)noteDrafts.clear(account,row.id);
    dropPending(row);
    void recheck(row);
  };
  // Apply the vote that was meant, as a new explicit write on top of what is saved now. A note that was part of it goes with it; without one
  // the usual rule applies, so a changed verdict carries no old note and a note changed on another device is never replaced.
  const applyMine=(row:Outreach)=>{
    const pending=account?outreachPending.get(account,row.id):undefined;
    if(!pending)return;
    dropPending(row);
    void rate(row,pending.vote as Rating,false,pending.note);
  };
  const retry=(row:Outreach)=>{
    const pending=account?outreachPending.get(account,row.id):undefined;
    if(pending)void rate(row,pending.vote as Rating,false,"",pending);
  };
  const hidden=Object.entries(failures).filter(([id,failure])=>failure.kind&&!visible.some(row=>row.id===id)).map(([id])=>all.find(row=>row.id===id)).filter((row):row is Outreach=>!!row);

  if(!rows&&read.error)return <p className="pa-state" role="alert">Outreach could not be loaded. <button type="button" className="jv-btn jv-btn--sm" onClick={refresh}>Retry</button></p>;
  if(!rows)return <Loading rows={4}/>;
  const capped=all.length>=50;
  return <section className="pa pa-outreach" aria-label="Outreach" ref={root}>
    <div className={"pa-bar"+(read.loading?refreshLine:"")}>
      <div className="pa-filters" role="group" aria-label="Show messages">
        <button type="button" data-filter="review" aria-pressed={view==="review"} onClick={()=>setView("review")}>To review<span className="pa-n">{total.review}</span></button>
        <button type="button" data-filter="reviewed" aria-pressed={view==="reviewed"} onClick={()=>setView("reviewed")}>Reviewed<span className="pa-n">{total.reviewed}</span></button>
      </div>
      <IconButton label="Refresh outreach" onClick={refresh}><ArrowClockwise/></IconButton>
    </div>
    <div className="jv-sr" role="status" aria-live="polite">{announce}</div>
    {read.error&&<p className="pa-state" role="alert">Outreach could not be refreshed. What is shown was loaded earlier. <button type="button" className="jv-btn jv-btn--sm" onClick={refresh}>Retry</button></p>}
    {hidden.length>0&&<p className="pa-state" role="status">{hidden.length===1?"One rating is":hidden.length+" ratings are"} not finished. <button type="button" className="jv-btn jv-btn--sm" onClick={()=>setView(isRated(hidden[0])?"reviewed":"review")}>Show {isRated(hidden[0])?"Reviewed":"To review"}</button></p>}
    {!visible.length?<Empty view={view} total={total} onSwitch={()=>setView(view==="review"?"reviewed":"review")}/>:
    <div className={read.loading?refreshDim.trim():undefined}>
      {groups.map(group=><div className="pa-day" key={group.key} role="group" aria-label={(group.label?group.label+" ":"")+group.date}>
        <h3 className="pa-dayhead">{group.label&&<b>{group.label}</b>}<span>{group.date}</span></h3>
        {group.rows.map(row=><Item key={row.id} row={row} view={view} expanded={open.has(row.id)} noteOpen={notes.has(row.id)}
          draft={viewOf(row)} busy={busy.has(row.id)} failure={failures[row.id]} syncPending={syncPending(row)}
          onDiscuss={()=>void select(row)} selecting={selecting===row.id} selectFailed={selectionError===row.id}
          onOpen={()=>setOpen(previous=>toggle(previous,row.id))}
          onNote={()=>setNotes(previous=>toggle(previous,row.id))}
          onDraft={value=>{setDraft(row,value);setFailures(previous=>previous[row.id]?.kind?previous:(({[row.id]:_,...rest})=>rest)(previous));}}
          onUseLatest={()=>{if(account)noteDrafts.clear(account,row.id);}}
          onFinish={()=>void finish(row)} onKeepLatest={()=>keepLatest(row)} onApplyMine={()=>applyMine(row)}
          onRetry={()=>retry(row)} onRecheck={()=>void recheck(row)}
          onRate={(rating,saveNote)=>void rate(row,rating,saveNote)}/>)}
      </div>)}
    </div>}
    {capped&&<p className="pa-foot">Showing the {all.length} most recent messages from the last 90 days. Older ones are not counted.</p>}
  </section>;
}

function Empty({view,total,onSwitch}:{view:Review;total:{review:number;reviewed:number};onSwitch:()=>void}){
  if(view==="review")return <div className="pa-state"><p>{total.reviewed?"You are caught up.":"No messages from the last 90 days."}</p>
    {total.reviewed>0&&<button type="button" className="jv-btn jv-btn--sm" onClick={onSwitch}>View reviewed messages</button>}</div>;
  return <div className="pa-state"><p>You have not rated a message yet.</p>
    {total.review>0&&<button type="button" className="jv-btn jv-btn--sm" onClick={onSwitch}>Review {total.review} {total.review===1?"message":"messages"}</button>}</div>;
}

type ItemProps={row:Outreach;view:Review;expanded:boolean;noteOpen:boolean;draft:ReturnType<typeof noteView>;busy:boolean;failure?:Failure;syncPending:boolean;
  onDiscuss:()=>void;selecting:boolean;selectFailed:boolean;
  onOpen:()=>void;onNote:()=>void;onDraft:(value:string)=>void;onUseLatest:()=>void;onRate:(rating:Rating,saveNote?:boolean)=>void;
  onFinish:()=>void;onKeepLatest:()=>void;onApplyMine:()=>void;onRetry:()=>void;onRecheck:()=>void};
function Item({row,view,onDiscuss,selecting,selectFailed,expanded,noteOpen,draft:note,busy,failure,syncPending,onOpen,onNote,onDraft,onUseLatest,onRate,onFinish,onKeepLatest,onApplyMine,onRetry,onRecheck}:ItemProps){
  const draft=note.text;
  const id="pa-o-"+row.id.replace(/[^a-z0-9_-]/gi,"");
  const at=new Date(row.createdAt);
  const time=Number.isFinite(at.getTime())?clock(at):"–";
  const reason=reasonFor(row);
  const delivery=deliveryOf(row);
  const reviewed=row.rating!==null;
  const changed=reviewed&&note.dirty;
  const hasNote=draft.trim().length>0;
  const rated=moment(row.ratedAt,null);
  return <article className="pa-item" data-open={expanded||undefined} data-tier={row.tier}>
    <button type="button" className="pa-head" aria-expanded={expanded} aria-controls={expanded?id:undefined} onClick={onOpen}>
      <span className="pa-meta"><time className="num-sm" dateTime={Number.isFinite(at.getTime())?at.toISOString():undefined}>{time}</time>
        {row.category&&<span>{label(row.category)}</span>}
        {row.tier&&<span className="pa-tier">{label(row.tier)} priority</span>}
        {reviewed&&<span className="pa-verdict">{row.rating==="up"?"Useful":"Not useful"}{syncPending&&" · sync pending"}</span>}</span>
      <strong className="pa-title">{row.title}</strong>
      {!expanded&&row.body&&<span className="pa-copy">{row.body}</span>}
      <CaretRight className="pa-chev" aria-hidden="true"/>
    </button>
    {expanded&&<div className="pa-extra" id={id}>
      {row.body&&<p className="pa-body"><LinkedText text={row.body}/></p>}
      {reason&&<p className="pa-why">{reason}</p>}
      <p className="pa-delivery" data-state={delivery.state}>{delivery.state==="sent"?<Check aria-hidden="true"/>:delivery.state==="failed"?<WarningCircle aria-hidden="true"/>:null}<span>{delivery.text}</span></p>
      {row.messageId||row.itemId?<button type="button" className="jv-btn jv-btn--sm" disabled={selecting} onClick={onDiscuss}>
        {selecting?"Opening…":"Discuss in Chat"}
      </button>:<p className="pa-state">Original message unavailable.</p>}
      {selectFailed&&<p className="pa-error" role="alert">This alert changed or is unavailable. Refresh Outreach and try again.</p>}
      {reviewed&&rated&&<p className="pa-delivery">Rated {row.rating==="up"?"useful":"not useful"} · {rated}</p>}
    </div>}
    <div className="pa-foot-row">
      <button type="button" className="pa-rate" aria-pressed={row.rating==="up"} aria-disabled={busy||undefined} data-up={row.id}
        onClick={()=>{if(!busy&&!(view==="reviewed"&&row.rating==="up"))onRate("up");}}>
        <ThumbsUp weight={row.rating==="up"?"fill":"regular"} aria-hidden="true"/>Useful</button>
      <button type="button" className="pa-rate" aria-pressed={row.rating==="down"} aria-disabled={busy||undefined}
        onClick={()=>{if(!busy&&!(view==="reviewed"&&row.rating==="down"))onRate("down");}}>
        <ThumbsDown weight={row.rating==="down"?"fill":"regular"} aria-hidden="true"/>Not useful</button>
      <span className="pa-spacer"/>
      {changed&&<button type="button" className="pa-rate pa-save" aria-disabled={busy||undefined} onClick={()=>{if(!busy)onRate(row.rating!,true);}}>{note.changedElsewhere?"Save and replace":"Save note"}</button>}
      <button type="button" className="pa-rate" aria-expanded={noteOpen} aria-controls={id+"-note"} onClick={onNote}><NotePencil aria-hidden="true"/>{noteOpen?"Hide note":hasNote?"View note":"Add note"}</button>
    </div>
    {noteOpen&&<input id={id+"-note"} className="pa-noteinput" autoFocus maxLength={noteLimit} value={draft} placeholder="What should Jarvis know?"
      aria-label={"Note for "+row.title} readOnly={busy} onChange={event=>onDraft(event.currentTarget.value)}/>}
    {note.changedElsewhere&&<p className="pa-error" role="status">This note changed on another device. Saving replaces it. <button type="button" className="jv-btn jv-btn--sm" onClick={onUseLatest}>Use latest</button></p>}
    {busy&&<p className="pa-busy" role="status">Saving…</p>}
    {failure&&<p className="pa-error" role="alert">{failure.message}{" "}
      {failure.kind==="partial"?<button type="button" className="jv-btn jv-btn--sm" aria-disabled={busy||undefined} onClick={()=>{if(!busy)onFinish();}}>Finish saving</button>
      :failure.kind==="unsent"?<><button type="button" className="jv-btn jv-btn--sm" aria-disabled={busy||undefined} onClick={()=>{if(!busy)onRetry();}}>Try again</button>{" "}<button type="button" className="jv-btn jv-btn--sm" onClick={onKeepLatest}>Keep latest</button></>
      :failure.kind==="disagree"||failure.kind==="unavailable"?<button type="button" className="jv-btn jv-btn--sm" aria-disabled={busy||undefined} onClick={()=>{if(!busy)onRecheck();}}>Check again</button>
      :failure.kind?<>{failure.kind==="newer"&&<button type="button" className="jv-btn jv-btn--sm" onClick={onApplyMine}>Apply my vote</button>}{" "}<button type="button" className="jv-btn jv-btn--sm" onClick={onKeepLatest}>Keep latest</button></>
      :null}</p>}
  </article>;
}
